// The clock's stage moves (stages.ts clockMove), run from the cron tick.
//
// On the day a customer confirmed, the conversation goes to "Out Today"; once
// that day is over with no completion recorded, to "Not Completed". Completion
// itself is never guessed from the date: it comes from the ERP (a real proof of
// delivery fires the Delivery Completed flow, which sets the Completed stage).
//
// Bounded per tick, and each move goes through applyTag, so a conversation that
// has moved no longer matches the query and is never moved twice.

import { and, eq, inArray, or, sql } from "drizzle-orm";
import { getDb } from "@/db/client";
import { contact as contactTable, conversation as conversationTable, conversationTag, tag as tagTable } from "@/db/schema";
import { applyTag } from "./stage-apply";
import { CLOCK_MOVES, clockMove, stageDateKey, type StageLine } from "./stages";

const SWEEP_BATCH = 200;
const BUSINESS_TIMEZONE = "Asia/Kuala_Lumpur";

/** Today's date (yyyy-mm-dd) where the lorries run. */
export function businessDay(now: Date): string {
  return now.toLocaleDateString("en-CA", { timeZone: BUSINESS_TIMEZONE });
}

export async function sweepStageClock(now: Date = new Date()): Promise<{ outToday: number; notCompleted: number }> {
  const db = getDb();
  const today = businessDay(now);
  const result = { outToday: 0, notCompleted: 0 };

  for (const line of Object.keys(CLOCK_MOVES) as StageLine[]) {
    const move = CLOCK_MOVES[line];
    const day = sql<string>`coalesce(${contactTable.attributes} ->> ${stageDateKey(line)}::text, '')`;
    const rows = await db
      .select({
        conversationId: conversationTag.conversationId,
        contactId: conversationTable.contactId,
        // The contact's company, not the tag's: a tag can belong to the company
        // whose list this one follows, but the owner and role members to assign
        // are this company's.
        companyId: contactTable.companyId,
        tag: tagTable.name,
        day,
      })
      .from(conversationTag)
      .innerJoin(tagTable, eq(tagTable.id, conversationTag.tagId))
      .innerJoin(conversationTable, eq(conversationTable.id, conversationTag.conversationId))
      .innerJoin(contactTable, eq(contactTable.id, conversationTable.contactId))
      .where(
        and(
          sql`${day} <> ''`,
          or(
            and(inArray(tagTable.name, move.dated), sql`${day} <= ${today}`),
            and(eq(tagTable.name, move.outToday), sql`${day} < ${today}`)
          )
        )
      )
      .limit(SWEEP_BATCH);

    for (const r of rows) {
      const next = clockMove(r.tag, r.day, today);
      if (!next) continue;
      await applyTag({ companyId: r.companyId, contactId: r.contactId, conversationId: r.conversationId, tag: next });
      if (next === move.outToday) result.outToday++;
      else result.notCompleted++;
    }
  }
  return result;
}
