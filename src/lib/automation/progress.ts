import { and, desc, eq, gte, sql } from "drizzle-orm";
import { getDb } from "@/db/client";
import { automation, automationRun } from "@/db/schema";
import { ensureAutomationRunColumns } from "@/db/ensure-automation-run";
import { bypassReadCache } from "@/db/fresh";
import { nodeMeta } from "./nodeCatalog";
import { failedCalls, toErp } from "./sync-failures";
import { asGraph, type FlowGraph, type FlowNode } from "./types";

/*
  Read-only view of a customer's automation runs, for the Service panel's
  "Automation" card and the system lines in the thread. Everything comes from
  what the engine already records — automation_run (status, cursor_node_id, the
  per-step log) plus the automation's graph — so nothing new is written while
  a flow runs.
*/

/** failed: the last time this step ran, the customer's answer did not reach the other system (sync-failures.ts). */
export type StepState = "done" | "failed" | "current" | "todo";
export type RunStatus = "running" | "waiting" | "paused" | "completed" | "superseded" | string;

export type AutomationProgress = {
  runId: string;
  automationId: string;
  name: string;
  status: RunStatus;
  /** What a waiting run is waiting for: a button tap, a typed reply, a delay. */
  waitingFor: "button" | "text" | "delay" | null;
  steps: { id: string; label: string; state: StepState }[];
};

/** A line the thread shows between messages. Labels are chosen by the UI. */
export type AutomationEvent = {
  id: string;
  kind:
    | "started"
    | "waiting_button"
    | "waiting_text"
    | "waiting_delay"
    | "completed"
    // Ended at a "Send template" step without a template (engine.ts).
    | "failed"
    | "paused"
    // The customer tapped a button on a date opener: `button` for `date`.
    | "date_tap"
    // …or on an opener a newer send had already replaced: not counted.
    | "stale_tap"
    // The customer's answer did not reach the other system (sync-failures.ts): someone must enter it by hand.
    | "sync_failed";
  name: string;
  at: Date;
  /** date_tap / stale_tap: the button tapped ("Confirm Date"). */
  button?: string;
  /** date_tap / stale_tap: the date(s) the tapped message proposed, when known. */
  date?: string;
  /** sync_failed: the other system is the ERP. */
  erp?: boolean;
};

type LogEntry = { node?: string; type?: string; awaiting?: string; at?: string; button?: string; proposedDate?: string; url?: string };

/** How many runs back the thread looks for events. */
const EVENT_RUNS = 10;
/** How many not-yet-reached steps the card previews. */
const LOOKAHEAD = 5;

/**
 * A guard that fires on every inbound (Delivery Lock, Opt In/Out) and finishes
 * having only routed did nothing anyone can see, so neither the thread nor the
 * card shows it (HC-0174). Filtered in SQL so a chatty customer's guards cannot
 * push real runs out of the EVENT_RUNS / card windows.
 */
const notIdle = sql`not (${automationRun.status} = 'completed' and not jsonb_path_exists(coalesce(${automationRun.log}, '[]'::jsonb), '$[*] ? (@.type != "criteria_router")'))`;

/** First sentence of a message, placeholders dropped, kept short. */
function gist(text: string): string {
  const plain = text.replace(/\{[^}]*\}/g, "…").replace(/\s+/g, " ").trim();
  const parts = plain.split(/(?<=[.?!])\s/);
  // The question is what the customer answers; a greeting says nothing.
  const first = parts.find((p) => p.endsWith("?")) ?? parts.find((p) => p.length > 12) ?? plain;
  return first.length > 34 ? `${first.slice(0, 32)}…` : first;
}

/** `called`: the address a call_rest_api step went to, once it has run. The line on the thread goes by it too. */
function stepLabel(node: FlowNode, called?: string): string {
  const d = (node.data ?? {}) as Record<string, string | undefined> & { message?: string; tag?: string; key?: string; value?: string };
  // A step the author named keeps its name.
  if (d.label || d.title) return String(d.label ?? d.title);
  switch (node.type) {
    case "trigger":
      return "Trigger";
    case "ask_buttons":
    case "collect_input":
      return d.message ? `Ask: ${gist(d.message)}` : nodeMeta(node.type).label;
    case "send_text":
    case "send_template":
      return d.message ? `Send: ${gist(d.message)}` : "Send message";
    case "add_tag":
      return d.tag ? `Tag: ${d.tag}` : "Add tag";
    case "set_attribute":
      return d.key ? `Update ${d.key.replace(/_/g, " ")}` : "Update field";
    case "call_rest_api":
      return (called ? toErp(called) : toErp(d.url) || /erp/i.test(String(d.url ?? ""))) ? "Sync back to ERP" : "Call another system";
    default:
      break;
  }
  const base = nodeMeta(node.type).label;
  const detail =
    d.message?.replace(/\{[^}]*\}/g, "…").trim() ||
    d.tag ||
    (d.key ? `${d.key}${d.value ? ` = ${d.value}` : ""}` : "");
  if (!detail) return base;
  return `${base} · ${detail.length > 42 ? `${detail.slice(0, 40)}…` : detail}`;
}

function defaultNext(graph: FlowGraph, fromId: string): string | undefined {
  const edges = graph.edges.filter((e) => e.from === fromId);
  return (edges.find((e) => e.branch == null || e.branch === "default") ?? edges[0])?.to;
}

function buildSteps(
  graph: FlowGraph,
  log: LogEntry[],
  cursor: string | null,
  finished: boolean
): AutomationProgress["steps"] {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const seen: string[] = [];
  for (const e of log) if (e.node && byId.has(e.node) && !seen.includes(e.node)) seen.push(e.node);

  // The trigger is never logged (it only routes), so lead with it when it is
  // what led into the first logged step.
  const first = seen[0];
  const trigger = graph.nodes.find(
    (n) => n.type === "trigger" && first && graph.edges.some((e) => e.from === n.id && e.to === first)
  );
  const path = trigger ? [trigger.id, ...seen] : [...seen];

  // By its last entry: a step that failed and then went through is done.
  const last = new Map(log.map((e, i) => [e.node, i]));
  const failed = new Set(failedCalls(log).map((f) => f.index));

  const steps: AutomationProgress["steps"] = path.map((id) => ({
    id,
    label: stepLabel(byId.get(id)!, log[last.get(id) ?? -1]?.url),
    state: !finished && id === cursor ? "current" : failed.has(last.get(id) ?? -1) ? "failed" : "done",
  }));

  // Preview the road ahead along default edges, so the card shows how far
  // through the flow this customer is. Branches the customer has not chosen
  // yet are not guessed beyond the default.
  if (!finished) {
    let at = cursor ?? path[path.length - 1];
    for (let i = 0; at && i < LOOKAHEAD; i++) {
      const next = defaultNext(graph, at);
      if (!next || path.includes(next) || steps.some((s) => s.id === next)) break;
      const node = byId.get(next);
      if (!node || node.type === "end") break;
      steps.push({ id: next, label: stepLabel(node), state: "todo" });
      at = next;
    }
  }
  return steps;
}

/**
 * The customer's most relevant run: an unfinished one (running, waiting,
 * paused) if there is any, otherwise the latest run. Null when the customer
 * has never been in a flow.
 */
export async function getAutomationProgress(contactId: string): Promise<AutomationProgress | null> {
  const db = getDb();
  await ensureAutomationRunColumns(db).catch(() => {});
  const runs = await db.query.automationRun.findMany({
    where: and(eq(automationRun.contactId, contactId), notIdle, bypassReadCache()),
    orderBy: desc(automationRun.updatedAt),
    limit: 5,
  });
  const run = runs.find((r) => ["running", "waiting", "paused"].includes(r.status)) ?? runs[0];
  if (!run) return null;

  const auto = await db.query.automation.findFirst({ where: eq(automation.id, run.automationId) });
  if (!auto) return null;
  const graph = asGraph(auto.graph);
  const log = (Array.isArray(run.log) ? run.log : []) as LogEntry[];
  const ctx = (run.context as { waitingFor?: string } | null) ?? {};
  const wf = ctx.waitingFor;

  return {
    runId: run.id,
    automationId: run.automationId,
    name: auto.name,
    status: run.status,
    waitingFor:
      (run.status === "waiting" || run.status === "paused") && (wf === "button" || wf === "text" || wf === "delay")
        ? wf
        : null,
    // Nothing comes after the step a run stopped at.
    steps: buildSteps(graph, log, run.cursorNodeId, run.status === "completed").filter((s) => run.status !== "failed" || s.state !== "todo"),
  };
}

/**
 * Flow milestones for the thread: started, stopped to wait for the customer,
 * finished, and an answer that did not reach the other system. Limited to what
 * happened since `since` (the oldest message on screen), so they line up with the
 * messages around them, in the runs that moved last. By when a run moved, not when it
 * began, and read past Hyperdrive's cache: an answer that did not reach the ERP must
 * not be missing from the chat its own alert has just opened.
 */
export async function getAutomationEvents(contactId: string, since: Date): Promise<AutomationEvent[]> {
  const db = getDb();
  await ensureAutomationRunColumns(db).catch(() => {});
  const runs = await db.query.automationRun.findMany({
    where: and(
      eq(automationRun.contactId, contactId),
      gte(automationRun.updatedAt, since),
      notIdle,
      bypassReadCache()
    ),
    orderBy: desc(automationRun.updatedAt),
    limit: EVENT_RUNS,
  });
  if (runs.length === 0) return [];

  const ids = [...new Set(runs.map((r) => r.automationId))];
  const autos = await db.query.automation.findMany({
    where: (a, { inArray }) => inArray(a.id, ids),
    columns: { id: true, name: true },
  });
  const names = new Map(autos.map((a) => [a.id, a.name]));

  const out: AutomationEvent[] = [];
  for (const r of runs) {
    const name = names.get(r.automationId) ?? "—";
    out.push({ id: `${r.id}:start`, kind: "started", name, at: r.createdAt });
    const log = (Array.isArray(r.log) ? r.log : []) as LogEntry[];
    log.forEach((e, i) => {
      if (!e.at) return;
      const kind =
        e.awaiting === "button"
          ? "waiting_button"
          : e.awaiting === "text"
            ? "waiting_text"
            : e.type === "delay"
              ? "waiting_delay"
              : null;
      if (kind) out.push({ id: `${r.id}:${i}`, kind, name, at: new Date(e.at) });
      // Which date a tap was about (engine.ts resumeRun / answerStaleTap).
      if ((e.type === "tap" && e.proposedDate) || e.type === "stale_tap") {
        out.push({
          id: `${r.id}:${i}`,
          kind: e.type === "tap" ? "date_tap" : "stale_tap",
          name,
          at: new Date(e.at),
          button: e.button,
          date: e.proposedDate,
        });
      }
    });
    // An answer the flow could not hand over: the same entries the bell reads (lib/notifications.ts).
    for (const f of failedCalls(r.log)) out.push({ id: `${r.id}:${f.index}`, kind: "sync_failed", name, at: new Date(f.at), erp: f.erp });
    if (r.status === "completed") out.push({ id: `${r.id}:done`, kind: "completed", name, at: r.updatedAt });
    if (r.status === "paused") out.push({ id: `${r.id}:paused`, kind: "paused", name, at: r.updatedAt });
    if (r.status === "failed") out.push({ id: `${r.id}:done`, kind: "failed", name, at: r.updatedAt });
  }
  return out.filter((e) => e.at >= since);
}
