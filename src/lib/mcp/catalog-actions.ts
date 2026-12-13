// The generic write path over the catalog (owner 2026-12-13), on the existing
// confirm-first framework (actions.ts store + switches, confirm_action /
// cancel_action):
//
//   list_write_actions(module?)        what this person can do now: the catalog
//                                      filtered by the switches, their modules
//                                      and the role rules the action checks.
//   propose_change(action_id, target?, changes)
//                                      switches → module → role rule → the
//                                      write fence → the record BEFORE, read
//                                      as the person (Connect's own visibility
//                                      and company scope) → ONE pending row
//                                      with the summary (before → after per
//                                      field). Writes no business data.
//   confirm_action(confirmationId, second_confirmation?)
//                                      switches → daily limit → (high tier: a
//                                      first call arms it and answers the
//                                      phrase; only a second call with that
//                                      phrase goes on) → claim ONCE → the fence
//                                      again → module → re-read BEFORE as the
//                                      person and refuse if it changed → ONE
//                                      call of the app's own server action /
//                                      route as the person (write-registry.ts)
//                                      → the AFTER, read as the person → an
//                                      audit row (via ai_connector, before /
//                                      after, confirmationId, action_id).
//
// Pure, or I/O through `CatalogDeps`, so the whole path is tested with fakes
// (scripts/smoke-mcp-actions.mjs) and end to end against Postgres with the
// real server actions (scripts/smoke-mcp-db.mjs).

import type { Module } from "@/lib/module-access";
import type { Capability } from "@/lib/permissions";
import { CONFIRMATION_ID, dailyLimitRefusal, switchRefusal, usedToday, type ActionStore, type Switches } from "./actions";
import { redactSecrets } from "./core";
import type { BindingOutcome } from "./write-registry";
import {
  beforeView,
  catalogEntry,
  entryModules,
  fingerprint,
  highPhrase,
  pickRow,
  readPlan,
  shapeWords,
  validateChanges,
  WRITE_CATALOG,
  type Changes,
  type WriteEntry,
} from "./write-catalog";

type Obj = Record<string, unknown>;

export type ReadReply = { status: number; body: unknown; message: string };

export type CatalogDeps = {
  store: ActionStore;
  tokenId: string;
  me: { id: string; email: string; name: string; role: string; companyId: string };
  modules: Module[];
  /** A catalogue read as the person (server.ts readEndpoint). */
  read: (path: string, query?: Obj) => Promise<ReadReply>;
  /** The role matrix for the person (lib/permissions.ts can). */
  can: (cap: Capability) => Promise<boolean>;
  /** ONE call of the entry's binding as the person (write-registry.ts runBinding). */
  run: (e: WriteEntry, changes: Changes, confirmationId: string) => Promise<BindingOutcome>;
  /** The database's clock now (ISO), taken just before the call. */
  clock: () => Promise<string>;
  /** Rows the audit trail recorded for this person via the connector since `sinceIso` (null = the trail cannot say). */
  writesSince: (sinceIso: string) => Promise<number | null>;
  /** One audit trail row for the confirmed action. Never throws. */
  audit: (e: { entry: WriteEntry; confirmationId: string; before: unknown; after: unknown; changes: Changes; status: number; outcome: string }) => Promise<void>;
  now?: () => number;
};

export type Outcome = { ok: boolean; text: string; status: number; target: string; structured?: Obj };

const s = (v: unknown): string => (v === undefined || v === null ? "" : v instanceof Date ? v.toISOString() : String(v));
const cut = (t: string, n: number) => (t.length > n ? t.slice(0, n - 1) + "…" : t);
const show = (v: unknown): string => {
  if (v === undefined) return "(not shown)";
  if (v === null || v === "") return "(empty)";
  if (typeof v === "string") return `"${cut(v.replace(/\s+/g, " "), 200)}"`;
  return cut(JSON.stringify(v), 200);
};

const ADMIN_ROLES = ["SUPER_ADMIN", "OWNER", "ADMIN"];

/** The role rule and capability the action itself checks, asked up front so a proposal it would refuse is never made. */
async function roleRefusal(deps: Pick<CatalogDeps, "me" | "can">, e: WriteEntry): Promise<string | null> {
  if (e.role === "super" && deps.me.role !== "SUPER_ADMIN") return `Not available to your role: ${e.id} is for a Super Admin only.`;
  if (e.role === "admin" && !ADMIN_ROLES.includes(deps.me.role)) return `Not available to your role: ${e.id} is for an owner or admin only.`;
  if (e.caps?.length) {
    for (const c of e.caps) if (await deps.can(c)) return null;
    return `Not available to your role: ${e.id} needs "${e.caps.join('" or "')}" on Settings → Roles & permissions.`;
  }
  return null;
}

function moduleRefusal(modules: Module[], e: WriteEntry): string | null {
  const need = entryModules(e);
  if (!need.length || need.some((m) => modules.includes(m))) return null;
  return `Not available to your role: ${need.join(" or ")} is not turned on for this account in Houzs Connect.`;
}

/** The entries this person may propose right now. */
export async function usableEntries(deps: Pick<CatalogDeps, "me" | "can" | "modules">, sw: Switches, module?: string): Promise<WriteEntry[]> {
  const out: WriteEntry[] = [];
  for (const e of WRITE_CATALOG) {
    if (module && e.module !== module) continue;
    if (switchRefusal(sw, e) || moduleRefusal(deps.modules, e)) continue;
    if (await roleRefusal(deps, e)) continue;
    out.push(e);
  }
  return out;
}

/** list_write_actions: the catalog as this person may use it now. */
export async function listWriteActions(deps: Pick<CatalogDeps, "me" | "can" | "modules" | "store">, module?: unknown): Promise<Outcome> {
  const mod = typeof module === "string" ? module.trim() : "";
  const sw = await deps.store.switches();
  const target = `list_write_actions${mod ? `:${mod}` : ""}`;
  if (!sw.main) return { ok: true, status: 200, target, text: JSON.stringify({ actions: [], note: "AI actions are switched off by your admin: the connector is read-only." }) };
  const list = await usableEntries(deps, sw, mod || undefined);
  const off = [...new Set(WRITE_CATALOG.filter((e) => e.tier !== "excluded" && (!mod || e.module === mod) && switchRefusal(sw, e)).map((e) => (e.tier === "high" && sw.modules[e.module] ? `${e.module} (high-risk)` : e.module)))];
  const actions = list.map((e) => ({
    action_id: e.id,
    module: e.module,
    tier: e.tier,
    summary: e.summary,
    takes: Object.fromEntries(Object.entries(e.body).map(([k, v]) => [k, `${shapeWords(v)}${v.endsWith("!") ? " (required)" : ""}`])),
    ...(e.target ? { target: e.target } : {}),
    showsBefore: !!e.read,
    ...(e.openWorld ? { sendsOutsideTheCompany: true } : {}),
    ...(e.tier === "high" ? { needsSecondConfirmation: true } : {}),
  }));
  return {
    ok: true,
    status: 200,
    target,
    text: JSON.stringify({
      actions,
      ...(off.length ? { switchedOff: off, note: "These modules' actions are switched off by the admin (Settings → AI Connector)." } : {}),
      how: "propose_change {action_id, target?, changes} returns a summary and a confirmationId; nothing is done until confirm_action. High-tier actions need a second confirm_action with the phrase the first one returns.",
    }),
  };
}

/** One summary line per change: field: before → after. */
export function diffLines(e: WriteEntry, changes: Changes, view: Obj | null, labels: Record<string, string> = {}): string[] {
  if (e.effect === "delete") return [`${e.target ?? "record"} ${show(e.target ? changes[e.target] : "")}: exists → deleted`];
  const ALIAS: Record<string, string> = { assignedAgentId: "assignedTo", assignedDepartmentId: "department", blocked: "blocked", body: "", remarks: "remarks" };
  const lines: string[] = [];
  for (const [k, v] of Object.entries(changes)) {
    if (k === e.target && e.effect !== "create") continue;
    const key = k in ALIAS ? ALIAS[k] : k;
    const before = e.effect === "create" || e.effect === "send" || !view ? undefined : key ? view[key] : undefined;
    const after = labels[k] ?? v;
    lines.push(e.effect === "create" || e.effect === "send" ? `${k}: ${show(after)}` : `${k}: ${show(before)} → ${show(after)}`);
  }
  return lines;
}

/** The record before, read as the person; null view when the entry has no read. */
async function readBefore(deps: Pick<CatalogDeps, "read">, e: WriteEntry, changes: Changes): Promise<{ ok: true; path: string | null; view: Obj | null } | { ok: false; status: number; error: string }> {
  const plan = readPlan(e, changes);
  if (!plan) return { ok: true, path: null, view: null };
  const r = await deps.read(plan.path, plan.pick ? { limit: 200 } : { limit: 10 });
  if (r.status !== 200) return { ok: false, status: r.status, error: r.message }; // Connect's own visibility / company refusal
  if (plan.pick) {
    const row = pickRow(r.body, plan.pick);
    if (!row) return { ok: false, status: 404, error: `That ${e.target ?? "record"} is not one you can see in this company.` };
    return { ok: true, path: plan.path, view: row };
  }
  return { ok: true, path: plan.path, view: beforeView(plan.path, r.body) };
}

export type ProposeOutcome = Outcome & { confirmationId?: string; summary?: string; tier?: string };

/**
 * propose_change: nothing is written to Connect; one pending row is stored.
 * `labels` (from a named wrapper) show a person's or department's name in the
 * summary instead of an id.
 */
export async function proposeChange(deps: CatalogDeps, actionId: unknown, targetArg: unknown, rawChanges: unknown, labels: Record<string, string> = {}, warnings: string[] = []): Promise<ProposeOutcome> {
  const e = catalogEntry(actionId);
  let target = `propose:${s(actionId).slice(0, 60)}`;
  const fail = (text: string, status: number): ProposeOutcome => ({ ok: false, text, status, target });
  if (!e) return fail("Unknown action_id. Call list_write_actions to see what you can do.", 404);
  const off = switchRefusal(await deps.store.switches(), e);
  if (off) return fail(off, 403);
  const noModule = moduleRefusal(deps.modules, e);
  if (noModule) return fail(noModule, 403);
  const noRole = await roleRefusal(deps, e);
  if (noRole) return fail(noRole, 403);

  const given: Changes = rawChanges && typeof rawChanges === "object" && !Array.isArray(rawChanges) ? { ...(rawChanges as Changes) } : rawChanges === undefined ? {} : (rawChanges as Changes);
  if (e.target && typeof targetArg === "string" && targetArg.trim() && given && typeof given === "object" && !(e.target in given)) given[e.target] = targetArg.trim();
  const v = validateChanges(e, given);
  if (!v.ok) return fail(v.error, 400);
  const changes = v.changes;
  const targetValue = e.target ? s(changes[e.target]) : "";
  target = `${e.id}${targetValue ? ` ${targetValue}` : ""}`;

  const b = await readBefore(deps, e, changes);
  if (!b.ok) return fail(b.error, b.status);
  const phrase = e.tier === "high" ? highPhrase(e, changes) : null;
  const lines = diffLines(e, changes, b.view, labels);
  const summary =
    `${e.tier === "high" ? "HIGH-RISK — " : ""}${e.summary}\n` +
    `Action: ${e.id}${targetValue ? ` on ${e.target} ${targetValue}` : ""} (${e.module}, ${e.tier} tier${e.openWorld ? ", goes outside the company" : ""}).\n` +
    (lines.length ? `Changes:\n${lines.map((l) => `- ${l}`).join("\n")}\n` : "") +
    (b.view ? "" : e.effect === "create" ? "Before: none (a new record).\n" : "Before: Houzs Connect has no read for this record, so it cannot be shown or checked for later changes.\n") +
    (e.tier === "high" ? `This needs two confirmations: confirm_action, then confirm_action again with second_confirmation "${phrase}".\n` : "") +
    "Nothing has been done yet. It runs as you, with your own access, and only after you confirm.";
  const payload = { changes, path: b.path, before: b.view, beforeFp: b.view ? fingerprint(b.view) : null, tier: e.tier, phrase, armed: false };
  const id = await deps.store.create({ tokenId: deps.tokenId, memberId: deps.me.id, email: deps.me.email, kind: e.id, payload, summary });
  return { ok: true, text: "", status: 200, target, confirmationId: id, summary, tier: e.tier, structured: { before: b.view, changes, warnings } };
}

/** What the call did, in words: done, refused by the action itself, or failed. */
export function interpretOutcome(e: WriteEntry, o: BindingOutcome, wrote: number | null): { ok: boolean; status: number; text: string; value?: unknown } {
  if (o.kind === "redirect") {
    if (e.successRedirect && new RegExp(e.successRedirect).test(o.to)) return { ok: true, status: 200, text: `Done in Houzs Connect (${o.to}).`, value: { opened: o.to } };
    return { ok: false, status: 403, text: `Not done — Houzs Connect refused it (it sent the request to ${o.to}: not signed in, or no access to that page).` };
  }
  if (o.kind === "threw") return { ok: false, status: 500, text: `Not done — Houzs Connect could not do that just now: ${cut(o.message, 200)}` };
  if (o.kind === "response") {
    const body = o.body && typeof o.body === "object" ? (o.body as Obj) : {};
    if (o.status >= 200 && o.status < 300) return { ok: true, status: 200, text: "Done.", value: o.body };
    return { ok: false, status: o.status, text: `Not done — ${s(body.error) || `Houzs Connect answered ${o.status}`}.` };
  }
  const v = o.value;
  if (v && typeof v === "object" && !Array.isArray(v)) {
    const r = v as Obj;
    if (r.ok === false || (typeof r.error === "string" && r.ok !== true)) return { ok: false, status: 409, text: `Not done — ${s(r.error) || "Houzs Connect refused it"}.`, value: v };
    return { ok: true, status: 200, text: "Done.", value: v };
  }
  if (Array.isArray(v)) return { ok: true, status: 200, text: "Done.", value: v };
  // A void server action says nothing either way: what the audit trail recorded decides.
  if (wrote === null) return { ok: true, status: 200, text: "Done (Houzs Connect did not report back; check the record)." };
  if (wrote > 0) return { ok: true, status: 200, text: "Done." };
  return { ok: false, status: 409, text: "Nothing was changed — Houzs Connect refused it (its own permission or state check), or it was already so." };
}

/** confirm_action for a catalog proposal. */
export async function confirmChange(deps: CatalogDeps, rawId: unknown, rawSecond?: unknown): Promise<Outcome> {
  const now = deps.now?.() ?? Date.now();
  const cid = s(rawId).trim();
  let target = `confirm:${cid.slice(0, 40)}`;
  const fail = (text: string, status: number): Outcome => ({ ok: false, text, status, target });
  if (!CONFIRMATION_ID.test(cid)) return fail("Give the confirmationId from propose_change (or a propose_… tool).", 400);
  const gone = "That confirmation is unknown, already used, cancelled, expired (10 minutes) or not yours. Propose it again.";
  const peek = await deps.store.peek(cid, deps.tokenId, deps.me.id);
  if (!peek) return fail(gone, 404);
  const e = catalogEntry(peek.kind);
  if (!e) return fail("That proposal is from an older version of the connector. Propose it again.", 409);
  target = `${e.id} ${e.target ? s((peek.payload.changes as Obj | undefined)?.[e.target]) : ""}`.trim();
  // Switched off since the proposal: refused, and the confirmation is not used up.
  const off = switchRefusal(await deps.store.switches(), e);
  if (off) return fail(off, 403);
  const limit = dailyLimitRefusal(e.tier, await usedToday(deps.store, deps.me.email, now));
  if (limit) return fail(limit, 429);

  const second = s(rawSecond).trim();
  if (e.tier === "high") {
    const phrase = s(peek.payload.phrase);
    if (!second) {
      const armed = await deps.store.arm(cid, deps.tokenId, deps.me.id);
      if (!armed) return fail(gone, 404);
      return {
        ok: true,
        status: 202,
        target: `${target} (armed)`,
        text: `Not done yet: this is a high-risk action and needs a second confirmation. Ask the person to type exactly: ${phrase} — then call confirm_action again with this confirmationId and second_confirmation set to that phrase.`,
        structured: { done: false, needsSecondConfirmation: true, phrase },
      };
    }
    if (peek.payload.armed !== true) return fail("Call confirm_action once without second_confirmation first; it answers the phrase to type.", 409);
    if (second.toUpperCase().replace(/\s+/g, " ") !== phrase.toUpperCase()) return fail(`The second confirmation does not match. Type exactly: ${phrase}`, 400);
  } else if (second) {
    return fail("This action needs one confirmation only; call confirm_action without second_confirmation.", 400);
  }

  const act = await deps.store.consume(cid, deps.tokenId, deps.me.id);
  if (!act) return fail(gone, 404);
  const done = async (text: string, status: number, ok = false, structured?: Obj): Promise<Outcome> => {
    await deps.store.finish(cid, status, text);
    return { ok, text, status, target, ...(structured ? { structured } : {}) };
  };
  // The write fence again, on what was stored.
  const v = validateChanges(e, act.payload.changes);
  if (!v.ok) return done("Not done — the request was blocked by the AI connector's write fence.", 400);
  const changes = v.changes;
  // Access may have changed in the last 10 minutes: the module gate again (the
  // role rules are the action's own, and it checks them itself below).
  const noModule = moduleRefusal(deps.modules, e);
  if (noModule) return done(`Not done — ${noModule}`, 403);
  // The record again, as the person: refused when it changed since the proposal.
  const b = await readBefore(deps, e, changes);
  if (!b.ok) return done(`Not done — ${b.error}`, b.status);
  const fp = (act.payload.beforeFp as string | null) ?? null;
  if (fp !== null && (!b.view || fingerprint(b.view) !== fp)) {
    return done("Not done — the record changed since the proposal (someone else updated it). Read it again and propose again.", 409, false, { before: act.payload.before ?? null, now: b.view });
  }

  const since = await deps.clock();
  const outcome = await deps.run(e, changes, cid);
  // The record after, as the person (a delete: gone when the read now refuses it).
  const a = b.path ? await readBefore(deps, e, changes) : null;
  const afterView = a && a.ok ? a.view : null;
  const vanished = !!a && !a.ok;
  // A server action that returns nothing says nothing either way. Evidence that it
  // wrote: rows the audit trail recorded for this person via the connector since the
  // call, or the record read differently afterwards (a sent message is not an audited
  // row, but the conversation's newest reply from us moves).
  let wrote: number | null = null;
  if (outcome.kind === "returned" && (outcome.value === undefined || outcome.value === null)) {
    wrote = await deps.writesSince(since);
    const changedView = b.view !== null && (e.effect === "delete" ? vanished : !!afterView && fingerprint(afterView) !== fingerprint(b.view));
    if (changedView) wrote = Math.max(wrote ?? 0, 1);
    else if (wrote === 0 && b.view === null && !e.read) wrote = null; // no read to check against: not provable either way
  }
  const r = interpretOutcome(e, outcome, wrote);
  const after: unknown = !r.ok ? null : e.effect === "delete" ? { deleted: true } : (afterView ?? changes);
  await deps.audit({ entry: e, confirmationId: cid, before: b.view, after: r.ok ? after : null, changes, status: r.status, outcome: r.text });
  const value = r.value === undefined ? undefined : redactSecrets(r.value).value;
  return done(r.ok ? `${r.text} (${e.id}, as ${deps.me.name})` : r.text, r.status, r.ok, { done: r.ok, action_id: e.id, before: b.view, after, ...(value !== undefined ? { result: value } : {}) });
}
