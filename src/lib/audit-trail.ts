// The audit trail's app side (owner 2026-12-13). Row changes are written by the
// database trigger (db/audit-trail-ddl.ts); this file adds what is not a row
// change in Connect's tables (sign-ins, sign-outs, failed sign-ins, WhatsApp
// templates at Meta, calls that change an ERP Sales Order) and reads the trail
// back for the Logs page and the AI Connector's audit_trail tool.
// Writing is best-effort by contract: a failure is logged, never thrown.

import { sql } from "drizzle-orm";
import type { DB } from "@/db/client";
import { auditActorOf, setAuditActor, type AuditActor, type AuditPerson } from "@/db/audit-actor";
export { auditActorOf };
import { ensureAuditTrail } from "@/db/ensure-audit-trail";

export type { AuditActor, AuditPerson };

type MemberLike = { id: string; name: string; email: string; companyId: string };

/** The signed-in person, as the trail records them. */
export function memberActor(m: MemberLike, via = "web", onBehalfOf?: AuditPerson | null): AuditActor {
  return { kind: "member", memberId: m.id, name: m.name, email: m.email, companyId: m.companyId, via, onBehalfOf: onBehalfOf ?? null };
}

/** Stamp the person on this request's writes, and make sure the trail exists. Never throws. */
export async function actAs(db: DB, actor: AuditActor): Promise<void> {
  setAuditActor(db, actor);
  try {
    await ensureAuditTrail(db);
  } catch {
    // ensureAuditTrail never throws; this is belt and braces.
  }
}

export type AuditEvent = {
  /** What kind of thing: "auth", "template", "erp_order", or a table name. */
  table: string;
  recordId?: string | null;
  action: string;
  companyId?: string | null;
  conversationId?: string | null;
  contactId?: string | null;
  before?: unknown;
  after?: unknown;
  detail?: Record<string, unknown> | null;
  /** Defaults to the request's actor (or the system). */
  actor?: AuditActor | null;
};

const json = (v: unknown) => (v === undefined || v === null ? null : JSON.stringify(v));

/** Record one event that is not a row change. Masked in the database (connect.audit_mask) before it is stored. */
export async function recordAuditEvent(db: DB, e: AuditEvent): Promise<void> {
  try {
    await ensureAuditTrail(db);
    await insertAuditEvent(db, e);
  } catch (err) {
    console.warn("[audit-trail] event not recorded:", e.table, e.action, (err as Error).message);
  }
}

/**
 * The same insert, but it throws: for a change that must not happen unaudited,
 * run inside that change's transaction (lib/member-login.ts). The caller makes
 * sure the trail exists first (ensureAuditTrail) and passes the actor when the
 * handle is a transaction (the request's actor is kept on the outer db).
 */
export async function insertAuditEvent(db: DB, e: AuditEvent): Promise<void> {
  const a = e.actor ?? auditActorOf(db);
  await db.execute(sql`
    INSERT INTO "connect"."audit_trail"
      ("company_id","actor_kind","actor_member_id","actor_name","actor_email","on_behalf_of","via",
       "table_name","record_id","conversation_id","contact_id","action","before","after","detail")
    VALUES (
      ${e.companyId ?? a?.companyId ?? null}, ${a?.kind ?? "system"}, ${a?.memberId ?? null}, ${a?.name ?? null}, ${a?.email ?? null},
      ${json(a?.onBehalfOf)}::jsonb, ${a?.via ?? "system"},
      ${e.table}, ${e.recordId ?? null}, ${e.conversationId ?? null}, ${e.contactId ?? null}, ${e.action},
      "connect"."audit_mask"(${json(e.before)}::jsonb), "connect"."audit_mask"(${json(e.after)}::jsonb),
      "connect"."audit_mask"(${json(e.detail)}::jsonb))
  `);
}

export type TrailRow = {
  id: number;
  at: Date;
  actorKind: string;
  actorMemberId: string | null;
  actorName: string | null;
  actorEmail: string | null;
  onBehalfOf: AuditPerson | null;
  via: string | null;
  table: string;
  recordId: string | null;
  conversationId: string | null;
  contactId: string | null;
  action: string;
  changed: string[] | null;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  detail: Record<string, unknown> | null;
};

export type TrailScope =
  | { kind: "conversation"; id: string; withPayments?: boolean }
  | { kind: "contact"; id: string; withPayments?: boolean }
  | { kind: "payment"; id: string; orderRef?: string | null }
  | { kind: "company" };

/**
 * The trail, newest first. A record's scope takes its own rows and its child
 * rows (a chat's tags, watchers, notes and replies; a contact's tags and fields).
 * A contact's scope leaves out its chats (they need the inbox's own visibility:
 * ask with the conversation), and payment rows come only with `withPayments`.
 * The CALLER has already checked the person may open that record; `companyId`
 * is applied on top for the company-wide list.
 */
export async function readTrail(
  db: DB,
  opts: { scope: TrailScope; companyId: string; from?: Date | null; to?: Date | null; limit?: number; table?: string | null; recordId?: string | null }
): Promise<TrailRow[]> {
  if (!(await ensureAuditTrail(db))) {
    const exists = (await db.execute(sql`SELECT to_regclass('"connect"."audit_trail"') IS NOT NULL AS ok`)) as unknown as { ok: boolean }[];
    if (!exists[0]?.ok) return [];
  }
  const s = opts.scope;
  const where =
    s.kind === "conversation"
      ? s.withPayments
        ? sql`"conversation_id" = ${s.id}`
        : sql`("conversation_id" = ${s.id} AND "table_name" <> 'payment')`
      : s.kind === "contact"
        ? s.withPayments
          ? sql`("contact_id" = ${s.id} AND ("conversation_id" IS NULL OR "table_name" = 'payment'))`
          : sql`("contact_id" = ${s.id} AND "conversation_id" IS NULL AND "table_name" <> 'payment')`
        : s.kind === "payment"
          ? s.orderRef
            ? sql`(("table_name" = 'payment' AND "record_id" = ${s.id}) OR ("table_name" = 'erp_order' AND "record_id" = ${s.orderRef}))`
            : sql`("table_name" = 'payment' AND "record_id" = ${s.id})`
          : sql`"company_id" = ${opts.companyId}`;
  const limit = Math.max(1, Math.min(500, opts.limit ?? 100));
  const rows = (await db.execute(sql`
    SELECT "id", "at", "actor_kind", "actor_member_id", "actor_name", "actor_email", "on_behalf_of", "via",
           "table_name", "record_id", "conversation_id", "contact_id", "action", to_jsonb("changed") AS "changed", "before", "after", "detail"
    FROM "connect"."audit_trail"
    WHERE ${where}
      ${opts.from ? sql`AND "at" >= ${opts.from.toISOString()}` : sql``}
      ${opts.to ? sql`AND "at" < ${opts.to.toISOString()}` : sql``}
      ${opts.table ? sql`AND "table_name" = ${opts.table}` : sql``}
      ${opts.recordId ? sql`AND (${opts.recordId} IN ("record_id", "conversation_id", "contact_id"))` : sql``}
    ORDER BY "at" DESC, "id" DESC
    LIMIT ${limit}
  `)) as unknown as Record<string, unknown>[];
  return rows.map((r) => ({
    id: Number(r.id),
    at: new Date(r.at as string),
    actorKind: String(r.actor_kind),
    actorMemberId: (r.actor_member_id as string) ?? null,
    actorName: (r.actor_name as string) ?? null,
    actorEmail: (r.actor_email as string) ?? null,
    onBehalfOf: (r.on_behalf_of as AuditPerson) ?? null,
    via: (r.via as string) ?? null,
    table: String(r.table_name),
    recordId: (r.record_id as string) ?? null,
    conversationId: (r.conversation_id as string) ?? null,
    contactId: (r.contact_id as string) ?? null,
    action: String(r.action),
    changed: (r.changed as string[]) ?? null,
    before: (r.before as Record<string, unknown>) ?? null,
    after: (r.after as Record<string, unknown>) ?? null,
    detail: (r.detail as Record<string, unknown>) ?? null,
  }));
}

/** "Lim (through API key "Sheets sync")", "Tan (logged in as Lim)", "System". */
export function actorLabel(r: Pick<TrailRow, "actorKind" | "actorName" | "actorEmail" | "onBehalfOf" | "via">): string {
  const who = r.actorName || r.actorEmail || (r.actorKind === "system" ? "System" : r.actorKind);
  const real = r.onBehalfOf?.name || r.onBehalfOf?.email;
  if (!real || real === who) return who;
  return r.actorKind === "member" ? `${real} (logged in as ${who})` : `${real} (through ${who})`;
}
