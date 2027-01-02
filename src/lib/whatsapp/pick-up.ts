// WhatsApp deliveries whose processing broke off (the Worker stopped, the database did not
// answer) are finished here, from the cron tick. Meta got its 200 and does not send them again.
//
// Only WhatsApp rows: the ERP's events never carry a "processed" mark and are not work to do.
// Only the last few days, and each delivery a few times. What is safe to run again is decided
// per message in process-inbound.ts; everything else goes to a person, as a row of source
// PERSON_SOURCE that stays on the health light until somebody closes it (System Logs).

import { sql } from "drizzle-orm";
import type { DB } from "@/db/client";
import { PERSON_SOURCE } from "@/lib/system-upgrade/held";
import { loadRoutingTable } from "./channels";
import { processDelivery, type WaEntry } from "./process-inbound";

/** The webhook has 30 seconds after its answer; past this nobody is still working on the delivery. */
const LEFT_AFTER = sql`interval '3 minutes'`;
const PICK_UP_WITHIN = sql`interval '3 days'`;
const MAX_TRIES = 3;
const PER_TICK = 5;

/** Left as first written, or stopped by an error. Refused, ignored and not-assigned deliveries have their own words. */
export const UNFINISHED = sql`not processed and (event_type in ('message', 'status') or event_type like 'failed:%')`;

type Claimed = { id: string; created_at: string | Date; payload: { entry?: WaEntry[]; _work?: Record<string, string> } };

const toPerson = (db: DB, where: ReturnType<typeof sql>, reason: ReturnType<typeof sql>) =>
  db.execute(sql`
    update connect.webhook_event set source = ${PERSON_SOURCE}, event_type = ${reason}
    where source = 'whatsapp' and ${UNFINISHED} and ${where}
    returning id`) as unknown as Promise<{ id: string }[]>;

export async function pickUpUnfinished(db: DB, now = new Date()): Promise<{ picked: number; finished: number; toPerson: number; failed: number }> {
  const out = { picked: 0, finished: 0, toPerson: 0, failed: 0 };

  const spent = await toPerson(
    db,
    sql`created_at >= now() - ${PICK_UP_WITHIN} and (payload->'_pickup'->>'tries')::int >= ${MAX_TRIES}
      and (payload->'_pickup'->>'at')::timestamptz < now() - ${LEFT_AFTER}`,
    // Every message is in the chat: say what is left (the answer not known, or the picture), not that it was lost.
    sql`case
      when (select count(*) from jsonb_object_keys(coalesce(payload->'_work', '{}'))) < jsonb_array_length(jsonb_path_query_array(payload, '$.entry[*].changes[*].value.messages[*]')) then 'check:gave-up'
      when payload->'_work' @? '$.* ? (@ == "flows")' then 'check:maybe-answered'
      when payload->'_work' @? '$.* ? (@ == "answered")' then 'check:slip-not-read'
      else 'check:gave-up' end`
  );
  out.toPerson += spent.length;
  // Older ones are never run again. Once an hour is enough, as it reads a month of rows.
  if (now.getUTCMinutes() < 2) {
    const old = await toPerson(
      db,
      sql`created_at < now() - ${PICK_UP_WITHIN} and created_at >= now() - interval '30 days' and event_type <> 'status' and payload->'entry'->0->'changes'->0->'value' ? 'messages'`,
      sql`'check:too-old'`
    );
    out.toPerson += old.length;
  }

  // One statement, so two ticks at the same moment never hold the same delivery.
  const claimed = (await db.execute(sql`
    update connect.webhook_event w
    set payload = w.payload || jsonb_build_object('_pickup', jsonb_build_object(
      'tries', coalesce((w.payload->'_pickup'->>'tries')::int, 0) + 1, 'at', now()))
    where w.id in (
      select id from connect.webhook_event
      where source = 'whatsapp' and ${UNFINISHED}
        and created_at >= now() - ${PICK_UP_WITHIN} and created_at < now() - ${LEFT_AFTER}
        and jsonb_typeof(payload->'entry') = 'array'
        and coalesce((payload->'_pickup'->>'at')::timestamptz, '-infinity') < now() - ${LEFT_AFTER}
      order by created_at limit ${PER_TICK} for update skip locked)
    returning w.id, w.created_at, w.payload`)) as unknown as Claimed[];
  if (claimed.length === 0) return out;
  out.picked = claimed.length;

  const routing = await loadRoutingTable(db);
  const at = (c: Claimed) => new Date(c.created_at);
  // Oldest first: two messages of one customer are answered in the order they were written.
  for (const c of claimed.sort((a, b) => at(a).getTime() - at(b).getTime())) {
    let note: string;
    let processed = false;
    try {
      const result = await processDelivery(db, {
        eventId: c.id,
        entries: c.payload.entry ?? [],
        routing,
        again: { at: at(c), marks: c.payload._work ?? {}, kept: false },
      });
      if (result.busy) continue;
      ({ note, processed } = result);
    } catch (e) {
      console.error("WEBHOOK_PICK_UP_FAIL", e);
      note = `failed:${String((e as Error)?.message ?? e).slice(0, 120)}`;
    }
    const person = note.startsWith("check:");
    if (processed) out.finished++;
    else if (person) out.toPerson++;
    else out.failed++;
    await db.execute(sql`
      update connect.webhook_event set processed = ${processed}, event_type = ${note}, source = ${person ? PERSON_SOURCE : "whatsapp"}
      where id = ${c.id}`);
  }
  return out;
}
