import Link from "next/link";
import { notFound } from "next/navigation";
import { and, eq, ne } from "drizzle-orm";
import { getDb } from "@/db/client";
import {
  automation as automationTable,
  dripCampaign,
} from "@/db/schema";
import { ensureDripTables } from "@/db/ensure-drip";
import { asGraph, builderTriggerEvent, type TriggerEvent } from "@/lib/automation/types";
import { FlowCanvas } from "@/components/automation/FlowCanvas";
import { getCurrentMember } from "@/lib/current-member";
import { FlowChecks } from "../FlowChecks";
import {
  findFlowGaps,
  parseImportNote,
  triggerSentence,
  type NodeProbe,
} from "../copy";
import { testRunAutomation } from "../actions";
import { runStats } from "@/lib/automation/run-stats";
import { relTime } from "@/lib/format";
import { getDict, getLang } from "@/lib/i18n/server";
import { fmt } from "@/lib/i18n/dict";
import { stepList } from "@/lib/automation/step-words";
import { FlowSteps } from "./FlowSteps";

export default async function AutomationDetail({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  // The builder loaded any automation by id with no company check — one tenant
  // could open, edit, publish and test-run another tenant's live flow just by
  // holding its id. Scoped like `settings/page.tsx`.
  const me = await getCurrentMember();
  if (!me) notFound();
  const db = getDb();
  const automation = await db.query.automation.findFirst({
    where: and(
      eq(automationTable.id, id),
      eq(automationTable.companyId, me.companyId)
    ),
    with: { channel: true },
  });
  if (!automation) notFound();

  // Option lists for node pickers (jump-to-automation, drip campaigns). The drip
  // dropdown lists this company's drip campaigns — the add_to_drip node stores
  // the chosen drip's id, which the engine enrols the contact into.
  await ensureDripTables(db).catch(() => {});
  const [otherAutomations, campaigns] = await Promise.all([
    db.query.automation.findMany({
      where: and(
        eq(automationTable.companyId, automation.companyId),
        ne(automationTable.id, id)
      ),
      columns: { id: true, name: true },
    }),
    db.query.dripCampaign.findMany({
      where: eq(dripCampaign.companyId, automation.companyId),
      columns: { id: true, name: true },
    }),
  ]);

  const graph = asGraph(automation.graph);
  const stats = await runStats(automation.id, automation.graph);
  const triggerConfig =
    (automation.triggerConfig as {
      event?: TriggerEvent;
      callbackId?: string;
      keywords?: string[];
    } | null) ?? null;

  // Same gap analysis the list runs, from the graph that is already loaded here.
  const probes: NodeProbe[] = graph.nodes.map((n) => ({
    t: n.type,
    m: typeof n.data?.memberId === "string" ? n.data.memberId : null,
    d: typeof n.data?.departmentId === "string" ? n.data.departmentId : null,
    n: typeof n.data?.templateName === "string" ? n.data.templateName : null,
  }));
  const gaps = findFlowGaps(probes);
  const importNote = parseImportNote(automation.description);
  const sentence = triggerSentence(
    automation.triggerType,
    automation.name,
    triggerConfig,
    await getLang()
  );

  // Server action bound to this automation for the header "Test run" button.
  const runTest = testRunAutomation.bind(null, automation.id);

  const t = await getDict();
  const L = t.autos;
  const seedTrigger = {
    event: builderTriggerEvent(automation.triggerType, triggerConfig),
    callbackId: triggerConfig?.callbackId ?? "",
    keywords: triggerConfig?.keywords ?? [],
  };

  return (
    <>
    {/* The Builder is a desktop tool: on phones and small touch iPads (the same
        cutoff as the Automations list) it is hidden and the steps show as a list to read. */}
    <FlowSteps name={automation.name} live={automation.enabled} when={sentence} steps={stepList(t.flow, graph, seedTrigger)} L={L} />
    <div className="flex min-w-0 flex-1 flex-col compact:hidden">
      <header className="flex h-14 shrink-0 items-center gap-3 border-b border-[var(--color-border)] bg-[var(--color-surface)] px-4">
        <Link
          href="/automations"
          aria-label="Back to automations"
          className="grid h-8 w-8 shrink-0 place-items-center rounded-[8px] border border-[var(--color-border)] text-[var(--color-muted)] hover:bg-[var(--color-surface-2)] hover:text-[var(--color-ink)]"
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M15 18l-6-6 6-6" />
          </svg>
        </Link>
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <h1 className="truncate text-[15px] font-semibold text-[var(--color-ink)]">{automation.name}</h1>
            <span
              className={`shrink-0 rounded-full px-[7px] py-px text-[10px] font-semibold uppercase tracking-[0.06em] ${
                automation.enabled
                  ? "bg-[var(--color-success-soft)] text-[var(--color-success)]"
                  : "bg-[var(--color-surface-2)] text-[var(--color-muted)]"
              }`}
            >
              {automation.enabled ? L.badgeLive : L.badgeDraft}
            </span>
            <span className="shrink-0 text-[11.5px] text-[var(--color-faint)]">
              {fmt(L.savedAt, { v: automation.version, t: /^\d+[mhd]$/.test(relTime(automation.updatedAt)) ? fmt(L.ago, { t: relTime(automation.updatedAt) }) : relTime(automation.updatedAt) })}
            </span>
          </div>
          <p className="truncate text-[11.5px] text-[var(--color-muted)]">
            {fmt(L.runsLine, { when: sentence })} · {automation.channel.displayName}
          </p>
        </div>

        <div className="ml-auto flex shrink-0 items-center gap-2">
          {(gaps.length > 0 || importNote.approximations != null) && (
            <FlowChecks
              name={automation.name}
              gaps={gaps}
              importApproximations={importNote.approximations}
              size="md"
            />
          )}
          {/* "Run data", then Test run, then Versions / Publish — the canvas
              fills the two slots with its own buttons. */}
          <div id="flow-run-slot" className="contents" />
          {/* Fire the flow against a demo test contact, then jump to its conversation. */}
          <form action={runTest}>
            <button
              type="submit"
              title={L.testRunHint}
              className="flex h-[34px] items-center gap-1.5 rounded-[8px] border border-[var(--color-border)] px-3 text-[12.5px] font-semibold text-[var(--color-ink)] hover:bg-[var(--color-surface-2)]"
            >
              <svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor"><path d="M6 4l14 8-14 8z" /></svg>
              {L.testRun}
            </button>
          </form>
          <div id="flow-save-slot" className="contents" />
        </div>
      </header>

      <FlowCanvas
        automationId={automation.id}
        automationName={automation.name}
        graph={graph}
        initialEnabled={automation.enabled}
        initialTriggerEvent={seedTrigger.event}
        initialCallbackId={seedTrigger.callbackId}
        initialKeywords={seedTrigger.keywords}
        automations={otherAutomations}
        campaigns={campaigns}
        runStats={stats}
        version={automation.version}
      />
    </div>
    </>
  );
}
