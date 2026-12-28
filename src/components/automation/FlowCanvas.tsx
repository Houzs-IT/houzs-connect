"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  useTransition,
} from "react";
import {
  ReactFlow,
  ReactFlowProvider,
  Background,
  BackgroundVariant,
  Handle,
  Position,
  addEdge,
  useNodeConnections,
  useNodesState,
  useEdgesState,
  useUpdateNodeInternals,
  useReactFlow,
  useNodesData,
  useViewport,
  BaseEdge,
  EdgeLabelRenderer,
  getBezierPath,
  type Node,
  type Edge,
  type Connection,
  type NodeProps,
  type EdgeProps,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { createPortal } from "react-dom";
import {
  type CriteriaRule,
  type FlowGraph,
  type NodeType,
  type TriggerEvent,
} from "@/lib/automation/types";
import { fromFlow, toFlow, type HcData } from "@/lib/automation/flow-canvas";
import { hasEmptyBlank, hasTemplate, stepExits } from "@/lib/automation/template-step";
import {
  CATEGORY_ORDER,
  NODE_CATALOG,
  nodeMeta,
  type NodeCategory,
} from "@/lib/automation/nodeCatalog";
import {
  listAutomationVersions,
  restoreAutomationVersion,
  saveAutomationGraph,
} from "@/app/(app)/automations/actions";
import {
  findFlowGaps,
  summariseSends,
  triggerSentence,
  type NodeProbe,
} from "@/app/(app)/automations/copy";
import { ActionConfirm } from "@/components/ActionConfirm";
import { SearchableSelect } from "@/components/SearchableSelect";
import { useShell } from "@/components/shell/ShellProvider";
import { fmt, type Dict } from "@/lib/i18n/dict";
import type { RunStats } from "@/lib/automation/run-stats";
import { Field, Note, inputCls } from "./inspector-fields";
import { TemplateStepPanel, useStepTemplates, useTemplateStep } from "./TemplateStepPanel";

/** The "Run data" layer: on/off and the last-7-days counts per node. */
const RunCtx = createContext<{ on: boolean; stats: RunStats | null }>({ on: false, stats: null });

/** Nodes where a run parks and waits on the customer or a clock. */
const WAIT_TYPES = new Set(["ask_buttons", "collect_input", "delay"]);

// ────────────────────────────── shared shapes ──────────────────────────────

interface Opt {
  id: string;
  name: string;
}

const TRIGGER_EVENTS: TriggerEvent[] = ["NEW_INCOMING_MESSAGE", "WEBHOOK", "TAG_ADDED", "ACTION_CALLBACK"];
const OPERATORS: CriteriaRule["op"][] = ["eq", "neq", "contains", "set", "unset"];

type Words = Dict["flow"];

function useWords(): Words {
  return useShell().t.flow;
}

/** A step's name and one-line hint in the reader's language. */
function stepWords(L: Words, type: string): { label: string; hint: string } {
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
function exitsOf(L: Words, d: HcData, used: (string | null | undefined)[]): { id: string; label: string; quiet: boolean }[] | null {
  if (d.nodeType === "send_template") return stepExits(d, used)?.map((e) => ({ ...e, quiet: e.kind !== "button" })) ?? null;
  return branchesOf(L, d)?.map((b) => ({ ...b, quiet: b.id === "default" })) ?? null;
}

function summarize(L: Words, d: HcData): string {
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

// ────────────────────────────── node view ──────────────────────────────

function HcNode({ id, data, selected, height }: NodeProps) {
  const d = data as HcData;
  const L = useWords();
  const meta = nodeMeta(d.nodeType);
  const words = stepWords(L, d.nodeType);
  const isTrigger = d.nodeType === "trigger";
  const isEnd = d.nodeType === "end";
  const used = useNodeConnections({ handleType: "source" });
  const exits = exitsOf(L, d, used.map((c) => c.sourceHandle));
  const sum = summarize(L, d);
  // A template's buttons come and go, and so do the points its lines start from. Measured
  // again only when they change, and never before the canvas has measured every step (no
  // height yet): it zooms to the whole flow on the first measurement, even of one step.
  const exitIds = d.nodeType === "send_template" ? (exits ?? []).map((e) => e.id).join("\n") : null;
  const measuredExits = useRef(exitIds);
  const updateNodeInternals = useUpdateNodeInternals();
  useEffect(() => {
    if (!height || measuredExits.current === exitIds) return;
    measuredExits.current = exitIds;
    updateNodeInternals(id);
  }, [id, height, exitIds, updateNodeInternals]);
  const run = useContext(RunCtx);
  const stat = run.on ? run.stats?.perNode[id] : undefined;
  // A step customers are parked on is the one to look at first.
  const stuck = run.on && !!stat?.waiting && WAIT_TYPES.has(d.nodeType);
  const handle = { width: 8, height: 8, border: "2px solid var(--color-surface)" };

  return (
    <div
      className="w-[200px] rounded-[10px] border bg-[var(--color-surface)]"
      style={{
        borderColor: selected ? "var(--color-accent)" : stuck ? "var(--color-brand-bright)" : "var(--color-border)",
        boxShadow: selected
          ? "0 0 0 3px var(--color-accent-ring), 0 4px 14px -6px rgba(17,24,16,0.18)"
          : stuck
            ? "0 0 0 3px color-mix(in srgb, var(--color-brand-bright) 18%, transparent)"
            : "0 1px 2px rgba(17,24,16,0.06)",
      }}
    >
      {!isTrigger && (
        <Handle type="target" position={Position.Top} id="in" style={{ ...handle, background: "var(--color-border-strong)" }} />
      )}
      <div className="flex items-center gap-2 px-2.5 pt-2.5">
        <span
          className="grid h-5 w-5 shrink-0 place-items-center rounded-[5px] text-[11px] leading-none"
          style={{ background: `${meta.color}22`, color: meta.color }}
        >
          {meta.glyph}
        </span>
        <span className="min-w-0 flex-1 truncate text-[10.5px] font-semibold uppercase tracking-[0.1em] text-[var(--color-muted)]">
          {words.label}
        </span>
        {run.on && (
          <span
            title={stat?.waiting ? fmt(L.waitingHere, { n: stat.waiting }) : undefined}
            className={`rounded-full px-1.5 text-[10px] font-semibold tabular-nums ${
              stuck
                ? "bg-[var(--color-warning-soft)] text-[var(--color-warning)]"
                : "bg-[var(--color-accent-soft)] text-[var(--color-accent-ink)]"
            }`}
          >
            {stuck ? stat?.waiting : (stat?.visits ?? 0)}
          </span>
        )}
      </div>

      <div className="px-2.5 pb-2.5 pt-1 text-[13px] font-medium leading-snug text-[var(--color-ink)]">
        {sum || isEnd ? (
          <span className="block truncate">{sum || words.label}</span>
        ) : d.nodeType === "send_template" ? (
          <span className="text-[12px] text-[var(--color-danger)]">{L.tpl.none}</span>
        ) : (
          <span className="text-[12px] font-normal text-[var(--color-faint)]">{L.notConfigured}</span>
        )}
      </div>

      {/* Outputs along the bottom edge: one per branch (the line carries the
          branch name), else a single out. */}
      {isEnd ? null : exits ? (
        exits.map((b, i) => (
          <Handle
            key={b.id}
            type="source"
            position={Position.Bottom}
            id={b.id}
            title={b.label}
            style={{
              ...handle,
              left: `${((i + 1) / (exits.length + 1)) * 100}%`,
              background: b.quiet && exitIds != null ? "var(--color-border-strong)" : "var(--color-accent)",
            }}
          />
        ))
      ) : (
        <Handle type="source" position={Position.Bottom} id="out" style={{ ...handle, background: "var(--color-accent)" }} />
      )}
    </div>
  );
}

// ────────────────────────────── deletable edge ──────────────────────────────

type EdgeCtx = { onDelete: (id: string) => void };
const edgeCtxRef: { current: EdgeCtx } = { current: { onDelete: () => {} } };

function ButtonEdge({
  id,
  source,
  sourceHandleId,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  markerEnd,
  selected,
}: EdgeProps) {
  const [path, labelX, labelY] = getBezierPath({
    sourceX,
    sourceY,
    targetX,
    targetY,
    sourcePosition,
    targetPosition,
  });
  const L = useWords();
  // A branch's name rides on its line, the way the flow reads top-down.
  const src = useNodesData(source);
  const branch = src ? exitsOf(L, src.data as HcData, [sourceHandleId])?.find((b) => b.id === sourceHandleId) : undefined;
  const label = branch?.label;
  const fallback = branch?.quiet ?? sourceHandleId === "default";
  return (
    <>
      <BaseEdge
        id={id}
        path={path}
        markerEnd={markerEnd}
        style={{
          stroke: fallback ? "var(--color-border-strong)" : "var(--color-accent)",
          strokeWidth: selected ? 3 : 2.2,
          strokeDasharray: fallback ? "5 5" : undefined,
        }}
      />
      <EdgeLabelRenderer>
        <div
          className="nodrag nopan flex items-center gap-1"
          style={{
            position: "absolute",
            transform: `translate(-50%, -50%) translate(${labelX}px,${labelY}px)`,
            pointerEvents: "all",
          }}
        >
          {label && (
            <span
              className={`whitespace-nowrap rounded-full border px-2 py-px text-[10.5px] font-semibold ${
                fallback
                  ? "border-[var(--color-border)] bg-[var(--color-surface)] text-[var(--color-muted)]"
                  : "border-[color-mix(in_srgb,var(--color-success)_30%,transparent)] bg-[var(--color-success-soft)] text-[var(--color-success)]"
              }`}
            >
              {label}
            </span>
          )}
          {selected && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                edgeCtxRef.current.onDelete(id);
              }}
              className="grid h-4 w-4 place-items-center rounded-full border border-[var(--color-border-strong)] bg-[var(--color-surface)] text-[10px] leading-none text-[var(--color-faint)] shadow-sm hover:border-[var(--color-danger)] hover:text-[var(--color-danger)]"
              aria-label={L.deleteConnection}
            >
              ×
            </button>
          )}
        </div>
      </EdgeLabelRenderer>
    </>
  );
}

// ────────────────────────────── palette ──────────────────────────────

function NodePalette({
  onAdd,
  hasTrigger,
  disabled,
}: {
  onAdd: (t: NodeType) => void;
  hasTrigger: boolean;
  disabled: boolean;
}) {
  const L = useWords();
  const [q, setQ] = useState("");
  const query = q.trim().toLowerCase();

  const grouped = useMemo(() => {
    const out: Partial<Record<NodeCategory, typeof NODE_CATALOG>> = {};
    for (const entry of NODE_CATALOG) {
      if (entry.type === "trigger" && hasTrigger) continue; // one trigger per flow
      const shown = stepWords(L, entry.type);
      const hay = [shown.label, shown.hint, entry.label, entry.hint, ...entry.keywords].join(" ").toLowerCase();
      if (query && !hay.includes(query)) continue;
      (out[entry.category] ??= []).push(entry);
    }
    return out;
  }, [L, query, hasTrigger]);

  const anyResult = CATEGORY_ORDER.some((c) => (grouped[c]?.length ?? 0) > 0);

  return (
    <div className="flex w-[240px] shrink-0 flex-col border-r border-[var(--color-border)] bg-[var(--color-surface)]">
      <div className="p-3 pb-2">
        <label className="flex h-[34px] items-center gap-2 rounded-[8px] border border-[var(--color-border)] bg-[var(--color-surface-2)] px-2.5 focus-within:border-[var(--color-accent)]">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="var(--color-faint)" strokeWidth="1.8" strokeLinecap="round">
            <circle cx="11" cy="11" r="7" />
            <path d="m21 21-4.3-4.3" />
          </svg>
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder={L.searchSteps}
            className="w-full bg-transparent text-[12.5px] outline-none placeholder:text-[var(--color-faint)]"
          />
        </label>
      </div>
      <div className="scroll-thin flex-1 overflow-y-auto px-2 pb-3">
        {CATEGORY_ORDER.map((cat) => {
          const items = grouped[cat];
          if (!items || items.length === 0) return null;
          return (
            <div key={cat} className="mb-3">
              <div className="px-2 pb-1.5 pt-1 text-[10px] font-semibold uppercase tracking-[0.16em] text-[var(--color-faint)]">
                {L.categories[cat] ?? cat}
              </div>
              <div className="flex flex-col gap-0.5">
                {items.map((n) => (
                  <button
                    key={n.type}
                    type="button"
                    disabled={disabled}
                    title={disabled ? L.previewLocked : stepWords(L, n.type).hint}
                    onClick={() => onAdd(n.type)}
                    className="flex items-center gap-2.5 rounded-[8px] px-2 py-1.5 text-left hover:bg-[var(--color-surface-2)] disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <span
                      className="grid h-[26px] w-[26px] shrink-0 place-items-center rounded-[7px] text-[12px] leading-none"
                      style={{ background: `${n.color}22`, color: n.color }}
                    >
                      {n.glyph}
                    </span>
                    <span className="min-w-0">
                      <span className="block truncate text-[13px] font-medium text-[var(--color-ink)]">
                        {stepWords(L, n.type).label}
                      </span>
                      <span className="block truncate text-[11px] text-[var(--color-faint)]">
                        {stepWords(L, n.type).hint}
                      </span>
                    </span>
                  </button>
                ))}
              </div>
            </div>
          );
        })}
        {!anyResult && (
          <p className="px-1 py-4 text-center text-[11.5px] text-[var(--color-faint)]">
            {fmt(L.noMatch, { q })}
          </p>
        )}
      </div>
    </div>
  );
}

// ────────────────────────────── history dialog ──────────────────────────────

interface VersionRow {
  id: string;
  version: number;
  label: string;
  status: string | null;
  createdAt: string;
  nodeCount: number;
  graph: FlowGraph;
}

function HistoryDialog({
  automationId,
  onClose,
  onPreview,
  onRestore,
}: {
  automationId: string;
  onClose: () => void;
  onPreview: (graph: FlowGraph, version: number) => void;
  onRestore: (versionId: string) => void;
}) {
  const L = useWords();
  const [rows, setRows] = useState<VersionRow[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    listAutomationVersions(automationId).then((r) => {
      if (active) setRows(r as VersionRow[]);
    });
    return () => {
      active = false;
    };
  }, [automationId]);

  return (
    <div
      className="absolute inset-0 z-20 grid place-items-center bg-[color-mix(in_srgb,var(--color-ink)_38%,transparent)] p-6"
      onClick={onClose}
    >
      <div
        className="flex max-h-full w-[440px] flex-col overflow-hidden rounded-xl border border-[var(--color-border)] bg-[var(--color-surface)] shadow-card"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-[var(--color-border)] px-4 py-3">
          <div>
            <h2 className="text-[13.5px] font-semibold text-[var(--color-ink)]">
              {L.history}
            </h2>
            <p className="text-[11px] text-[var(--color-faint)]">
              {L.historySub}
            </p>
          </div>
          <button
            onClick={onClose}
            className="grid h-7 w-7 place-items-center rounded-md text-[var(--color-faint)] hover:bg-[var(--color-surface-2)]"
            aria-label={L.close}
          >
            ×
          </button>
        </div>
        <div className="scroll-thin flex-1 overflow-y-auto p-2">
          {rows == null ? (
            <p className="px-2 py-6 text-center text-[12px] text-[var(--color-faint)]">
              {L.loading}
            </p>
          ) : rows.length === 0 ? (
            <p className="px-2 py-6 text-center text-[12px] text-[var(--color-faint)]">
              {L.noVersions}
            </p>
          ) : (
            <ul className="flex flex-col gap-1">
              {rows.map((r) => (
                <li
                  key={r.id}
                  className="rounded-lg border border-[var(--color-border)] p-2.5"
                >
                  <div className="flex items-center justify-between">
                    <span className="text-[12.5px] font-medium text-[var(--color-ink)]">
                      v{r.version} · {r.label}
                    </span>
                    <span
                      className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                        r.status === "PUBLISHED"
                          ? "bg-[color-mix(in_srgb,var(--color-success)_12%,transparent)] text-[var(--color-success)]"
                          : "bg-[var(--color-surface-2)] text-[var(--color-faint)]"
                      }`}
                    >
                      {r.status === "PUBLISHED" ? L.live : L.draft}
                    </span>
                  </div>
                  <div className="mt-0.5 font-mono text-[10.5px] text-[var(--color-faint)]">
                    {new Date(r.createdAt).toLocaleString()} · {fmt(L.stepCount, { n: r.nodeCount })}
                  </div>
                  <div className="mt-2 flex gap-1.5">
                    <button
                      type="button"
                      onClick={() => onPreview(r.graph, r.version)}
                      className="rounded-md border border-[var(--color-border)] px-2.5 py-1 text-[11.5px] text-[var(--color-ink)] hover:bg-[var(--color-surface-2)]"
                    >
                      {L.preview}
                    </button>
                    <button
                      type="button"
                      disabled={busy === r.id}
                      title={busy === r.id ? L.restoring : undefined}
                      onClick={() => {
                        setBusy(r.id);
                        onRestore(r.id);
                      }}
                      className="rounded-md bg-[var(--color-accent)] px-2.5 py-1 text-[11.5px] font-medium text-white disabled:cursor-not-allowed disabled:opacity-60"
                    >
                      {busy === r.id ? L.restoring : L.restore}
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}

// ────────────────────────────── zoom bar ──────────────────────────────

/** The header slots never change once the page is on screen. */
const noSubscribe = () => () => {};

function ZoomBar() {
  const { zoomIn, zoomOut, fitView } = useReactFlow();
  const { zoom } = useViewport();
  const L = useWords();
  const btn = "grid h-8 w-8 place-items-center text-[15px] text-[var(--color-muted)] hover:text-[var(--color-ink)]";
  return (
    <div className="absolute bottom-4 left-4 z-10 flex items-center rounded-[10px] border border-[var(--color-border)] bg-[var(--color-surface)] px-1 shadow-[0_1px_2px_rgba(17,24,16,0.06)]">
      <button type="button" aria-label={L.zoomOut} onClick={() => zoomOut()} className={btn}>
        –
      </button>
      <span className="w-12 text-center text-[12px] font-semibold tabular-nums text-[var(--color-ink)]">{Math.round(zoom * 100)}%</span>
      <button type="button" aria-label={L.zoomIn} onClick={() => zoomIn()} className={btn}>
        +
      </button>
      <span className="mx-1 h-4 w-px bg-[var(--color-border)]" />
      <button type="button" onClick={() => fitView({ padding: 0.15 })} className="px-2 text-[12px] font-semibold text-[var(--color-ink)]">
        {L.fit}
      </button>
    </div>
  );
}

// ────────────────────────────── canvas ──────────────────────────────

interface CanvasProps {
  automationId: string;
  /** Shown in the publish confirmation, so it names the flow being switched on. */
  automationName?: string;
  graph: FlowGraph;
  initialEnabled: boolean;
  initialTriggerEvent?: TriggerEvent;
  initialCallbackId?: string;
  initialKeywords?: string[];
  automations: Opt[];
  campaigns: Opt[];
  /** Last-7-days run counts for the "Run data" layer (lib/automation/run-stats.ts). */
  runStats?: RunStats;
  /** Saved version; the next publish is this + 1. */
  version?: number;
}

function FlowCanvasInner(props: CanvasProps) {
  const { automationId, graph, automations, campaigns } = props;
  const nodeTypes = useMemo(() => ({ hc: HcNode }), []);
  const [runOn, setRunOn] = useState(!!props.runStats);
  const edgeTypes = useMemo(() => ({ button: ButtonEdge }), []);
  const updateNodeInternals = useUpdateNodeInternals();
  const { screenToFlowPosition, fitView } = useReactFlow();

  const seed = useMemo(
    () => ({
      event: props.initialTriggerEvent,
      callbackId: props.initialCallbackId,
      keywords: props.initialKeywords,
    }),
    [props.initialTriggerEvent, props.initialCallbackId, props.initialKeywords]
  );
  const initial = useMemo(() => toFlow(graph, seed), [graph, seed]);

  const [nodes, setNodes, onNodesChange] = useNodesState(initial.nodes);
  const [edges, setEdges, onEdgesChange] = useEdgesState(initial.edges);
  const [selected, setSelected] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const L = useWords();
  const [saved, setSaved] = useState<"live" | "draft" | null>(null);
  /** Why the last save, publish or restore did not happen. */
  const [refused, setRefused] = useState<string | null>(null);
  const [live, setLive] = useState(props.initialEnabled);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [preview, setPreview] = useState<number | null>(null);
  const [confirm, setConfirm] = useState<"publish" | null>(null);
  const preSnapshot = useRef<{ nodes: Node[]; edges: Edge[] } | null>(null);

  const readOnly = preview != null;

  // The buttons live in the page header (see automations/[id]/page.tsx).
  const slots = {
    run: useSyncExternalStore(noSubscribe, () => document.getElementById("flow-run-slot"), () => null),
    save: useSyncExternalStore(noSubscribe, () => document.getElementById("flow-save-slot"), () => null),
  };

  // What this flow will do to real people, counted off the canvas as it stands
  // right now — the publish confirmation is only useful if it describes the
  // graph being published, not the one that was loaded.
  const probes: NodeProbe[] = useMemo(
    () =>
      nodes.map((n) => {
        const hc = n.data as HcData;
        return {
          t: hc.nodeType,
          m: typeof hc.memberId === "string" ? hc.memberId : null,
          d: typeof hc.departmentId === "string" ? hc.departmentId : null,
          n: hc.templateName ?? null,
        };
      }),
    [nodes]
  );
  const sends = useMemo(() => summariseSends(probes), [probes]);
  const gaps = useMemo(() => findFlowGaps(probes), [probes]);
  const gapCount = gaps.reduce((n, g) => n + g.count, 0);
  const stopCount = gaps
    .filter((g) => g.severity === "stops")
    .reduce((n, g) => n + g.count, 0);
  // A flow with one of these is not published: the server refuses it too (automations/actions.ts).
  const noTemplate = nodes
    .filter((n) => (n.data as HcData).nodeType === "send_template" && !hasTemplate(n.data as HcData))
    .map((n) => n.id);
  // Published all the same: the customer sees a dash there.
  const withBlank = nodes
    .filter((n) => (n.data as HcData).nodeType === "send_template" && hasEmptyBlank(n.data as HcData))
    .map((n) => n.id);

  const { lang } = useShell();
  const triggerData = nodes.find(
    (n) => (n.data as HcData).nodeType === "trigger"
  )?.data as HcData | undefined;
  const sentence = triggerSentence(
    triggerData?.event ?? "NEW_INCOMING_MESSAGE",
    props.automationName ?? "this automation",
    {
      event: triggerData?.event,
      callbackId: triggerData?.callbackId,
      keywords: triggerData?.keywords,
    },
    lang
  );

  const deleteEdge = useCallback(
    (id: string) => {
      setEdges((eds) => eds.filter((e) => e.id !== id));
      setSaved(null);
    },
    [setEdges]
  );
  useEffect(() => {
    edgeCtxRef.current.onDelete = deleteEdge;
  }, [deleteEdge]);

  const onConnect = useCallback(
    (c: Connection) => {
      setEdges((eds) => addEdge({ ...c, type: "button" }, eds));
      setSaved(null);
    },
    [setEdges]
  );

  // Re-measure handles after mount / preview swap so edges resolve their
  // endpoints (handle bounds can fail to register on first mount).
  useEffect(() => {
    const ids = nodes.map((n) => n.id);
    const run = () => ids.forEach((id) => updateNodeInternals(id));
    const t1 = setTimeout(run, 80);
    const t2 = setTimeout(run, 350);
    return () => {
      clearTimeout(t1);
      clearTimeout(t2);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [preview]);

  const selectedNode = nodes.find((n) => n.id === selected) ?? null;
  const d = (selectedNode?.data as HcData) ?? null;
  const templates = useStepTemplates(d?.nodeType === "send_template");
  const templateStep = useTemplateStep({
    step: selected,
    nodes,
    edges,
    setNodes,
    setEdges,
    touched: () => {
      setSaved(null);
      setRefused(null);
    },
  });

  /** Open a step's panel and bring it into view. */
  const showStep = useCallback(
    (id: string) => {
      setSelected(id);
      setNodes((nds) => nds.map((n) => (n.selected === (n.id === id) ? n : { ...n, selected: n.id === id })));
      fitView({ nodes: [{ id }], maxZoom: 1, duration: 300 });
    },
    [setNodes, fitView]
  );

  const patchSelected = useCallback(
    (patch: Partial<HcData>) => {
      if (!selected) return;
      setNodes((nds) =>
        nds.map((n) => (n.id === selected ? { ...n, data: { ...n.data, ...patch } } : n))
      );
      setSaved(null);
      // Handle count may have changed (rules / buttons) — re-measure.
      requestAnimationFrame(() => updateNodeInternals(selected));
    },
    [selected, setNodes, updateNodeInternals]
  );

  const hasTrigger = nodes.some((n) => (n.data as HcData).nodeType === "trigger");

  const addNode = useCallback(
    (t: NodeType) => {
      if (readOnly) return;
      const id = `n_${t}_${Math.random().toString(36).slice(2, 8)}`;
      const seedData: HcData = { nodeType: t };
      if (t === "trigger") seedData.event = "NEW_INCOMING_MESSAGE";
      if (t === "criteria_router")
        seedData.rules = [
          { branch: `r_${Math.random().toString(36).slice(2, 7)}`, field: "", op: "eq", value: "" },
        ];
      if (t === "ask_buttons") seedData.buttons = [];
      const pos = screenToFlowPosition({ x: 360, y: 220 });
      setNodes((nds) => [
        ...nds,
        { id, type: "hc", position: pos, data: seedData as Record<string, unknown> },
      ]);
      setSelected(id);
      setSaved(null);
    },
    [readOnly, screenToFlowPosition, setNodes]
  );

  const deleteSelected = useCallback(() => {
    if (!selected || readOnly) return;
    setNodes((nds) => nds.filter((n) => n.id !== selected));
    setEdges((eds) => eds.filter((e) => e.source !== selected && e.target !== selected));
    setSelected(null);
    setSaved(null);
  }, [selected, readOnly, setNodes, setEdges]);

  const duplicateSelected = useCallback(() => {
    const src = nodes.find((n) => n.id === selected);
    if (!src || readOnly) return;
    const t = (src.data as HcData).nodeType;
    const id = `n_${t}_${Math.random().toString(36).slice(2, 8)}`;
    setNodes((nds) => [
      ...nds,
      {
        id,
        type: "hc",
        position: { x: src.position.x + 24, y: src.position.y + 24 },
        data: structuredClone(src.data),
      },
    ]);
    setSelected(id);
    setSaved(null);
  }, [nodes, selected, readOnly, setNodes]);

  const doSave = useCallback(
    (publish: boolean) => {
      const g = fromFlow(nodes, edges);
      const trig = nodes.find((n) => (n.data as HcData).nodeType === "trigger")?.data as
        | HcData
        | undefined;
      setRefused(null);
      startTransition(async () => {
        const res = await saveAutomationGraph(automationId, g, {
          publish,
          trigger: trig?.event
            ? {
                event: trig.event,
                callbackId: trig.callbackId ?? "",
                keywords: trig.keywords ?? [],
              }
            : undefined,
        }).catch(() => null);
        // What is on screen is not saved: say so, and keep it there.
        if (!res?.ok) {
          const refusal = res && "steps" in res ? res : null;
          setSaved(null);
          setRefused(refusal?.error ?? L.notSaved);
          if (refusal?.steps[0]) showStep(refusal.steps[0]);
          return;
        }
        setLive(publish);
        setSaved(publish ? "live" : "draft");
      });
    },
    [nodes, edges, automationId, L, showStep]
  );

  // Draft → Live is the moment real customers start receiving these messages, so it
  // asks first. Re-saving an already-live flow does not change that.
  const publish = () => {
    if (noTemplate.length) {
      setSaved(null);
      setRefused(fmt(L.noTemplate, { n: noTemplate.length }));
      showStep(noTemplate[0]);
    } else if (live) doSave(true);
    else setConfirm("publish");
  };

  const enterPreview = useCallback(
    (g: FlowGraph, version: number) => {
      if (preSnapshot.current == null) {
        preSnapshot.current = { nodes, edges };
      }
      const flow = toFlow(g, seed);
      setNodes(flow.nodes);
      setEdges(flow.edges);
      setSelected(null);
      setPreview(version);
      setHistoryOpen(false);
    },
    [nodes, edges, seed, setNodes, setEdges]
  );

  const exitPreview = useCallback(() => {
    if (preSnapshot.current) {
      setNodes(preSnapshot.current.nodes);
      setEdges(preSnapshot.current.edges);
      preSnapshot.current = null;
    }
    setPreview(null);
  }, [setNodes, setEdges]);

  const doRestore = useCallback(
    (versionId: string) => {
      startTransition(async () => {
        const res = await restoreAutomationVersion(automationId, versionId).catch(() => null);
        setHistoryOpen(false);
        setSaved(null);
        if (!res?.ok) {
          setRefused(res && "steps" in res ? res.error : L.notRestored);
          return;
        }
        preSnapshot.current = null;
        setPreview(null);
        // Reload so the restored graph becomes the fresh server truth.
        window.location.reload();
      });
    },
    [automationId, L]
  );

  return (
    <div className="relative flex h-full min-h-0 flex-1">
      {!readOnly && (
        <NodePalette onAdd={addNode} hasTrigger={hasTrigger} disabled={readOnly} />
      )}

      <div className="flex min-w-0 flex-1 flex-col">
        {slots.run &&
          props.runStats &&
          createPortal(
            <button
              type="button"
              aria-pressed={runOn}
              onClick={() => setRunOn((v) => !v)}
              className={`flex h-[34px] items-center gap-1.5 rounded-[8px] border px-3 text-[12.5px] font-semibold ${
                runOn
                  ? "border-[var(--color-accent)] bg-[var(--color-accent-soft)] text-[var(--color-accent-ink)]"
                  : "border-[var(--color-border)] text-[var(--color-ink)] hover:bg-[var(--color-surface-2)]"
              }`}
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
                <path d="M4 20V10M10 20V4M16 20v-7M22 20H2" />
              </svg>
              {L.runData}
            </button>,
            slots.run
          )}
        {slots.save &&
          createPortal(
            <>
              <button
                onClick={() => setHistoryOpen(true)}
                className="h-[34px] rounded-[8px] border border-[var(--color-border)] px-3 text-[12.5px] font-semibold text-[var(--color-ink)] hover:bg-[var(--color-surface-2)]"
              >
                {L.versions}
              </button>
              {/* A draft can be saved as it is; a live flow is only ever saved
                  live (saving it as a draft would switch it off — the list's
                  switch does that, on purpose). */}
              {!live && (
                <button
                  type="button"
                  onClick={() => doSave(false)}
                  disabled={pending || readOnly}
                  title={readOnly ? L.previewSave : undefined}
                  className="h-[34px] rounded-[8px] border border-[var(--color-border)] px-3 text-[12.5px] font-semibold text-[var(--color-ink)] hover:bg-[var(--color-surface-2)] disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {pending && saved == null ? L.saving : L.saveDraft}
                </button>
              )}
              <button
                type="button"
                onClick={publish}
                disabled={pending || readOnly}
                title={
                  readOnly
                    ? L.previewPublish
                    : pending
                      ? L.saving
                      : undefined
                }
                className="h-[34px] rounded-[8px] bg-[var(--color-accent)] px-3.5 text-[12.5px] font-semibold text-white shadow-[var(--shadow-primary)] hover:bg-[var(--color-accent-hi)] disabled:cursor-not-allowed disabled:opacity-60"
              >
                {pending ? L.saving : fmt(L.publish, { n: (props.version ?? 0) + 1 })}
              </button>
            </>,
            slots.save
          )}

        {preview != null && (
          <div className="flex items-center gap-3 border-b border-[var(--color-border)] bg-[var(--color-brand-soft)] px-3 py-1.5 text-[11.5px] text-[var(--color-brand-ink)]">
            <span>{fmt(L.previewing, { n: preview })}</span>
            <button
              onClick={exitPreview}
              className="rounded-md border border-[var(--color-brand)] px-2 py-0.5 text-[var(--color-brand-ink)]"
            >
              {L.exitPreview}
            </button>
          </div>
        )}


        {/* Draft → Live sends real WhatsApp messages to real customers, so the
            transition names the trigger and counts what the flow will do. */}
        <ActionConfirm
          open={confirm === "publish"}
          title={L.publishTitle}
          confirmLabel={L.publishYes}
          busyLabel={L.publishing}
          busy={pending}
          onCancel={() => setConfirm(null)}
          onConfirm={() => {
            setConfirm(null);
            doSave(true);
          }}
        >
          <p className="text-[var(--color-ink)]">
            {L.publishIntro} <strong className="font-semibold">{sentence}</strong>.
          </p>
          <ul className="mt-3 flex list-disc flex-col gap-1 pl-4">
            <li>{fmt(sends.messageSteps === 1 ? L.stepSendsOne : L.stepSendsMany, { n: sends.messageSteps })}</li>
            {sends.apiSteps > 0 && <li>{fmt(sends.apiSteps === 1 ? L.stepCallsOne : L.stepCallsMany, { n: sends.apiSteps })}</li>}
            <li>{L.noApprove}</li>
          </ul>
          {gapCount > 0 && (
            <p className="mt-3 rounded-lg bg-[var(--color-surface-2)] px-2.5 py-2 text-[11.5px] text-[var(--color-faint)]">
              {stopCount > 0 ? fmt(L.gapsStop, { n: gapCount, stop: stopCount }) : fmt(L.gaps, { n: gapCount })} {L.clickStep}
            </p>
          )}
        </ActionConfirm>


        <RunCtx.Provider value={{ on: runOn, stats: props.runStats ?? null }}>
        <div className="relative min-h-0 flex-1 bg-[var(--color-canvas)]">
          {saved && (
            <div className="absolute left-1/2 top-4 z-10 -translate-x-1/2 rounded-full bg-[var(--color-ink)] px-3 py-1 text-[11.5px] font-medium text-white shadow-[var(--shadow-popover)]">
              {saved === "live" ? L.savedLive : L.savedDraft}
            </div>
          )}
          {refused && (
            <div
              role="alert"
              className="absolute left-1/2 top-4 z-20 flex w-max max-w-[min(440px,calc(100%-2rem))] -translate-x-1/2 items-start gap-3 rounded-[10px] bg-[var(--color-danger)] px-3.5 py-2 text-[12.5px] font-medium leading-snug text-white shadow-[var(--shadow-popover)]"
            >
              {refused}
              <button type="button" aria-label={L.close} onClick={() => setRefused(null)} className="shrink-0 text-[15px] leading-none opacity-80 hover:opacity-100">
                ×
              </button>
            </div>
          )}
          {runOn && props.runStats && (
            <div className="absolute right-4 top-4 z-10 w-[240px] rounded-[12px] border border-[var(--color-border-subtle)] bg-[var(--color-surface)] px-4 py-3 shadow-[var(--shadow-popover)]">
              <div className="flex items-center justify-between">
                <span className="text-[10.5px] font-semibold uppercase tracking-[0.14em] text-[var(--color-muted)]">{L.last7}</span>
                <a href="/logs" className="text-[11.5px] font-semibold text-[var(--color-accent)] hover:underline">
                  {L.runLogs}
                </a>
              </div>
              <div className="mt-2 grid grid-cols-3 gap-2">
                {[
                  [props.runStats.started, L.started, "text-[var(--color-ink)]"],
                  [props.runStats.finished, L.finished, "text-[var(--color-success)]"],
                  [props.runStats.waiting, L.waiting, "text-[var(--color-brand)]"],
                ].map(([v, l, c]) => (
                  <div key={l as string}>
                    <div className={`text-[22px] font-medium tabular-nums ${c}`}>{v as number}</div>
                    <div className="text-[11px] text-[var(--color-faint)]">{l as string}</div>
                  </div>
                ))}
              </div>
              {props.runStats.waiting > 0 && (
                <p className="mt-2 border-t border-[var(--color-border-subtle)] pt-2 text-[11.5px] leading-snug text-[var(--color-muted)]">
                  {fmt(props.runStats.waiting === 1 ? L.waitingOne : L.waitingMany, { n: props.runStats.waiting })}
                </p>
              )}
            </div>
          )}
          <ReactFlow
            nodes={nodes}
            edges={edges}
            onNodesChange={onNodesChange}
            onEdgesChange={onEdgesChange}
            onConnect={onConnect}
            onNodeClick={(_, n) => setSelected(n.id)}
            onPaneClick={() => setSelected(null)}
            nodeTypes={nodeTypes}
            edgeTypes={edgeTypes}
            nodesDraggable={!readOnly}
            nodesConnectable={!readOnly}
            elementsSelectable={!readOnly}
            fitView
            proOptions={{ hideAttribution: true }}
          >
            <Background variant={BackgroundVariant.Dots} color="#c3c9d3" gap={18} size={1.2} />
          </ReactFlow>
          <ZoomBar />
          {noTemplate.length || withBlank.length ? (
            <button
              type="button"
              onClick={() => showStep(noTemplate[0] ?? withBlank[0])}
              className={`absolute bottom-4 right-4 z-10 flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-[11.5px] font-semibold hover:brightness-95 ${
                noTemplate.length
                  ? "border-[var(--color-danger)] bg-[var(--color-danger-soft)] text-[var(--color-danger)]"
                  : "border-[var(--color-warning)] bg-[var(--color-warning-soft)] text-[var(--color-warning)]"
              }`}
            >
              <span className="h-1.5 w-1.5 rounded-full bg-current" />
              {noTemplate.length ? fmt(L.templatesMissing, { n: noTemplate.length }) : fmt(L.blanksMissing, { n: withBlank.length })}
            </button>
          ) : (
            <span className="absolute bottom-4 right-4 z-10 flex items-center gap-1.5 rounded-full border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-1.5 text-[11.5px] text-[var(--color-muted)] shadow-[0_1px_2px_rgba(17,24,16,0.06)]">
              <span className={`h-1.5 w-1.5 rounded-full ${gapCount ? "bg-[var(--color-warning)]" : "bg-[var(--color-success)]"}`} />
              {gapCount ? fmt(L.needChecking, { n: gapCount }) : L.allSet}
            </span>
          )}

          {historyOpen && (
            <HistoryDialog
              automationId={automationId}
              onClose={() => setHistoryOpen(false)}
              onPreview={enterPreview}
              onRestore={doRestore}
            />
          )}
        </div>
        </RunCtx.Provider>
      </div>

      {/* inspector */}
      {selectedNode && d && !readOnly && (
        <div className="flex w-[300px] shrink-0 flex-col border-l border-[var(--color-border)] bg-[var(--color-surface)]">
          <div className="scroll-thin min-h-0 flex-1 overflow-y-auto p-4">
          <div className="mb-4 flex items-center gap-2.5">
            <span
              className="grid h-8 w-8 place-items-center rounded-[8px] text-[13px]"
              style={{ background: `${nodeMeta(d.nodeType).color}22`, color: nodeMeta(d.nodeType).color }}
            >
              {nodeMeta(d.nodeType).glyph}
            </span>
            <span className="min-w-0">
              <span className="block text-[10.5px] font-semibold uppercase tracking-[0.12em] text-[var(--color-faint)]">
                {stepWords(L, d.nodeType).label}
              </span>
              <span className="block truncate text-[14px] font-semibold text-[var(--color-ink)]">
                {summarize(L, d) || stepWords(L, d.nodeType).label}
              </span>
            </span>
          </div>

          {d.nodeType === "send_template" ? (
            <TemplateStepPanel
              key={selectedNode.id}
              d={d}
              patch={patchSelected}
              templates={templates}
              step={templateStep}
              lines={edges
                .filter((e) => e.source === selectedNode.id)
                .map((e) => {
                  const to = nodes.find((n) => n.id === e.target)?.data as HcData | undefined;
                  return { handle: e.sourceHandle || "out", to: to ? stepWords(L, to.nodeType).label : "?" };
                })}
              onRemoveLines={(handle) => {
                setEdges((eds) => eds.filter((e) => e.source !== selectedNode.id || (e.sourceHandle || "out") !== handle));
                setSaved(null);
              }}
            />
          ) : (
            <Inspector
              d={d}
              patch={patchSelected}
              automations={automations}
              campaigns={campaigns}
            />
          )}

          </div>
          {d.nodeType !== "trigger" && (
            <div className="flex gap-2 border-t border-[var(--color-border-subtle)] p-4">
              <button
                onClick={duplicateSelected}
                className="h-9 flex-1 rounded-[8px] border border-[var(--color-border)] text-[13px] font-semibold text-[var(--color-ink)] hover:bg-[var(--color-surface-2)]"
              >
                {L.duplicate}
              </button>
              <button
                onClick={deleteSelected}
                className="h-9 flex-1 rounded-[8px] bg-[var(--color-danger-soft)] text-[13px] font-semibold text-[var(--color-danger)] hover:brightness-95"
              >
                {L.delete}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ────────────────────────────── inspector fields ──────────────────────────────

function Inspector({
  d,
  patch,
  automations,
  campaigns,
}: {
  d: HcData;
  patch: (p: Partial<HcData>) => void;
  automations: Opt[];
  campaigns: Opt[];
}) {
  const L = useWords();
  const t = d.nodeType;

  if (t === "trigger") {
    return (
      <>
        <Field label={L.event}>
          <SearchableSelect
            value={d.event ?? "NEW_INCOMING_MESSAGE"}
            onChange={(v) => patch({ event: v as TriggerEvent })}
            className={inputCls}
            aria-label={L.event}
            options={TRIGGER_EVENTS.map((e) => ({ value: e, label: L.events[e] ?? e }))}
          />
        </Field>
        {d.event === "ACTION_CALLBACK" && (
          <Field label={L.actionName}>
            <input
              value={d.callbackId ?? ""}
              onChange={(e) => patch({ callbackId: e.target.value })}
              placeholder={L.actionPlaceholder}
              className={inputCls}
            />
          </Field>
        )}
        {d.event === "ACTION_CALLBACK" && (
          <Note>{L.actionNote}</Note>
        )}
        <Note>{L.triggerNote}</Note>
      </>
    );
  }

  if (t === "send_text" || t === "ai_agent_reply") {
    return (
      <Field label={t === "ai_agent_reply" ? L.aiPrompt : L.message}>
        <VarTextarea value={d.message ?? ""} onChange={(v) => patch({ message: v })} />
      </Field>
    );
  }

  if (t === "collect_input") {
    return (
      <>
        <Field label={L.promptMessage}>
          <VarTextarea value={d.message ?? ""} onChange={(v) => patch({ message: v })} />
        </Field>
        <Field label={L.saveAnswer}>
          <input
            value={d.saveTo ?? ""}
            onChange={(e) => patch({ saveTo: e.target.value })}
            placeholder={L.saveAnswerPlaceholder}
            className={inputCls}
          />
        </Field>
      </>
    );
  }

  if (t === "ask_buttons") {
    const buttons = d.buttons ?? [];
    return (
      <>
        <Field label={L.message}>
          <VarTextarea value={d.message ?? ""} onChange={(v) => patch({ message: v })} />
        </Field>
        <Field label={L.buttons}>
          <div className="flex flex-col gap-1.5">
            {buttons.map((b, i) => (
              <div key={b.id} className="flex gap-1">
                <input
                  value={b.label}
                  onChange={(e) => {
                    const next = buttons.slice();
                    next[i] = { ...b, label: e.target.value };
                    patch({ buttons: next });
                  }}
                  className={inputCls}
                  placeholder={fmt(L.buttonN, { n: i + 1 })}
                />
                <button
                  onClick={() => patch({ buttons: buttons.filter((_, j) => j !== i) })}
                  className="shrink-0 rounded-lg border border-[var(--color-border)] px-2 text-[13px] text-[var(--color-faint)] hover:text-[var(--color-danger)]"
                  aria-label={L.removeButton}
                >
                  ×
                </button>
              </div>
            ))}
            <button
              onClick={() =>
                patch({
                  buttons: [
                    ...buttons,
                    { id: `b_${Math.random().toString(36).slice(2, 7)}`, label: "" },
                  ],
                })
              }
              className="rounded-lg border border-dashed border-[var(--color-border-strong)] px-2 py-1 text-[11.5px] text-[var(--color-muted)] hover:bg-[var(--color-surface-2)]"
            >
              {L.addButton}
            </button>
          </div>
        </Field>
        <Note>{L.buttonsNote}</Note>
      </>
    );
  }

  if (t === "criteria_router") {
    const rules = d.rules ?? [];
    return (
      <>
        <div className="mb-1 text-[11px] text-[var(--color-muted)]">{L.rules}</div>
        <div className="flex flex-col gap-2">
          {rules.map((r, i) => (
            <div key={r.branch} className="rounded-lg border border-[var(--color-border)] p-2">
              <div className="mb-1 flex items-center justify-between">
                <span className="text-[11px] font-medium text-[var(--color-ink)]">
                  {fmt(L.ruleN, { n: i + 1 })}
                </span>
                <button
                  onClick={() => patch({ rules: rules.filter((_, j) => j !== i) })}
                  className="text-[13px] text-[var(--color-faint)] hover:text-[var(--color-danger)]"
                  aria-label={L.deleteRule}
                >
                  ×
                </button>
              </div>
              <input
                value={r.field}
                onChange={(e) => {
                  const next = rules.slice();
                  next[i] = { ...r, field: e.target.value };
                  patch({ rules: next });
                }}
                placeholder={L.ruleField}
                className={`${inputCls} mb-1`}
              />
              <SearchableSelect
                value={r.op}
                onChange={(v) => {
                  const next = rules.slice();
                  next[i] = { ...r, op: v as CriteriaRule["op"] };
                  patch({ rules: next });
                }}
                className={`${inputCls} mb-1`}
                aria-label={L.operator}
                options={OPERATORS.map((o) => ({ value: o, label: L.ops[o] ?? o }))}
              />
              {r.op !== "set" && r.op !== "unset" && (
                <input
                  value={r.value ?? ""}
                  onChange={(e) => {
                    const next = rules.slice();
                    next[i] = { ...r, value: e.target.value };
                    patch({ rules: next });
                  }}
                  placeholder={L.value}
                  className={inputCls}
                />
              )}
            </div>
          ))}
          <button
            onClick={() =>
              patch({
                rules: [
                  ...rules,
                  { branch: `r_${Math.random().toString(36).slice(2, 7)}`, field: "", op: "eq", value: "" },
                ],
              })
            }
            className="rounded-lg border border-dashed border-[var(--color-border-strong)] px-2 py-1 text-[11.5px] text-[var(--color-muted)] hover:bg-[var(--color-surface-2)]"
          >
            {L.addRule}
          </button>
        </div>
        <Note>{L.rulesNote}</Note>
      </>
    );
  }

  if (t === "set_attribute") {
    return (
      <>
        <Field label={L.fieldName}>
          <input value={d.key ?? ""} onChange={(e) => patch({ key: e.target.value })} className={inputCls} />
        </Field>
        <Field label={L.value}>
          <input value={d.value ?? ""} onChange={(e) => patch({ value: e.target.value })} className={inputCls} />
        </Field>
      </>
    );
  }

  if (t === "add_tag" || t === "remove_tag") {
    return (
      <Field label={L.tag}>
        <input value={d.tag ?? ""} onChange={(e) => patch({ tag: e.target.value })} className={inputCls} />
      </Field>
    );
  }

  if (t === "jump_to_automation") {
    return (
      <Field label={L.targetAutomation}>
        <SearchableSelect
          value={d.targetAutomationId ?? ""}
          onChange={(v) => {
            const opt = automations.find((a) => a.id === v);
            patch({ targetAutomationId: v, targetAutomationName: opt?.name });
          }}
          className={inputCls}
          aria-label={L.targetAutomation}
          options={[
            { value: "", label: L.select },
            ...automations.map((a) => ({ value: a.id, label: a.name })),
          ]}
        />
      </Field>
    );
  }

  if (t === "add_to_drip" || t === "remove_from_drip") {
    return (
      <Field label={L.dripCampaign}>
        <SearchableSelect
          value={d.campaignId ?? ""}
          onChange={(v) => {
            const opt = campaigns.find((c) => c.id === v);
            patch({ campaignId: v, campaignName: opt?.name });
          }}
          className={inputCls}
          aria-label={L.dripCampaign}
          options={[
            { value: "", label: L.select },
            ...campaigns.map((c) => ({ value: c.id, label: c.name })),
          ]}
        />
      </Field>
    );
  }

  if (t === "opt_in" || t === "opt_out") {
    return (
      <Note>{t === "opt_in" ? L.optInNote : L.optOutNote}</Note>
    );
  }

  if (t === "google_sheets") {
    return (
      <>
        <Field label={L.spreadsheetId}>
          <input value={d.sheetId ?? ""} onChange={(e) => patch({ sheetId: e.target.value })} className={inputCls} />
        </Field>
        <Field label={L.tabName}>
          <input value={d.sheetTab ?? ""} onChange={(e) => patch({ sheetTab: e.target.value })} className={inputCls} />
        </Field>
        <Field label={L.columns}>
          <input value={d.columns ?? ""} onChange={(e) => patch({ columns: e.target.value })} className={inputCls} />
        </Field>
        <Note>{L.sheetsNote}</Note>
      </>
    );
  }

  if (t === "eval") {
    return (
      <>
        <Field label={L.expression}>
          <VarTextarea value={d.expression ?? ""} onChange={(v) => patch({ expression: v })} />
        </Field>
        <Note>{L.evalNote}</Note>
      </>
    );
  }

  if (t === "delay") {
    return (
      <>
        <Field label={L.waitAmount}>
          <input
            type="number"
            value={d.amount ?? ""}
            onChange={(e) => patch({ amount: Number(e.target.value) })}
            className={inputCls}
          />
        </Field>
        <Field label={L.unit}>
          <SearchableSelect
            value={d.unit ?? "minutes"}
            onChange={(v) => patch({ unit: v })}
            className={inputCls}
            aria-label={L.unit}
            options={[
              ...["minutes", "hours", "days"].map((u) => ({ value: u, label: L.units[u] ?? u })),
            ]}
          />
        </Field>
        <Note>{L.delayNote}</Note>
      </>
    );
  }

  if (t === "call_rest_api") {
    return (
      <>
        <Field label={L.method}>
          <input value={d.method ?? "POST"} onChange={(e) => patch({ method: e.target.value })} className={inputCls} />
        </Field>
        <Field label={L.url}>
          <input value={d.url ?? ""} onChange={(e) => patch({ url: e.target.value })} className={inputCls} />
        </Field>
        <Field label={L.headers}>
          <textarea
            value={d.headers ?? ""}
            onChange={(e) => patch({ headers: e.target.value })}
            rows={2}
            placeholder={'{"Authorization": "Bearer ..."}  or  Key: value per line'}
            className="w-full resize-none rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-2)] p-2 font-code text-[11.5px] outline-none focus:border-[var(--color-accent)]"
          />
        </Field>
        <Field label={L.body}>
          <VarTextarea value={d.body ?? ""} onChange={(v) => patch({ body: v })} />
        </Field>
        <Field label={L.saveResponse}>
          <input
            value={d.saveResponseTo ?? ""}
            onChange={(e) => patch({ saveResponseTo: e.target.value })}
            placeholder="e.g. erp_ack"
            className={inputCls}
          />
        </Field>
        <Note>{L.apiNote}</Note>
      </>
    );
  }

  if (t === "assign") {
    return (
      <>
        <Field label={L.memberId}>
          <input value={d.memberId ?? ""} onChange={(e) => patch({ memberId: e.target.value })} className={inputCls} />
        </Field>
        <Field label={L.departmentId}>
          <input value={d.departmentId ?? ""} onChange={(e) => patch({ departmentId: e.target.value })} className={inputCls} />
        </Field>
      </>
    );
  }

  if (t === "set_status") {
    return (
      <Field label={L.status}>
        <SearchableSelect
          value={d.status ?? "OPEN"}
          onChange={(v) => patch({ status: v })}
          className={inputCls}
          aria-label={L.status}
          options={[
            ...["OPEN", "PENDING", "QUEUE", "CLOSED"].map((v) => ({ value: v, label: L.statuses[v] ?? v })),
          ]}
        />
      </Field>
    );
  }

  return <Note>{L.noConfig}</Note>;
}

// ────────────────────────────── small helpers ──────────────────────────────

/** Textarea with a quick {{ variable }} insert helper. */
function VarTextarea({
  value,
  onChange,
}: {
  value: string;
  onChange: (v: string) => void;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const VARS = ["full_name", "phone", "order_total", "ref_1", "tms_status"];
  const insert = (v: string) => {
    const el = ref.current;
    const token = `{{${v}}}`;
    if (!el) {
      onChange(value + token);
      return;
    }
    const start = el.selectionStart ?? value.length;
    const end = el.selectionEnd ?? value.length;
    onChange(value.slice(0, start) + token + value.slice(end));
  };
  return (
    <div>
      <textarea
        ref={ref}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        rows={4}
        className="w-full resize-none rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-2)] p-2 text-[12.5px] outline-none focus:border-[var(--color-accent)]"
      />
      <div className="mt-1 flex flex-wrap gap-1">
        {VARS.map((v) => (
          <button
            key={v}
            type="button"
            onClick={() => insert(v)}
            className="rounded border border-[var(--color-border)] px-1.5 py-0.5 font-code text-[10px] text-[var(--color-muted)] hover:bg-[var(--color-surface-2)]"
          >
            {v}
          </button>
        ))}
      </div>
    </div>
  );
}

export function FlowCanvas(props: CanvasProps) {
  return (
    <ReactFlowProvider>
      <FlowCanvasInner {...props} />
    </ReactFlowProvider>
  );
}
