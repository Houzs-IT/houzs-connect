// AI Connector round 4d: the morning brief (D1), urgent alerts (D2) and the
// Monday data-gaps list (D4) — the part that reads and records. Nothing is
// emailed: the notification bell says a brief or an alert is there, and the
// brief opens on Settings -> AI Connector. Pure logic is in proactive.ts;
// storage in proactive-store.ts.
//
// AS THE PERSON, ALWAYS. Each person gets a short-lived connector token of their
// own (client mcpc_morning_brief), revoked in `finally` — the leak check's
// pattern (admin.ts). The brief is the daily_brief tool (and data_gaps) run
// through handleRpc, so the call is gated, rate-limited and logged exactly like
// a question from Claude; the alert reads go through readEndpoint — the same
// module gate and visibility as any connector read. mcpIdentity re-checks every
// access rule (active, access not removed, AI Connector approval, modules).
// There is no service account.
//
// BOUNDED + IDEMPOTENT. Driven by /api/cron (every 2 minutes). At most
// maxBriefsPerTick briefs and maxPeoplePerTick alert checks per tick, people one
// at a time, a tickBudgetMs budget. One brief notice per person per Malaysia day
// (key "brief"); each alert key at most once per person per day. Every notice is
// a row in mcp_proactive_sends — never the content.

import { sql } from "drizzle-orm";
import type { DB } from "@/db/client";
import {
  alertsToSend,
  buildBrief,
  computeAlerts,
  debounceSince,
  DEFAULT_SUBSCRIPTION,
  noticeRows,
  isMonday,
  mytNow,
  pickTickWork,
  plusDays,
  PROACTIVE_CONFIG,
  thresholdsForDisplay,
  type MytNow,
} from "./proactive";
import {
  activeSubscribers,
  claimKeys,
  getSubscription,
  logSend,
  markAlertChecked,
  membersWithKey,
  recentSends,
  PROACTIVE_CLIENT_ID,
  releaseKeys,
  sentKeys,
  type Subscriber,
} from "./proactive-store";
import { moodScanAllowed } from "./round3";
import { parseAnswer } from "./round4c";
import { firstText, handleRpc, mcpIdentity, readEndpoint, type Identity, type ToolResult } from "./server";
import { issueTokens, revokeToken } from "./store";

type Obj = Record<string, unknown>;

/** The person a brief / alert check is for: one member row (one company). */
export type Person = { memberId: string; email: string; name: string; company: string };

/** In words, for Settings -> AI Connector. */
export const SCHEDULE_WORDS =
  "Checked every 2 minutes by the Houzs Connect scheduler. Your brief is ready on the first check at or after your time; alerts are checked every 30 minutes, 08:00–22:00 Malaysia time.";

export const settingsUrl = (origin: string) => `${origin}/settings/ai-connector`;
let clientReady = false;
async function ensureProactiveClient(db: DB): Promise<void> {
  if (clientReady) return;
  await db.execute(sql`
    insert into connect.mcp_oauth_clients (client_id, client_name, redirect_uris) values (${PROACTIVE_CLIENT_ID}, 'Morning brief', '[]'::jsonb)
    on conflict (client_id) do nothing
  `);
  clientReady = true;
}

export class NoConnectorAccess extends Error {}

/** Run `fn` as the person, with a fresh connector token of their own; always revoked afterwards. */
export async function withPersonToken<T>(db: DB, p: Person, fn: (id: Identity) => Promise<T>): Promise<T> {
  await ensureProactiveClient(db);
  const tok = await issueTokens(db, { id: p.memberId, email: p.email }, PROACTIVE_CLIENT_ID);
  try {
    const id = await mcpIdentity(db, tok.accessToken);
    if (!id) throw new NoConnectorAccess("this account cannot use the AI Connector right now (inactive, access removed or not approved)");
    return await fn(id);
  } finally {
    await revokeToken(db, tok.tokenId, null).catch(() => 0);
  }
}

/** A tool's answer as the person, through the same handleRpc path as Claude (gated, rate-limited, logged). */
async function toolAs(db: DB, id: Identity, name: string, origin: string): Promise<{ ok: true; value: Obj } | { ok: false; message: string }> {
  const reply = (await handleRpc(db, id, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } }, origin)) as { result?: ToolResult } | null;
  const r = reply?.result;
  if (!r) return { ok: false, message: "no answer" };
  const t = firstText(r);
  if (r.isError) return { ok: false, message: t.slice(0, 200) };
  const sc = r.structuredContent;
  if (sc && sc.truncated !== true) return { ok: true, value: sc };
  const v = parseAnswer(t);
  return v ? { ok: true, value: v } : { ok: false, message: "the answer could not be read" };
}

export type BuiltBrief = { ok: true; subject: string; html: string; items: number; unread: string[] } | { ok: false; message: string };

/** The brief AS THE PERSON: daily_brief (+ data_gaps on Monday / on request). */
export async function buildBriefAs(db: DB, p: Person, id: Identity, origin: string, now: MytNow, opts: { withGaps: boolean }): Promise<BuiltBrief> {
  const b = await toolAs(db, id, "daily_brief", origin);
  if (!b.ok) return { ok: false, message: `daily_brief: ${b.message}` };
  let gaps: Obj | null = null;
  // Neither module: data_gaps is not theirs to read, so there is no clean-up section (and nothing "unread").
  if (opts.withGaps && (id.modules.includes("contacts") || id.modules.includes("inbox"))) {
    const g = await toolAs(db, id, "data_gaps", origin);
    // Each list says itself when the person has no access; an answer that failed was not read.
    const gone = { unavailable: "not read", notRead: true };
    gaps = g.ok ? g.value : { contacts: gone, conversations: gone };
  }
  const page = buildBrief({
    brief: b.value,
    gaps,
    name: p.name,
    company: p.company,
    date: now.day,
    settingsUrl: settingsUrl(origin),
  });
  return { ok: true, ...page };
}

/** The alert reads AS THE PERSON. A read they may not make comes back null. Supervisor-only reads only for supervisors. */
async function alertReads(db: DB, id: Identity, now: MytNow) {
  const val = (r: Awaited<ReturnType<typeof readEndpoint>>) => (r.result.isError ? null : r.body);
  if (!moodScanAllowed(id.me.role)) {
    const mine = await readEndpoint(db, id, "/inbox/waiting", { assigned: "me", limit: 50 });
    return { waiting: null, myWaiting: val(mine), reviewToday: null, reviewWeek: null };
  }
  const from = plusDays(now.day, -(PROACTIVE_CONFIG.alerts.complainerWindowDays - 1));
  const [waiting, today, week] = await Promise.all([
    readEndpoint(db, id, "/inbox/waiting", { limit: 50 }),
    readEndpoint(db, id, "/inbox/chat-review", { period: "today" }),
    readEndpoint(db, id, "/inbox/chat-review", { period: "custom", from, to: now.day }),
  ]);
  return { waiting: val(waiting), myWaiting: null, reviewToday: val(today), reviewWeek: val(week) };
}

type PersonResult = { brief?: "ready" | "already"; alerts?: number; alertError?: string; noAccess?: boolean };

/** One person on one tick: the brief notice if due, then the alert check if due. */
async function runPerson(db: DB, s: Subscriber, now: MytNow, origin: string, wantBrief: boolean, wantAlerts: boolean): Promise<PersonResult> {
  const out: PersonResult = {};
  const p: Person = { memberId: s.memberId, email: s.email, name: s.name, company: s.company };
  const note = (kind: "brief" | "alert", items: number, text: string, status: "sent" | "failed" = "sent") =>
    logSend(db, { memberId: s.memberId, email: s.email, kind, day: now.day, items, providerId: null, status, note: text });
  try {
    // The token also proves the person may still use the AI Connector.
    await withPersonToken(db, p, async (id) => {
      if (wantBrief) {
        // The brief itself is built when they open it, as them, so it is never out of date.
        if ((await claimKeys(db, s.memberId, ["brief"], now.day)).length) {
          await note("brief", 0, "");
          out.brief = "ready";
        } else out.brief = "already";
      }
      if (wantAlerts) {
        let claimed: string[] = [];
        try {
          const reads = await alertReads(db, id, now);
          const alerts = computeAlerts({ origin, nowMs: Date.now(), role: id.me.role, ...reads });
          const fresh = alertsToSend(alerts, await sentKeys(db, s.memberId, alerts.map((a) => a.key), debounceSince(now.day)), now.day);
          claimed = await claimKeys(db, s.memberId, fresh.map((a) => a.key), now.day);
          const due = fresh.filter((a) => claimed.includes(a.key));
          for (const row of noticeRows(due)) await note("alert", row.items, row.kind);
          out.alerts = due.length;
        } catch (e) {
          // Give the keys back so the next check may tell them.
          await releaseKeys(db, s.memberId, claimed, now.day).catch(() => {});
          out.alertError = (e instanceof Error ? e.message : String(e)).slice(0, 120);
          await note("alert", 0, out.alertError, "failed");
        } finally {
          await markAlertChecked(db, s.memberId).catch(() => {});
        }
      }
    });
  } catch (e) {
    if (!(e instanceof NoConnectorAccess)) throw e;
    out.noAccess = true;
    if (wantAlerts) await markAlertChecked(db, s.memberId).catch(() => {});
  }
  return out;
}

export type TickSummary = { subscribers: number; briefsReady: number; alertNotices: number; alertLines: number; alertErrors: number; noAccess: number; peopleDone: number; peopleDeferred: number; ms: number };

/**
 * One scheduler tick (POST /api/cron): one query for the opted-in people, then
 * the due briefs and alert checks, bounded (proactive.pickTickWork + tickBudgetMs).
 */
export async function runProactiveTick(db: DB, origin: string, at: Date = new Date()): Promise<TickSummary> {
  const t0 = Date.now();
  const now = mytNow(at);
  const subs = await activeSubscribers(db);
  const empty = { subscribers: subs.length, briefsReady: 0, alertNotices: 0, alertLines: 0, alertErrors: 0, noAccess: 0, peopleDone: 0, peopleDeferred: 0, ms: 0 };
  if (!subs.length) return { ...empty, ms: Date.now() - t0 };
  const work = pickTickWork(subs, now, await membersWithKey(db, "brief", now.day));
  const byId = new Map<string, { s: Subscriber; brief: boolean; alerts: boolean }>();
  for (const s of work.briefs) byId.set(s.memberId, { s, brief: true, alerts: false });
  for (const s of work.alerts) byId.set(s.memberId, { s, brief: byId.get(s.memberId)?.brief ?? false, alerts: true });
  const c = { ...empty };
  for (const { s, brief, alerts } of byId.values()) {
    if (Date.now() - t0 > PROACTIVE_CONFIG.tickBudgetMs) {
      c.peopleDeferred += 1;
      continue;
    }
    try {
      const r = await runPerson(db, s, now, origin, brief, alerts);
      if (r.brief === "ready") c.briefsReady += 1;
      if (r.alerts) {
        c.alertNotices += 1;
        c.alertLines += r.alerts;
      }
      if (r.alertError) c.alertErrors += 1;
      if (r.noAccess) c.noAccess += 1;
    } catch (e) {
      console.warn("[mcp-proactive] person failed:", e instanceof Error ? e.message : String(e));
      c.alertErrors += 1;
    }
    c.peopleDone += 1;
  }
  return { ...c, ms: Date.now() - t0 };
}

/** The brief as it is now, built as the person. */
export async function previewBrief(db: DB, p: Person, origin: string, withGaps: boolean, at: Date = new Date()): Promise<BuiltBrief> {
  const now = mytNow(at);
  try {
    return await withPersonToken(db, p, (id) => buildBriefAs(db, p, id, origin, now, { withGaps: withGaps || isMonday(now) }));
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : String(e) };
  }
}

export type MyBriefSettings = {
  allowed: boolean;
  email: string;
  saved: boolean;
  subscription: { briefEnabled: boolean; briefTime: string; briefDays: "weekdays" | "daily"; alertsEnabled: boolean };
  thresholds: { label: string; value: string }[];
  schedule: string;
  supervisor: boolean;
  recent: { at: string; kind: string; items: number; status: string; note: string }[];
};

/** Settings -> AI Connector: this person's own brief / alert settings (read-only thresholds included). */
export async function myBriefSettings(db: DB, me: { id: string; email: string; role: string }, allowed: boolean): Promise<MyBriefSettings> {
  const sub = await getSubscription(db, me.id);
  const s = sub ?? { memberId: me.id, ...DEFAULT_SUBSCRIPTION };
  return {
    allowed,
    email: me.email,
    saved: !!sub,
    subscription: { briefEnabled: s.briefEnabled, briefTime: s.briefTime, briefDays: s.briefDays, alertsEnabled: s.alertsEnabled },
    thresholds: thresholdsForDisplay(),
    schedule: SCHEDULE_WORDS,
    supervisor: moodScanAllowed(me.role),
    recent: allowed ? await recentSends(db, me.id, 10) : [],
  };
}
