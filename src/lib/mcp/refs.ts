// The other records an action names besides its own target: the tag, the drip,
// the colleague, the customer that is kept, the number. The target's page is
// read before a proposal; these were not, so a card could carry the bare id of
// something that does not exist or belongs to another company, and the person
// said yes to it (scenario matrix, 25 Dec 2026). Here each one is found in the
// person's own company and shown by name, and what the app would refuse anyway
// is said now instead of after the yes.

import { and, eq } from "drizzle-orm";
import type { DB } from "@/db/client";
import { automationRun, contact, conversation, department, dripCampaign, dripEnrollment, dripStep, member, tag } from "@/db/schema";
import { tagCompanyId } from "@/lib/tag-scope";

type Obj = Record<string, unknown>;
const s = (v: unknown): string => (v === undefined || v === null ? "" : String(v)).trim();
const flat = (v: unknown) => s(v).replace(/\s+/g, " ");

export type Refs = { error: string } | { labels: Record<string, string> };

export const blockedWords = (who: string) => `${who} is blocked in Houzs Connect — unblock them on the Contacts page first.`;
const missing = (what: string, where: string) => ({ error: `That ${what} was not found in this company. ${where} lists them.` });

/** Actions whose tagId, memberId … must be this company's own. The rest check theirs through the record they read. */
const COLLEAGUE = new Set(["assign_conversation", "add_chat_member"]);
const TAGS = new Set(["toggle_conversation_tag", "set_contact_tag"]);

export async function checkRefs(db: DB, me: { companyId: string }, actionId: string, c: Obj): Promise<Refs> {
  const labels: Record<string, string> = {};
  const co = me.companyId;
  const customer = (id: unknown) => db.query.contact.findFirst({ where: and(eq(contact.id, s(id)), eq(contact.companyId, co)), columns: { name: true, phone: true, blocked: true } });

  if (TAGS.has(actionId)) {
    const t = await db.query.tag.findFirst({ where: and(eq(tag.id, s(c.tagId)), eq(tag.companyId, await tagCompanyId(db, co))), columns: { name: true } });
    if (!t) return missing("tag", "/tags");
    labels.tagId = flat(t.name);
  }
  if (COLLEAGUE.has(actionId)) {
    const k = actionId === "assign_conversation" ? "assignedAgentId" : "memberId";
    if (s(c[k])) {
      const m = await db.query.member.findFirst({ where: and(eq(member.id, s(c[k])), eq(member.companyId, co)), columns: { name: true, active: true } });
      if (!m) return { error: "That colleague was not found in this company. Give their name instead." };
      if (!m.active) return { error: `${flat(m.name)} no longer has access to Houzs Connect, so a chat cannot go to them.` };
      labels[k] = flat(m.name);
    }
    if (s(c.assignedDepartmentId)) {
      const d = await db.query.department.findFirst({ where: and(eq(department.id, s(c.assignedDepartmentId)), eq(department.companyId, co)), columns: { name: true } });
      if (!d) return missing("department", "/departments");
      labels.assignedDepartmentId = flat(d.name);
    }
  }
  if (actionId === "remove_chat_member") {
    const on = await db.query.conversationMember.findFirst({ where: (t, q) => q.and(q.eq(t.conversationId, s(c.conversationId)), q.eq(t.memberId, s(c.memberId))), with: { member: { columns: { name: true } } } });
    if (!on) return { error: "That colleague is not a member of this chat, so there is nobody to take off." };
    labels.memberId = flat(on.member?.name);
  }
  if (actionId === "merge_contacts") {
    const k = await customer(c.keepId);
    if (!k) return missing("customer to keep", "/contacts");
    if (s(c.keepId) === s(c.mergeId)) return { error: "The customer to keep and the duplicate are the same one." };
    labels.keepId = `${flat(k.name) || "no name"} (${k.phone})`;
  }
  if (actionId === "record_payment" || actionId === "send_contact_card" || actionId === "start_conversation") {
    const who = await customer(c.contactId);
    if (!who) return missing("customer", "/contacts");
    if (actionId === "start_conversation" && who.blocked) return { error: blockedWords(flat(who.name) || who.phone) };
    if (actionId !== "start_conversation") labels.contactId = `${flat(who.name) || "no name"} (${who.phone})`;
  }
  if (actionId === "set_automation_run_paused") {
    const [conv, run] = await Promise.all([
      db.query.conversation.findFirst({ where: eq(conversation.id, s(c.conversationId)), columns: { contactId: true } }),
      db.query.automationRun.findFirst({ where: eq(automationRun.id, s(c.runId)), columns: { contactId: true, status: true }, with: { automation: { columns: { name: true } } } }),
    ]);
    if (!run || !conv || run.contactId !== conv.contactId) return { error: "That automation is not running for this customer." };
    const name = flat(run.automation?.name);
    if (run.status !== (c.pause ? "waiting" : "paused")) return { error: `"${name}" is ${run.status} for this customer, so it cannot be ${c.pause ? "paused" : "resumed"}.` };
    labels.runId = name;
  }
  if (actionId === "enroll_conversation_in_drip") {
    const [conv, drip] = await Promise.all([
      db.query.conversation.findFirst({ where: eq(conversation.id, s(c.conversationId)), columns: { contactId: true }, with: { contact: { columns: { name: true, phone: true, blocked: true } } } }),
      db.query.dripCampaign.findFirst({ where: and(eq(dripCampaign.id, s(c.dripId)), eq(dripCampaign.companyId, co)), columns: { name: true, status: true } }),
    ]);
    if (!drip) return missing("drip", "/drip-campaigns");
    if (drip.status !== "live") return { error: `The drip "${flat(drip.name)}" is not switched on, so nobody can be added to it.` };
    if (conv?.contact.blocked) return { error: blockedWords(flat(conv.contact.name) || conv.contact.phone) };
    const [step, already] = await Promise.all([
      db.query.dripStep.findFirst({ where: eq(dripStep.dripId, s(c.dripId)), columns: { id: true } }),
      db.query.dripEnrollment.findFirst({ where: and(eq(dripEnrollment.dripId, s(c.dripId)), eq(dripEnrollment.contactId, conv?.contactId ?? ""), eq(dripEnrollment.status, "active")), columns: { id: true } }),
    ]);
    if (!step) return { error: `The drip "${flat(drip.name)}" has no messages yet, so nobody can be added to it.` };
    if (already) return { error: `This customer is already in the drip "${flat(drip.name)}".` };
    labels.dripId = flat(drip.name);
  }
  return { labels };
}
