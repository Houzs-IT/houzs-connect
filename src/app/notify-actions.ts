"use server";

import { sql } from "drizzle-orm";
import { getDb } from "@/db/client";
import { ensureSettingsExtras } from "@/db/ensure-settings-extras";
import { getCurrentMember } from "@/lib/current-member";
import { isMcpAdminRole } from "@/lib/mcp/core";
import { NOTIFY_KINDS, noticesSince, type Notice } from "@/lib/notifications";
import { isAdminRole } from "@/lib/permissions";
import { noticeRights } from "@/lib/notice-rights";

/** What happened for me since `since` (ISO), for the browser alerts. */
export async function checkNotices(since: string): Promise<Notice[]> {
  const me = await getCurrentMember();
  if (!me) return [];
  const from = new Date(since);
  // Never reach further back than ten minutes — a tab left asleep should not
  // replay the whole afternoon.
  const floor = new Date(Date.now() - 10 * 60_000);
  const { viewer, final, approver } = await noticeRights(me);
  const allRequests = final || isAdminRole(me.role);
  return noticesSince(viewer, Number.isNaN(from.getTime()) || from < floor ? floor : from, { approver, finalApprover: final, allRequests, aiAdmin: isMcpAdminRole(me.role) });
}

/** The bell in the top bar: the last day of everything, newest first, and whether part of it could not be read. */
export async function recentNotices(): Promise<{ items: Notice[]; unread: boolean }> {
  const me = await getCurrentMember();
  if (!me) return { items: [], unread: false };
  let unread = false;
  const { viewer, final, approver } = await noticeRights(me);
  const allRequests = final || isAdminRole(me.role);
  const items = await noticesSince(viewer, new Date(Date.now() - 86_400_000), { approver, finalApprover: final, allRequests, aiAdmin: isMcpAdminRole(me.role), all: true, onUnread: () => (unread = true) });
  // Not cut again here: every kind is already limited, and the last rows are the
  // customers who have waited longest.
  return { items, unread };
}

/** Save one choice on Settings → Notifications. */
export async function setNotifyPref(kind: string, channel: "browser" | "email", on: boolean): Promise<{ ok: boolean }> {
  const me = await getCurrentMember();
  if (!me || !(NOTIFY_KINDS as readonly string[]).includes(kind)) return { ok: false };
  const db = getDb();
  await ensureSettingsExtras(db);
  const browser = channel === "browser" ? on : true;
  const email = channel === "email" ? on : false;
  await db.execute(sql`
    insert into connect.notification_pref (member_id, kind, browser, email)
    values (${me.id}, ${kind}, ${browser}, ${email})
    on conflict (member_id, kind) do update set
      ${channel === "browser" ? sql`browser = ${on}` : sql`email = ${on}`}, updated_at = now()
  `);
  return { ok: true };
}
