// The AI Connector page's switch rows (owner 2026-12-14: one page layout for
// every system). The page never writes module text itself: each row's name,
// "what it changes" and "Needs permission: …" come from here, the last built
// from the write catalog's own permission needs (caps, role rules, the Roles
// page's switches quoted in the permission text), so it stays in step.
// Pure: no I/O.

import type { Capability } from "@/lib/permissions";
import { HIGH_SWITCH, MAIN_SWITCH, MODULE_CHANGES, moduleSwitchKey, switchName, type Switches } from "./actions";
import { WRITE_CATALOG, WRITE_MODULES, type WriteModule } from "./write-catalog";

export type SwitchRow = {
  key: string;
  /** The row title, and the name in the dialogs and the change history. */
  name: string;
  /** The one-line "what it changes". */
  changes: string;
  /** The text after "Needs permission: ". */
  needs: string;
  isHighRisk: boolean;
  enabled: boolean;
  normal: number;
  high: number;
};

/** The Roles page's words for each capability (lib/i18n/dict.ts set.caps). */
const CAP_LABELS: Record<Capability, string> = {
  seeAll: "See every chat",
  reply: "Reply to customers",
  assign: "Assign chats",
  campaigns: "Send campaigns",
  automations: "Edit automations",
  payments: "Confirm payments",
  reports: "See reports",
  delivery: "Update delivery status",
  settings: "Manage settings",
  approveDept: "Approve access requests (dept.)",
  approveFinal: "Final approval & set access",
  manageSys: "Manage roles, billing & channels",
};

/** What every action of the module needs before anything else: the module's page. */
const PAGE_NEED: Record<WriteModule, string> = {
  dashboard: "the Dashboard module",
  inbox: "the Service module and the chat visible to the person",
  internal: "the Internal module",
  contacts: "the Contacts module",
  automations: "the Automations module",
  campaigns: "the Campaigns module",
  broadcast: "the Broadcast module",
  drip: "the Drip Campaigns module",
  payments: "the Payments module",
  logs: "the System Logs module",
  settings: "the Settings module",
  account: "only the person's own settings",
  it_support: "only the person's own requests",
  system: "Super Admin",
};

/** "Needs permission: …" for one module: the page, then what every action needs, then "; some actions: …" (most used first). */
export function needsFor(m: WriteModule): string {
  const entries = WRITE_CATALOG.filter((e) => e.module === m && e.tier !== "excluded");
  const count = new Map<string, number>();
  for (const e of entries) {
    const words = new Set<string>();
    for (const c of e.caps ?? []) words.add(`"${CAP_LABELS[c]}"`);
    for (const label of Object.values(CAP_LABELS)) if (e.permission.includes(`"${label}"`)) words.add(`"${label}"`);
    if (e.role === "admin" || /Owner \/ Admin/.test(e.permission)) words.add("Owner / Admin");
    if (e.role === "super" || /Super Admin/.test(e.permission)) words.add("Super Admin");
    if (/(manage|add) rights on the channel|channel admin/i.test(e.permission)) words.add("rights on the channel");
    for (const w of words) count.set(w, (count.get(w) ?? 0) + 1);
  }
  const ranked = [...count].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([w]) => w);
  const always = ranked.filter((w) => count.get(w) === entries.length);
  const some = ranked.filter((w) => !always.includes(w));
  const main = [PAGE_NEED[m], ...always].join(" and ");
  return some.length ? `${main}; some actions: ${some.join(", ")}` : main;
}

const HIGH_CHANGES =
  "Deletes, cancels, money, people, roles and access, API keys, campaigns and other mass sends. Never done from the chat: the person approves each one on their AI Connector page (24 hours, then it lapses).";
const HIGH_NEEDS = "the same as the action's module, whose switch must be on too";

/** The modules that have a switch on the page (every module with at least one offered action), in catalog order. */
export function switchModules(): WriteModule[] {
  return WRITE_MODULES.filter((m) => WRITE_CATALOG.some((e) => e.module === m && e.tier !== "excluded"));
}

/** Card 2's rows: one per module, then the high-risk row. */
export function switchRows(sw: Switches): SwitchRow[] {
  const per = (m: WriteModule, tier: "normal" | "high") => WRITE_CATALOG.filter((e) => e.module === m && e.tier === tier).length;
  return [
    ...switchModules().map((m) => ({
      key: moduleSwitchKey(m),
      name: switchName(moduleSwitchKey(m)),
      changes: MODULE_CHANGES[m],
      needs: needsFor(m),
      isHighRisk: false,
      enabled: sw.modules[m] === true,
      normal: per(m, "normal"),
      high: per(m, "high"),
    })),
    {
      key: HIGH_SWITCH,
      name: switchName(HIGH_SWITCH),
      changes: HIGH_CHANGES,
      needs: HIGH_NEEDS,
      isHighRisk: true,
      enabled: sw.high,
      normal: 0,
      high: WRITE_CATALOG.filter((e) => e.tier === "high").length,
    },
  ];
}

/** Every switch "Turn all on / off" changes, in page order: the main switch, each module, the high-risk switch. */
export function allSwitchKeys(): string[] {
  return [MAIN_SWITCH, ...switchModules().map(moduleSwitchKey), HIGH_SWITCH];
}
