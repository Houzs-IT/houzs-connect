// An ERP event that arrives twice is carried out once.
//
// The ERP may add two fields to its POST (both optional; without them nothing changes):
//   requestId  its own number for this event, the same when it sends the event again;
//   sentAt     when it sent it, so details that arrive late do not replace newer ones
//              (handleErpWebhook).
//
// The event's row in webhook_event is the lock: its primary key is made from the requestId.
// Its payload carries `_once`: { state, at, answer }.
//   received  being worked on; nothing has gone to the customer yet;
//   sending   set just before the first message is sent;
//   done      finished, with the answer the ERP got, which a repeat gets again.
// A repeat never sends. Only work that certainly stopped before "sending" may start again.

import { sql } from "drizzle-orm";
import { getDb, type DB } from "@/db/client";
import { handleErpWebhook, type ErpWebhookPayload } from "./dispatch";

/** Past this, a request that never got to sending has stopped. Well over the time a Worker request lives. */
const STOPPED_AFTER = sql`interval '5 minutes'`;

export const REQUEST_ID = /^[\w.:-]{8,120}$/;

type Answer = { ok: boolean; [k: string]: unknown };
type Row = { state: string | null; answer: Answer | null; phone: string | null; automation: string | null };

async function rowId(p: ErpWebhookPayload): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${p.companySlug ?? ""}|${p.requestId}`));
  return `erp-${Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("").slice(0, 40)}`;
}

/** Take this event: a new row, or one whose work stopped before anything was sent. */
async function take(db: DB, id: string, token: string, p: ErpWebhookPayload): Promise<boolean> {
  const payload = JSON.stringify({ ...p, _once: { state: "received", token } });
  const rows = (await db.execute(sql`
    insert into connect.webhook_event as w (id, source, event_type, payload, processed)
    values (${id}, 'erp', ${p.automation ?? "order_event"}, jsonb_set(${payload}::jsonb, '{_once,at}', to_jsonb(now())), false)
    on conflict (id) do update set payload = excluded.payload
      where w.payload->>'phone' is not distinct from excluded.payload->>'phone'
        and w.payload->>'automation' is not distinct from excluded.payload->>'automation'
        and (w.payload->'_once'->>'state' = 'stopped'
          or (w.payload->'_once'->>'state' = 'received' and (w.payload->'_once'->>'at')::timestamptz < now() - ${STOPPED_AFTER}))
    returning id`)) as unknown as { id: string }[];
  return rows.length > 0;
}

/** Move our own hold on. False: somebody else has taken the event over since. */
async function move(db: DB, id: string, token: string, from: string, to: string, answer?: Answer): Promise<boolean> {
  const more = JSON.stringify({ state: to, ...(answer ? { answer } : {}) });
  const rows = (await db.execute(sql`
    update connect.webhook_event
    set payload = jsonb_set(payload, '{_once}', (payload->'_once') || ${more}::jsonb), processed = ${to === "done"}
    where id = ${id} and payload->'_once'->>'token' = ${token} and payload->'_once'->>'state' = ${from}
    returning id`)) as unknown as { id: string }[];
  return rows.length > 0;
}

export async function receiveErpWebhook(p: ErpWebhookPayload): Promise<{ status: number; body: Answer }> {
  const plain = (r: Answer) => ({ status: r.ok ? 200 : 400, body: r });
  if (p.requestId == null) return plain(await handleErpWebhook(p));
  if (typeof p.requestId !== "string" || !REQUEST_ID.test(p.requestId)) {
    return { status: 400, body: { ok: false, error: "requestId must be 8 to 120 letters, digits or . _ : -" } };
  }

  const db = getDb();
  const id = await rowId(p);
  const token = crypto.randomUUID();
  if (!(await take(db, id, token, p))) {
    const [was] = (await db.execute(sql`
      select payload->'_once'->>'state' as state, payload->'_once'->'answer' as answer, payload->>'phone' as phone, payload->>'automation' as automation
      from connect.webhook_event where id = ${id} and now() is not null`)) as unknown as Row[];
    if (was && (was.phone !== String(p.phone) || was.automation !== (p.automation ?? null))) {
      return { status: 409, body: { ok: false, error: "this requestId was used for another event" } };
    }
    if (was?.state === "done" && was.answer) return { status: was.answer.ok ? 200 : 400, body: { ...was.answer, duplicate: true } };
    return {
      status: 409,
      body: {
        ok: false,
        duplicate: true,
        error:
          was?.state === "sending"
            ? "already received; whether the customer got the message is not known, so it is not sent again"
            : "already received and still being worked on",
      },
    };
  }

  let sending = false;
  try {
    const answer = (await handleErpWebhook(p, {
      logged: true,
      beforeSending: async () => {
        if (!(await move(db, id, token, "received", "sending"))) throw new Error("another copy of this event has taken over");
        sending = true;
      },
    })) as Answer;
    await move(db, id, token, sending ? "sending" : "received", "done", answer);
    return plain(answer);
  } catch (e) {
    // Nothing was sent: the ERP may send the same event again and have it carried out.
    if (!sending) await move(db, id, token, "received", "stopped").catch(() => false);
    throw e;
  }
}
