"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition, type ReactNode } from "react";
import { ActionConfirm, ActionDialog } from "@/components/ActionConfirm";
import { IconBolt } from "@/components/icons";
import { RowMenu } from "@/components/RowMenu";
import { fmt } from "@/lib/i18n/dict";
import { useShell } from "@/components/shell/ShellProvider";
import { type FlowGap } from "./copy";
import { FlowChecks } from "./FlowChecks";
import { DesktopNotice, OpenBuilderLink } from "./OpenBuilderLink";
import { PublishControl } from "./PublishControl";
import {
  deleteAutomation,
  duplicateAutomation,
  renameAutomation,
} from "./actions";

/**
 * The interactive cells of one automation's row in the list's DataTable, with
 * every control the server already supported but nothing on screen exposed:
 * publish, unpublish, rename, duplicate, delete, and an explanation of the
 * "Approximations: N" note the importer left behind. The page renders the plain
 * cells (trigger, runs, edited) itself.
 *
 * Everything they receive is plain serialisable data — no callbacks are passed
 * down into rendered arrays, which is what the repo's `react-hooks/refs` rule
 * objects to. The dialogs are driven by one `mode` string and a switch, for the
 * same reason.
 */

export interface AutomationCardData {
  id: string;
  name: string;
  /** the part of `description` the owner wrote, import boilerplate stripped */
  note: string;
  imported: boolean;
  /** the number the Seampify importer froze into the description */
  importApproximations: number | null;
  channelName: string;
  triggerLabel: string;
  /** full sentence: "every time a customer sends a message to this number" */
  triggerSentence: string;
  enabled: boolean;
  version: number;
  nodeCount: number;
  edgeCount: number;
  runCount: number;
  updatedLabel: string;
  /** Last edit, epoch ms — what the Edited column sorts by. */
  updatedAt: number;
  messageSteps: number;
  apiSteps: number;
  gaps: FlowGap[];
  /** Runs started per Malaysian day, oldest first (7 values). */
  daily: number[];
  runs7: number;
  /** The second line under the trigger: action id, tag, keyword… */
  triggerDetail: string | null;
}

function gapTotals(gaps: FlowGap[]) {
  const total = (severity?: FlowGap["severity"]) => gaps.reduce((n, g) => (!severity || g.severity === severity ? n + g.count : n), 0);
  const blockCount = total("blocks");
  return { blockCount, gapCount: total() - blockCount, stopCount: total("stops") };
}

/**
 * A cell's root. The dialogs below render on <body> through a portal, but React
 * still bubbles their clicks up the component tree, to the table row's own
 * click handler; only clicks that land inside this cell's DOM go on to the row.
 */
function Cell({ className, children }: { className?: string; children: ReactNode }) {
  return (
    <div
      className={className}
      onClick={(e) => {
        if (!e.currentTarget.contains(e.target as Node)) e.stopPropagation();
      }}
    >
      {children}
    </div>
  );
}

/** Name column: icon, name (opens the builder), steps and the "needs checking" badges. */
export function AutomationName({ a }: { a: AutomationCardData }) {
  const { t } = useShell();
  const L = t.autos;
  // The "what needs checking" explainer opens from the yellow badge.
  const [showChecks, setShowChecks] = useState(false);
  const [showNotice, setShowNotice] = useState(false);
  const { gapCount, blockCount } = gapTotals(a.gaps);

  return (
    <Cell className="flex min-w-0 items-center gap-3">
      <span
        className={`grid h-9 w-9 shrink-0 place-items-center rounded-[10px] ${
          a.enabled ? "bg-[var(--color-accent-soft)] text-[var(--color-accent)]" : "bg-[var(--color-surface-2)] text-[var(--color-faint)]"
        }`}
      >
        <IconBolt width={17} height={17} />
      </span>
      <div className="min-w-0">
        <OpenBuilderLink id={a.id} onBlocked={() => setShowNotice(true)} className="block truncate text-[13.5px] font-semibold text-[var(--color-ink)] hover:underline">
          {a.name}
        </OpenBuilderLink>
        <DesktopNotice open={showNotice} onClose={() => setShowNotice(false)} />
        <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11.5px] text-[var(--color-faint)]">
          {fmt(L.steps, { n: a.nodeCount })}
          {blockCount > 0 && (
            <button type="button" onClick={() => setShowChecks((v) => !v)} className="rounded-full bg-[var(--color-danger-soft)] px-1.5 text-[10.5px] font-semibold text-[var(--color-danger)] hover:underline">
              {fmt(L.needTemplate, { n: blockCount })}
            </button>
          )}
          {gapCount > 0 && (
            <button type="button" onClick={() => setShowChecks((v) => !v)} className="rounded-full bg-[var(--color-warning-soft)] px-1.5 text-[10.5px] font-semibold text-[var(--color-warning)] hover:underline">
              {fmt(L.needAgent, { n: gapCount })}
            </button>
          )}
          {a.importApproximations != null && (
            <button type="button" onClick={() => setShowChecks((v) => !v)} className="rounded-full bg-[var(--color-warning-soft)] px-1.5 text-[10.5px] font-semibold text-[var(--color-warning)] hover:underline">
              {fmt(L.imported, { n: a.importApproximations })}
            </button>
          )}
        </div>
        {(a.gaps.length > 0 || a.importApproximations != null) && showChecks && (
          <div className="mt-1.5">
            <FlowChecks name={a.name} gaps={a.gaps} importApproximations={a.importApproximations} />
          </div>
        )}
      </div>
    </Cell>
  );
}

/** Status column: the Live/Draft switch (it asks before it changes anything). */
export function AutomationStatus({ a }: { a: AutomationCardData }) {
  const { t } = useShell();
  const L = t.autos;
  const { gapCount, stopCount, blockCount } = gapTotals(a.gaps);
  return (
    <Cell className="inline-flex">
      <PublishControl
        size="toggle"
        liveLabel={L.live}
        draftLabel={L.draft}
        facts={{
          id: a.id,
          name: a.name,
          enabled: a.enabled,
          triggerSentence: a.triggerSentence,
          messageSteps: a.messageSteps,
          apiSteps: a.apiSteps,
          gapCount,
          stopCount,
          blockCount,
        }}
      />
    </Cell>
  );
}

type Mode = "none" | "delete" | "edit";

/** The ⋯ column: open, rename, duplicate, delete, and what came of the last one. */
export function AutomationActions({ a }: { a: AutomationCardData }) {
  const router = useRouter();
  const [mode, setMode] = useState<Mode>("none");
  const [desktopNotice, setDesktopNotice] = useState(false);
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [flash, setFlash] = useState<string | null>(null);
  const [draftName, setDraftName] = useState(a.name);
  const [draftNote, setDraftNote] = useState(a.note);
  const { t } = useShell();
  const L = t.autos;
  const C = t.autoCard;

  const close = () => {
    setMode("none");
    setError(null);
  };

  // One dispatcher for every dialog's confirm button, so the cell renders no
  // per-item callback objects.
  const run = (which: Mode) => {
    setError(null);
    setFlash(null);
    startTransition(async () => {
      switch (which) {
        case "delete": {
          const res = await deleteAutomation(a.id);
          if (!res.ok) return setError(C.deleteFailed);
          break;
        }
        case "edit": {
          const res = await renameAutomation(a.id, draftName, draftNote);
          if (!res.ok) return setError(res.error ?? C.saveFailed);
          setFlash(C.saved);
          break;
        }
        default:
          break;
      }
      setMode("none");
      router.refresh();
    });
  };

  const duplicate = () => {
    setError(null);
    setFlash(null);
    startTransition(async () => {
      const res = await duplicateAutomation(a.id);
      if (!res.ok) return setError(C.copyFailed);
      setFlash(C.copied);
      router.refresh();
    });
  };

  const openEdit = () => {
    setDraftName(a.name);
    setDraftNote(a.note);
    setError(null);
    setMode("edit");
  };

  return (
    <Cell className="relative">
      <RowMenu label={C.actions}>
        {(close) => (
          <>
            <OpenBuilderLink id={a.id} onBlocked={() => { close(); setDesktopNotice(true); }} className="block px-3 py-2 text-[13px] text-[var(--color-ink)] hover:bg-[var(--color-surface-2)]">
              {L.open}
            </OpenBuilderLink>
            {[
              [L.rename, () => { close(); openEdit(); }],
              [L.duplicate, () => { close(); duplicate(); }],
              [L.delete, () => { close(); setMode("delete"); }],
            ].map(([label, fn]) => (
              <button
                key={label as string}
                type="button"
                onClick={fn as () => void}
                className={`block w-full px-3 py-2 text-left text-[13px] hover:bg-[var(--color-surface-2)] ${
                  label === L.delete ? "text-[var(--color-danger)]" : "text-[var(--color-ink)]"
                }`}
              >
                {label as string}
              </button>
            ))}
          </>
        )}
      </RowMenu>

      {/* What the last action did: next to the ⋯ button, over the row, until dismissed. */}
      {(error || flash) && mode === "none" && (
        <div
          role="status"
          className="absolute right-full top-1/2 z-10 mr-2 flex w-max max-w-[260px] -translate-y-1/2 items-start gap-2 rounded-[8px] border border-[var(--color-border)] bg-[var(--color-surface)] px-2.5 py-1.5 text-left text-[11.5px] shadow-[var(--shadow-popover)]"
        >
          <span className={error ? "text-[var(--color-danger)]" : "text-[var(--color-muted)]"}>{error ?? flash}</span>
          <button
            type="button"
            aria-label={C.dismiss}
            onClick={() => {
              setError(null);
              setFlash(null);
            }}
            className="shrink-0 text-[13px] leading-none text-[var(--color-faint)] hover:text-[var(--color-ink)]"
          >
            ×
          </button>
        </div>
      )}

      <DesktopNotice open={desktopNotice} onClose={() => setDesktopNotice(false)} />

      {/* ── Delete ──────────────────────────────────────────────── */}
      <ActionConfirm
        open={mode === "delete"}
        title={fmt(C.deleteTitle, { name: a.name })}
        confirmLabel={C.deleteConfirm}
        busyLabel={C.deleting}
        busy={pending}
        danger
        onCancel={close}
        onConfirm={() => run("delete")}
      >
        <p className="text-[var(--color-ink)]">{C.cannotUndo}</p>
        <p className="mt-2">
          {fmt(C.removed, { steps: a.nodeCount, runs: a.runCount })}
        </p>
        {a.enabled && (
          <p className="mt-2 text-[var(--color-danger)]">
            {fmt(C.liveNow, { when: a.triggerSentence })}
          </p>
        )}
        <p className="mt-2">
          {C.keepIt}
        </p>
        {error && <p className="mt-2 text-[11.5px] text-[var(--color-danger)]">{error}</p>}
      </ActionConfirm>

      {/* ── Rename / note ───────────────────────────────────────── */}
      <ActionDialog
        open={mode === "edit"}
        title={C.editTitle}
        subtitle={C.editSub}
        onClose={close}
      >
        <label className="mb-1 block text-[11px] text-[var(--color-muted)]">{C.name}</label>
        <input
          value={draftName}
          onChange={(e) => setDraftName(e.target.value)}
          className="mb-3 w-full rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-2)] px-2.5 py-1.5 text-[13px] max-sm:min-h-11 max-sm:text-[16px] text-[var(--color-ink)] outline-none focus:border-[var(--color-accent)]"
        />
        <label className="mb-1 block text-[11px] text-[var(--color-muted)]">
          {C.noteLabel}
        </label>
        <textarea
          value={draftNote}
          onChange={(e) => setDraftNote(e.target.value)}
          rows={3}
          className="mb-3 w-full resize-none rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-2)] p-2 text-[13px] max-sm:text-[16px] text-[var(--color-ink)] outline-none focus:border-[var(--color-accent)]"
        />
        {a.imported && (
          <p className="mb-3 rounded-lg bg-[var(--color-surface-2)] px-2.5 py-2 text-[11px] text-[var(--color-faint)]">
            {C.importNote}
          </p>
        )}
        {error && (
          <p className="mb-3 text-[11.5px] text-[var(--color-danger)]">{error}</p>
        )}
        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <button
            type="button"
            onClick={close}
            className="rounded-lg border border-[var(--color-border)] px-3 py-1.5 text-[12.5px] text-[var(--color-ink)] hover:bg-[var(--color-surface-2)] max-sm:min-h-11"
          >
            {C.cancel}
          </button>
          <button
            type="button"
            onClick={() => run("edit")}
            disabled={pending}
            className="rounded-lg bg-[var(--color-accent)] px-3 py-1.5 text-[12.5px] font-medium text-white disabled:opacity-60 max-sm:min-h-11"
          >
            {pending ? C.saving : C.save}
          </button>
        </div>
      </ActionDialog>
    </Cell>
  );
}
