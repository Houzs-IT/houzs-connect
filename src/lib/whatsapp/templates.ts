// WhatsApp message templates, over the Meta Graph API.
//
// Templates are the ONLY way to open a conversation: outside the 24-hour
// customer-service window Meta rejects free-form text, and every delivery
// notice, reminder, reschedule and balance-collection message this system
// sends is business-initiated. So this module is not a nicety — without it
// Connect can only reply, never start.
//
// The template itself always lives in Meta (a WABA asset, reviewed by Meta,
// typically within 24h). Every WABA platform — Seampify included — is a UI
// over these same endpoints; `syncTemplates` is the equivalent of Seampify's
// "Synchronize with Facebook" button.
//
// Docs: https://developers.facebook.com/docs/whatsapp/business-management-api/message-templates

import { isHeaderMediaFormat } from "@/lib/template-media-limits";
import { graph, type GraphResult } from "./graph";
import { metaToken } from "./token";

const GRAPH = "https://graph.facebook.com/v21.0";

export type TemplateCategory = "UTILITY" | "MARKETING" | "AUTHENTICATION";
export type TemplateStatus =
  | "APPROVED"
  | "PENDING"
  | "REJECTED"
  | "PAUSED"
  | "DISABLED"
  | "IN_APPEAL"
  | "PENDING_DELETION";

export interface TemplateButton {
  /** Only quick replies for now — that is what the migrated flows use
   *  ("Confirm Date" / "Amend Date"), and they are what the engine can
   *  resume a run on. URL/phone buttons would not drive a flow. */
  type: "QUICK_REPLY";
  text: string;
}

export interface TemplateDraft {
  /** Lowercase letters, digits and underscores only — Meta rejects anything else. */
  name: string;
  language: string;
  category: TemplateCategory;
  /** Body copy with {{1}}, {{2}}, … placeholders, in order. */
  body: string;
  /** One sample value per placeholder. Meta REQUIRES these when the body has
   *  placeholders and rejects the whole template without them. */
  examples?: string[];
  buttons?: TemplateButton[];
  footer?: string;
  /**
   * Bold line above the body. TEXT headers only, and STATIC only — a header may
   * carry its own {{1}}, but Meta numbers header parameters in a SEPARATE
   * sequence from body parameters, so a variable here would silently shift what
   * the body's {{1}} means. Every placeholder in this app is a body parameter;
   * keeping the header static is what makes that true.
   *
   * Seampify's approved `overdue_order_status_update` has one
   * ("Order Update from Houzs Century"); the version submitted from Connect
   * does not.
   */
  header?: string;
  /**
   * Standard (header / body / footer / buttons), a carousel of image cards, or a
   * call permission request (body plus Meta's fixed "allow calls" component).
   */
  kind?: "standard" | "carousel" | "call_permission";
  /** Carousel cards, 2–10, each with an uploaded image handle. */
  cards?: CarouselCard[];
  /**
   * An IMAGE / DOCUMENT / VIDEO header instead of a text one: the sample Meta
   * reviews, as a handle from the Resumable Upload API (profile.ts
   * uploadForHandle). Every SEND then needs the file again (templateMedia.ts
   * headerForSend).
   */
  headerMedia?: { format: "IMAGE" | "DOCUMENT" | "VIDEO"; handle: string };
}

export interface CarouselCard {
  /** From the Resumable Upload API (profile.ts uploadForHandle). */
  imageHandle: string;
  body: string;
  /** Quick replies; every card must carry the same number. */
  buttons: string[];
}

/** Meta's own limits, as shown by Seampify's character counters. */
export const LIMITS = {
  name: 512,
  header: 60,
  body: 1024,
  footer: 60,
  button: 25,
  buttonCount: 3,
} as const;

export interface RemoteTemplate {
  id: string;
  name: string;
  language: string;
  category: string;
  status: TemplateStatus;
  body: string;
  buttons: string[];
  /** Bold line above the body. Empty when the template has none. */
  header: string;
  /** The small grey line under the body. Empty when the template has none. */
  footer: string;
  /**
   * Meta holds an IMAGE / VIDEO / DOCUMENT header this editor cannot represent.
   * An edit REPLACES every component, so editing such a template here would
   * delete its media header — the UI blocks the edit instead.
   */
  mediaHeader: boolean;
  /** The header's kind as Meta holds it: TEXT, IMAGE, DOCUMENT, VIDEO…; null when there is none. */
  headerFormat: string | null;
  /** Has a part an edit here cannot send back (media header, link / call button, carousel…); an edit would delete it. */
  uneditable?: boolean;
  /** The sample value Meta holds for each {{n}} of the body; an edit has to send them again. */
  examples?: string[];
  /** The quick replies among `buttons`: a tap on one comes back as an answer, a link or call button's never does. */
  quickReplies?: string[];
  /** WhatsApp wants something with every send that Connect does not give (needsMore), so it refuses the message. */
  unsendable?: boolean;
  /** Meta's reason when status is REJECTED — the whole point of showing status. */
  rejectedReason?: string | null;
}

// ─────────────────────────── Editing ───────────────────────────
//
// Meta: "Only templates with an APPROVED, REJECTED, or PAUSED status can be
// edited." A template under review cannot be — which is why the six templates
// submitted last week show no Edit action, and why the UI has to SAY so instead
// of just hiding the button.
//
// Also from Meta: an approved template may be edited up to 10 times in a 30-day
// window and once in 24 hours; rejected/paused ones an unlimited number of
// times. After editing an approved or paused template Meta re-approves it
// automatically unless it fails review.

export const EDITABLE_STATUSES: TemplateStatus[] = ["APPROVED", "REJECTED", "PAUSED"];

export function canEditTemplate(status: TemplateStatus): boolean {
  return EDITABLE_STATUSES.includes(status);
}

/** An edit replaces every part, so a part this app cannot send back would be deleted by it. */
export const UNEDITABLE_PARTS =
  "This template has a picture, video or file on top, a link or call button, or cards. An edit here would delete that part, so change it in WhatsApp Manager.";

/** Why this template cannot be edited (its status, or a part an edit would delete), or null. */
export function editBlock(t: Pick<RemoteTemplate, "status" | "uneditable">): string | null {
  return editBlockedReason(t.status) ?? (t.uneditable ? UNEDITABLE_PARTS : null);
}

/**
 * Why this template cannot be edited, in words an operator can act on.
 * Null when it CAN be edited.
 */
export function editBlockedReason(status: TemplateStatus): string | null {
  switch (status) {
    case "APPROVED":
    case "REJECTED":
    case "PAUSED":
      return null;
    case "PENDING":
      return "Meta is still reviewing this template. A template under review cannot be changed — Meta only allows edits once it is approved, rejected or paused. Review usually finishes within 24 hours; this page shows the new status as soon as it does.";
    case "IN_APPEAL":
      return "This template is in appeal with Meta. It cannot be changed until the appeal is decided.";
    case "PENDING_DELETION":
      return "This template is queued for deletion at Meta and can no longer be changed.";
    case "DISABLED":
      return "Meta disabled this template, usually after repeated low-quality or blocked feedback from customers. Disabled templates cannot be edited — create a new one with different copy.";
    default:
      return "Meta only allows a template to be edited while it is approved, rejected or paused.";
  }
}

export interface TemplateApiConfig {
  wabaId: string;
  token: string;
}

/** Read the WABA credentials from the environment. Null when not configured —
 *  callers surface that as "not connected yet" rather than throwing. */
export function templateConfig(): TemplateApiConfig | null {
  const wabaId = process.env.WHATSAPP_WABA_ID;
  const token = metaToken();
  if (!wabaId || !token) return null;
  return { wabaId, token };
}

/** Meta's name rules, applied before we ask (a 400 here is slow and opaque). */
export function normaliseTemplateName(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 512);
}

/**
 * How many parameters this body needs — the HIGHEST placeholder number, not the
 * count of distinct ones.
 *
 * Meta fills parameters strictly in order, so a body using {{1}} and {{3}}
 * needs three of them; counting two would send {{3}}'s value into {{2}}. For a
 * well-formed template (numbered 1..n with no gaps, which is all Meta accepts)
 * the two counts are identical.
 */
export function countPlaceholders(body: string): number {
  let max = 0;
  const re = /\{\{\s*(\d+)\s*\}\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) max = Math.max(max, Number(m[1]));
  return max;
}

interface RawComponent {
  type: string;
  format?: string;
  text?: string;
  buttons?: { type: string; text: string; url?: string }[];
  example?: { body_text?: string[][] };
}
interface RawTemplate {
  id: string;
  name: string;
  language: string;
  category: string;
  status: TemplateStatus;
  components?: RawComponent[];
  rejected_reason?: string | null;
}

const CODE_OR_FORM_BUTTONS = new Set(["OTP", "COPY_CODE", "FLOW", "MPM", "SPM"]);

/**
 * A send carries the values of {{1}}, {{2}}… in the body and the stored header file, no
 * more (transport.ts). Meta refuses one whose template also has a blank in its header or
 * link, a named blank, a code, form or product button, cards, a place or a countdown.
 */
function needsMore(parts: RawComponent[]): boolean {
  return parts.some((c) => {
    const type = c.type.toUpperCase();
    const format = (c.format ?? "TEXT").toUpperCase();
    if (type === "CAROUSEL" || type === "LIMITED_TIME_OFFER") return true;
    if (type === "BODY") return /\{\{\s*[a-zA-Z_]\w*\s*\}\}/.test(c.text ?? "");
    if (type === "HEADER") return format === "TEXT" ? /\{\{/.test(c.text ?? "") : !isHeaderMediaFormat(format);
    return !!c.buttons?.some((b) => CODE_OR_FORM_BUTTONS.has(b.type) || /\{\{/.test(b.url ?? ""));
  });
}

function flatten(t: RawTemplate): RemoteTemplate {
  const body = t.components?.find((c) => c.type === "BODY")?.text ?? "";
  const footer = t.components?.find((c) => c.type === "FOOTER")?.text ?? "";
  // TEXT headers only — an IMAGE/VIDEO/DOCUMENT header has no `text`, and this
  // app has nowhere to put one. Reported as absent rather than as an empty
  // string that an edit would then silently delete.
  const rawHeader = t.components?.find((c) => c.type === "HEADER");
  const header = rawHeader && (rawHeader.format ?? "TEXT") === "TEXT" ? (rawHeader.text ?? "") : "";
  const allButtons = t.components?.find((c) => c.type === "BUTTONS")?.buttons ?? [];
  const buttons = allButtons.map((b) => b.text);
  return {
    id: t.id,
    name: t.name,
    language: t.language,
    category: t.category,
    status: t.status,
    body,
    header,
    footer,
    buttons,
    /** True when Meta holds a non-text header this editor cannot round-trip. */
    mediaHeader: !!rawHeader && (rawHeader.format ?? "TEXT") !== "TEXT",
    headerFormat: rawHeader ? (rawHeader.format ?? "TEXT").toUpperCase() : null,
    examples: t.components?.find((c) => c.type === "BODY")?.example?.body_text?.[0] ?? [],
    uneditable: !!t.components?.some(
      (c) =>
        !["HEADER", "BODY", "FOOTER", "BUTTONS"].includes(c.type) ||
        (c.type === "HEADER" && (c.format ?? "TEXT") !== "TEXT") ||
        !!c.buttons?.some((x) => (x.type ?? "QUICK_REPLY") !== "QUICK_REPLY")
    ),
    quickReplies: allButtons.filter((b) => (b.type ?? "QUICK_REPLY") === "QUICK_REPLY").map((b) => b.text),
    unsendable: needsMore(t.components ?? []),
    rejectedReason: t.rejected_reason ?? null,
  };
}

type TemplatePage = { data?: RawTemplate[]; paging?: { next?: string } };

/** Pages listTemplates follows (200 each): past this the list is reported incomplete, never guessed. */
export const MAX_TEMPLATE_PAGES = 25;

/**
 * Every template on the WABA, newest first. Seampify's "Synchronize".
 *
 * Meta pages the list (200 a page); every page is read, following
 * paging.next on Meta's own host only (re-review of #277: ownership checks
 * read the whole list, or a template on page 2 looked like a free name).
 * `complete` is false when a next page could not be followed — callers that
 * decide ownership refuse then.
 */
export async function listTemplates(
  cfg: TemplateApiConfig
): Promise<{ ok: true; templates: RemoteTemplate[]; complete: boolean } | { ok: false; error: string }> {
  let url: string | null = `${GRAPH}/${cfg.wabaId}/message_templates?limit=200&fields=id,name,language,category,status,components,rejected_reason`;
  const raw: RawTemplate[] = [];
  for (let page = 0; url; page++) {
    if (page >= MAX_TEMPLATE_PAGES || !url.startsWith("https://graph.facebook.com/")) {
      return { ok: true, templates: raw.map(flatten), complete: false };
    }
    const res: GraphResult<TemplatePage> = await graph<TemplatePage>(url, cfg.token);
    if (!res.ok) return res;
    raw.push(...(res.data.data ?? []));
    url = res.data.paging?.next || null;
  }
  return { ok: true, templates: raw.map(flatten), complete: true };
}

// Approved bodies by name|language, for showing in the thread what a flow's
// template send actually said. One list call fills every template and is kept
// per isolate for a few minutes, so a blast of N customers asks Meta once, not
// N times. A failed list is kept as empty for the same window: the sends fall
// back to their stored preview instead of each waiting on Meta again.
const BODY_TTL_MS = 5 * 60 * 1000;
let approvedBodies: { at: number; byKey: Map<string, string>; categories: Map<string, string> } | null = null;

/** The approved body of one template, or null when it cannot be read (not
 *  connected, Meta refused the list, template not approved). Never throws. */
export async function approvedTemplateBody(name: string, language: string): Promise<string | null> {
  return (await approvedBodyMap())?.get(`${name}|${language}`) ?? null;
}

/** The languages Meta has an APPROVED body for under this template name. */
export async function approvedTemplateLanguages(name: string): Promise<string[]> {
  const m = await approvedBodyMap();
  return m ? [...m.keys()].filter((k) => k.startsWith(`${name}|`)).map((k) => k.slice(name.length + 1)) : [];
}

/**
 * The category of an approved template. `listRead` false means WhatsApp's list
 * could not be read, so asking again may answer; true with a null category means
 * the list was read and the template is not on it.
 */
export async function lookupTemplateCategory(name: string): Promise<{ listRead: boolean; category: string | null }> {
  // A list past its time that could not be fetched again answers nothing.
  const listRead = (await approvedBodyMap()) !== null;
  return { listRead, category: listRead ? (approvedBodies?.categories.get(name) ?? null) : null };
}

/** MARKETING / UTILITY / AUTHENTICATION of an approved template, or null when it cannot be read. */
export async function approvedTemplateCategory(name: string): Promise<string | null> {
  return (await lookupTemplateCategory(name)).category;
}

async function approvedBodyMap(): Promise<Map<string, string> | null> {
  if (!approvedBodies || Date.now() - approvedBodies.at > BODY_TTL_MS) {
    const cfg = templateConfig();
    if (!cfg) return null;
    const res = await listTemplates(cfg);
    // A failed list is not cached (it would read as "no approved template" for
    // five minutes), nor is an old one used past its time: unknown now, and the
    // next caller asks Meta again.
    if (!res.ok) return null;
    approvedBodies = {
      at: Date.now(),
      byKey: new Map(res.templates.filter((t) => t.status === "APPROVED" && t.body).map((t) => [`${t.name}|${t.language}`, t.body])),
      categories: new Map(res.templates.filter((t) => t.status === "APPROVED").map((t) => [t.name, String(t.category ?? "")])),
    };
  }
  return approvedBodies.byKey;
}

/**
 * Submit a template for Meta review. Returns its id and initial status
 * (PENDING for anything with copy Meta has not seen before).
 */
/**
 * BODY / FOOTER / BUTTONS in the shape Meta wants, shared by create and edit.
 * An edit REPLACES every component, so both paths must build the full set —
 * omitting the footer on an edit would delete the footer.
 */
function buildComponents(
  draft: TemplateDraft
): { ok: true; components: Record<string, unknown>[] } | { ok: false; error: string } {
  const placeholders = countPlaceholders(draft.body);
  const examples = (draft.examples ?? []).map((e) => e.trim()).filter(Boolean);
  if (placeholders > 0 && examples.length < placeholders) {
    return {
      ok: false,
      error: `This body uses ${placeholders} variable(s); Meta needs a sample value for each before it will review it.`,
    };
  }

  const header = draft.header?.trim();
  if (header && /\{\{\s*\d+\s*\}\}/.test(header)) {
    return {
      ok: false,
      error:
        "The header cannot have a blank like {{1}}. Write the header as fixed words and put the blanks in the message.",
    };
  }

  const components: Record<string, unknown>[] = [];
  if (draft.kind === "carousel") {
    const cards = draft.cards ?? [];
    if (cards.length < 2 || cards.length > 10) return { ok: false, error: "A carousel needs between 2 and 10 cards." };
    const n = cards[0].buttons.length;
    if (cards.some((c) => c.buttons.length !== n)) return { ok: false, error: "Every carousel card must have the same number of buttons." };
    if (cards.some((c) => !c.imageHandle)) return { ok: false, error: "Every carousel card needs an image." };
    if (cards.some((c) => !c.body.trim())) return { ok: false, error: "Every carousel card needs its text." };
    components.push({
      type: "BODY",
      text: draft.body,
      ...(placeholders > 0 ? { example: { body_text: [examples.slice(0, placeholders)] } } : {}),
    });
    components.push({
      type: "CAROUSEL",
      cards: cards.map((c) => ({
        components: [
          { type: "HEADER", format: "IMAGE", example: { header_handle: [c.imageHandle] } },
          { type: "BODY", text: c.body.trim() },
          ...(n
            ? [{ type: "BUTTONS", buttons: c.buttons.slice(0, 2).map((b) => ({ type: "QUICK_REPLY", text: b.slice(0, 25) })) }]
            : []),
        ],
      })),
    });
    return { ok: true, components };
  }
  if (draft.headerMedia) {
    components.push({ type: "HEADER", format: draft.headerMedia.format, example: { header_handle: [draft.headerMedia.handle] } });
  } else if (header) {
    components.push({ type: "HEADER", format: "TEXT", text: header });
  }
  components.push({
    type: "BODY",
    text: draft.body,
    ...(placeholders > 0
      ? { example: { body_text: [examples.slice(0, placeholders)] } }
      : {}),
  });
  if (draft.kind === "call_permission") {
    // Meta's fixed component: the customer sees an "allow calls" choice.
    components.push({ type: "call_permission_request" });
  }
  if (draft.footer?.trim()) {
    components.push({ type: "FOOTER", text: draft.footer.trim() });
  }
  if (draft.buttons?.length && draft.kind !== "call_permission") {
    components.push({
      type: "BUTTONS",
      // Meta caps quick replies at 3 per template.
      buttons: draft.buttons.slice(0, 3).map((b) => ({
        type: "QUICK_REPLY",
        text: b.text.slice(0, 25),
      })),
    });
  }
  return { ok: true, components };
}

/**
 * The exact request createTemplate would send, without sending it — for the
 * editor's "Copy as cURL". Same name cleaning and the same components.
 */
export function templateRequest(
  wabaId: string,
  draft: TemplateDraft
): { ok: true; url: string; body: Record<string, unknown> } | { ok: false; error: string } {
  const name = normaliseTemplateName(draft.name);
  if (!name) return { ok: false, error: "Template name is empty after cleaning." };
  const built = buildComponents(draft);
  if (!built.ok) return built;
  return {
    ok: true,
    url: `${GRAPH}/${wabaId}/message_templates`,
    body: { name, language: draft.language, category: draft.category, components: built.components },
  };
}

export async function createTemplate(
  cfg: TemplateApiConfig,
  draft: TemplateDraft
): Promise<{ ok: true; id: string; status: string } | { ok: false; error: string }> {
  const name = normaliseTemplateName(draft.name);
  if (!name) return { ok: false, error: "Template name is empty after cleaning." };

  const built = buildComponents(draft);
  if (!built.ok) return built;
  const components = built.components;

  return graph<{ id: string; status: string }>(
    `${GRAPH}/${cfg.wabaId}/message_templates`,
    cfg.token,
    {
      method: "POST",
      body: JSON.stringify({
        name,
        language: draft.language,
        category: draft.category,
        components,
      }),
    }
  ).then((r) =>
    r.ok
      ? ({ ok: true, id: r.data.id, status: r.data.status ?? "PENDING" } as const)
      : r
  );
}

/**
 * Edit an existing template: POST /{template-id} with the changed components.
 *
 * What CANNOT change: the name and the language — those identify the template,
 * and Meta's update endpoint does not accept them. Category is deliberately not
 * sent either: Meta refuses a category change on an already-approved template,
 * and a rejected one is better re-categorised by creating a new template than by
 * silently changing what the customer's phone labels the message as.
 *
 * Components are REPLACED wholesale, not merged — so the caller must pass the
 * complete body + footer + buttons, including the parts it did not change.
 * `status` is the caller's current view of the template; it is checked here as
 * well as in the UI, because "the button was hidden" is not a guarantee.
 */
export async function updateTemplate(
  cfg: TemplateApiConfig,
  templateId: string,
  status: TemplateStatus,
  draft: TemplateDraft
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!templateId) return { ok: false, error: "This template has no Meta id — reload the page." };
  const blocked = editBlockedReason(status);
  if (blocked) return { ok: false, error: blocked };

  const built = buildComponents(draft);
  if (!built.ok) return built;

  const res = await graph<{ success?: boolean }>(`${GRAPH}/${templateId}`, cfg.token, {
    method: "POST",
    body: JSON.stringify({ components: built.components }),
  });
  return res.ok ? { ok: true } : res;
}

// ───────────────────── Delivery analytics ─────────────────────
//
// Seampify's template list carries two columns this one did not: "Message
// delivered" and "Message read rate" (e.g. 404 delivered, 65.10% (263) read —
// 263/404, so the rate is read ÷ delivered, not read ÷ sent).
//
// Both come from the WABA's `template_analytics` edge:
//
//   GET /{waba-id}/template_analytics
//       ?start=<unix seconds>&end=<unix seconds>
//       &granularity=DAILY
//       &metric_types=["SENT","DELIVERED","READ"]
//       &template_ids=["<id>", …]           ← at most 10 per request
//
// returning one bucket per template per day:
//
//   { "data": [ { "granularity": "DAILY", "data_points":
//       [ { "template_id": "…", "start": …, "end": …,
//           "sent": 2, "delivered": 2, "read": 1 } ] } ] }
//
// Two things gate it, and BOTH may be missing on this account:
//   1. the token needs the `whatsapp_business_analytics` permission;
//   2. analytics has to be switched on for the WABA itself.
//
// Neither is fixable from here, and neither is fixed from here: everything
// below is a GET. When Meta refuses, the refusal is carried back in words —
// never flattened into a zero. A template that has genuinely sent nothing and a
// template whose numbers we are not allowed to read must not look the same on
// screen; that confusion is exactly how this system spent a day looking healthy
// while sending nothing.
//
// Docs: https://developers.facebook.com/docs/whatsapp/business-management-api/analytics

/** What Meta counted for one template over the window asked for. */
export interface TemplateCounts {
  sent: number;
  delivered: number;
  read: number;
}

/** One template's outcome: the counts, or why there are none to show. */
export type TemplateStats =
  | { ok: true; counts: TemplateCounts }
  | { ok: false; error: string };

export type AnalyticsRefusalKind =
  | "NO_PERMISSION"
  | "NOT_ENABLED"
  | "UNSUPPORTED"
  | "RATE_LIMITED"
  | "NETWORK"
  | "EMPTY"
  | "UNKNOWN";

export interface AnalyticsRefusal {
  kind: AnalyticsRefusalKind;
  /** What it means and what a human would have to do, in plain language. */
  message: string;
  /** Meta's own sentence, verbatim — nothing is paraphrased away. */
  detail: string;
}

export interface TemplateAnalytics {
  /** The window every number here is FOR, as unix seconds. */
  start: number;
  end: number;
  days: number;
  /** Per Meta template id. A template absent from this map was never asked about. */
  stats: Map<string, TemplateStats>;
  /** Set when the WHOLE read failed the same way — one banner, not 64 chips. */
  refusal: AnalyticsRefusal | null;
  /** Set when the counts may be short (paging was cut off). */
  incomplete: string | null;
}

/** Meta's cap: at most 10 template ids per template_analytics request. */
const ANALYTICS_BATCH = 10;

/**
 * How far back to count. Meta keeps template analytics for 90 days, so a longer
 * window would silently return less than it claims to cover.
 */
export const ANALYTICS_DAYS = 30;

/** Stop following paging cursors here rather than looping on a broken `next`. */
const ANALYTICS_MAX_PAGES = 20;

/**
 * Turn Meta's refusal into something an operator can act on, WITHOUT losing
 * Meta's own words — the generic `message` is often "(#100) Invalid parameter",
 * and the useful sentence is whichever one Meta actually sent.
 */
function classifyAnalyticsError(detail: string): AnalyticsRefusal {
  const t = detail.toLowerCase();

  if (t.includes("whatsapp_business_analytics") || (t.includes("permission") && t.includes("analytic"))) {
    return {
      kind: "NO_PERMISSION",
      detail,
      message:
        "Connect is not allowed to read these numbers, so delivered and read stay blank. IT can switch this on in Meta Business Settings (the whatsapp_business_analytics right). Nothing was changed at Meta.",
    };
  }

  if (
    t.includes("is_enabled_for_insights") ||
    t.includes("not enabled for insights") ||
    t.includes("insights is not enabled") ||
    t.includes("analytics is not enabled") ||
    t.includes("enable analytics")
  ) {
    return {
      kind: "NOT_ENABLED",
      detail,
      message:
        "Analytics is switched off for this WhatsApp Business Account, so Meta holds no delivered or read counts to give. An admin can switch it on in WhatsApp Manager (it cannot be switched off again). Counting starts from that day; older messages are not counted.",
    };
  }

  if (
    t.includes("unsupported get request") ||
    t.includes("does not exist") ||
    t.includes("nonexisting field") ||
    t.includes("unknown path components") ||
    t.includes("cannot be loaded from the api")
  ) {
    return {
      kind: "UNSUPPORTED",
      detail,
      message:
        "Meta does not give delivered and read numbers for this WhatsApp account, or Connect is not allowed to see it. Nothing can be shown until Meta does. Ask IT if this stays.",
    };
  }

  if (t.includes("rate limit") || t.includes("too many calls") || t.includes("request limit")) {
    return {
      kind: "RATE_LIMITED",
      detail,
      message:
        "Meta was asked too many times just now, so the numbers could not be read. This is temporary — reload in a few minutes. The numbers are not zero; they are unknown.",
    };
  }

  if (t.includes("did not respond in time") || t.includes("network") || t.includes("fetch failed")) {
    return {
      kind: "NETWORK",
      detail,
      message:
        "Meta could not be reached for the delivery counts. The templates themselves listed fine, so this is the analytics call alone — reload to try again. The numbers are unknown, not zero.",
    };
  }

  return {
    kind: "UNKNOWN",
    detail,
    message:
      "Meta refused the delivery-count request and its reason is below, unedited. Until it answers, delivered and read counts are unknown for every template — they are not zero.",
  };
}

interface RawAnalyticsPoint {
  template_id?: string;
  sent?: number;
  delivered?: number;
  read?: number;
}
interface RawAnalyticsResponse {
  data?: { granularity?: string; data_points?: RawAnalyticsPoint[] }[];
  paging?: { next?: string };
}

/** A number Meta may have sent as a string, or not sent at all. */
function count(v: unknown): number {
  const n = typeof v === "string" ? Number(v) : typeof v === "number" ? v : 0;
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * One batch of up to 10 template ids, following paging until Meta runs out.
 *
 * Paging is followed only to graph.facebook.com. `paging.next` arrives inside a
 * response body — it is data, not an instruction — so it is not a URL this code
 * will chase anywhere Meta did not send it.
 */
async function analyticsBatch(
  cfg: TemplateApiConfig,
  ids: string[],
  start: number,
  end: number
): Promise<{ ok: true; points: RawAnalyticsPoint[]; truncated: boolean } | { ok: false; error: string }> {
  const params = new URLSearchParams({
    start: String(start),
    end: String(end),
    granularity: "DAILY",
    metric_types: JSON.stringify(["SENT", "DELIVERED", "READ"]),
    template_ids: JSON.stringify(ids),
  });

  let url: string | null = `${GRAPH}/${cfg.wabaId}/template_analytics?${params.toString()}`;
  const points: RawAnalyticsPoint[] = [];

  for (let page = 0; page < ANALYTICS_MAX_PAGES && url; page++) {
    const res: { ok: true; data: RawAnalyticsResponse } | { ok: false; error: string } =
      await graph<RawAnalyticsResponse>(url, cfg.token);
    if (!res.ok) return res;
    for (const bucket of res.data.data ?? []) {
      for (const p of bucket.data_points ?? []) points.push(p);
    }
    // Annotated, not inferred: `url` is reassigned from this and read back at
    // the top of the loop, and letting TS infer both ends of that circle is a
    // TS7022 ("implicitly has type any in its own initializer").
    const next: string | undefined = res.data.paging?.next;
    url = typeof next === "string" && next.startsWith("https://graph.facebook.com/") ? next : null;
  }

  return { ok: true, points, truncated: url !== null };
}

/**
 * Delivered / read counts for the given templates over the last ANALYTICS_DAYS.
 *
 * The map is keyed by Meta template id and every requested id appears in it, so
 * the caller can never mistake "not asked about" for "zero". Within a batch that
 * SUCCEEDED, a template with no data point really did send nothing in the
 * window; within a batch that failed, every template in it carries the failure
 * instead of a number.
 */
export async function fetchTemplateAnalytics(
  cfg: TemplateApiConfig,
  templateIds: string[],
  days: number = ANALYTICS_DAYS
): Promise<TemplateAnalytics> {
  const end = Math.floor(Date.now() / 1000);
  const start = end - days * 86_400;
  const ids = [...new Set(templateIds.filter(Boolean))];
  const stats = new Map<string, TemplateStats>();
  const base: TemplateAnalytics = { start, end, days, stats, refusal: null, incomplete: null };
  if (ids.length === 0) return base;

  const batches: string[][] = [];
  for (let i = 0; i < ids.length; i += ANALYTICS_BATCH) {
    batches.push(ids.slice(i, i + ANALYTICS_BATCH));
  }

  // A stats column must never be able to take the page down with it: the
  // template list, status and editing come from a different call that works.
  let results: Awaited<ReturnType<typeof analyticsBatch>>[];
  try {
    results = await Promise.all(batches.map((b) => analyticsBatch(cfg, b, start, end)));
  } catch (e) {
    return { ...base, refusal: classifyAnalyticsError(e instanceof Error ? e.message : String(e)) };
  }

  let failed = 0;
  let firstError = "";
  let truncated = false;
  let anyPoint = false;

  results.forEach((res, i) => {
    const batch = batches[i];
    if (!res.ok) {
      failed++;
      if (!firstError) firstError = res.error;
      for (const id of batch) stats.set(id, { ok: false, error: res.error });
      return;
    }
    // The call worked, so a template with no rows genuinely sent nothing.
    for (const id of batch) stats.set(id, { ok: true, counts: { sent: 0, delivered: 0, read: 0 } });
    if (res.truncated) truncated = true;
    for (const p of res.points) {
      const id = p.template_id;
      if (!id) continue;
      const cur = stats.get(id);
      if (!cur || !cur.ok) continue;
      anyPoint = true;
      cur.counts.sent += count(p.sent);
      cur.counts.delivered += count(p.delivered);
      cur.counts.read += count(p.read);
    }
  });

  if (failed === batches.length) {
    return { ...base, refusal: classifyAnalyticsError(firstError || "Meta gave no reason.") };
  }

  /**
   * Every call succeeded and Meta returned not one row for anything.
   *
   * That is ALSO what an account with analytics switched off answers — Meta
   * returns 200 with an empty payload rather than an error — so painting 0
   * delivered across the whole list would be asserting something this response
   * cannot support. One row anywhere proves the edge is live and reporting, and
   * then the zeros beside it are real.
   */
  if (!anyPoint && failed === 0) {
    return {
      ...base,
      refusal: {
        kind: "EMPTY",
        detail: "HTTP 200 with no data points for any template.",
        message:
          `Meta accepted the request and returned no delivery rows at all for the last ${days} days. ` +
          "That is the same answer an account gives when analytics is switched off for it, so these cannot be reported as zeros — a template that sent nothing and a template Meta is not counting would look identical. Until one row comes back, delivered and read are unknown.",
      },
    };
  }

  return {
    ...base,
    incomplete: truncated
      ? `Meta had more analytics pages than this page reads (${ANALYTICS_MAX_PAGES}), so the counts below are a floor, not a total.`
      : null,
  };
}

/** Read ÷ delivered — the rate Seampify shows. Null when nothing was delivered. */
export function readRate(counts: TemplateCounts): number | null {
  if (counts.delivered <= 0) return null;
  return counts.read / counts.delivered;
}

/** Delete a template by name (Meta deletes every language variant of it). */
export async function deleteTemplate(
  cfg: TemplateApiConfig,
  name: string
): Promise<{ ok: true } | { ok: false; error: string }> {
  const url = `${GRAPH}/${cfg.wabaId}/message_templates?name=${encodeURIComponent(name)}`;
  const res = await graph<{ success?: boolean }>(url, cfg.token, { method: "DELETE" });
  return res.ok ? { ok: true } : res;
}
