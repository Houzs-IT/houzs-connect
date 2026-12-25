// Which modules a person may open (CONNECT-0003). Pure, pinned by
// scripts/smoke-module-access.mjs; lib/full-access.ts reads the saved choices.
//
// Every role except Super Admin starts with Service, Internal and Contacts;
// drivers start with the two chats only. Every other module (Dashboard,
// Automations, Campaigns, Broadcast, Drip, Payments, Logs, Settings) is
// granted per person on Settings → Access, per company (owner 2026-12-18), so
// who runs campaigns or confirms payments is a named list, not a role. What
// only admins see is the people side of Settings (Roles, Team, Access) and the
// company switcher (lib/full-access.ts requireAdmin, lib/companies.ts). Super
// Admins always have everything, so the people who set access can never lock
// themselves out.

export const MODULES = [
  "dashboard",
  "inbox",
  "internal",
  "contacts",
  "automations",
  "campaigns",
  "broadcast",
  "drip",
  "payments",
  "logs",
  "settings",
] as const;
export type Module = (typeof MODULES)[number];

export const isModule = (v: unknown): v is Module => typeof v === "string" && (MODULES as readonly string[]).includes(v);

/** The role's starting point, before any choice made on the Access page. */
export function roleModules(role: string | null | undefined): Module[] {
  // Drivers only talk to customers and staff about their jobs.
  if (role === "DRIVER") return ["inbox", "internal"];
  return ["inbox", "internal", "contacts"];
}

/** The role's starting point with this person's saved ticks laid over it, in MODULES order. */
export function resolveModules(role: string | null | undefined, choices: { module: string; allowed: boolean }[]): Module[] {
  if (role === "SUPER_ADMIN") return [...MODULES];
  const on = new Set<Module>(roleModules(role));
  for (const c of choices) {
    if (!isModule(c.module)) continue;
    if (c.allowed) on.add(c.module);
    else on.delete(c.module);
  }
  return MODULES.filter((m) => on.has(m));
}

/** Where to send someone who opened a module they may not: the first one they have, else their own settings. */
export const MODULE_HREF: Record<Module, string> = {
  dashboard: "/dashboard",
  inbox: "/inbox",
  internal: "/internal",
  contacts: "/contacts",
  automations: "/automations",
  campaigns: "/campaigns",
  broadcast: "/broadcast",
  drip: "/drip-campaigns",
  payments: "/payments",
  logs: "/logs",
  settings: "/settings",
};
export function homeFor(modules: Module[]): string {
  return modules[0] ? MODULE_HREF[modules[0]] : "/settings/profile";
}

/** After a company switch: the section the person was on, unless it belongs to a module they do not hold there; then
 *  "/", which opens the first page they may. */
export function afterSwitch(section: string, modules: Module[]): string {
  const href = section ? `/${section}` : "/";
  const gated = MODULES.find((m) => MODULE_HREF[m] === href);
  return gated && !modules.includes(gated) ? "/" : href;
}
