// What the store review account is shown on screens whose own reads or actions
// reach past its company, or out of the app (lib/store-review.ts). Each is built
// from the demo company's rows only, or is made up here. Nothing is sent.

import { and, desc, eq, not } from "drizzle-orm";
import { getDb } from "@/db/client";
import { channel, company, contact, contactTag, department, member, tag } from "@/db/schema";
import type { AccessView } from "@/app/(app)/settings/(center)/access/actions";
import type { Person, TeamView } from "@/app/(app)/settings/(center)/team/actions";
import type { BroadcastContact } from "@/app/(app)/campaigns/actions";
import type { CampaignTemplate } from "@/app/(app)/campaigns/spec";
import type { DripTemplate } from "@/app/(app)/drip-campaigns/spec";
import type { ItDetail, ItRequestRow } from "@/lib/it-support/shared";
import { attrs } from "@/lib/format";
import { resolveModules } from "@/lib/module-access";
import { DEMO_NOTHING_SENT } from "@/lib/review-screens";
import { reviewer } from "@/lib/review-writes";
import { REVIEW_COLLEAGUES, reviewColleagueId, reviewMaySee, shownPerson, storeReview } from "@/lib/store-review";
import type { ActivityRow } from "@/lib/activity";
import type { TrailRow } from "@/lib/audit-trail";
import { tagCompanyId } from "@/lib/tag-scope";
import { demoTemplates } from "@/lib/whatsapp/demo-templates";

type Me = { companyId: string };

export { DEMO_NOTHING_SENT };

/** The demo company's people the reviewer may be shown: itself and the invented colleagues. */
const demoPeople = (companyId: string) =>
  getDb()
    .select({ id: member.id, email: member.email, name: member.name, role: member.role, department: department.name })
    .from(member)
    .leftJoin(department, and(eq(department.id, member.departmentId), eq(department.companyId, companyId)))
    .where(and(eq(member.companyId, companyId), eq(member.active, true), shownPerson({ id: member.id, email: member.email, companyId: member.companyId }, companyId)));

const plain = (name: unknown) => String(name ?? "").trim().toLowerCase();

/**
 * attrs() for a screen: a customer's saved fields as the signed-in person may be
 * shown them. The salesperson is a name kept as text (attributes.sales_person),
 * so to the store review account it is there only when it is the account's own or
 * an invented colleague's. Everyone else gets every field, and nothing is read.
 */
export async function shownAttrs(): Promise<(a: unknown) => Record<string, string>> {
  const me = await reviewer();
  if (!me) return attrs;
  const ours = new Set((await demoPeople(me.companyId)).map((p) => plain(p.name)));
  return (a) => {
    const { sales_person: sales, ...rest } = attrs(a);
    return sales && ours.has(plain(sales)) ? { ...rest, sales_person: sales } : rest;
  };
}

/** Tables of the demo company's own working rows. People, sign-ins, access and companies are never listed. */
const TRAIL_TABLES = new Set([
  "activity_log", "auto_assign", "auto_reply", "automation", "campaign", "contact", "contact_field", "contact_tag", "conversation", "conversation_tag",
  "department", "drip_campaign", "drip_step", "form", "form_response", "message", "note", "payment", "quick_reply", "tag",
]);

/**
 * Change history for the store review account. A row is kept only when it was
 * made by that account, an invented colleague or the system, on one of the
 * tables above, and names nobody else: a positive list, so a row that got there
 * any other way is left out.
 */
export async function reviewTrail(me: Me & { id: string }, rows: TrailRow[]): Promise<TrailRow[]> {
  const invented = new Set([me.id, ...Array.from({ length: REVIEW_COLLEAGUES }, (_, n) => reviewColleagueId(n, me.companyId))]);
  const hidden = await getDb()
    .select({ id: member.id, email: member.email, name: member.name, phone: member.phone })
    .from(member)
    .where(and(eq(member.companyId, me.companyId), not(shownPerson({ id: member.id, email: member.email, companyId: member.companyId }, me.companyId))));
  const words = hidden.flatMap((h) => [h.id, h.email, h.name, h.phone]).filter((w): w is string => !!w && w.length > 2);
  const review = storeReview().email;
  const ours = new Set((await demoPeople(me.companyId)).map((p) => plain(p.name)));
  return rows.filter((r) => {
    const system = r.actorKind === "system" && !r.actorName && !r.actorEmail;
    if (!(system || (r.actorMemberId && invented.has(r.actorMemberId))) || r.onBehalfOf || !TRAIL_TABLES.has(r.table)) return false;
    const said = JSON.stringify([r.before, r.after, r.detail]).toLowerCase();
    const addresses = said.match(/[^\s"<>]+@[^\s"<>]+\.[a-z]+/g) ?? [];
    // A customer's salesperson, also where the fields were saved as JSON text.
    const sales = [...said.matchAll(/sales_person\\*":\s*\\*"([^"\\]*)/g)].map((m) => plain(m[1]));
    return addresses.every((a) => a === review || a.endsWith("@example.invalid")) && sales.every((s) => !s || ours.has(s)) && !words.some((w) => said.includes(w.toLowerCase()));
  });
}

/** Someone whose access was taken away, so Restore can be seen (Settings -> Team). */
const reviewRemoved = () => [
  { address: "demo-colleague-6@example.invalid", email: "demo-colleague-6@example.invalid", name: "Demo Colleague Six (demo)", removedBy: "Demo Colleague One (demo)", removedAt: new Date(Date.now() - 9 * 24 * 3600_000).toISOString(), canRestore: true },
];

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
  return { permitted: true, companies: [{ id: me.companyId, name: co?.name ?? "", erp: "houzs" }], people, removed: reviewRemoved() };
}

export async function reviewAccess(me: Me): Promise<AccessView> {
  const rows = await demoPeople(me.companyId);
  return {
    permitted: true,
    canEdit: true,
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

/** Activity rows for the review account: done by itself, an invented colleague or the system, and naming nobody else. */
export async function reviewActivity(me: Me & { id: string; email: string }, rows: ActivityRow[]): Promise<ActivityRow[]> {
  const everyone = await getDb().select({ id: member.id, email: member.email, name: member.name, phone: member.phone }).from(member);
  const said = (m: (typeof everyone)[number]) => [m.name, m.email, m.phone].flatMap((w) => (w?.trim() ? [w.trim().toLowerCase()] : []));
  const ours = new Set(everyone.filter((m) => reviewMaySee(me, m.id)).flatMap(said));
  const others = new Set(everyone.filter((m) => !reviewMaySee(me, m.id)).flatMap(said).filter((w) => !ours.has(w)));
  return rows.filter((r) => {
    if (r.actorId && !reviewMaySee(me, r.actorId)) return false;
    const detail = Object.entries(r.detail ?? {}).map(([k, v]) => [k, String(v ?? "").trim().toLowerCase()]);
    const namesMember = ["assigned", "watcher_added", "watcher_removed"].includes(r.action);
    return detail.every(([k, v]) => !v || (namesMember && k === "to" ? ours.has(v) : !others.has(v)));
  });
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
