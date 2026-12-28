import { hasTemplate } from "@/lib/automation/template-step";

/**
 * Plain-language copy + flow analysis for the Automations pages.
 *
 * Deliberately NOT a "use server" module: it exports constants and pure
 * functions, so it can be imported by server components, client components and
 * the server-action file alike.
 *
 * Two jobs:
 *
 *  1. Turn stored values (trigger types, DRAFT/PUBLISHED, the importer's
 *     description string) into words an operator can act on. The owner should
 *     never be shown `ACTION_CALLBACK` or `PUBLISHED`.
 *
 *  2. Explain "Approximations: N". Every imported automation carries a
 *     description like "Imported from Seampify (184 nodes / 276 edges). Draft
 *     for owner review. Approximations: 12." — a number the UI never expanded,
 *     while asking the owner to review it. `findFlowGaps` recomputes the part
 *     of that number that is still visible in the saved graph, node type by
 *     node type, straight from what `lib/automation/engine.ts` actually does.
 */

// ── Trigger wording ────────────────────────────────────────────────

/** Short label for a trigger type — used in lists and pills. */
export const TRIGGER_LABEL: Record<string, string> = {
  NEW_INCOMING_MESSAGE: "New incoming message",
  WEBHOOK: "Webhook received",
  ACTION_CALLBACK: "Action callback id matches",
  TAG_ADDED: "When a tag is added",
  PAYMENT_RECEIVED: "Payment received",
  DRIVER_EVENT: "Driver event",
  CONTACT_FIELD_UPDATED: "Contact field updated",
};

export interface TriggerConfigShape {
  event?: string;
  callbackId?: string;
  keywords?: string[];
}

/**
 * A full sentence describing exactly when this automation fires, for the
 * publish confirmation. Publishing sends real WhatsApp messages to real
 * customers, so the confirm has to say what pulls the trigger — not just
 * "are you sure?".
 */
export function triggerSentence(
  triggerType: string,
  name: string,
  cfg: TriggerConfigShape | null | undefined,
  lang: "en" | "zh"
): string {
  const callbackId = cfg?.callbackId?.trim() ?? "";
  const keywords = (cfg?.keywords ?? []).filter(Boolean);
  const say = (en: string, zh: string) => (lang === "zh" ? zh : en);

  switch (triggerType) {
    case "NEW_INCOMING_MESSAGE":
      return say("every time a customer sends a message to this WhatsApp number", "每当顾客发消息到这个 WhatsApp 号码");
    case "ACTION_CALLBACK":
      return callbackId
        ? say(`every time your ERP or Google Sheet sends the action “${callbackId}”`, `每当您的 ERP 或 Google 表格发出动作“${callbackId}”`)
        : keywords.length > 0
          ? say(`every time your ERP or Google Sheet sends one of these actions: ${keywords.join(", ")}`, `每当您的 ERP 或 Google 表格发出以下任一动作：${keywords.join("、")}`)
          : say("every time your ERP or Google Sheet sends an action — but no action id is filled in yet, so it will never fire", "每当您的 ERP 或 Google 表格发出动作时——但还没填动作代号，所以永远不会运行");
    case "WEBHOOK":
      return say(`every time your ERP or Google Sheet posts to Connect asking for “${name}”`, `每当您的 ERP 或 Google 表格向 Connect 指名要运行“${name}”`);
    case "TAG_ADDED":
      return keywords.length > 0
        ? say(`every time one of these tags is added to a contact: ${keywords.join(", ")}`, `每当联系人被加上以下任一标签：${keywords.join("、")}`)
        : say("every time ANY tag is added to a contact — by a person in the inbox, or by another automation", "每当联系人被加上任何标签——无论是同事在收件箱里加的，还是另一个自动化加的");
    case "DRIVER_EVENT":
      return say("every time a driver marks a delivery as on the way, arrived, delivered or failed", "每当司机把送货标记为在路上、已到达、已送达或失败");
    case "PAYMENT_RECEIVED":
      return say("every time a customer sends a payment receipt into the chat", "每当顾客在聊天里发来付款收据");
    case "CONTACT_FIELD_UPDATED":
      return say("every time a contact's details are changed", "每当联系人资料被修改");
    default: {
      const event = TRIGGER_LABEL[triggerType] ?? triggerType;
      return say(`on the “${event}” event`, `当“${event}”发生时`);
    }
  }
}

/** The trigger types the builder offers when creating an automation. */
export const CREATABLE_TRIGGERS: { value: string; label: string; hint: string }[] = [
  {
    value: "NEW_INCOMING_MESSAGE",
    label: "A customer messages us",
    hint: "Runs whenever someone writes to this WhatsApp number.",
  },
  {
    value: "ACTION_CALLBACK",
    label: "The ERP sends an action",
    hint: "Runs when the ERP / Sheet sends one exact action id, e.g. “To Send Delivery Date”.",
  },
  {
    value: "WEBHOOK",
    label: "The ERP calls this automation by name",
    hint: "Runs when the ERP posts to Connect asking for this automation.",
  },
  {
    value: "TAG_ADDED",
    label: "A tag is added to a contact",
    hint: "Runs when someone tags a contact in the inbox, or another flow tags them.",
  },
];

// ── Status wording ─────────────────────────────────────────────────

/** DRAFT/PUBLISHED + enabled → what the operator sees. */
export function statusLabel(enabled: boolean): string {
  return enabled ? "Live" : "Draft";
}

export function statusExplainer(enabled: boolean): string {
  return enabled
    ? "Running for real. Customers receive its messages."
    : "Saved but switched off. It never runs and no customer sees it.";
}

// ── The importer's description ─────────────────────────────────────

export interface ImportNote {
  /** The number the importer wrote into the description, if present. */
  approximations: number | null;
  /** Anything in the description that is not the boilerplate import sentence. */
  rest: string;
  /** True when this row's description is the Seampify import boilerplate. */
  imported: boolean;
}

const IMPORT_RE =
  /Imported from Seampify\s*\((\d+)\s*nodes?\s*\/\s*(\d+)\s*edges?\)\.?\s*(?:Draft for owner review\.?)?\s*(?:Approximations:\s*(\d+)\.?)?/i;

/**
 * Pull the machine-written bits out of `automation.description` so the card can
 * render a sentence instead of a log line. Anything the owner typed himself is
 * preserved in `rest` and shown as-is.
 */
export function parseImportNote(description?: string | null): ImportNote {
  const text = (description ?? "").trim();
  if (!text) return { approximations: null, rest: "", imported: false };
  const m = text.match(IMPORT_RE);
  if (!m) return { approximations: null, rest: text, imported: false };
  return {
    approximations: m[3] != null ? Number(m[3]) : null,
    rest: text.replace(IMPORT_RE, "").trim(),
    imported: true,
  };
}

// ── Flow gap analysis ──────────────────────────────────────────────

/**
 * One node, reduced to just the fields the gap analysis needs. The list page
 * asks Postgres for this shape instead of the whole graph — the largest live
 * flow is 184 nodes and the list renders every automation at once.
 */
export interface NodeProbe {
  /** node type */
  t?: string | null;
  /** assign node: member target */
  m?: string | null;
  /** assign node: department target */
  d?: string | null;
  /** send_template node: the template it sends */
  n?: string | null;
}

/** "blocks": the flow is not published with it (automations/actions.ts). */
export type GapSeverity = "blocks" | "stops" | "silent" | "partial";

export interface FlowGap {
  /** node type it came from — also the React key, and the words' key */
  key: string;
  count: number;
  severity: GapSeverity;
}

/**
 * What each unfinished node type actually does at runtime, checked against
 * `lib/automation/engine.ts`: `google_sheets`, `eval` and `jump_to_automation`
 * only log the step; the drip nodes only write a note on the contact; `delay`
 * pauses and nothing ever resumes it; `send_template` without a template has
 * nothing to send. The words are `checks` in the dictionary.
 */
const GAP_BY_TYPE: Record<string, GapSeverity> = {
  send_template: "blocks",
  delay: "stops",
  google_sheets: "silent",
  eval: "silent",
  jump_to_automation: "silent",
  add_to_drip: "partial",
  remove_from_drip: "partial",
};

/**
 * Which steps in this flow do not do the real thing. Computed from the saved
 * graph, so it stays true after the owner edits the flow — unlike the frozen
 * "Approximations: N" number the importer wrote into the description.
 */
export function findFlowGaps(probes: NodeProbe[]): FlowGap[] {
  const counts = new Map<string, number>();
  for (const p of probes) {
    const t = p?.t;
    if (!t) continue;
    if (t === "assign") {
      // An assign node runs for real — but only if it has somewhere to send the
      // conversation. The Seampify import could not map department ids, so the
      // imported ones came across with both targets empty.
      const hasTarget = Boolean(p.m?.trim()) || Boolean(p.d?.trim());
      if (!hasTarget) counts.set("assign", (counts.get("assign") ?? 0) + 1);
      continue;
    }
    // So does this one, once somebody has chosen what it sends.
    if (t === "send_template" && hasTemplate({ templateName: p.n })) continue;
    if (GAP_BY_TYPE[t]) counts.set(t, (counts.get(t) ?? 0) + 1);
  }

  const gaps: FlowGap[] = [];
  for (const [type, count] of counts) {
    gaps.push({ key: type, count, severity: type === "assign" ? "partial" : GAP_BY_TYPE[type] });
  }

  // What keeps the flow from being published first, then hard stops, silent no-ops, partial ones.
  const order: Record<GapSeverity, number> = { blocks: 0, stops: 1, silent: 2, partial: 3 };
  return gaps.sort(
    (a, b) => order[a.severity] - order[b.severity] || b.count - a.count
  );
}

// ── Counting for the publish confirmation ──────────────────────────

export interface SendSummary {
  /** steps that send the customer a WhatsApp message */
  messageSteps: number;
  /** steps that call an outside system for real */
  apiSteps: number;
}

const MESSAGE_TYPES = new Set([
  "send_text",
  "ask_buttons",
  "collect_input",
  "ai_agent_reply",
  "send_template",
]);

/** How much this flow will do to a customer, for the publish confirmation. */
export function summariseSends(probes: NodeProbe[]): SendSummary {
  let messageSteps = 0;
  let apiSteps = 0;
  for (const p of probes) {
    const t = p?.t;
    if (!t) continue;
    if (MESSAGE_TYPES.has(t)) messageSteps++;
    else if (t === "call_rest_api") apiSteps++;
  }
  return { messageSteps, apiSteps };
}
