// The builder's canvas as data: a saved flow as boxes and lines, and back again.
//
// Moved out of components/automation/FlowCanvas.tsx so it can be run without a
// browser: scripts/smoke-template-step.mjs opens and saves every flow in flows/ with
// it and holds that nothing in them changes. Pure: no React, no words.

import type { Edge, Node } from "@xyflow/react";
import { isTriggerEvent, type CriteriaRule, type FlowGraph, type NodeType, type TriggerEvent } from "./types";

/** A box on the canvas: its step type, and every field the step holds. */
export type HcData = {
  nodeType: string;
  message?: string;
  buttons?: { id: string; label: string }[];
  key?: string;
  value?: string;
  tag?: string;
  status?: string;
  url?: string;
  method?: string;
  body?: string;
  headers?: string;
  saveResponseTo?: string;
  saveTo?: string;
  rules?: CriteriaRule[];
  event?: TriggerEvent;
  callbackId?: string;
  keywords?: string[];
  targetAutomationId?: string;
  targetAutomationName?: string;
  campaignId?: string;
  campaignName?: string;
  agentId?: string;
  sheetId?: string;
  sheetTab?: string;
  columns?: string;
  expression?: string;
  unit?: string;
  amount?: number;
  memberId?: string;
  departmentId?: string;
  templateName?: string;
  templateLang?: string;
  templateParams?: string[];
  [k: string]: unknown;
};

/** Steps whose every way out has a name; any other step has the one, "out". */
const BRANCHING = new Set(["criteria_router", "ask_buttons"]);

/**
 * The way out a line without a name leaves by. A rule can be called "out" too
 * (flows/optInOut.ts: STOP), and the builder used to drop that name when it saved. Taken for
 * a "default" line, that flow saved once more opted out everybody who wrote anything at all.
 */
function namelessExit(graph: FlowGraph, from: string): string {
  const step = graph.nodes.find((n) => n.id === from);
  if (!BRANCHING.has(step?.type ?? "")) return "out";
  const d = (step?.data ?? {}) as Partial<HcData>;
  const names = [...(d.rules ?? []).map((r) => r.branch), ...(d.buttons ?? []).map((b) => b.id)];
  const used = graph.edges.filter((e) => e.from === from).map((e) => e.branch);
  return names.includes("out") && !used.includes("out") && used.includes("default") ? "out" : "default";
}

export function toFlow(
  graph: FlowGraph,
  seedTrigger?: { event?: TriggerEvent; callbackId?: string; keywords?: string[] }
): { nodes: Node[]; edges: Edge[] } {
  const nodes: Node[] = graph.nodes.map((n, i) => {
    const data: HcData = { nodeType: n.type, ...(n.data ?? {}) };
    if (n.type === "trigger" && seedTrigger) {
      // A published ERP flow saved its seed label ("service_arrangement") here.
      if (!isTriggerEvent(data.event)) data.event = seedTrigger.event ?? "NEW_INCOMING_MESSAGE";
      if (data.callbackId == null) data.callbackId = seedTrigger.callbackId ?? "";
      if (data.keywords == null) data.keywords = seedTrigger.keywords ?? [];
    }
    return {
      id: n.id,
      type: "hc",
      position: { x: n.x ?? 80 + i * 40, y: n.y ?? 60 + i * 90 },
      data: data as Record<string, unknown>,
    };
  });
  const edges: Edge[] = graph.edges.map((e, i) => ({
    id: `e${i}_${e.from}_${e.to}`,
    source: e.from,
    target: e.to,
    sourceHandle: e.branch ?? namelessExit(graph, e.from),
    targetHandle: "in",
    type: "button",
  }));
  // Flows saved before the top-down builder were laid out left to right; set
  // them out again once, top to bottom. Saving keeps the new positions.
  if (graph.layout !== "tb") layoutTopDown(nodes, graph.edges);
  return { nodes, edges };
}

const COL_W = 228;
const ROW_H = 110;

/**
 * Top-down positions: each step one row below its deepest parent, and each
 * branch's steps in their own column under the step that opened it.
 */
function layoutTopDown(nodes: Node[], edges: FlowGraph["edges"]) {
  if (nodes.length === 0) return;
  const out = new Map<string, string[]>();
  for (const e of edges) out.set(e.from, [...(out.get(e.from) ?? []), e.to]);
  const root = nodes.find((n) => (n.data as HcData).nodeType === "trigger")?.id ?? nodes[0].id;

  // Rows: longest path from the trigger, ignoring loops back up.
  const depth = new Map<string, number>();
  const onPath = new Set<string>();
  const walk = (id: string, dpt: number) => {
    if (onPath.has(id) || (depth.get(id) ?? -1) >= dpt) return;
    depth.set(id, dpt);
    onPath.add(id);
    for (const c of out.get(id) ?? []) walk(c, dpt + 1);
    onPath.delete(id);
  };
  walk(root, 0);

  // Columns: the first parent to reach a step owns it; a leaf takes the next
  // free column and a parent sits over the middle of its children.
  const col = new Map<string, number>();
  let next = 0;
  const place = (id: string): number => {
    const known = col.get(id);
    if (known != null) return known;
    col.set(id, -1);
    const kids = (out.get(id) ?? []).filter((c) => !col.has(c) && (depth.get(c) ?? 0) > (depth.get(id) ?? 0));
    const xs = kids.map(place).filter((x) => x >= 0);
    const x = xs.length ? (Math.min(...xs) + Math.max(...xs)) / 2 : next++;
    col.set(id, x);
    return x;
  };
  place(root);

  // Steps the trigger never reaches go in rows of four underneath.
  const bottom = Math.max(0, ...depth.values()) + 2;
  let stray = 0;
  for (const n of nodes) {
    const x = col.get(n.id);
    const y = depth.get(n.id);
    if (x == null || x < 0 || y == null) {
      n.position = { x: (stray % 4) * COL_W, y: (bottom + Math.floor(stray / 4)) * ROW_H };
      stray++;
    } else {
      n.position = { x: x * COL_W, y: y * ROW_H };
    }
  }
}

export function fromFlow(nodes: Node[], edges: Edge[]): FlowGraph {
  const branching = new Set(nodes.filter((n) => BRANCHING.has((n.data as HcData).nodeType)).map((n) => n.id));
  return {
    layout: "tb",
    nodes: nodes.map((n) => {
      const { nodeType, ...rest } = n.data as HcData;
      return {
        id: n.id,
        type: nodeType as NodeType,
        data: rest,
        x: Math.round(n.position.x),
        y: Math.round(n.position.y),
      };
    }),
    edges: edges.map((e) => {
      const sh = e.sourceHandle;
      // "out" is a name only where ways out have names (namelessExit).
      const branch = sh && (sh !== "out" || branching.has(e.source)) ? sh : undefined;
      return { from: e.source, to: e.target, branch };
    }),
  };
}
