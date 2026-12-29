// A flow's steps in the reader's words: what each one is called, what it holds and
// the ways out of it. Shared by the builder (components/automation/FlowCanvas.tsx)
// and the list of steps a phone shows instead (automations/[id]/FlowSteps.tsx).
// Pure: no React, no database. The list is pinned by scripts/smoke-flow-steps.mjs.

import { fmt, type Dict } from "@/lib/i18n/dict";
import { toFlow, type HcData } from "./flow-canvas";
import { nodeMeta } from "./nodeCatalog";
import { stepExits } from "./template-step";
import type { FlowGraph, TriggerEvent } from "./types";

export type Words = Dict["flow"];

/** A step's name and one-line hint in the reader's language. */
export function stepWords(L: Words, type: string): { label: string; hint: string } {
  const meta = nodeMeta(type);
  return L.nodes[type] ?? { label: meta.label, hint: meta.hint };
}

/** Does this node type fan out to multiple, branch-labelled outputs? */
function branchesOf(L: Words, d: HcData): { id: string; label: string }[] | null {
  if (d.nodeType === "criteria_router") {
    const rules = d.rules ?? [];
    return [
      ...rules.map((r, i) => ({ id: r.branch, label: fmt(L.ruleN, { n: i + 1 }) })),
      { id: "default", label: L.otherwise },
    ];
  }
  if (d.nodeType === "ask_buttons") {
    const btns = d.buttons ?? [];
    return [
      ...btns.map((b) => ({ id: b.id, label: b.label || b.id })),
      { id: "default", label: L.noReply },
    ];
  }
  return null;
}

/** The ways out of a step that has more than one, given the lines that leave it. */
export function exitsOf(L: Words, d: HcData, used: (string | null | undefined)[]): { id: string; label: string; quiet: boolean }[] | null {
  if (d.nodeType === "send_template") return stepExits(d, used)?.map((e) => ({ ...e, quiet: e.kind !== "button" })) ?? null;
  return branchesOf(L, d)?.map((b) => ({ ...b, quiet: b.id === "default" })) ?? null;
}

export function summarize(L: Words, d: HcData): string {
  switch (d.nodeType) {
    case "trigger": {
      const base = L.events[d.event ?? ""] ?? L.events.NEW_INCOMING_MESSAGE ?? "";
      if (d.event !== "ACTION_CALLBACK") return base;
      // Prefer the single callbackId; fall back to the legacy keywords list.
      const match = d.callbackId?.trim() || (d.keywords?.length ? d.keywords.join(", ") : "");
      return match ? `${base}: ${match}` : base;
    }
    case "send_text":
    case "ai_agent_reply":
      return d.message ?? "";
    case "send_template":
      return d.templateName ?? "";
    case "collect_input":
      return d.message ?? "";
    case "ask_buttons":
      return d.message ?? "";
    case "set_attribute":
      return `${d.key ?? "?"} = ${d.value ?? ""}`;
    case "add_tag":
    case "remove_tag":
      return d.tag ?? "";
    case "criteria_router":
      return "";
    case "jump_to_automation":
      return d.targetAutomationName ?? "";
    case "add_to_drip":
    case "remove_from_drip":
      return d.campaignName ?? "";
    case "google_sheets":
      return d.sheetTab ? `${L.sheet} · ${d.sheetTab}` : d.sheetId ?? "";
    case "eval":
      return d.expression ?? "";
    case "call_rest_api":
      return d.url ? `${d.method ?? "POST"} ${d.url}` : "";
    case "set_status":
      return d.status ? (L.statuses[d.status] ?? d.status) : "";
    case "delay":
      {
      const unit = L.units[d.unit ?? "minutes"] ?? d.unit ?? "";
      return d.amount ? `${d.amount} ${Number(d.amount) === 1 ? unit.replace(/s$/, "") : unit}` : "";
    }
    default:
      return "";
  }
}

/** One line of the list: a step, and where the flow goes after it. */
export interface StepLine {
  id: string;
  /** Its place in the list, from 1. */
  n: number;
  label: string;
  text: string;
  /** The ways on: `when` is "" for a step with one way out; `to` is null where nothing follows. */
  next: { when: string; to: number | null }[];
  /** No line reaches it, so it never runs. */
  loose: boolean;
}

/** What a router's rule asks, for example: "house_type equals Condo". */
const ruleWords = (L: Words, r: NonNullable<HcData["rules"]>[number]): string =>
  [r.field, L.ops[r.op] ?? r.op, r.op === "set" || r.op === "unset" ? "" : (r.value ?? "")].filter(Boolean).join(" ");

/**
 * The whole flow as a list to read from top to bottom: each step is followed by
 * what comes after it, one way out at a time, and a step that several lead to is
 * listed once. Steps nothing leads to come last.
 */
export function stepList(
  L: Words,
  graph: FlowGraph,
  seedTrigger?: { event?: TriggerEvent; callbackId?: string; keywords?: string[] }
): StepLine[] {
  const { nodes } = toFlow(graph, seedTrigger);
  const data = new Map(nodes.map((n) => [n.id, n.data as HcData]));
  // Which line the flow takes is the engine's own rule (engine.ts nextNodeId): the line
  // named after the way out, else the plain one, else the first. A step waiting for a
  // button takes the button's own line only.
  const ways = (id: string): { when: string; to: string | null }[] => {
    const d = data.get(id)!;
    const lines = graph.edges.filter((e) => e.from === id && data.has(e.to));
    const named = (branch: string) => lines.find((e) => e.branch === branch)?.to ?? null;
    const plain = (lines.find((e) => e.branch == null || e.branch === "default") ?? lines[0])?.to ?? null;
    if (d.nodeType === "criteria_router") {
      return [
        ...(d.rules ?? []).map((r) => ({ when: ruleWords(L, r), to: named(r.branch) ?? plain })),
        { when: L.otherwise, to: plain },
      ];
    }
    const buttons = d.nodeType === "ask_buttons" || d.nodeType === "send_template" ? (d.buttons ?? []) : [];
    if (!buttons.length) return [{ when: "", to: plain }];
    const known = new Set(buttons.map((x) => x.id));
    return [
      ...buttons.map((x) => ({ when: x.label || x.id, to: named(x.id) })),
      // The other lines out: "no reply", and a button the message no longer has.
      ...lines
        .filter((e) => !known.has(e.branch ?? "") && (d.nodeType === "ask_buttons" || (e.branch && e.branch !== "out" && e.branch !== "default")))
        .map((e) => ({ when: !e.branch || e.branch === "default" ? L.noReply : e.branch, to: e.to })),
    ];
  };

  const place = new Map<string, number>();
  const walk = (from: string) => {
    const todo = [from];
    while (todo.length) {
      const id = todo.pop()!;
      if (place.has(id)) continue;
      place.set(id, place.size + 1);
      todo.push(...ways(id).flatMap((w) => (w.to ? [w.to] : [])).reverse());
    }
  };
  const start = nodes.find((n) => (n.data as HcData).nodeType === "trigger") ?? nodes[0];
  if (start) walk(start.id);
  const reached = place.size;
  for (const n of nodes) walk(n.id);

  return [...place].map(([id, n]) => {
    const d = data.get(id)!;
    const words = stepWords(L, d.nodeType);
    // An address or a formula says nothing to a reader: the step's own hint does.
    const held = d.nodeType === "call_rest_api" || d.nodeType === "eval" ? "" : summarize(L, d);
    return {
      id,
      n,
      label: words.label,
      text: held || words.hint,
      next: d.nodeType === "end" ? [] : ways(id).map((w) => ({ when: w.when, to: w.to ? (place.get(w.to) ?? null) : null })),
      loose: n > reached,
    };
  });
}
