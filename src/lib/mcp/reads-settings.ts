// Settings and the person's own pages, as AI Connector reads (owner 2026-12-16:
// the connector covers everything staff can do). The connector already changes
// these settings through the write catalog; these reads show them first, as
// the page shows them to the same person.
//
// Each read applies its page's own gate: the Settings module (Settings →
// Access) like the (center) layouts' requireModule("settings"); Owner / Admin /
// Super Admin where the page uses requireAdmin or says "owners and admins";
// the person's own row for My profile, Notifications and AI actions. Every
// query is scoped to the person's company, including the pages that show an
// admin several companies (Team, Billing, Numbers): the connector stays in the
// company the person connected from.
//
// Never here, on purpose: Developers (API keys and webhooks), Security
// (sign-in), the AI Connector page itself, secret values on Integrations (only
// whether each one is connected), and sample customers' details.

import { and, asc, count, desc, eq, inArray, like as sqlLike, sql } from "drizzle-orm";
import {
  autoAssign,
  autoReply,
  channel,
  company,
  contact,
  contactField,
  conversation,
  department,
  form,
  formResponse,
  member,
  memberPhoto,
  message,
  payment,
  quickReply,
  tag,
} from "@/db/schema";
import { ensureAccessTables } from "@/db/ensure-access";
import { ensureAutoAssignTable } from "@/db/ensure-auto-assign";
import { ensureAutoReplyTable } from "@/db/ensure-auto-reply";
import { ensureMemberPhotoTable } from "@/db/ensure-member-photo";
import { readFields } from "@/app/(app)/forms/fields";
import { defaultAutoReplies } from "@/lib/auto-reply/defaults";
import { BUILT_IN_FIELDS } from "@/lib/automation/vars";
import { loadBilling, pickMonth } from "@/lib/billing";
import { brandForCompanyId } from "@/lib/brand-company";
import { resolveModules, roleModules } from "@/lib/module-access";
import { aboutThem, LEFT, ticksOf } from "@/lib/team-access";
import { NOTIFY_KINDS, loadPrefs } from "@/lib/notifications";
import { CAPABILITIES, MATRIX_ROLES, can, companyMatrix, isAdminRole } from "@/lib/permissions";
import { receiptAiState } from "@/lib/receipt-vision";
import { photoKey } from "@/lib/member-photo";
import { isLive, phoneNumberInfo } from "@/lib/whatsapp/cloud-api";
import { demoTemplates } from "@/lib/whatsapp/demo-templates";
import { sumCost } from "@/lib/whatsapp/spend";
import { bindingKey, loadTemplateBindings } from "@/lib/whatsapp/templateBindings";
import { SHARED_OWNER, templateOwner, visibleOwners, type TemplateOwner } from "@/lib/whatsapp/templateCompany";
import { headerKey, storedHeaders } from "@/lib/whatsapp/templateMedia";
import { loadTemplateOwnerOverrides } from "@/lib/whatsapp/templateOwnerStore";
import { countPlaceholders, editBlock, listTemplates, templateConfig, type RemoteTemplate } from "@/lib/whatsapp/templates";
import { starterSetForSlug } from "@/app/(app)/templates/starterTemplates";
import { channelForNumber, loadRoutingTable, senderIdForChannel } from "@/lib/whatsapp/channels";
import { mayManageWaba, numberRefusal } from "@/lib/whatsapp/number-scope";
import { getNumber, listNumbers, wabaConfig } from "@/lib/whatsapp/numbers";
import { getBusinessProfile } from "@/lib/whatsapp/profile";
import { intParam, strParam } from "./core";
import { ReadError } from "./read-error";
import { customerLabel } from "./reads-internal";
import type { Endpoint, ReadCtx } from "./reads";
import { tagCompanyId } from "@/lib/tag-scope";

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const iso = (d: Date | string | null | undefined) => (d ? (d instanceof Date ? d : new Date(d)).toISOString() : null);

/** The page's requireAdmin: Owner, Admin or Super Admin. */
function adminOnly(ctx: ReadCtx): void {
  if (!isAdminRole(ctx.me.role)) throw new ReadError(403, "Owners, admins and Super Admins only (the same as this page in Houzs Connect).");
}

/** A get_file id the reads hand out; get_file re-reads its owner as the person before serving it. */
export const memberPhotoFileId = (memberId: string) => `member:${memberId}:photo`;
export const templateHeaderFileId = (templateId: string, mediaId: string) => `template:${templateId}:header/${mediaId}`;

/** Whether this member row's person has a profile photo (stored per person, by email). */
async function hasPhoto(ctx: ReadCtx, email: string): Promise<boolean> {
  try {
    await ensureMemberPhotoTable(ctx.db);
    const r = await ctx.db.select({ e: memberPhoto.email }).from(memberPhoto).where(eq(memberPhoto.email, photoKey(email))).limit(1);
    return !!r[0];
  } catch {
    return false;
  }
}

/* ---------- templates (Settings → Templates) ---------- */

type ScopedTemplate = RemoteTemplate & { owner: TemplateOwner };

/**
 * The template list as the Templates page builds it: Meta's list (or the demo
 * set before Meta is connected), each template's company, and only the brands
 * this person's company works with (every company shares one WhatsApp account).
 */
async function scopedTemplates(ctx: ReadCtx): Promise<{ configured: boolean; error: string | null; templates: ScopedTemplate[] }> {
  const cfg = templateConfig();
  let all: RemoteTemplate[] = [];
  let error: string | null = null;
  let configured = true;
  if (!cfg) {
    if (isLive()) configured = false;
    else all = demoTemplates(await brandForCompanyId(ctx.me.companyId));
  } else {
    const res = await listTemplates(cfg);
    if (res.ok) all = res.templates;
    else error = res.error;
  }
  const [companies, overrides] = await Promise.all([
    ctx.db.select({ id: company.id, code: company.code }).from(company).where(eq(company.id, ctx.me.companyId)),
    loadTemplateOwnerOverrides().catch(() => new Map<string, TemplateOwner>()),
  ]);
  const visible = visibleOwners(companies[0]?.code ?? null);
  const withOwner = all.map((x) => ({ ...x, owner: overrides.get(x.name) ?? templateOwner(x) }));
  return { configured, error, templates: visible ? withOwner.filter((x) => visible.has(x.owner ?? SHARED_OWNER)) : withOwner };
}

async function templateViews(ctx: ReadCtx, list: ScopedTemplate[]) {
  const [bindings, headers] = await Promise.all([loadTemplateBindings(ctx.me.companyId).catch(() => new Map()), storedHeaders(ctx.db)]);
  return list.map((x) => {
    const f = headers.get(headerKey(x.name, x.language));
    return {
      id: x.id,
      name: x.name,
      language: x.language,
      category: x.category,
      status: x.status,
      company: x.owner,
      header: x.header,
      headerFormat: x.headerFormat,
      body: x.body,
      footer: x.footer,
      buttons: x.buttons,
      rejectedReason: x.rejectedReason ?? null,
      bindings: bindings.get(bindingKey(x.name, x.language))?.bindings ?? [],
      examples: x.examples ?? [],
      editBlocked: editBlock(x),
      headerFile: f ? { fileId: templateHeaderFileId(x.id, f.id), name: f.fileName, format: f.format } : null,
    };
  });
}

async function fieldOptions(ctx: ReadCtx) {
  const custom = await ctx.db
    .select({ key: contactField.key, name: contactField.name })
    .from(contactField)
    .where(eq(contactField.companyId, ctx.me.companyId))
    .orderBy(asc(contactField.name));
  return [...BUILT_IN_FIELDS.map((f) => ({ key: f.key, name: f.name, builtIn: true })), ...custom.map((f) => ({ key: f.key, name: f.name, builtIn: false }))];
}

/* ---------- Files (Settings → Files) ---------- */

const FILE_TYPES = ["IMAGE", "DOCUMENT", "AUDIO", "VIDEO"] as const;

async function companyFiles(ctx: ReadCtx, q: Record<string, unknown>) {
  const { db, me } = ctx;
  const type = strParam(q.type, 20);
  const want = (FILE_TYPES as readonly string[]).includes(type) ? [type] : type === "receipts" ? [] : [...FILE_TYPES];
  const term = strParam(q.q, 60).replace(/[%_\\]/g, "");
  // Loaded lazily: reads.ts lists this module.
  const { chatScopeWhere, phoneDigits } = await import("./reads");
  const digits = phoneDigits(term);
  const who = term
    ? sql`(${contact.name} ilike ${`%${term}%`} ${digits.length >= 3 ? sql`or ${contact.phone} like ${`%${digits}%`}` : sql``})`
    : undefined;
  const limit = intParam(q.limit, 60, 1, 120);
  // Chat files are chat content: the connector's chat-words scope (supervisors
  // their inbox, everyone else their own and their team's chats), stricter than
  // the page's company-wide list.
  const scope = ctx.modules.includes("inbox") ? await chatScopeWhere(ctx) : null;
  const msgs =
    want.length && scope !== null
      ? await db
          .select({ id: message.id, kind: message.type, direction: message.direction, at: message.createdAt, name: contact.name, phone: contact.phone, conversationId: message.conversationId })
          .from(message)
          .innerJoin(conversation, eq(conversation.id, message.conversationId))
          .innerJoin(contact, eq(contact.id, conversation.contactId))
          .where(and(scope, eq(contact.companyId, me.companyId), sqlLike(message.mediaUrl, "whatsapp-media:%"), inArray(message.type, want as (typeof FILE_TYPES)[number][]), who))
          .orderBy(desc(message.createdAt))
          .limit(limit)
      : [];
  // Payment slips: the Payments module and its "payments" permission, as the payments read and its CSV.
  const slips =
    (type === "" || type === "all" || type === "receipts") && ctx.modules.includes("payments") && (await can(me, "payments"))
      ? await db
          .select({ id: payment.id, reference: payment.referenceNo, at: payment.createdAt, name: contact.name, phone: contact.phone })
          .from(payment)
          .innerJoin(contact, eq(contact.id, payment.contactId))
          .where(and(eq(contact.companyId, me.companyId), sqlLike(payment.receiptMediaUrl, "whatsapp-media:%"), who))
          .orderBy(desc(payment.createdAt))
          .limit(limit)
      : [];
  const files = [
    ...msgs.map((m) => ({ fileId: `conversation:${m.conversationId}:msg/${m.id}`, kind: m.kind, direction: m.direction, at: iso(m.at), customer: customerLabel(m.name || m.phone), conversationId: m.conversationId })),
    ...slips.map((p) => ({ fileId: `payment:${p.id}:receipt`, kind: "RECEIPT", direction: "IN", at: iso(p.at), customer: customerLabel(p.name || p.phone), reference: p.reference })),
  ]
    .sort((a, b) => String(b.at).localeCompare(String(a.at)))
    .slice(0, limit);
  return {
    files,
    notes: [
      "Open one with get_file {id: fileId}.",
      ...(scope === null ? ["Chat files need Service (inbox), which is not turned on for your account."] : []),
      "Chat files are those of chats assigned to you or your team (supervisors: their inbox), the connector's rule for customer chat content.",
    ],
  };
}

/* ---------- the endpoints ---------- */

export const SETTINGS_ENDPOINTS: Endpoint[] = [
  {
    path: "/settings",
    module: "settings",
    description: "Settings → General: this company as Connect knows it (name, default WhatsApp number) and how many members, contact fields, tags and quick replies it has.",
    async run({ db, me }) {
      const n = (rows: { n: number }[]) => Number(rows[0]?.n ?? 0);
      const [co, ch, members, fields, tags, replies] = await Promise.all([
        db.select({ name: company.name }).from(company).where(eq(company.id, me.companyId)).limit(1),
        db.select({ name: channel.displayName, phone: channel.phone }).from(channel).where(eq(channel.companyId, me.companyId)).orderBy(desc(channel.isDefault), asc(channel.displayName)).limit(1),
        db.select({ n: count() }).from(member).where(eq(member.companyId, me.companyId)),
        db.select({ n: count() }).from(contactField).where(eq(contactField.companyId, me.companyId)),
        tagCompanyId(db, me.companyId).then((tagCo) => db.select({ n: count() }).from(tag).where(eq(tag.companyId, tagCo))),
        db.select({ n: count() }).from(quickReply).where(eq(quickReply.companyId, me.companyId)),
      ]);
      return {
        company: co[0]?.name ?? null,
        timezone: "Asia/Kuala_Lumpur",
        defaultNumber: ch[0] ? { name: ch[0].name, phone: ch[0].phone } : null,
        counts: { members: n(members), contactFields: n(fields), tags: n(tags), quickReplies: n(replies) },
      };
    },
  },
  {
    path: "/settings/auto-assign",
    module: "settings",
    description: "Settings → Auto-assign: whether new unhandled chats are handed to an available agent automatically, and for which department. Owners / admins change it (save_auto_assign).",
    async run({ db, me }) {
      await ensureAutoAssignTable(db).catch(() => {});
      const [row, depts] = await Promise.all([
        db.query.autoAssign.findFirst({ where: eq(autoAssign.companyId, me.companyId) }),
        db.select({ id: department.id, name: department.name }).from(department).where(eq(department.companyId, me.companyId)).orderBy(asc(department.name)),
      ]);
      return {
        enabled: !!row?.enabled,
        departmentId: row?.departmentId ?? null,
        department: depts.find((d) => d.id === row?.departmentId)?.name ?? null,
        departments: depts,
        canEdit: isAdminRole(me.role),
        lastSaved: row ? { at: iso(row.updatedAt), by: row.updatedBy } : null,
      };
    },
  },
  {
    path: "/settings/auto-replies",
    module: "settings",
    description: "Settings → Auto replies: the welcome and away messages customers get automatically, the opening hours and how often the away message repeats. Owners / admins change them (save_auto_replies).",
    async run({ db, me }) {
      await ensureAutoReplyTable(db).catch(() => {});
      const [row, co] = await Promise.all([
        db.query.autoReply.findFirst({ where: eq(autoReply.companyId, me.companyId) }),
        db.select({ name: company.name }).from(company).where(eq(company.id, me.companyId)).limit(1),
      ]);
      const s = row ?? defaultAutoReplies(co[0]?.name ?? "our company");
      return {
        welcomeEnabled: s.welcomeEnabled,
        welcomeText: s.welcomeText,
        welcomeAfterHours: s.welcomeAfterHours,
        awayEnabled: s.awayEnabled,
        awayText: s.awayText,
        hours: s.hours ?? null,
        timezone: s.timezone,
        awayRepeatHours: s.awayRepeatHours,
        saved: !!row,
        canEdit: isAdminRole(me.role),
        lastSaved: row ? { at: iso(row.updatedAt), by: row.updatedBy } : null,
      };
    },
  },
  {
    path: "/settings/library",
    module: "settings",
    description: "Settings → Library: the company's quick replies (/shortcut and text), tags and custom contact fields.",
    async run({ db, me }) {
      const [fields, tags, replies] = await Promise.all([
        db.select({ id: contactField.id, key: contactField.key, name: contactField.name, type: contactField.type, options: contactField.options }).from(contactField).where(eq(contactField.companyId, me.companyId)).orderBy(asc(contactField.name)),
        tagCompanyId(db, me.companyId).then((tagCo) => db.select({ id: tag.id, name: tag.name, color: tag.color }).from(tag).where(eq(tag.companyId, tagCo)).orderBy(asc(tag.name))),
        db.select({ id: quickReply.id, shortcut: quickReply.shortcut, body: quickReply.body }).from(quickReply).where(eq(quickReply.companyId, me.companyId)).orderBy(asc(quickReply.shortcut)),
      ]);
      return { quickReplies: replies, tags, contactFields: fields };
    },
  },
  {
    path: "/inbox/templates",
    module: "inbox",
    description: "What can be sent in a chat: the approved WhatsApp templates of this company's brands (name, language, category, text, and how many {{n}} values each takes) for propose_send_template, and the company's quick replies. q = words in the name or text.",
    params: { q: "optional words" },
    async run(ctx, _p, q) {
      const term = strParam(q.q, 60).toLowerCase();
      const has = (...x: string[]) => !term || x.some((t) => t.toLowerCase().includes(term));
      const [t, replies] = await Promise.all([
        scopedTemplates(ctx),
        ctx.db.select({ shortcut: quickReply.shortcut, body: quickReply.body }).from(quickReply).where(eq(quickReply.companyId, ctx.me.companyId)).orderBy(asc(quickReply.shortcut)),
      ]);
      return {
        ...(t.error || !t.configured ? { templatesError: "The templates could not be read from WhatsApp now." } : {}),
        templates: t.templates.filter((x) => x.status === "APPROVED" && has(x.name, x.body ?? "")).map((x) => ({ name: x.name, language: x.language, category: x.category, text: x.body, values: countPlaceholders(x.body ?? "") })),
        quickReplies: replies.filter((x) => has(x.shortcut, x.body)),
      };
    },
  },
  {
    path: "/settings/files",
    module: "settings",
    description: "Settings → Files: photos, documents, voice notes and videos customers and staff sent, and payment slips, newest first, each with a fileId for get_file. type = IMAGE | DOCUMENT | AUDIO | VIDEO | receipts; q = a customer's name or phone.",
    params: { type: "optional filter", q: "optional customer name / phone", limit: "1-120 (default 60)" },
    run: (ctx, _p, q) => companyFiles(ctx, q),
  },
  {
    path: "/settings/billing",
    module: "settings",
    description: "Settings → Billing for this company: seats, WhatsApp numbers, messages sent and received, and Meta's charges by category for a month (month = YYYY-MM, default this month).",
    params: { month: "YYYY-MM, one of the last 12 months" },
    async run({ me }, _p, q) {
      const { month, months } = pickMonth(strParam(q.month, 7));
      const { bill, companies } = await loadBilling(month, null); // the store review account has no connector
      const mine = companies.find((c) => c.id === me.companyId);
      return {
        month,
        months,
        currency: bill.ok ? bill.currency : null,
        metaError: bill.ok ? null : bill.error,
        seats: mine?.seats ?? 0,
        numbers: mine?.numbers.map((n) => ({ name: n.name, phone: n.phone, cost: sumCost(n.rows) })) ?? [],
        sent: mine?.sent ?? 0,
        received: mine?.received ?? 0,
        charges: mine?.rows ?? [],
        total: sumCost(mine?.rows ?? []),
      };
    },
  },
  {
    path: "/settings/integrations",
    module: "settings",
    description: "Settings → Integrations: whether WhatsApp, the ERP webhook, driver events and the receipt-reading AI are connected, and when each last did something. Never a key or token.",
    async run({ db, me }) {
      const last = async (q: ReturnType<typeof sql>) => {
        const r = (await db.execute(q)) as unknown as { at: string | null }[];
        return iso(r[0]?.at ?? null);
      };
      const [wa, erpAt, driverAt] = await Promise.all([
        phoneNumberInfo().catch(() => null),
        last(sql`select max(created_at) as at from connect.webhook_event where source = 'erp'`),
        last(sql`select max(d.created_at) as at from connect.driver_event d join connect.contact c on c.id = d.contact_id where c.company_id = ${me.companyId}`),
      ]);
      const live = isLive();
      return {
        whatsapp: { mode: live ? "LIVE" : "DEMO", connection: live ? (wa?.connection ?? (!wa || wa.error ? `not known (${wa?.error ?? "Meta could not be asked"})` : "not set")) : "demo", number: wa?.displayPhoneNumber ?? null, verifiedName: wa?.verifiedName ?? null },
        erpOrders: "paused",
        erpWebhook: { connected: !!erpAt, lastEventAt: erpAt },
        driverEvents: { connected: !!driverAt, lastEventAt: driverAt },
        receiptAi: receiptAiState(),
      };
    },
  },
  {
    path: "/settings/numbers",
    module: "settings",
    description: "Settings → Numbers for this company: the WhatsApp numbers its chats use (name, phone, default, live or demo), each with its phoneId for /settings/numbers/:id and the number actions. A Super Admin also gets every number on the shared WhatsApp account (onAccount). Owners / admins only, as on the page.",
    async run(ctx) {
      adminOnly(ctx);
      const rows = await ctx.db
        .select({ id: channel.id, name: channel.displayName, phone: channel.phone, isDefault: channel.isDefault, mode: channel.mode, provider: channel.provider, metaNumber: channel.phoneNumberId })
        .from(channel)
        .where(eq(channel.companyId, ctx.me.companyId))
        .orderBy(desc(channel.isDefault), asc(channel.displayName));
      const routing = await loadRoutingTable(ctx.db);
      const numbers = rows.map((r) => ({ id: r.id, name: r.name, phone: r.phone, isDefault: r.isDefault, mode: r.mode, provider: r.provider, onMeta: !!r.metaNumber, phoneId: senderIdForChannel(routing, r.id) }));
      const cfg = mayManageWaba(ctx.me) ? wabaConfig() : null;
      if (!cfg) return { numbers };
      const all = await listNumbers(cfg);
      return { numbers, ...(all.ok ? { onAccount: all.data.map((n) => ({ phoneId: n.id, number: n.displayPhoneNumber, name: n.verifiedName, status: n.connection })) } : { metaError: all.error }) };
    },
  },
  {
    path: "/settings/numbers/:id",
    module: "settings",
    description: "One WhatsApp number as Meta holds it now (id = its phoneId from /settings/numbers): the number, display name, status, the company its chats go to, and its public business profile. Owners / admins of that company; a Super Admin sees every number and the companies one can be moved to.",
    async run(ctx, p) {
      adminOnly(ctx);
      const hit = channelForNumber(await loadRoutingTable(ctx.db), p.id);
      const no = numberRefusal(ctx.me, hit?.channel.companyId ?? null); // the page's own rule (CN-04)
      if (no) throw new ReadError(403, no);
      const cfg = wabaConfig();
      if (!cfg) throw new ReadError(409, "WhatsApp is not connected, so this number cannot be read.");
      const [n, profile, companies] = await Promise.all([
        getNumber(cfg, p.id),
        getBusinessProfile(cfg, p.id),
        ctx.db.select({ id: company.id, name: company.name }).from(company).where(eq(company.active, true)).orderBy(asc(company.name)),
      ]);
      if (!n.ok) throw new ReadError(409, `Meta did not return this number: ${n.error}`);
      // Never shown as empty: an empty box and an unread one lead to different changes.
      if (!profile.ok) throw new ReadError(409, `Meta did not return this number's profile: ${profile.error}`);
      const { profilePictureUrl: _url, ...words } = profile.data; // a signed link that changes on every read
      void _url;
      return {
        phoneId: n.data.id,
        number: n.data.displayPhoneNumber,
        name: n.data.verifiedName,
        nameInReview: n.data.newDisplayName,
        status: n.data.connection,
        sendsFromHere: n.data.isActive,
        company: hit ? (companies.find((c) => c.id === hit.channel.companyId)?.name ?? "an inactive company") : null,
        ...words,
        ...(mayManageWaba(ctx.me) ? { companies } : {}),
      };
    },
  },
  {
    path: "/settings/access",
    module: "settings",
    description: "Settings → Access: which modules each person in this company opens. Owners / admins only; only a Super Admin changes it (toggle_module_access).",
    async run(ctx) {
      adminOnly(ctx);
      const { db, me } = ctx;
      await ensureAccessTables(db).catch(() => {});
      const [people, choices] = await Promise.all([
        db.select({ email: member.email, name: member.name, role: member.role, erpUserId: member.erpUserId }).from(member).where(and(eq(member.companyId, me.companyId), eq(member.active, true))).orderBy(asc(member.name)),
        db.execute(sql`select email, erp_user_id, module, allowed from connect.module_access where company_id = ${me.companyId} order by set_at desc`) as unknown as Promise<{ email: string; erp_user_id: number | null; module: string; allowed: boolean }[]>,
      ]);
      return {
        canEdit: me.role === "SUPER_ADMIN",
        people: people.map((p) => {
          const modules = resolveModules(p.role, ticksOf(aboutThem(choices, p.email, p.erpUserId)));
          const base = roleModules(p.role);
          return { email: p.email, name: p.name, role: p.role, modules, custom: p.role !== "SUPER_ADMIN" && (modules.length !== base.length || modules.some((x) => !base.includes(x))) };
        }),
      };
    },
  },
  {
    path: "/settings/roles",
    module: "settings",
    description: "Settings → Roles & permissions: what each role may do in this company. Owners / admins only; a Super Admin changes it (set_role_permission).",
    async run(ctx) {
      adminOnly(ctx);
      const [matrix, editable] = await Promise.all([companyMatrix(ctx.me.companyId), can(ctx.me, "manageSys")]);
      return { roles: MATRIX_ROLES, capabilities: CAPABILITIES, matrix, editable };
    },
  },
  {
    path: "/settings/team",
    module: "settings",
    description: "Settings → Team for this company: each person's role, title, department, manager and whether they are active. Owners / admins only.",
    async run(ctx) {
      adminOnly(ctx);
      const { db, me } = ctx;
      const [people, depts] = await Promise.all([
        db
          .select({ id: member.id, name: member.name, email: member.email, role: member.role, title: member.title, departmentId: member.departmentId, managerId: member.managerId, active: member.active, erpUserId: member.erpUserId })
          .from(member)
          .where(eq(member.companyId, me.companyId))
          .orderBy(desc(member.active), asc(member.name)),
        db.select({ id: department.id, name: department.name }).from(department).where(eq(department.companyId, me.companyId)),
      ]);
      const deptName = new Map(depts.map((d) => [d.id, d.name]));
      const name = new Map(people.map((p) => [p.id, p.name]));
      return {
        people: people.map((p) => ({
          id: p.id,
          name: p.name,
          // A row the ERP took away holds no address any more (lib/team-access.ts).
          email: p.email.startsWith(LEFT) ? null : p.email,
          role: p.role,
          title: p.title,
          department: p.departmentId ? (deptName.get(p.departmentId) ?? null) : null,
          manager: p.managerId ? (name.get(p.managerId) ?? null) : null,
          active: p.active,
          fromErp: p.erpUserId != null,
        })),
      };
    },
  },
  {
    path: "/settings/forms",
    module: "settings",
    description: "Settings → Forms: the company's WhatsApp forms (draft / published), their questions and how many answers each has. status = draft | published.",
    params: { status: "optional: draft | published" },
    async run({ db, me }, _p, q) {
      const status = strParam(q.status, 20);
      const [rows, counts] = await Promise.all([
        db.select().from(form).where(eq(form.companyId, me.companyId)).orderBy(sql`(${form.status} = 'published') desc`, asc(form.createdAt)),
        db.select({ formId: formResponse.formId, n: count() }).from(formResponse).innerJoin(form, eq(form.id, formResponse.formId)).where(eq(form.companyId, me.companyId)).groupBy(formResponse.formId),
      ]);
      const answered = new Map(counts.map((c) => [c.formId, Number(c.n)]));
      return {
        forms: rows
          .filter((f) => !status || f.status === status)
          .map((f) => ({ id: f.id, name: f.name, status: f.status, questions: readFields(f.fields).length, answers: answered.get(f.id) ?? 0, createdAt: iso(f.createdAt) })),
      };
    },
  },
  {
    path: "/settings/forms/:id",
    module: "settings",
    description: "One WhatsApp form: its name, status and questions. Its answers: /settings/forms/:id/answers.",
    async run({ db, me }, p) {
      const f = await db.query.form.findFirst({ where: and(eq(form.id, p.id), eq(form.companyId, me.companyId)) });
      if (!f) throw new ReadError(404, "No such form in your company.");
      return { id: f.id, name: f.name, status: f.status, published: f.status === "published", questions: readFields(f.fields), createdAt: iso(f.createdAt) };
    },
  },
  {
    path: "/settings/forms/:id/answers",
    module: "settings",
    description: "The answers customers gave to one form, newest first (limit, default 50, max 200). Customers by name (a masked phone when there is none).",
    params: { limit: "1-200 (default 50)" },
    async run({ db, me }, p, q) {
      const f = await db.query.form.findFirst({ columns: { id: true, name: true }, where: and(eq(form.id, p.id), eq(form.companyId, me.companyId)) });
      if (!f) throw new ReadError(404, "No such form in your company.");
      const rows = await db
        .select({ id: formResponse.id, answers: formResponse.answers, at: formResponse.createdAt, name: contact.name, phone: contact.phone })
        .from(formResponse)
        .leftJoin(contact, and(eq(contact.id, formResponse.contactId), eq(contact.companyId, me.companyId)))
        .where(eq(formResponse.formId, f.id))
        .orderBy(desc(formResponse.createdAt))
        .limit(intParam(q.limit, 50, 1, 200));
      return { form: f.name, answers: rows.map((r) => ({ id: r.id, at: iso(r.at), customer: customerLabel(r.name || r.phone), answers: r.answers ?? {} })) };
    },
  },
  {
    path: "/settings/templates",
    module: "settings",
    description: "Settings → Templates: the WhatsApp message templates of this company's brands (and shared ones): status at Meta, category, language, wording, which contact fields fill each {{n}}, and the header file (a fileId for get_file). q = words in the name or body; status = APPROVED | PENDING | REJECTED | PAUSED | DISABLED.",
    params: { q: "optional words", status: "optional Meta status" },
    async run(ctx, _p, q) {
      const term = strParam(q.q, 60).toLowerCase();
      const status = strParam(q.status, 20).toUpperCase();
      const { configured, error, templates } = await scopedTemplates(ctx);
      const picked = templates.filter((x) => (!status || x.status === status) && (!term || x.name.toLowerCase().includes(term) || (x.body ?? "").toLowerCase().includes(term)));
      return { configured, metaError: error, templates: await templateViews(ctx, picked) };
    },
  },
  {
    path: "/settings/templates/new",
    module: "settings",
    description: "Settings → Templates → New: what a new template can use (the contact fields a {{n}} can be filled from), and this company's starter set with the wording of each and whether Meta already has it. Submit one with propose_change submit_template.",
    async run(ctx) {
      const co = await ctx.db.query.company.findFirst({ columns: { slug: true }, where: eq(company.id, ctx.me.companyId) });
      const cfg = templateConfig();
      const have = cfg ? await listTemplates(cfg) : null;
      const names = have?.ok ? new Set(have.templates.map((t) => t.name)) : null;
      const starterSet = starterSetForSlug(co?.slug, await brandForCompanyId(ctx.me.companyId)).map((t) => ({ name: t.name, language: t.language, category: t.category, header: t.header ?? null, body: t.body, footer: t.footer ?? null, buttons: (t.buttons ?? []).map((x) => x.text), examples: t.examples ?? [], bindings: t.bindings ?? [], atMeta: names ? names.has(t.name) : null }));
      return { starterSet, fields: await fieldOptions(ctx), categories: ["UTILITY", "MARKETING"], next: "propose_change {action_id: \"submit_template\"} (high tier: it goes to Meta)." };
    },
  },
  {
    path: "/settings/templates/:id",
    module: "settings",
    description: "One WhatsApp template (by its Meta id from /settings/templates), as its edit page shows it, with the contact fields its {{n}} can use.",
    async run(ctx, p) {
      const { templates } = await scopedTemplates(ctx);
      const x = templates.find((t) => t.id === p.id);
      if (!x) throw new ReadError(404, "No such template for your company's brands.");
      const [view] = await templateViews(ctx, [x]);
      return { ...view, fields: await fieldOptions(ctx) };
    },
  },
  {
    path: "/settings/profile",
    module: "account",
    description: "My profile: the person's name, email, role, department, manager, the companies they can open, and their photo (a fileId for get_file).",
    async run(ctx) {
      const { db, me } = ctx;
      const row = await db.query.member.findFirst({ where: eq(member.id, me.id) });
      if (!row) throw new ReadError(404, "Your member row was not found.");
      const [dept, boss, grants, photo] = await Promise.all([
        row.departmentId ? db.select({ name: department.name }).from(department).where(eq(department.id, row.departmentId)).limit(1) : Promise.resolve([]),
        row.managerId ? db.select({ name: member.name }).from(member).where(eq(member.id, row.managerId)).limit(1) : Promise.resolve([]),
        db.select({ name: company.name }).from(member).innerJoin(company, eq(company.id, member.companyId)).where(and(eq(member.email, row.email), eq(member.active, true))),
        hasPhoto(ctx, row.email),
      ]);
      return {
        name: row.name,
        email: row.email,
        role: row.role,
        title: row.title,
        department: dept[0]?.name ?? null,
        reportsTo: boss[0]?.name ?? null,
        companies: grants.map((g) => g.name),
        photo: photo ? { fileId: memberPhotoFileId(row.id) } : null,
      };
    },
  },
  {
    path: "/settings/notifications",
    module: "account",
    description: "Notifications: which kinds of notice the person gets in the browser and by email. Change one with set_notify_pref.",
    async run({ me }) {
      const prefs = await loadPrefs(me.id);
      return { kinds: NOTIFY_KINDS, prefs };
    },
  },
  {
    path: "/ai-actions",
    module: "account",
    description: "AI actions: the high-risk actions this person proposed through the AI connector and their state (waiting for their Approve in Houzs Connect, done, rejected, expired). Newest first.",
    params: { limit: "1-50 (default 50)" },
    async run({ db, me }, _p, q) {
      const rows = (await db
        .execute(
          sql`select id, action_id, tier, target, preview, via_app, status, created_at, expires_at, decided_by_name, decided_at, note
              from connect.mcp_ai_approvals
              where kind = 'action' and drafted_by_member_id = ${me.id} and company_id = ${me.companyId}
              order by (status = 'PENDING') desc, created_at desc limit ${intParam(q.limit, 50, 1, 50)}`
        )) as unknown as Record<string, unknown>[];
      const now = Date.now();
      return {
        actions: rows.map((r) => {
          const expires = r.expires_at ? new Date(String(r.expires_at)) : null;
          const status = r.status === "PENDING" && expires && expires.getTime() <= now ? "EXPIRED" : String(r.status);
          return {
            id: String(r.id),
            action: String(r.action_id),
            tier: String(r.tier),
            target: r.target ?? null,
            summary: String(r.preview ?? "").slice(0, 2000),
            via: r.via_app ?? null,
            status,
            createdAt: iso(r.created_at as string),
            expiresAt: iso(expires),
            decidedBy: r.decided_by_name ?? null,
            decidedAt: iso(r.decided_at as string | null),
            note: r.note ?? null,
          };
        }),
        note: "Approve or reject in Houzs Connect at /ai-actions: the connector never approves its own proposals.",
      };
    },
  },
  {
    path: "/people/:id",
    module: "account",
    description: "A colleague in this company by member id (as chats, channels and the team list name them): name, department and their photo (a fileId for get_file). Owners and admins also see title, role and whether the account is active, as on the Team page.",
    async run(ctx, p) {
      const { db, me } = ctx;
      if (!ID.test(p.id)) throw new ReadError(400, "Invalid member id.");
      const r = await db
        .select({ id: member.id, name: member.name, email: member.email, title: member.title, role: member.role, active: member.active, dept: department.name })
        .from(member)
        .leftJoin(department, eq(department.id, member.departmentId))
        .where(and(eq(member.id, p.id), eq(member.companyId, me.companyId)))
        .limit(1);
      const m = r[0];
      if (!m) throw new ReadError(404, "No such colleague in your company.");
      const photo = (await hasPhoto(ctx, m.email)) ? { fileId: memberPhotoFileId(m.id) } : null;
      // A member sees a colleague as Internal's people list does (name, department); title, role and active are the Team page's, which is admin-only.
      if (!isAdminRole(me.role)) return { id: m.id, name: m.name, department: m.dept, photo };
      return { id: m.id, name: m.name, title: m.title, role: m.role, department: m.dept, active: m.active, photo };
    },
  },
];
