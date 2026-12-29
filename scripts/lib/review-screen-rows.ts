// Invented rows for the screens the store review account looks at
// (lib/review-screens.ts), written by scripts/store-review-demo-data.ts into the
// demo company only. Every one is switched off, a draft or already over: nothing
// here sends, enrols or runs. Run again and the existing rows are left as they are.

import { createHash, randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import type { DB } from "../../src/db/client";
import { ensureActivityLogTable } from "../../src/db/ensure-activity-log";
import { ensureAutoAssignTable } from "../../src/db/ensure-auto-assign";
import { ensureAutoReplyTable } from "../../src/db/ensure-auto-reply";
import { ensureDripTables } from "../../src/db/ensure-drip";
import { ensureInternalTables } from "../../src/db/ensure-internal";
import { ensureSettingsExtras } from "../../src/db/ensure-settings-extras";
import {
  autoAssign, autoReply, automation, campaign, contactField, department, dripCampaign, dripStep,
  activityLog, form, formResponse, member, payment, quickReply,
} from "../../src/db/schema";
import { sql } from "drizzle-orm";

export async function ensureReviewTables(db: DB) {
  await ensureAutoAssignTable(db);
  await ensureAutoReplyTable(db);
  await ensureDripTables(db);
  await ensureInternalTables(db);
  await ensureSettingsExtras(db);
  await ensureActivityLogTable(db);
}

/** The invented flow's steps, for its list on a phone. It is switched off, and no flow runs for the demo company (engine.ts startRun). */
export const WELCOME_FLOW = {
  layout: "tb",
  nodes: [
    { id: "t", type: "trigger", x: 0, y: 0, data: { event: "NEW_INCOMING_MESSAGE" } },
    { id: "ask", type: "ask_buttons", x: 0, y: 160, data: { message: "Hello, how can we help you today? (demo)", buttons: [{ id: "visit", label: "Visit a showroom" }, { id: "delivery", label: "Ask about delivery" }] } },
    { id: "visit", type: "send_text", x: -180, y: 360, data: { message: "The showroom is open from 10 am to 8 pm (demo)." } },
    { id: "delivery", type: "send_text", x: 180, y: 360, data: { message: "Please send your order number (demo)." } },
    { id: "tag", type: "add_tag", x: 0, y: 540, data: { tag: "Follow up (demo)" } },
  ],
  edges: [
    { from: "t", to: "ask" },
    { from: "ask", to: "visit", branch: "visit" },
    { from: "ask", to: "delivery", branch: "delivery" },
    { from: "visit", to: "tag" },
    { from: "delivery", to: "tag" },
  ],
};

export async function writeReviewScreenRows(db: DB, at: { companyId: string; channelId: string; reviewerId: string; colleagueIds: string[] }) {
  const { companyId, channelId, reviewerId, colleagueIds } = at;
  const id = (s: string) => `storereview_${s}_${companyId}`;
  for (const [i, name] of ["Sales (demo)", "Delivery (demo)"].entries()) {
    await db.insert(department).values({ id: id(`department_${i}`), companyId, name }).onConflictDoNothing();
    const [row] = await db.select({ id: department.id }).from(department).where(and(eq(department.companyId, companyId), eq(department.name, name)));
    await db.update(member).set({ departmentId: row.id }).where(and(eq(member.companyId, companyId), inArray(member.id, [colleagueIds[i]])));
  }
  await db.insert(autoReply).values({ id: id("auto_reply"), companyId, welcomeText: "Thank you for your message (demo).", awayText: "We are closed now (demo)." }).onConflictDoNothing();
  await db.insert(autoAssign).values({ id: id("auto_assign"), companyId, enabled: false }).onConflictDoNothing();
  await db.insert(quickReply).values({ id: id("quick_reply"), companyId, shortcut: "thanks-demo", body: "Thank you, we will check and reply (demo)." }).onConflictDoNothing();
  await db.insert(contactField).values({ id: id("contact_field"), companyId, key: "showroom_demo", name: "Showroom (demo)" }).onConflictDoNothing();
  for (const [i, status] of (["PENDING", "VERIFIED", "REJECTED"] as const).entries()) {
    await db
      .insert(payment)
      .values({ id: id(`payment_${i}`), contactId: id(`contact_${i}`), conversationId: id(`chat_${i}`), amount: 100 + i * 50, method: "Bank transfer (demo)", referenceNo: `DEMO-000${i}`, status })
      .onConflictDoNothing();
  }
  for (const [i, a] of ([
    { actorMemberId: colleagueIds[0], action: "assigned", detail: { to: "Store Reviewer" } },
    { actorMemberId: reviewerId, action: "status", detail: { status: "open" } },
  ] as const).entries()) {
    await db.insert(activityLog).values({ id: id(`activity_${i}`), companyId, entityType: "conversation", entityId: id(`chat_${i}`), ...a }).onConflictDoNothing();
  }
  await db
    .insert(automation)
    .values({ id: id("automation"), companyId, channelId, name: "Welcome flow (demo)", triggerType: "NEW_INCOMING_MESSAGE", enabled: false, graph: WELCOME_FLOW })
    .onConflictDoNothing();
  // Written by an earlier run with its first step only: the steps are put in, unless the reviewer changed it.
  await db
    .update(automation)
    .set({ graph: WELCOME_FLOW })
    .where(and(eq(automation.id, id("automation")), eq(automation.companyId, companyId), eq(automation.enabled, false), sql`jsonb_array_length(${automation.graph}->'nodes') = 1`));
  await db.insert(campaign).values({ id: id("campaign"), companyId, channelId, name: "Showroom weekend (demo)", templateName: "showroom_promo", status: "sent" }).onConflictDoNothing();
  await db.insert(dripCampaign).values({ id: id("drip"), companyId, channelId, name: "After delivery (demo)" }).onConflictDoNothing();
  await db.insert(dripStep).values({ id: id("drip_step"), dripId: id("drip"), afterAmount: 2, templateName: "showroom_promo", templateLang: "en", templateBody: "Hi {{1}}! (demo)" }).onConflictDoNothing();
  await db.insert(form).values({ id: id("form"), companyId, name: "Delivery feedback (demo)", fields: [{ key: "comment", label: "Comment (demo)", type: "text" }] }).onConflictDoNothing();
  await db.insert(formResponse).values({ id: id("form_response"), formId: id("form"), contactId: id("contact_0"), answers: { comment: "All good (demo)." } }).onConflictDoNothing();
  // A key that was revoked before it was ever shown: it opens nothing.
  await db.execute(sql`
    insert into connect.api_key (id, company_id, name, prefix, hash, created_by_member_id, revoked_at)
    values (${id("api_key")}, ${companyId}, 'Example key (demo)', 'demo', ${createHash("sha256").update(randomUUID()).digest("hex")}, ${reviewerId}, now())
    on conflict do nothing
  `);
  await db.execute(sql`
    insert into connect.staff_report (id, company_id, reporter_member_id, reporter_email, reported_member_id, reported_company_id, kind, target, excerpt, reason)
    values (${id("report")}, ${companyId}, ${colleagueIds[1]}, ${"demo-colleague-2@example.invalid"}, ${colleagueIds[2]}, ${companyId}, 'person', ${"demo-colleague-3@example.invalid"}, 'An invented report (demo).', 'other')
    on conflict do nothing
  `);
}

/** How many of those rows are there now, by table: the read-back's check. */
export async function countReviewScreenRows(db: DB, companyId: string): Promise<number> {
  const tables = ["activity_log", "department", "auto_reply", "auto_assign", "quick_reply", "contact_field", "payment", "automation", "campaign", "drip_campaign", "drip_step", "form", "form_response", "api_key", "staff_report"];
  let n = 0;
  for (const t of tables) {
    const rows = (await db.execute(sql`select count(*)::int as n from ${sql.raw(`connect.${t}`)} where id like ${"storereview_%_" + companyId}`)) as unknown as { n: number }[];
    n += rows[0]?.n ?? 0;
  }
  return n;
}

/** One department pair, three payments, two activity lines, one of everything else. */
export const REVIEW_SCREEN_ROWS = 19;
