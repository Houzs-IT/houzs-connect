import { DELIVERY, WATCH } from "../stages";
import type { FlowEdge, FlowGraph, FlowNode } from "../types";
import type { SeedForm } from "./types";

/**
 * Copy, forms and the graph shared by the delivery-date flows (New Delivery and
 * New Amend). The two are the same conversation — confirm or amend a date, then
 * balance / property / disposal — reached from a different entry context (a
 * fresh delivery vs an ERP-initiated reschedule), so they differ only in the
 * opening message. Keeping one graph builder here stops the customer copy and
 * the branch wiring from drifting between them.
 *
 * Message copy follows the owner-approved Seampify wording with the locked
 * rebuild changes (docs/connect-rebuild-spec.zh.md). Company-specific values are
 * variables the ERP fills per company/contact — {company_signature},
 * {bank_block}, {disposal_block} — never literals here; the bank block carries
 * an account number and this repo must not hold one.
 */

// Spec section 4, mandatory change 1 — "exactly one day before".
export const CONFIRM_THANKS = `Thank you for confirming! We will contact you again exactly *one* day before your delivery to confirm the driver information and expected arrival time.`;

// The same thanks naming the date the customer just confirmed: {proposed_date} is
// the date(s) on the opener they tapped, pinned on the run when the ERP sent it
// (order-pin.ts PROPOSED_DATE_KEY). A run with none pinned (started before this
// existed, or a send without a date) keeps the plain CONFIRM_THANKS — a literal
// "{proposed_date}" must never reach a customer.
export const CONFIRM_THANKS_DATED = `Thank you for confirming your delivery on *{proposed_date}*! We will contact you again exactly *one* day before your delivery to confirm the driver information and expected arrival time.`;

// Replies to a tap on an opener that a NEWER send has replaced (engine.ts
// answerStaleTap) — sent by the engine, not a graph node, because the run the
// tapped message belonged to is superseded and never resumes. Owner-approved
// copy, 2026-12-14. {proposed_date} is the LATEST send's date.
//  - *_PENDING: the latest opener is still unanswered → point the customer at it.
//  - *_CONFIRMED: they already confirmed on the latest opener → nothing to do.
// The SERVICE pair is the same for a Service Case leg (a visit, not a delivery).
export const STALE_TAP_PENDING = `Thank you for your reply! Please note that this delivery date has since been updated.

📅 Latest Delivery Date: *{proposed_date}*

Kindly tap *"Confirm Date"* or *"Amend Date"* on our latest message above to proceed 👆`;
export const STALE_TAP_CONFIRMED = `Thank you! Your delivery has already been confirmed for *{proposed_date}*, so no further action is needed. If you need any changes, please reply here and our team will assist you.`;
export const STALE_TAP_PENDING_SERVICE = `Thank you for your reply! Please note that this date has since been updated.

📅 Latest Date: *{proposed_date}*

Kindly tap *"Confirm Date"* or *"Amend Date"* on our latest message above to proceed 👆`;
export const STALE_TAP_CONFIRMED_SERVICE = `Thank you! Your appointment has already been confirmed for *{proposed_date}*, so no further action is needed. If you need any changes, please reply here and our team will assist you.`;

// To a voice note, a sticker or the like sent where a typed question waits for words
// (../ask-to-type.ts). Owner-approved copy, 2026-12-28. "In a single message": the first
// message with words in it is the whole answer.
export const ASK_TO_TYPE = `Sorry, we can only read typed answers here. Please type your answer in a single message.`;

export const BALANCE = `As an update, our system detected that there is a balance payment for your order(s).

Kindly complete the payment so we can proceed with your delivery as planned.

{bank_block}

💵 Amount Due: RM {amount}

Please send the payment slip here once done — we'll verify and secure your delivery slot right away 🚚`;

export const PROPERTY_INTRO = `To help smoothen your delivery process, we'll need to collect a few details ⬇️`;

// Fallback when the "Property Details" Flow form is not published on Meta (the
// send_form node then skips): the same four answers are collected with buttons
// and one text reply — the sheet-era wording, approved copy 2026-09-20. Each
// answer lands on the SAME contact fields the form writes (house_type,
// delivery_purpose, need_disposal, disposal_item), so prop_router and the ERP
// read one shape whichever path ran.
export const ASK_HOUSE = `${PROPERTY_INTRO}

May I know which type of property you're staying in?`;
export const ASK_PURPOSE = `Next, may I know what this delivery is for?`;
export const ASK_DISPOSAL = `Understood 👍

Do you need our team to dispose of any old items during delivery?`;
export const ASK_DISPOSAL_ITEM = `Sure, could you please tell us what item you'd like to dispose of?

Please reply in a single message to proceed.`;

export const GENERIC_ACK = `Thank you for letting us know. We'll take note of your situation and plan accordingly.`;

export const DISPOSAL_FEE = `Noted on your request. Please see our disposal fee details below:

{disposal_block}

✨ {company_signature} Special: Purchase 1 new bedframe set from us, and we will provide FREE disposal for your old bedframe set!

Note: Free disposal applies to bedframe sets only. Disposal charges still apply for sofas.

We'll take note of your request and arrange the schedule accordingly. Thank you!`;

// Spec section 7 — locked copy, verbatim.
export const LOCKED = `Your delivery date is already confirmed and locked in. 🔒

To make any changes, please reply here and our team will assist you — kindly note that a change within 3 days of the confirmed date may incur an RM150 late cancellation fee.

Thank you for your understanding!`;

// Storage fee (postpone > 30 days) AND the new Late Cancellation Fee (spec 7).
export const AMEND_START = `No problem! We can help you reschedule.

📌 _Note:_
_A storage fee of RM150 per month applies if delivery is postponed more than 30 days from the original scheduled date. Separately, once a delivery date is confirmed, a change made within 3 days of that date (reschedule or cancellation), or a cancellation due to non-payment, may incur an RM150 late cancellation fee._

To help us coordinate your new delivery slot, please let us know the reason for the change:`;

export const CHOOSE_DATE = `Please choose your desired delivery date.

_Once you submit your preferred date, our team will review and plan according to our current delivery schedule._

📌 _Important: once the final date is confirmed, it cannot be amended or cancelled. Please ensure the site is ready and someone is available to avoid additional charges (re-delivery or extra storage fees)._`;

// Fallback when the "New Delivery Date" Flow form is not published on Meta (the
// send_form node then skips): the customer types the date instead, and the same
// confirmation step reads it back. Same DD/MM/YYYY the form's DatePicker shows.
export const TYPE_DATE = `Please type your preferred new delivery date in the format DD/MM/YYYY (for example 20/10/2026).`;

export const CONFIRM_NEW_DATE = `*Delivery Confirmation*

For your sales order *{ref_1}*, is this the correct desired date?

📅 New Delivery Date: *{amended_delivery_date}*`;

export const AMEND_SUBMITTED = `Thank you for submitting your desired delivery date! Our system will now review your request and plan accordingly. Once our system has scheduled the trip, we will contact you again to officially confirm the final delivery date.`;

// Quick-reply labels on the opener TEMPLATE. A template tap is reported by the
// webhook as its payload-or-text, so these double as the edge branch values —
// keep them identical to the approved template's button labels.
export const OPENER_CONFIRM_BTN = "Confirm Date";
export const OPENER_AMEND_BTN = "Amend Date";
/* The multi-order openers' quick replies as the sheet-era flows named them
   ("Confirm All Dates" / "Amend Date(s)"). A template tap reports its LABEL, and
   the Meta template, not this graph, decides the label — so every opener node
   carries edges for BOTH spellings and the first live tap tells which fired.
   An unknown label falls to the node's default edge (nextNodeId), which for an
   opener is the Confirm branch; the extra edges make that fallback unnecessary. */
export const OPENER_CONFIRM_ALL_BTN = "Confirm All Dates";
export const OPENER_AMEND_ANY_BTN = "Amend Date(s)";

/** One approved opener template + its positional parameters, in order. */
export interface OpenerTemplate {
  templateName: string;
  params: string[];
}

/** The openers for 2, 3 and 4+ orders. Keys = the `order_total` the ERP sends
 *  ("2", "3"; anything else that is not "1" / unset → "4"). */
export type OpenerFamily = Partial<Record<"2" | "3" | "4", OpenerTemplate>>;

// Forms both flows send. `key` is the local handle the graph references; the
// seed resolves it to the published form row id. The three `select` questions
// are dropdowns whose choices are EXACTLY the values the button fallback writes
// (house_landed …, purpose_new …, disposal_yes …) and prop_router matches on —
// the first published Flow had no options, the customer typed "condo" / "new
// in" / "no", and prop_router matched nothing (owner, 2026-10-08). The three
// are REQUIRED (owner, 2026-10-09): a blank house_type would send the run down
// the button fallback again. The last question stays a typed, optional answer.
export const PROPERTY_FORM_KEY = "property_details";
export const DATE_FORM_KEY = "new_delivery_date";

export const SHARED_FORMS: SeedForm[] = [
  {
    key: PROPERTY_FORM_KEY,
    name: "Property Details",
    fields: [
      {
        key: "house_type",
        label: "Property type",
        type: "select",
        options: ["Landed", "Condo", "Apartment"],
        required: true,
      },
      {
        key: "delivery_purpose",
        label: "What is this delivery for?",
        type: "select",
        options: ["Move-in New House", "Replace Furniture"],
        required: true,
      },
      { key: "need_disposal", label: "Dispose of old items?", type: "select", options: ["Yes", "No"], required: true },
      { key: "disposal_item", label: "Items to dispose (if any)", type: "text" },
    ],
  },
  {
    key: DATE_FORM_KEY,
    name: "New Delivery Date",
    // Required too (owner, 2026-10-09): an empty date would come back as an
    // amend with nothing to reschedule to.
    fields: [{ key: "amended_delivery_date", label: "Preferred delivery date", type: "date", required: true }],
  },
];

/**
 * A one-shot "send one approved template, then stop" graph: trigger ->
 * send_template -> end. The template carries the real wording (sent by name via
 * the send_template node); `message` is the DEMO/inbox preview. `params` are the
 * contact-field placeholders filling the template's {{1}}, {{2}}, … IN ORDER —
 * each must match an attribute key the ERP injects on the trigger. Button-less
 * templates only (reminders, driver info, delivery-completed); a template with
 * Confirm/Amend buttons needs the delivery graph instead.
 */
export function buildTemplateSendGraph(opts: {
  templateName: string;
  params: string[];
  message: string;
  /** When set, add an add_tag node after the send (before end) that tags the
   *  contact — e.g. "service" so the inbox can filter service-case customers. */
  tag?: string;
  /**
   * When set, the send becomes job-type-aware: a Service Case leg (the ERP sets
   * `service_job` on those sends) goes to this service template with its own
   * params/copy; a normal send (no service_job) keeps the default template
   * UNCHANGED. Used by Houzs's reminders so a pickup/inspection leg no longer
   * reads as a "delivery". The service template is Houzs-only, so this variant
   * is NOT given to 2990 (templateGaps would skip it).
   */
  service?: { templateName: string; params: string[]; message: string };
}): FlowGraph {
  if (opts.service) {
    const nodes: FlowNode[] = [
      { id: "trigger", type: "trigger", data: {}, x: 40, y: 120 },
      // Routes on service_job PRESENCE — correct only while service_job is set iff
      // this send is a service-case leg. The ERP webhook MERGES attributes
      // (dispatch.ts) and a prior Service Arrangement leaves service_job on the
      // contact, so the ERP must send service_job empty on an SO reminder to clear
      // it; otherwise an SO reminder for a past service-case customer would
      // misroute here. (ERP go-live prerequisite.)
      {
        id: "job_router",
        type: "criteria_router",
        x: 200,
        y: 120,
        data: { rules: [{ branch: "service", field: "service_job", op: "set" }] },
      },
      {
        id: "send",
        type: "send_template",
        x: 420,
        y: 220,
        data: { templateName: opts.templateName, templateLang: "en", templateParams: opts.params, message: opts.message },
      },
      {
        id: "svc_send",
        type: "send_template",
        x: 420,
        y: 20,
        data: {
          templateName: opts.service.templateName,
          templateLang: "en",
          templateParams: opts.service.params,
          message: opts.service.message,
        },
      },
    ];
    const edges: FlowEdge[] = [
      { from: "trigger", to: "job_router" },
      { from: "job_router", to: "svc_send", branch: "service" },
      { from: "job_router", to: "send", branch: "default" },
    ];
    if (opts.tag) {
      nodes.push({ id: "tag", type: "add_tag", x: 640, y: 120, data: { tag: opts.tag } });
      nodes.push({ id: "done", type: "end", x: 860, y: 120, data: {} });
      edges.push({ from: "send", to: "tag" }, { from: "svc_send", to: "tag" }, { from: "tag", to: "done" });
    } else {
      nodes.push({ id: "done", type: "end", x: 640, y: 120, data: {} });
      edges.push({ from: "send", to: "done" }, { from: "svc_send", to: "done" });
    }
    return { nodes, edges };
  }

  const nodes: FlowNode[] = [
    { id: "trigger", type: "trigger", data: {}, x: 40, y: 120 },
    {
      id: "send",
      type: "send_template",
      x: 240,
      y: 120,
      data: {
        templateName: opts.templateName,
        templateLang: "en",
        templateParams: opts.params,
        message: opts.message,
      },
    },
  ];
  const edges: FlowEdge[] = [{ from: "trigger", to: "send" }];
  if (opts.tag) {
    nodes.push({ id: "tag", type: "add_tag", x: 460, y: 120, data: { tag: opts.tag } });
    nodes.push({ id: "done", type: "end", x: 680, y: 120, data: {} });
    edges.push({ from: "send", to: "tag" }, { from: "tag", to: "done" });
  } else {
    nodes.push({ id: "done", type: "end", x: 460, y: 120, data: {} });
    edges.push({ from: "send", to: "done" });
  }
  return { nodes, edges };
}

/** The delivery graph's first node after its trigger; a graph that embeds this
 *  one without the trigger (postpone.ts) routes here. */
export const DELIVERY_ENTRY = "tag_awaiting";

/**
 * The shared delivery-date graph: a Confirm / Amend fork, the confirm tail
 * (thanks -> balance? -> Property Details form -> disposal fee / ack) and the
 * amend sub-flow (confirm-lock guard -> reason -> new-date form -> re-confirm ->
 * submit). `opening` is the one message that differs between the flows. The
 * Confirm / Amend decision is POSTed to the ERP via {callback_url} (injected on
 * the trigger payload) — no ERP host or key is written here.
 *
 * The ERP's /api/chat-callback contract (Houzs-ERP backend/src/routes/chatCallback.ts):
 *   headers  X-Chat-Key = the ERP's CHAT_CALLBACK_KEY — here `{secret:ERP_CALLBACK_KEY}`,
 *            resolved by rest.ts from the Worker secret of that name, never from
 *            a contact attribute (an attribute is visible in the Contacts UI).
 *   body     { callback_id, event: "confirm"|"amend", ref, refs, phone, delivery_date?, reason?, note? }
 *   ref      = ref_1 as the ERP sent it (doc_no OR AutoCount number; the ERP resolves both)
 *   refs     = {refs_all}, every bundled order comma-joined — one tap answers for all of them
 *   callback_id = "{run_id}-<event>": the same on a retry of this run's step, different
 *            per conversation, so the ERP's duplicate probe keys on it.
 * The ERP answers {ok:true, recorded:true, applied:false}: it RECORDS the tap, a human
 * applies the date. callback_url is injected by the ERP per send.
 */
export const ERP_CALLBACK_HEADERS = JSON.stringify({ "X-Chat-Key": "{secret:ERP_CALLBACK_KEY}" });

export function buildDeliveryGraph(opts: {
  opening: string;
  openerTemplate: string;
  openerParams: string[];
  formIds: Record<string, string>;
  /** Multi-order openers. Omitted = the single template serves every count. */
  openers?: OpenerFamily;
}): FlowGraph {
  const { opening, openerTemplate, openerParams, formIds, openers } = opts;
  const openerNode = (id: string, x: number, y: number, templateName: string, params: string[]): FlowNode => ({
    // Business-initiated first message -> an approved template (the only
    // thing Meta delivers to open a conversation). LIVE sends via the
    // template path; DEMO records `opening` + the buttons so the simulator
    // stays tappable. The run pauses for the Confirm / Amend tap.
    id,
    type: "send_template",
    x,
    y,
    data: {
      templateName,
      templateLang: "en",
      templateParams: params,
      message: opening,
      buttons: [
        { id: OPENER_CONFIRM_BTN, label: OPENER_CONFIRM_BTN },
        { id: OPENER_AMEND_BTN, label: OPENER_AMEND_BTN },
      ],
    },
  });
  // Every opener's taps go to the same two places; both label spellings.
  const openerEdges = (id: string): FlowEdge[] => [
    { from: id, to: "set_confirm", branch: OPENER_CONFIRM_BTN },
    { from: id, to: "set_confirm", branch: OPENER_CONFIRM_ALL_BTN },
    { from: id, to: "amend_guard", branch: OPENER_AMEND_BTN },
    { from: id, to: "amend_guard", branch: OPENER_AMEND_ANY_BTN },
  ];
  const multi = (["2", "3", "4"] as const).filter((k) => openers?.[k]);
  const openerNodes: FlowNode[] = [
    openerNode("ask_date", 240, 320, openerTemplate, openerParams),
    ...multi.map((k, i) => openerNode(`ask_date_${k}`, 240, 480 + i * 160, openers![k]!.templateName, openers![k]!.params)),
  ];
  // With a family, the ERP's order_total picks the template: "1" / unset →
  // the single-order opener; "2", "3" → theirs; anything else (4, 5, …) →
  // the 4+ template, which prints the first three and "you have N orders".
  const countRouter: FlowNode[] = multi.length
    ? [{
        id: "count_router",
        type: "criteria_router",
        x: 140,
        y: 320,
        data: {
          rules: [
            { branch: "one", field: "order_total", op: "unset" },
            { branch: "one", field: "order_total", op: "eq", value: "1" },
            ...multi.filter((k) => k !== "4").map((k) => ({ branch: `n${k}`, field: "order_total", op: "eq" as const, value: k })),
          ],
        },
      }]
    : [];
  const openerWiring: FlowEdge[] = multi.length
    ? [
        { from: "trigger", to: DELIVERY_ENTRY },
        { from: DELIVERY_ENTRY, to: "count_router" },
        { from: "count_router", to: "ask_date", branch: "one" },
        ...multi.filter((k) => k !== "4").map((k) => ({ from: "count_router", to: `ask_date_${k}`, branch: `n${k}` })),
        { from: "count_router", to: openers?.["4"] ? "ask_date_4" : "ask_date", branch: "default" },
        ...openerNodes.flatMap((n) => openerEdges(n.id)),
      ]
    : [{ from: "trigger", to: DELIVERY_ENTRY }, { from: DELIVERY_ENTRY, to: "ask_date" }, ...openerEdges("ask_date")];
  return {
    nodes: [
      { id: "trigger", type: "trigger", data: {}, x: 40, y: 320 },
      // Before the opener (which pauses for the tap): the date is now with the customer.
      { id: DELIVERY_ENTRY, type: "add_tag", x: 90, y: 320, data: { tag: DELIVERY.awaiting } },
      ...countRouter,
      ...openerNodes,

      // ── Confirm branch ──
      { id: "set_confirm", type: "set_attribute", x: 480, y: 120, data: { key: "button_status", value: "Confirm" } },
      { id: "set_done", type: "set_attribute", x: 700, y: 120, data: { key: "delivery_message_status_1", value: "Done Scheduling" } },
      { id: "tag_sched", type: "add_tag", x: 920, y: 120, data: { tag: DELIVERY.confirmed } },
      {
        id: "cb_confirm",
        type: "call_rest_api",
        x: 1140,
        y: 120,
        data: {
          method: "POST",
          url: "{callback_url}",
          headers: ERP_CALLBACK_HEADERS,
          body: `{"callback_id":"{run_id}-confirm","event":"confirm","ref":"{ref_1}","refs":"{refs_all}","phone":"{phone}","note":"source=connect"}`,
        },
      },
      {
        id: "thanks_router",
        type: "criteria_router",
        x: 1250,
        y: 120,
        data: { rules: [{ branch: "dated", field: "proposed_date", op: "set" }] },
      },
      { id: "thanks_confirm", type: "send_text", x: 1360, y: 120, data: { message: CONFIRM_THANKS } },
      { id: "thanks_confirm_dated", type: "send_text", x: 1360, y: 20, data: { message: CONFIRM_THANKS_DATED } },
      {
        id: "bal_router",
        type: "criteria_router",
        x: 1580,
        y: 120,
        data: { rules: [{ branch: "has_balance", field: "amount", op: "set" }] },
      },
      { id: "bal_msg", type: "send_text", x: 1800, y: 40, data: { message: BALANCE } },
      { id: "tag_balance", type: "add_tag", x: 2020, y: 40, data: { tag: WATCH.balanceDue } },
      {
        id: "send_property",
        type: "send_form",
        x: 2240,
        y: 120,
        data: { formId: formIds[PROPERTY_FORM_KEY], flowCta: "Share details", message: PROPERTY_INTRO },
      },
      {
        id: "prop_router",
        type: "criteria_router",
        x: 2460,
        y: 120,
        data: {
          rules: [
            { branch: "newhouse", field: "delivery_purpose", op: "eq", value: "Move-in New House" },
            { branch: "disposal", field: "need_disposal", op: "eq", value: "Yes" },
          ],
        },
      },
      { id: "disposal_fee", type: "send_text", x: 2680, y: 40, data: { message: DISPOSAL_FEE } },
      { id: "generic_ack", type: "send_text", x: 2680, y: 200, data: { message: GENERIC_ACK } },
      // The Property Details answers → ERP /api/chat-callback event "property",
      // so the board's Building Type / New House-Replacement / Disposal columns
      // fill in. Fires after the answers are collected, on BOTH tails (new-house
      // ack and the disposal-fee notice). A field the customer did not give
      // interpolates to its literal "{key}" (vars.ts) — the ERP treats that as
      // blank, and disposal_item is only read when need_disposal is "Yes".
      {
        id: "cb_property",
        type: "call_rest_api",
        x: 2900,
        y: 120,
        data: {
          method: "POST",
          url: "{callback_url}",
          headers: ERP_CALLBACK_HEADERS,
          body: `{"callback_id":"{run_id}-property","event":"property","ref":"{ref_1}","refs":"{refs_all}","phone":"{phone}","house_type":"{house_type}","delivery_purpose":"{delivery_purpose}","need_disposal":"{need_disposal}","disposal_item":"{disposal_item}","note":"source=connect"}`,
        },
      },
      { id: "confirm_end", type: "end", x: 3120, y: 120, data: {} },

      // ── Property questions without the Flow form (see ASK_HOUSE) ──
      // The form, when published, writes house_type; when it was skipped the
      // field is still empty (the ERP resets nothing here, but a form answer is
      // the only writer) and the buttons take over.
      {
        id: "prop_have_router",
        type: "criteria_router",
        x: 2350,
        y: 320,
        data: { rules: [{ branch: "have", field: "house_type", op: "set" }] },
      },
      {
        id: "ask_house",
        type: "ask_buttons",
        x: 2350,
        y: 460,
        data: {
          message: ASK_HOUSE,
          buttons: [
            { id: "landed", label: "Landed" },
            { id: "condo", label: "Condo" },
            { id: "apartment", label: "Apartment" },
          ],
        },
      },
      { id: "house_landed", type: "set_attribute", x: 2560, y: 400, data: { key: "house_type", value: "Landed" } },
      { id: "house_condo", type: "set_attribute", x: 2560, y: 460, data: { key: "house_type", value: "Condo" } },
      { id: "house_apartment", type: "set_attribute", x: 2560, y: 520, data: { key: "house_type", value: "Apartment" } },
      {
        id: "ask_purpose",
        type: "ask_buttons",
        x: 2780,
        y: 460,
        data: {
          message: ASK_PURPOSE,
          buttons: [
            { id: "newhouse", label: "✨ Move-in New House" },
            { id: "replace", label: "🔁 Replace Furniture" },
          ],
        },
      },
      { id: "purpose_new", type: "set_attribute", x: 3000, y: 400, data: { key: "delivery_purpose", value: "Move-in New House" } },
      { id: "purpose_replace", type: "set_attribute", x: 3000, y: 520, data: { key: "delivery_purpose", value: "Replace Furniture" } },
      {
        id: "ask_disposal",
        type: "ask_buttons",
        x: 3220,
        y: 520,
        data: {
          message: ASK_DISPOSAL,
          buttons: [
            { id: "yes", label: "Yes" },
            { id: "no", label: "No" },
          ],
        },
      },
      { id: "disposal_yes", type: "set_attribute", x: 3440, y: 460, data: { key: "need_disposal", value: "Yes" } },
      { id: "disposal_no", type: "set_attribute", x: 3440, y: 580, data: { key: "need_disposal", value: "No" } },
      { id: "ask_item", type: "collect_input", x: 3660, y: 460, data: { message: ASK_DISPOSAL_ITEM, saveTo: "disposal_item" } },

      // ── Amend branch ──
      {
        id: "amend_guard",
        type: "criteria_router",
        x: 480,
        y: 520,
        data: { rules: [{ branch: "locked", field: "button_status", op: "eq", value: "Confirm" }] },
      },
      { id: "locked_msg", type: "send_text", x: 700, y: 420, data: { message: LOCKED } },
      { id: "locked_end", type: "end", x: 920, y: 420, data: {} },
      { id: "set_amend", type: "set_attribute", x: 700, y: 620, data: { key: "button_status", value: "Amend" } },
      { id: "set_amend_flag", type: "set_attribute", x: 920, y: 620, data: { key: "date_amended", value: "true" } },
      {
        id: "ask_reason",
        type: "ask_buttons",
        x: 1140,
        y: 620,
        data: {
          message: AMEND_START,
          buttons: [
            { id: "renovation", label: "Renovation Delay" },
            { id: "date_unavail", label: "Date Unavailable" },
          ],
        },
      },
      { id: "reason_reno", type: "set_attribute", x: 1360, y: 540, data: { key: "amend_date_reason", value: "Renovation Delay" } },
      { id: "reason_unavail", type: "set_attribute", x: 1360, y: 700, data: { key: "amend_date_reason", value: "Date Unavailable" } },
      {
        id: "ask_new_date",
        type: "send_form",
        x: 1580,
        y: 620,
        data: { formId: formIds[DATE_FORM_KEY], flowCta: "Choose date", message: CHOOSE_DATE },
      },
      // The form writes amended_delivery_date when it is published and the
      // customer submits it. When it is NOT published (send_form skips) or the
      // customer declined the date, the field is empty and we ask in text.
      {
        id: "date_router",
        type: "criteria_router",
        x: 1690,
        y: 620,
        data: { rules: [{ branch: "have_date", field: "amended_delivery_date", op: "set" }] },
      },
      {
        id: "type_new_date",
        type: "collect_input",
        x: 1690,
        y: 760,
        data: { message: TYPE_DATE, saveTo: "amended_delivery_date" },
      },
      // "No" on the confirmation clears the date before asking again, or the
      // router would hand the rejected date straight back to the confirmation.
      { id: "clear_new_date", type: "set_attribute", x: 1800, y: 760, data: { key: "amended_delivery_date", value: "" } },
      {
        id: "confirm_new_date",
        type: "ask_buttons",
        x: 1800,
        y: 620,
        data: {
          message: CONFIRM_NEW_DATE,
          buttons: [
            { id: "yes", label: "Yes" },
            { id: "no", label: "No" },
          ],
        },
      },
      { id: "set_pending", type: "set_attribute", x: 2020, y: 620, data: { key: "delivery_message_status_1", value: "Pending Reschedule" } },
      { id: "tag_resched", type: "add_tag", x: 2240, y: 620, data: { tag: DELIVERY.pendingReschedule } },
      {
        id: "cb_amend",
        type: "call_rest_api",
        x: 2460,
        y: 620,
        data: {
          method: "POST",
          url: "{callback_url}",
          headers: ERP_CALLBACK_HEADERS,
          body: `{"callback_id":"{run_id}-amend","event":"amend","ref":"{ref_1}","refs":"{refs_all}","phone":"{phone}","delivery_date":"{amended_delivery_date}","reason":"{amend_date_reason}","note":"source=connect"}`,
        },
      },
      { id: "amend_submitted", type: "send_text", x: 2680, y: 620, data: { message: AMEND_SUBMITTED } },
      { id: "amend_end", type: "end", x: 2900, y: 620, data: {} },
    ],
    edges: [
      ...openerWiring,

      // Confirm
      { from: "set_confirm", to: "set_done" },
      { from: "set_done", to: "tag_sched" },
      { from: "tag_sched", to: "cb_confirm" },
      { from: "cb_confirm", to: "thanks_router" },
      { from: "thanks_router", to: "thanks_confirm_dated", branch: "dated" },
      { from: "thanks_router", to: "thanks_confirm", branch: "default" },
      { from: "thanks_confirm", to: "bal_router" },
      { from: "thanks_confirm_dated", to: "bal_router" },
      { from: "bal_router", to: "bal_msg", branch: "has_balance" },
      { from: "bal_router", to: "send_property", branch: "default" },
      { from: "bal_msg", to: "tag_balance" },
      { from: "tag_balance", to: "send_property" },
      { from: "send_property", to: "prop_have_router" },
      { from: "prop_have_router", to: "prop_router", branch: "have" },
      { from: "prop_have_router", to: "ask_house", branch: "default" },
      { from: "ask_house", to: "house_landed", branch: "landed" },
      { from: "ask_house", to: "house_condo", branch: "condo" },
      { from: "ask_house", to: "house_apartment", branch: "apartment" },
      { from: "house_landed", to: "ask_purpose" },
      { from: "house_condo", to: "ask_purpose" },
      { from: "house_apartment", to: "ask_purpose" },
      { from: "ask_purpose", to: "purpose_new", branch: "newhouse" },
      { from: "ask_purpose", to: "purpose_replace", branch: "replace" },
      { from: "purpose_new", to: "prop_router" },
      { from: "purpose_replace", to: "ask_disposal" },
      { from: "ask_disposal", to: "disposal_yes", branch: "yes" },
      { from: "ask_disposal", to: "disposal_no", branch: "no" },
      { from: "disposal_yes", to: "ask_item" },
      { from: "ask_item", to: "prop_router" },
      { from: "disposal_no", to: "prop_router" },
      { from: "prop_router", to: "generic_ack", branch: "newhouse" },
      { from: "prop_router", to: "disposal_fee", branch: "disposal" },
      { from: "prop_router", to: "generic_ack", branch: "default" },
      { from: "disposal_fee", to: "cb_property" },
      { from: "generic_ack", to: "cb_property" },
      { from: "cb_property", to: "confirm_end" },

      // Amend
      { from: "amend_guard", to: "locked_msg", branch: "locked" },
      { from: "amend_guard", to: "set_amend", branch: "default" },
      { from: "locked_msg", to: "locked_end" },
      { from: "set_amend", to: "set_amend_flag" },
      { from: "set_amend_flag", to: "ask_reason" },
      { from: "ask_reason", to: "reason_reno", branch: "renovation" },
      { from: "ask_reason", to: "reason_unavail", branch: "date_unavail" },
      { from: "reason_reno", to: "ask_new_date" },
      { from: "reason_unavail", to: "ask_new_date" },
      { from: "ask_new_date", to: "date_router" },
      { from: "date_router", to: "confirm_new_date", branch: "have_date" },
      { from: "date_router", to: "type_new_date", branch: "default" },
      { from: "type_new_date", to: "confirm_new_date" },
      { from: "confirm_new_date", to: "set_pending", branch: "yes" },
      { from: "confirm_new_date", to: "clear_new_date", branch: "no" },
      { from: "clear_new_date", to: "ask_new_date" },
      { from: "set_pending", to: "tag_resched" },
      { from: "tag_resched", to: "cb_amend" },
      { from: "cb_amend", to: "amend_submitted" },
      { from: "amend_submitted", to: "amend_end" },
    ],
  };
}
