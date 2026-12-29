// What the store review account is shown on screens whose own reads or actions
// reach past its company, or out of the app (lib/store-review.ts). Each is built
// from the demo company's rows only, or is made up here. Nothing is sent.

import { and, desc, eq } from "drizzle-orm";
import { getDb } from "@/db/client";
import { channel, company, contact, contactTag, department, member, tag } from "@/db/schema";
import type { AccessView } from "@/app/(app)/settings/(center)/access/actions";
import type { Person, TeamView } from "@/app/(app)/settings/(center)/team/actions";
import type { BroadcastContact } from "@/app/(app)/campaigns/actions";
import type { CampaignTemplate } from "@/app/(app)/campaigns/spec";
import type { DripTemplate } from "@/app/(app)/drip-campaigns/spec";
import type { ItDetail, ItRequestRow } from "@/lib/it-support/shared";
import { resolveModules } from "@/lib/module-access";
import { shownPerson } from "@/lib/store-review";
import { tagCompanyId } from "@/lib/tag-scope";
import { demoTemplates } from "@/lib/whatsapp/demo-templates";

type Me = { companyId: string };

export const DEMO_NOTHING_SENT = "Demo company: nothing was sent.";

/** The demo company's people the reviewer may be shown: itself and the invented colleagues. */
const demoPeople = (companyId: string) =>
  getDb()
    .select({ id: member.id, email: member.email, name: member.name, role: member.role, department: department.name })
    .from(member)
    .leftJoin(department, and(eq(department.id, member.departmentId), eq(department.companyId, companyId)))
    .where(and(eq(member.companyId, companyId), eq(member.active, true), shownPerson({ id: member.id, email: member.email, companyId: member.companyId })));

export async function reviewTeam(me: Me): Promise<TeamView> {
  const [co, rows] = await Promise.all([
    getDb().query.company.findFirst({ columns: { id: true, name: true }, where: eq(company.id, me.companyId) }),
    demoPeople(me.companyId),
  ]);
  const people: Person[] = rows.map((m) => ({
    key: m.email.toLowerCase(),
    name: m.name,
    email: m.email,
    role: m.role,
    department: m.department,
    division: null,
    reportsTo: null,
    reportsToEmail: null,
    access: { [me.companyId]: { companyId: me.companyId, memberId: m.id, role: m.role, fromErp: false, switchedOff: false, loginSystem: null } },
    photo: null,
    erpRole: null,
    erpRoleUnknown: false,
    roleSetHere: false,
  }));
  return { permitted: true, companies: [{ id: me.companyId, name: co?.name ?? "", erp: "houzs" }], people, removed: [] };
}

export async function reviewAccess(me: Me): Promise<AccessView> {
  const rows = await demoPeople(me.companyId);
  return {
    permitted: true,
    canEdit: false,
    people: rows.map((m) => ({ email: m.email, name: m.name, role: m.role, modules: resolveModules(m.role, []), custom: false })),
  };
}

/** The demo company's own channel rows as number cards. Meta is not asked. */
export const reviewNumbers = (me: Me) =>
  getDb().query.channel.findMany({ columns: { id: true, displayName: true, phone: true }, where: eq(channel.companyId, me.companyId) });

export async function reviewBook(me: Me): Promise<{ contacts: BroadcastContact[]; tags: string[] }> {
  const db = getDb();
  const tagCo = await tagCompanyId(db, me.companyId); // the demo company follows nobody else's list
  const [rows, links, tags] = await Promise.all([
    db.query.contact.findMany({
      where: eq(contact.companyId, me.companyId),
      columns: { id: true, name: true, phone: true, blocked: true, marketingOptIn: true },
      orderBy: desc(contact.updatedAt),
    }),
    db
      .select({ contactId: contactTag.contactId, name: tag.name })
      .from(contactTag)
      .innerJoin(tag, eq(tag.id, contactTag.tagId))
      .where(eq(tag.companyId, tagCo)),
    db.query.tag.findMany({ columns: { name: true }, where: eq(tag.companyId, tagCo) }),
  ]);
  return {
    contacts: rows.map((r) => ({ ...r, tags: links.filter((l) => l.contactId === r.id).map((l) => l.name) })),
    tags: tags.map((x) => x.name).sort((a, b) => a.localeCompare(b)),
  };
}

const approved = () => demoTemplates().filter((t) => t.status === "APPROVED");
export const reviewCampaignTemplates = (): CampaignTemplate[] =>
  approved().map((t) => ({ name: t.name, language: t.language, body: t.body, bindings: [] }));
export const reviewDripTemplates = (): DripTemplate[] =>
  approved().map((t) => ({ name: t.name, language: t.language, body: t.body, placeholders: new Set(t.body.match(/\{\{\d+\}\}/g) ?? []).size }));

const WHEN = "2026-12-01T09:00:00.000Z";
export const REVIEW_TICKETS: ItRequestRow[] = [
  { code: "CONNECT-0000", type: "bug", priority: "low", status: "resolved", title: "Demo request: a chat did not refresh (demo)", created_at: WHEN, updated_at: WHEN, assignee_name: "Demo IT (demo)", unread: false },
];
export const reviewTicket = (): ItDetail => ({
  ticket: { ...REVIEW_TICKETS[0], description: "An invented request, to show how this screen looks. Nothing here reaches IT." },
  events: [],
});
