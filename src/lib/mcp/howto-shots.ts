// ---------------------------------------------------------------------------
// AI Connector round 5b: show_me — a picture of the real Connect screen showing
// where to click. The tool returns the WebP screenshot itself (an image content
// block, never SVG, never a link to it; owner 2026-12-13) with the button's box,
// and the live page link that outlines the button (?highlight=).
//
// Screenshots: public/help-shots/*.webp, boxes in howto-shots-data.ts — both
// written by scripts/capture-help-shots.mjs from the LOCAL dev server, on a
// throwaway local Postgres holding only invented demo data. No real customer,
// staff member, phone number or message is ever in a picture.
// ---------------------------------------------------------------------------
import { HELP_SHOTS_DATA } from "./howto-shots-data";
import { HOWTO_GUIDES } from "./howto-guides";
import { guidesFor } from "./howto";
import { canOpenPage, connectLink, stepShotPage, type Viewer } from "./howto-types";
export { stepShotPage };
import { SCREENS, screenForPath, whereIs } from "./howto-screen";

export type Box = [number, number, number, number];
export type Shot = { file: string; w: number; h: number; boxes: Record<string, Box> };

/** The captured screenshots, keyed by page path ("/inbox/:id" = an open conversation). */
export const SHOTS: Record<string, Shot> = HELP_SHOTS_DATA.shots;
export const SHOT_NOTE = "This screenshot uses test data, so names and numbers differ from yours; the layout and the buttons are the same.";

export type ShotHit = { page: string; label: string; shot: Shot; box: Box };

const norm = (s: string): string => s.replace(/\s+/g, " ").trim().toLowerCase();
const shotOf = (page: string): Shot | null => (Object.prototype.hasOwnProperty.call(SHOTS, page) ? SHOTS[page] : null);

/** The box of a label on a page's screenshot, or null. */
export function boxOn(page: string, label: string): ShotHit | null {
  const shot = shotOf(page);
  if (!shot) return null;
  const key = Object.keys(shot.boxes).find((k) => norm(k) === norm(label));
  return key ? { page, label: key, shot, box: shot.boxes[key] } : null;
}

/**
 * The box of a label on a page, or — for a Service list page whose button only exists inside an open
 * conversation (Reply, Resolve …) — on the open-conversation picture.
 */
export function boxFor(page: string, label: string): ShotHit | null {
  return boxOn(page, label) ?? (page.startsWith("/inbox") && page !== "/inbox/:id" ? boxOn("/inbox/:id", label) : null);
}

/** Is there a picture of this label on this page? (how_to / where_is offer show_me only then.) */
export const hasShot = (page: string, label: string | null): boolean => Boolean(label && boxFor(page, label));


/** Find the picture for show_me's arguments: a guide step, a page (+ label), or a label alone. Only pages this person can open. */
export function resolveShot(args: { path?: unknown; guide_id?: unknown; step?: unknown; label?: unknown }, v: Viewer): ShotHit | null {
  const pick = (hit: ShotHit | null) => (hit && canOpenPage(hit.page, v) ? hit : null);
  const label = typeof args.label === "string" ? args.label.trim().slice(0, 120) : "";
  if (typeof args.guide_id === "string" && args.guide_id) {
    const g = guidesFor(v).find((x) => x.id === args.guide_id);
    if (!g) return null;
    const n = Number(args.step);
    const steps = Number.isInteger(n) && n > 0 ? [g.steps[n - 1]].filter(Boolean) : g.steps.filter((s) => s.highlight);
    for (const s of steps) {
      const page = stepShotPage(g.page, s);
      if (page && s.highlight) {
        const hit = pick(boxFor(page, s.highlight));
        if (hit) return hit;
      }
    }
    return null;
  }
  if (typeof args.path === "string" && args.path) {
    const screen = screenForPath(args.path);
    const raw = args.path.replace(/^https?:\/\/[^/]+/i, "").replace(/[?&]highlight=[^&]*/, "");
    for (const p of [raw, screen?.path ?? "", raw.split("?")[0]].filter(Boolean)) {
      const shot = shotOf(p);
      if (!shot) continue;
      const hit = pick(label ? boxOn(p, label) : Object.keys(shot.boxes)[0] ? boxOn(p, Object.keys(shot.boxes)[0]) : null);
      if (hit) return hit;
    }
    return null;
  }
  if (!label) return null;
  for (const w of whereIs(label)) {
    const hit = pick(boxOn(w.screen.path, w.action.label));
    if (hit) return hit;
  }
  for (const p of Object.keys(SHOTS)) {
    const hit = pick(boxOn(p, label));
    if (hit) return hit;
  }
  return null;
}

/** What show_me hands back beside the picture itself. */
export function showMeText(hit: ShotHit, origin: string) {
  return {
    caption: `Press "${hit.label}"`,
    page: hit.page,
    box: { x: hit.box[0], y: hit.box[1], width: hit.box[2], height: hit.box[3], imageWidth: hit.shot.w, imageHeight: hit.shot.h },
    openThePage: connectLink(origin, hit.page, hit.label) ?? "Open the conversation in Service first; the button is in its header / reply box.",
    note: SHOT_NOTE,
  };
}

/** One page to photograph and the labels to box on it (guide highlights and screen buttons). */
export type HelpShotTarget = { page: string; labels: string[] };

export function helpShotTargets(): HelpShotTarget[] {
  const byPage = new Map<string, Set<string>>();
  const add = (page: string | null, label: string | null) => {
    if (!page) return;
    const set = byPage.get(page) ?? new Set<string>();
    if (label) set.add(label);
    byPage.set(page, set);
  };
  const convo = SCREENS.find((x) => x.path === "/inbox/:id");
  const inConvo = new Set([...(convo?.tabs ?? []), ...(convo?.actions.map((a) => a.label) ?? [])]);
  for (const g of HOWTO_GUIDES)
    for (const s of g.steps) {
      const page = stepShotPage(g.page, s);
      // A conversation button named on a Service list step is photographed in the open conversation.
      add(page?.startsWith("/inbox") && s.highlight && inConvo.has(s.highlight) ? "/inbox/:id" : page, s.highlight);
    }
  for (const s of SCREENS) {
    add(s.path, null);
    for (const t of s.tabs) add(s.path, t);
    for (const a of s.actions) add(s.path, a.label);
  }
  return [...byPage.entries()].map(([page, labels]) => ({ page, labels: [...labels] })).filter((t) => t.labels.length);
}

export const SHOW_ME_TOOL = {
  name: "show_me",
  title: "Show me where to click (screenshot)",
  description:
    "A screenshot of the real Houzs Connect screen, as the WebP image itself in the reply (no link), with the position of the button to press (a box in the picture's pixels), and the live-page link that highlights the button. Pass guide_id (+ step) from how_to, or path (+ label) from where_is / explain_screen, or just label. The screenshot uses test data; the layout is the same.",
  inputSchema: {
    type: "object",
    properties: {
      guide_id: { type: "string", description: "A how_to guide id" },
      step: { type: "number", description: "Step number in that guide (default: the first step with a picture)" },
      path: { type: "string", description: "Page path, e.g. /inbox or /settings/templates" },
      label: { type: "string", description: "The button / tab label, e.g. Assign" },
    },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
} as const;
