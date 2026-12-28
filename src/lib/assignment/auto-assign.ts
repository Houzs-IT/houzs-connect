// Auto-assignment: give a genuinely human-bound conversation an owner.
//
// Strategy (B+D, Nico 2026-11-15): least-open-load over ONLINE agents, honoring
// each member's concurrency limit; if nobody eligible is online, fall back to any
// active member under their limit who has signed in to Connect before (the choice
// itself is choose.ts). Only people who can open the chat and answer it are looked
// at (whoCanAnswer). Fires from the WhatsApp webhook on the first inbound that
// no automation took — NOT on bot/automation-handled threads (see
// api/webhooks/whatsapp/route.ts) — and only while the company has switched it on.
//
// Inert by default: no auto_assign row, or enabled=false, means this does nothing
// and the conversation stays unassigned exactly as before. Never throws — a
// failure here must not cost the customer's message, which is already saved.

import { and, count, eq, isNull, isNotNull, sql } from "drizzle-orm";
import type { DB } from "@/db/client";
import { conversation, contact, member } from "@/db/schema";
import { autoAssign } from "@/db/schema";
import { ensureAutoAssignTable } from "@/db/ensure-auto-assign";
import { bypassReadCache } from "@/db/fresh";
import { companyPresence } from "@/lib/presence";
import { logActivity } from "@/lib/activity";
import { mayOpenOthers } from "@/lib/chat-recipients";
import { resolveModules } from "@/lib/module-access";
import { allowedBy, companyMatrix } from "@/lib/permissions";
import { accessTablesReady, readSavedAccess } from "@/lib/saved-access";
import { aboutThem, ticksOf } from "@/lib/team-access";
import { chooseAssignee, type Candidate } from "./choose";

/** The company's auto-assignment config, or null when off / missing / unreadable.
 *  Fresh read (a just-flipped toggle or just-changed scope must count). */
async function getAutoAssign(
  db: DB,
  companyId: string
): Promise<{ enabled: boolean; departmentId: string | null } | null> {
  try {
    await ensureAutoAssignTable(db);
    const row = await db.query.autoAssign.findFirst({
      where: and(eq(autoAssign.companyId, companyId), bypassReadCache()),
      columns: { enabled: true, departmentId: true },
    });
    return row ? { enabled: !!row.enabled, departmentId: row.departmentId ?? null } : null;
  } catch {
    // Table missing and not creatable, or a transient error: treat as off.
    return null;
  }
}

/** Is the company's auto-assignment switch on? Fresh read (a just-flipped toggle must count). */
export async function isAutoAssignEnabled(db: DB, companyId: string): Promise<boolean> {
  return !!(await getAutoAssign(db, companyId))?.enabled;
}

type Person = Candidate & { name: string; role: string; email: string; erpUserId: number | null };

/**
 * The people a chat nobody has may be given to: they have the Inbox (Settings → Access),
 * are not a driver whose chats are their own delivery jobs, and their role may reply to
 * customers (Settings → Roles). A chat given to anybody else waits for someone who
 * cannot help. Throws when the saved choices cannot be read
 * (lib/saved-access.ts), and then nobody is chosen.
 */
async function whoCanAnswer(db: DB, companyId: string, people: Person[]): Promise<Person[]> {
  await accessTablesReady(db);
  const [matrix, saved] = await Promise.all([
    companyMatrix(companyId),
    readSavedAccess<{ email: string; erp_user_id: number | null; module: string; allowed: boolean }>(db, sql`
      select email, erp_user_id, module, allowed from connect.module_access
      where company_id = ${companyId} and module = 'inbox' and ${bypassReadCache()}
      order by set_at desc
    `),
  ]);
  return people.filter((p) => {
    const inbox = resolveModules(p.role, ticksOf(aboutThem(saved, p.email, p.erpUserId))).includes("inbox");
    return mayOpenOthers({ inbox, role: p.role, seeAll: allowedBy(matrix, p.role, "seeAll") }) && allowedBy(matrix, p.role, "reply");
  });
}

/**
 * Choose and assign an owner for a newly human-bound conversation, or do nothing.
 * Returns the assigned member id, or null when disabled, when nobody is eligible,
 * or when the conversation was claimed by someone else first.
 */
export async function autoAssignConversation(
  db: DB,
  args: { companyId: string; conversationId: string }
): Promise<string | null> {
  const { companyId, conversationId } = args;
  try {
    const cfg = await getAutoAssign(db, companyId);
    if (!cfg?.enabled) return null;

    // Candidates = active members of the company. When the company scoped
    // auto-assign to one department (cfg.departmentId), only that department's
    // members — so a chat never lands on a department that doesn't work the
    // inbox. Which of those who can answer it is chosen (signed in before, under
    // their limit, online first) is choose.ts.
    const people: Person[] = await db.query.member.findMany({
      where: and(
        eq(member.companyId, companyId),
        eq(member.active, true),
        cfg.departmentId ? eq(member.departmentId, cfg.departmentId) : undefined
      ),
      columns: { id: true, name: true, role: true, email: true, erpUserId: true, concurrencyLimit: true },
    });
    const agents = await whoCanAnswer(db, companyId, people);

    // Current OPEN load per agent, company-scoped (contact.companyId), fresh so a
    // conversation assigned seconds ago still counts against its owner.
    const loadRows = await db
      .select({ agentId: conversation.assignedAgentId, open: count() })
      .from(conversation)
      .innerJoin(contact, eq(contact.id, conversation.contactId))
      .where(
        and(
          eq(contact.companyId, companyId),
          eq(conversation.status, "OPEN"),
          isNotNull(conversation.assignedAgentId),
          bypassReadCache()
        )
      )
      .groupBy(conversation.assignedAgentId);
    const openBy = new Map<string, number>(
      loadRows.filter((r) => r.agentId).map((r) => [r.agentId as string, Number(r.open)])
    );

    const chosen = chooseAssignee(agents, openBy, await companyPresence(companyId));
    if (!chosen) {
      // The chat stays unassigned. Said in the log: nobody who may answer, everybody
      // at their limit, and presence that could not be read (nobody then has a last
      // sign-in) all look the same from the inbox.
      console.warn("AUTO_ASSIGN_NOBODY", companyId, `none of ${agents.length} who can answer (${people.length} looked at) can be chosen`);
      return null;
    }

    // Claim atomically: only if still unassigned, so a racing inbound (or a human
    // who just grabbed it) can't be overwritten. No row updated = we lost the race.
    const claimed = await db
      .update(conversation)
      .set({ assignedAgentId: chosen.id })
      .where(and(eq(conversation.id, conversationId), isNull(conversation.assignedAgentId)))
      .returning({ id: conversation.id });
    if (!claimed.length) return null;

    await logActivity(db, {
      companyId,
      actorMemberId: null, // system
      entityType: "conversation",
      entityId: conversationId,
      action: "assigned",
      detail: { to: agents.find((a) => a.id === chosen.id)?.name ?? null, by: "auto", strategy: chosen.strategy },
    });
    return chosen.id;
  } catch (e) {
    console.error("AUTO_ASSIGN_FAIL", e);
    return null;
  }
}
