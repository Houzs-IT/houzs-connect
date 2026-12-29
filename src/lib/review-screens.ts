// The screens the store review account may open (lib/store-review.ts): a
// positive list, deny by default. A screen is shown to it only when named here
// AND its page or layout names the same key. myModules() stays as it is for this
// account and its role is never above agent (current-member.ts). What it may
// write on these screens is each action's own branch (lib/review-writes.ts).
// Pinned by scripts/smoke-store-review.mjs and smoke-review-writes.mjs.
//
// Never added: anything only a Super Admin has, because those are shared by all
// companies (Logs -> Webhooks, adding or assigning WhatsApp numbers).

export const REVIEW_SCREENS = [
  // Module pages
  "dashboard", "inbox", "internal", "contacts", "automations", "campaigns", "broadcast", "drip", "payments", "logs",
  // Settings, one by one ("settings" alone opens none)
  "general", "templates", "forms", "numbers", "billing", "team", "departments", "autoReplies", "autoAssign", "library",
  "roles", "access", "files", "integrations", "developers", "reports", "requests",
  // Downloads of the demo company's own invented rows
  "export:dashboard", "export:payments", "export:campaign",
] as const;
export type ReviewScreen = (typeof REVIEW_SCREENS)[number];

export const reviewMay = (screen: string): boolean => (REVIEW_SCREENS as readonly string[]).includes(screen);

/** The one answer to anything the review account asks that would leave the app, cost money or change something shared. */
export const DEMO_NOTHING_SENT = "Demo company: nothing was sent.";
export const DEMO_NOTICE_COOKIE = "demo_notice";
