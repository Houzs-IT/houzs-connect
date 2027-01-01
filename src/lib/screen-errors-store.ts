// Errors are counted in connect.webhook_event (source "screen"), one row per hour, address and type, so a screen
// that fails in a loop adds to one number. At most MAX_ROWS_PER_HOUR different rows an hour and MAX_PER_ROW each.

import { sql } from "drizzle-orm";
import { getDb } from "@/db/client";
import type { ScreenError } from "@/lib/screen-errors";

export const MAX_ROWS_PER_HOUR = 50;
export const MAX_PER_ROW = 500;

export async function saveScreenError(e: ScreenError, now = new Date()): Promise<void> {
  const at = now.toISOString();
  const hour = at.slice(0, 13);
  const id = `screen:${hour}:${e.kind}:${e.name}:${e.version}:${e.path}`;
  const payload = JSON.stringify({ ...e, n: 1, last: at });
  await getDb().execute(sql`
    insert into connect.webhook_event as w (id, source, event_type, payload, processed, created_at)
    select ${id}, 'screen', ${`screen:${e.kind}`}, ${payload}::text::jsonb, true, ${at}::timestamptz
    where (select count(*) from connect.webhook_event where source = 'screen' and created_at >= ${`${hour}:00:00Z`}::timestamptz) < ${MAX_ROWS_PER_HOUR}
      or exists (select 1 from connect.webhook_event where id = ${id})
    on conflict (id) do update
      set payload = w.payload || jsonb_build_object('n', least((w.payload->>'n')::int + 1, ${MAX_PER_ROW}::int), 'last', ${at}::text)
  `);
}
