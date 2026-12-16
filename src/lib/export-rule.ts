// Who may download a CSV export (security audit 2026-12-15, CN-07). Pure,
// pinned by scripts/smoke-export-gate.mjs; lib/export-gate.ts gathers the facts.
//
// A route handler is not covered by its folder's layout.tsx, so the Payments,
// Campaign and Dashboard exports checked only the sign-in: a driver (Service
// and Internal only), or someone whose Payments module was unticked, could
// download the whole payment ledger with customer names and phones by URL.
// Now each export needs the same module as its page AND the Roles page's
// capability for that data:
//   payments/export          Payments module  + "payments"
//   campaigns/[id]/export    Campaigns module + "campaigns"
//   dashboard/export         Dashboard module + "reports"

export const EXPORTS = {
  payments: { module: "payments", cap: "payments" },
  campaign: { module: "campaigns", cap: "campaigns" },
  dashboard: { module: "dashboard", cap: "reports" },
} as const;
export type ExportKind = keyof typeof EXPORTS;

/** The HTTP status to refuse with, or null to serve the file. */
export function exportRefusal(f: { signedIn: boolean; hasModule: boolean; hasCap: boolean }): 401 | 403 | null {
  if (!f.signedIn) return 401;
  if (!f.hasModule || !f.hasCap) return 403;
  return null;
}
