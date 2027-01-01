// Puts the WhatsApp deliveries kept during maintenance (held.ts) through the same handling as any
// other, from the scheduled run: one at a time, in order of arrival, waiting for each. Never
// through the public webhook, which answers before the work is done.
//
// A delivery leaves the box only when its handling ended well, or when it lies in failed/ and
// System Logs has a row for a person. Everything before that may be repeated: the row's id is made
// from the delivery's name, and process-inbound.ts marks in it which messages it began and finished.
// One that was begun and not finished is not answered again: a person looks.

import { sql } from "drizzle-orm";
import { auditActorOf, setAuditActor } from "@/db/audit-actor";
import type { DB } from "@/db/client";
import { ensureContactColumns } from "@/db/ensure";
import { recordAuditEvent } from "@/lib/audit-trail";
import type { OtherErp } from "@/lib/erp-logins";
import { endSessionsOpenedBy } from "@/lib/member-login";
import { loadRoutingTable } from "@/lib/whatsapp/channels";
import { processDelivery, type WaEntry } from "@/lib/whatsapp/process-inbound";
import { MissingKey, PERSON_SOURCE, failedPrefix, heldPrefix, signOutPrefix, unseal, type HeldEnv, type KeptCall } from "./held";
import { runKeptCall } from "./kept-calls";
import { onLiveFiles, upgradeCode, upgradeKey, upgradeStatus } from "./state";

/** The `source` of a row while its delivery is being put back. */
export const HELD_SOURCE = "whatsapp-held";
const BUDGET_MS = 60_000;
/** Longer than any delivery takes; after it a run that was cut off no longer stands in the way. */
const LEASE_MS = 5 * 60_000;
/** The file store refuses a second write to the same file within a second. */
const RENEW_MS = 30_000;
const WRITE_GAP_MS = 1_200;
const MAX_TRIES = 5;

type Store = NonNullable<HeldEnv["FILES"]>;
type Row = { source: string; event_type: string | null; processed: boolean; payload: { entry?: WaEntry[]; _work?: Record<string, string>; _held?: { tries?: number } } };

export interface PutBack {
  done: number;
  toPerson: number;
  /** Deliveries still waiting. What the clock starts (reminders, campaigns) waits for them. */
  waiting: boolean;
  stopped?: string;
}

/** One run at a time. Null: another one is at work. */
async function takeLease(files: Store, key: string) {
  const until = () => JSON.stringify({ until: Date.now() + LEASE_MS });
  const had = await files.get(key);
  if (had) {
    const was = (await new Response(had.body).json().catch(() => null)) as { until?: number } | null;
    if ((was?.until ?? 0) > Date.now()) return null;
  }
  let held = await files.put(key, until(), { onlyIf: had ? { etagMatches: had.etag } : { etagDoesNotMatch: "*" } });
  if (!held) return null;
  let wroteAt = Date.now();
  return {
    async renew(): Promise<boolean> {
      if (Date.now() - wroteAt < RENEW_MS) return true;
      wroteAt = Date.now();
      held = held && (await files.put(key, until(), { onlyIf: { etagMatches: held.etag } }));
      return held !== null;
    },
    async giveUp(): Promise<void> {
      await new Promise((done) => setTimeout(done, Math.max(0, wroteAt + WRITE_GAP_MS - Date.now())));
      if (held) await files.put(key, JSON.stringify({ until: 0 }), { onlyIf: { etagMatches: held.etag } });
    },
  };
}

const rowId = (name: string) => `held-${name.slice(-36)}`;
const arrival = (name: string) => new Date(name.slice(0, 24));

/** The delivery's own row, made once, with one more try counted. */
async function openRow(db: DB, name: string, payload: object): Promise<Row> {
  await db.execute(sql`
    insert into connect.webhook_event (id, source, event_type, payload, processed, created_at)
    values (${rowId(name)}, ${HELD_SOURCE}, 'message', ${JSON.stringify(payload)}::jsonb, false, ${arrival(name).toISOString()}::timestamptz)
    on conflict (id) do nothing`);
  const [row] = (await db.execute(sql`
    update connect.webhook_event
    set payload = payload || jsonb_build_object('_held', jsonb_build_object('tries', coalesce((payload->'_held'->>'tries')::int, 0) + 1))
    where id = ${rowId(name)} returning source, event_type, processed, payload`)) as unknown as Row[];
  if (!row) throw new Error("the delivery's row could not be written");
  return row;
}

const close = (db: DB, name: string, source: string, note: string, processed: boolean) =>
  db.execute(sql`update connect.webhook_event set source = ${source}, event_type = ${note}, processed = ${processed} where id = ${rowId(name)}`);

async function one(db: DB, env: HeldEnv, files: Store, code: string, name: string, routing: Awaited<ReturnType<typeof loadRoutingTable>>): Promise<"done" | "person" | "again"> {
  const object = await files.get(heldPrefix(code) + name);
  if (!object) return "done";
  const sealed = await new Response(object.body).text();

  /** The row first: a person sees it even if the rest breaks off, and the next run goes on from it. */
  const toPerson = async (note: string): Promise<"person"> => {
    await close(db, name, PERSON_SOURCE, note, false);
    await files.put(failedPrefix(code) + name, sealed);
    await files.delete(heldPrefix(code) + name);
    return "person";
  };

  let body: { entry?: WaEntry[]; call?: KeptCall } | null = null;
  let unreadable: string | null = null;
  try {
    const text = await unseal(env, name, sealed);
    try {
      body = JSON.parse(text);
    } catch {
      unreadable = "check:unreadable";
    }
  } catch (e) {
    if (e instanceof MissingKey) throw e;
    unreadable = "check:cannot-open";
  }
  const call = body?.call ?? null;
  if (!unreadable && !call && !Array.isArray(body?.entry)) unreadable = "check:unreadable";

  const row = await openRow(db, name, unreadable ? {} : call ? call.body : body!);
  // Finished or given to a person by a run that broke off before it took the delivery out.
  if (row.source === PERSON_SOURCE) return toPersonAgain(files, code, name, sealed);
  if (row.processed) {
    await files.delete(heldPrefix(code) + name);
    return "done";
  }
  if (unreadable) return toPerson(unreadable);
  if ((row.payload._held?.tries ?? 1) > MAX_TRIES) return toPerson("check:gave-up");

  const mark = async (id: string, step: string) => {
    await db.execute(sql`
      update connect.webhook_event
      set payload = payload || jsonb_build_object('_work', coalesce(payload->'_work', '{}'::jsonb) || ${JSON.stringify({ [id]: step })}::jsonb)
      where id = ${rowId(name)}`);
  };
  if (call) {
    // It may have sent a WhatsApp message before it broke off, so it is never run twice.
    if (row.payload._work?.call) return toPerson("check:call-maybe-done");
    await mark("call", "begun");
    const before = auditActorOf(db);
    const outcome = await runKeptCall(call, arrival(name)).catch((e: unknown) => {
      console.error("[system-upgrade] a kept call of another system broke off", e);
      return "check:call-maybe-done";
    });
    // The call named its sender on this client, which goes on with other people's messages.
    setAuditActor(db, before);
    if (outcome.startsWith("check:")) return toPerson(outcome);
    await close(db, name, "maintenance", outcome, true);
    await files.delete(heldPrefix(code) + name);
    return "done";
  }

  let result: { note: string; processed: boolean };
  try {
    result = await processDelivery(db, body!.entry!, routing, {
      at: arrival(name),
      marks: row.payload._work ?? {},
      mark,
    });
  } catch (e) {
    console.error("[system-upgrade] a kept WhatsApp delivery did not go through: tried again on the next run", e);
    await db.execute(sql`update connect.webhook_event set event_type = ${`failed:${String((e as Error)?.message ?? e).slice(0, 120)}`} where id = ${rowId(name)}`).catch(() => {});
    return "again";
  }
  if (!result.processed) return toPerson(result.note.startsWith("dropped:number-not-assigned") ? "check:number-not-assigned" : result.note);
  await close(db, name, "whatsapp", `${result.note};kept-during-maintenance`, true);
  await files.delete(heldPrefix(code) + name);
  return "done";
}

async function toPersonAgain(files: Store, code: string, name: string, sealed: string): Promise<"person"> {
  await files.put(failedPrefix(code) + name, sealed);
  await files.delete(heldPrefix(code) + name);
  return "person";
}

/** The copies in failed/ that a person has dealt with ("I have dealt with it" in System Logs). */
async function clearLookedAt(db: DB, files: Store, code: string): Promise<void> {
  const { objects } = await files.list({ prefix: failedPrefix(code), limit: 1000 });
  if (!objects.length) return;
  const keyOf = new Map(objects.map(({ key }) => [rowId(key), key]));
  const rows = (await db.execute(sql`
    select id from connect.webhook_event
    where processed and now() is not null and id in (${sql.join([...keyOf.keys()].map((id) => sql`${id}`), sql`, `)})`)) as unknown as { id: string }[];
  if (rows.length) await files.delete(rows.map((r) => keyOf.get(r.id)!));
}

/** One scheduled run's share. `waiting` is true whenever it is not certain that the box is empty. */
export async function putBackHeld(db: DB, env: HeldEnv): Promise<PutBack> {
  const out: PutBack = { done: 0, toPerson: 0, waiting: false };
  const code = upgradeCode(env);
  const files = env.FILES;
  if (!code || !files || onLiveFiles(env)) return out;
  const first = () => files.list({ prefix: heldPrefix(code), limit: 1000 });

  let page = await first();
  if (!page.objects.length) {
    await clearLookedAt(db, files, code);
    return out;
  }
  out.waiting = true;
  const lease = await takeLease(files, upgradeKey(code, "put-back.json"));
  if (!lease) return { ...out, stopped: "another run is at work" };
  const end = Date.now() + BUDGET_MS;
  try {
    // As the webhook does: the release this maintenance was for may have brought new columns.
    await ensureContactColumns(db).catch(() => {});
    const routing = await loadRoutingTable(db);
    for (;;) {
      for (const { key } of page.objects) {
        if (Date.now() > end) return { ...out, stopped: "more on the next run" };
        const now = await upgradeStatus(env, code, null);
        if (now.phase === "closed" || (now.phase === "soon" && Date.now() >= (now.window?.startsAt ?? 0))) return { ...out, stopped: "closed again" };
        if (!(await lease.renew())) return { ...out, stopped: "another run is at work" };
        const went = await one(db, env, files, code, key.slice(heldPrefix(code).length), routing);
        // The ones behind it wait: a customer's second answer must not pass the first.
        if (went === "again") return { ...out, stopped: "one did not go through" };
        if (went === "done") out.done++;
        else out.toPerson++;
      }
      // What arrived meanwhile joined the box.
      page = await first();
      if (!page.objects.length) return { ...out, waiting: false };
    }
  } finally {
    await lease.giveUp().catch(() => {});
  }
}

/** Ends the sign-ins of accounts that changed while Connect was closed. Doing one twice changes nothing. */
export async function endKeptSignIns(db: DB, env: HeldEnv): Promise<number> {
  const code = upgradeCode(env);
  const files = env.FILES;
  if (!code || !files || onLiveFiles(env)) return 0;
  const { objects } = await files.list({ prefix: signOutPrefix(code), limit: 1000 });
  let done = 0;
  let wrong: unknown = null;
  for (const { key } of objects) {
    try {
      const object = await files.get(key);
      if (!object) continue;
      const name = key.slice(signOutPrefix(code).length);
      const { system, email } = JSON.parse(await unseal(env, name, await new Response(object.body).text())) as { system: OtherErp; email: string };
      const ended = await endSessionsOpenedBy(db, system, email, arrival(name));
      if (ended) await recordAuditEvent(db, { table: "auth", recordId: email, action: "sessions_ended", actor: { kind: "system", email, via: "erp" }, detail: { reason: "password changed in the ERP during maintenance", system } });
      await files.delete(key);
      done++;
    } catch (e) {
      wrong = e;
    }
  }
  // It stays for the next run, and the run says so in System Logs.
  if (wrong) throw wrong;
  return done;
}
