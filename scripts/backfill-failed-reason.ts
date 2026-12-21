// One-time backfill for migration 0039: copy Meta's `failed` delivery statuses of
// the last 7 days from the stored webhooks onto their message rows, 500 rows at a
// time (each batch is its own short transaction). Safe to run again: a message
// that already has failed_at is skipped. Deletes nothing.
//   DATABASE_URL=... node node_modules/tsx/dist/cli.mjs scripts/backfill-failed-reason.ts
// With --campaigns it fills campaign messages only, from all stored webhooks, so
// older campaigns' error summaries have their reasons too.
import { scriptDb } from "./_env";

const BATCH = 500;
const CAMPAIGNS = process.argv.includes("--campaigns");

async function main() {
  const { sql } = scriptDb();
  let total = 0;
  for (;;) {
    const rows = await sql`
      with failed as (
        select distinct on (s->>'id') s->>'id' as wa_id, w.created_at as at,
          s->'errors'->0->>'code' as code, s->'errors'->0->>'title' as title
        from connect.webhook_event w,
          jsonb_path_query(w.payload, '$.entry[*].changes[*].value.statuses[*] ? (@.status == "failed")') s
        where w.source = 'whatsapp' ${CAMPAIGNS ? sql`` : sql`and w.created_at > now() - interval '7 days'`}
        order by s->>'id', w.created_at
      ), batch as (
        select m.id, f.at, f.code, f.title
        from failed f join connect.message m on m.wa_message_id = f.wa_id
        where m.direction = 'OUT' and m.failed_at is null and m.status in ('QUEUED', 'SENT', 'FAILED')
          ${CAMPAIGNS ? sql`and m.campaign_id is not null` : sql``}
        limit ${BATCH}
      )
      update connect.message m
      set status = 'FAILED', failed_at = b.at, failed_code = b.code, failed_title = b.title
      from batch b where m.id = b.id
      returning m.id
    `;
    total += rows.length;
    console.log(`backfilled ${rows.length} (total ${total})`);
    if (rows.length < BATCH) break;
  }
  await sql.end();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
