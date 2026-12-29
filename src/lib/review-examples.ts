// What the store review account is shown on the screens whose real rows belong to
// every company or to an outside service (lib/store-review.ts): the webhook log,
// the AI Connector, access requests, files, numbers and approved templates. Made
// up here, so the real tables are never read for it. The screens are the staff's
// own; what their buttons do for this account is each action's first line
// (lib/review-writes.ts).

import { reviewNumbers } from "@/lib/review-standins";
import type { AccessRequest } from "@/lib/access-requests";
import type { AiDraftView } from "@/components/inbox/AiDrafts";
import type { AiActionView } from "@/app/(app)/ai-actions/AiActionsList";
import type { NumbersView } from "@/app/(app)/settings/(center)/numbers/actions";
import type { BusinessProfile } from "@/lib/whatsapp/profile-limits";
import { ACTION_TTL_MS, HIGH_SWITCH, MAIN_SWITCH, MODULE_LABELS, moduleSwitchKey, switchName, type Switches } from "@/lib/mcp/actions";
import { ALL_PAGES_MAX_ROWS } from "@/lib/mcp/all-pages";
import type { AdminOverview, MyConnector, SwitchHistoryPage } from "@/lib/mcp/admin";
import { FILE_MAX_BYTES, PART_MAX_BYTES } from "@/lib/mcp/file-parts";
import { DEFAULT_SUBSCRIPTION, thresholdsForDisplay } from "@/lib/mcp/proactive";
import { SCHEDULE_WORDS, type MyBriefSettings } from "@/lib/mcp/proactive-run";
import { RATE_LIMITS } from "@/lib/mcp/round3";
import { allSwitchKeys, switchRows } from "@/lib/mcp/switch-rows";
import { catalogCounts, WRITE_MODULES } from "@/lib/mcp/write-catalog";
import { demoTemplates } from "@/lib/whatsapp/demo-templates";
import { countPlaceholders } from "@/lib/whatsapp/templates";

type Me = { companyId: string; id: string; name: string; email: string };

const HOUR = 3600_000;
const ago = (hours: number) => new Date(Date.now() - hours * HOUR);
const isoAgo = (hours: number) => ago(hours).toISOString();

// ── Logs -> Webhooks ────────────────────────────────────────────────────────
const whatsapp = (value: Record<string, unknown>) => ({
  entry: [{ changes: [{ value: { metadata: { display_phone_number: "600000000000" }, ...value } }] }],
});
const from = (name: string, phone: string) => ({ contacts: [{ profile: { name }, wa_id: phone }] });

export type ReviewWebhook = { id: string; source: string; eventType: string | null; processed: boolean; payload: unknown; createdAt: Date };
export const reviewWebhooks = (): ReviewWebhook[] => [
  { id: "demo_hook_1", source: "whatsapp", eventType: "handled:1|sig:valid", processed: true, createdAt: ago(1), payload: whatsapp({ ...from("Demo Customer One (demo)", "600000000001"), messages: [{ type: "text", text: { body: "Thursday afternoon please." } }] }) },
  { id: "demo_hook_2", source: "whatsapp", eventType: "handled:0 status-only|sig:valid", processed: true, createdAt: ago(2), payload: whatsapp({ statuses: [{ status: "delivered", recipient_id: "600000000002" }] }) },
  { id: "demo_hook_3", source: "erp", eventType: null, processed: true, createdAt: ago(5), payload: { name: "Demo Customer Three (demo)", phone: "600000000003", automation: "Welcome flow (demo)" } },
  { id: "demo_hook_4", source: "driver", eventType: null, processed: true, createdAt: ago(6), payload: { name: "Demo Customer Three (demo)", phone: "600000000003", event: "DELIVERED" } },
  { id: "demo_hook_5", source: "whatsapp", eventType: "ignored:no-entry|sig:valid", processed: true, createdAt: ago(8), payload: { note: "Invented (demo)" } },
  { id: "demo_hook_6", source: "whatsapp", eventType: "rejected:signature-invalid", processed: false, createdAt: ago(26), payload: { note: "Invented (demo)" } },
];

/** The Logs menu's "by source" counts. */
export const reviewWebhookCounts = () => {
  const rows = reviewWebhooks();
  return [...new Set(rows.map((r) => r.source))].map((source) => ({ source, n: rows.filter((r) => r.source === source).length }));
};

// ── AI Connector and AI actions ─────────────────────────────────────────────
const APP = "Demo assistant (demo)";
/** No such address exists: nothing can be connected to the demo company. */
export const REVIEW_CONNECTOR_URL = "https://connector.example.invalid/api/mcp";

const SWITCHES: Switches = { main: true, high: true, modules: { inbox: true, contacts: true } };

export function reviewConnector(me: Me): { mine: MyConnector; overview: AdminOverview; brief: MyBriefSettings } {
  const company = "Demo Company";
  const person = { email: "demo-colleague-1@example.invalid", name: "Demo Colleague One (demo)" };
  const counts = catalogCounts().perModule;
  return {
    mine: { allowed: true, isAdmin: true, pendingSince: null, declinedOn: null, apps: [{ tokenId: "demo_app_1", app: APP, connectedAt: isoAgo(72), lastUsedAt: isoAgo(3) }] },
    overview: {
      stats: { connectedPeople: 1, callsToday: 2, refusedToday: 1, waiting: 1 },
      limits: { perMinute: RATE_LIMITS.perMinute, exportRows: ALL_PAGES_MAX_ROWS, partMB: PART_MAX_BYTES / 1024 / 1024, fileMaxMB: FILE_MAX_BYTES / 1024 / 1024 },
      requests: [{ id: "demo_request", email: "demo-colleague-2@example.invalid", name: "Demo Colleague Two (demo)", company, reason: "To look up deliveries (demo)", createdAt: isoAgo(20) }],
      connected: [{ tokenId: "demo_app_2", ...person, company, app: APP, connectedAt: isoAgo(48), lastUsedAt: isoAgo(2) }],
      allowed: [{ ...person, approvedAt: isoAgo(50) }],
      calls: [
        { id: "demo_call_1", name: person.name, company, app: APP, tool: "inbox_overview", target: "", status: 200, ok: true, note: "", ms: 210, at: isoAgo(2) },
        { id: "demo_call_2", name: person.name, company, app: APP, tool: "campaign_summary", target: "", status: 403, ok: false, note: "No access to this module (demo)", ms: 35, at: isoAgo(3) },
      ],
      staff: [{ email: "demo-colleague-3@example.invalid", name: "Demo Colleague Three (demo)", companies: company, admin: false }],
      gaps: [{ tool: "how_to", question: "How do I change a delivery date? (demo)", times: 2, lastAt: isoAgo(30) }],
      actions: {
        switches: SWITCHES,
        modules: WRITE_MODULES.map((m) => ({ module: m, key: moduleSwitchKey(m), title: MODULE_LABELS[m], normal: counts[m]?.normal ?? 0, high: counts[m]?.high ?? 0 })).filter((m) => m.normal + m.high > 0),
        highKey: HIGH_SWITCH,
        ttlMinutes: ACTION_TTL_MS / 60_000,
        confirmedToday: 0,
        list: switchRows(SWITCHES),
        mainKey: MAIN_SWITCH,
        allKeys: allSwitchKeys(),
      },
    },
    brief: {
      allowed: true,
      email: me.email,
      saved: false,
      subscription: { briefEnabled: DEFAULT_SUBSCRIPTION.briefEnabled, briefTime: DEFAULT_SUBSCRIPTION.briefTime, briefDays: DEFAULT_SUBSCRIPTION.briefDays, alertsEnabled: DEFAULT_SUBSCRIPTION.alertsEnabled },
      thresholds: thresholdsForDisplay(),
      schedule: SCHEDULE_WORDS,
      supervisor: false,
      recent: [],
    },
  };
}

export const reviewSwitchHistory = (): SwitchHistoryPage => ({
  page: 1,
  pageSize: 25,
  total: 2,
  changes: [moduleSwitchKey("inbox"), MAIN_SWITCH].map((key, i) => ({ id: `demo_switch_${i}`, at: isoAgo(24 + i), by: "Demo Colleague One (demo)", key, name: switchName(key), before: false, after: true, note: "An invented change (demo)" })),
});

export const REVIEW_BRIEF = {
  ok: true as const,
  subject: "Morning brief (demo)",
  html: "<p>An invented brief of the demo company.</p><ul><li>2 customers are waiting for a reply.</li><li>1 payment slip is waiting to be checked.</li></ul>",
  items: 2,
};

/** One invented high-risk action, waiting for a click. */
export const reviewAiActions = (): AiActionView[] => [
  {
    id: "demo_ai_action",
    removes: null,
    changed: null,
    typedField: null,
    typedValue: null,
    action: "Send the campaign Showroom weekend (demo)",
    actionId: "demo_action",
    target: "Showroom weekend (demo)",
    summary: "To: 5 invented contacts of the demo company\nTemplate: showroom_promo",
    before: null,
    viaApp: APP,
    createdAt: isoAgo(1),
    expiresAt: isoAgo(-23),
    status: "PENDING",
    decidedBy: null,
    note: null,
    file: null,
  },
];

export const REVIEW_DRAFT = { id: "demo_ai_draft", text: "Thursday afternoon is fine. Our driver will call you before he arrives (demo)." };
/** The invented AI reply waiting on the first demo chat, and on no other. */
export const reviewDrafts = (me: { companyId: string }, conversationId: string): AiDraftView[] =>
  conversationId !== `storereview_chat_0_${me.companyId}`
    ? []
    : [{ id: REVIEW_DRAFT.id, status: "PENDING", text: REVIEW_DRAFT.text, draftedBy: "Demo Colleague One (demo)", viaApp: APP, createdAt: isoAgo(1), expiresAt: isoAgo(-23), editable: true, decidedBy: null, note: null, file: null }];

// ── Settings ────────────────────────────────────────────────────────────────
export const reviewRequests = (): AccessRequest[] => [
  { id: "demo_access_1", name: "Demo Colleague Four (demo)", email: "demo-colleague-4@example.invalid", phone: "600000000014", department: "Sales (demo)", note: "An invented request to join (demo).", status: "pending_manager", managerName: null, createdAt: ago(20), already: null },
  { id: "demo_access_2", name: "Demo Colleague Five (demo)", email: "demo-colleague-5@example.invalid", phone: "600000000015", department: "Delivery (demo)", note: null, status: "pending_final", managerName: "Demo Colleague One (demo)", createdAt: ago(44), already: null },
];

/** Rows of Settings -> Files; the two files themselves are in review-files.ts, the receipt is a demo payment's. */
export const reviewFileRows = (me: { companyId: string }) => {
  const chat = (i: number) => `storereview_chat_${i}_${me.companyId}`;
  return [
    { id: "demo_photo", kind: "IMAGE", direction: "IN", body: "Sofa photo (demo).jpg", created_at: isoAgo(3), name: "Demo Customer One (demo)", phone: "600000000001", conversation_id: chat(0) },
    { id: "demo_document", kind: "DOCUMENT", direction: "OUT", body: "Delivery order (demo).pdf", created_at: isoAgo(5), name: "Demo Customer Two (demo)", phone: "600000000002", conversation_id: chat(1) },
    { id: `storereview_payment_0_${me.companyId}`, kind: "RECEIPT", direction: "IN", body: "DEMO-0000", created_at: isoAgo(28), name: "Demo Customer One (demo)", phone: "600000000001", conversation_id: chat(0) },
  ];
};

/** The demo channel as a number in use, and one still being added, so every step can be opened. */
export async function reviewNumbersView(me: { companyId: string }): Promise<NumbersView> {
  const channels = await reviewNumbers(me);
  const card = (id: string, phone: string, name: string, on: boolean): NumbersView["numbers"][number] => ({
    id,
    displayPhoneNumber: phone,
    verifiedName: name,
    connection: on ? "CONNECTED" : "PENDING",
    codeVerification: on ? "VERIFIED" : "NOT_VERIFIED",
    nameStatus: on ? "APPROVED" : "PENDING_REVIEW",
    newDisplayName: null,
    newNameStatus: null,
    qualityRating: on ? "GREEN" : null,
    limitTier: on ? "TIER_1K" : null,
    platformType: null,
    isActive: false,
  });
  const numbers = [...channels.map((c) => card(c.id, c.phone, c.displayName, true)), card("demo_number_new", "600000000009", "New number (demo)", false)];
  const company = { id: me.companyId, name: "Demo Company" };
  return {
    configured: true,
    permitted: true,
    numbers,
    activeId: null,
    managerUrl: null,
    assignments: Object.fromEntries(numbers.map((n) => [n.id, n.id === "demo_number_new" ? null : { companyId: company.id, companyName: company.name, companySlug: null, legacy: false }])),
    companies: [company],
    wabaAdmin: true,
  };
}

export const REVIEW_PROFILE: BusinessProfile = {
  about: "An invented showroom (demo)",
  address: "1 Demo Street (demo)",
  description: "What customers would read about the business (demo).",
  email: "demo@example.invalid",
  websites: ["https://demo.example.invalid"],
  vertical: "RETAIL",
  profilePictureUrl: null,
};

export const reviewSendableTemplates = () =>
  demoTemplates()
    .filter((t) => t.status === "APPROVED")
    .map((t) => ({ name: t.name, language: t.language, category: t.category, body: t.body, placeholders: countPlaceholders(t.body) }));
