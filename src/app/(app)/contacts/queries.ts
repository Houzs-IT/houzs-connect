import { and, asc, count, desc, eq, ilike, inArray, or, sql, type SQL } from "drizzle-orm";
import { getDb } from "@/db/client";
import { contact, contactField, contactTag, conversation, message, tag } from "@/db/schema";
import { readableAmong } from "@/lib/chat-read";
import { shownAttrs } from "@/lib/review-standins";
import { tagCompanyId } from "@/lib/tag-scope";
import { waitingSince } from "@/lib/waiting";

/*
  Contacts reads, all scoped to one company. Segments are defined here once and
  used by both the secondary-menu counts and the list, so a count can never
  disagree with the rows it leads to.
*/

export type Segment = "all" | "open-order" | "balance-due" | "waiting" | "blocked";

export type ContactFilters = {
  q?: string;
  /** Phone digits for q, when q looks like a number (normalisePhone). */
  digits?: string;
  segment?: Segment;
  tagId?: string;
  source?: string;
  sales?: string;
  state?: string;
  /** lib/contact-scope.ts: only this person's own customers; undefined = every contact. */
  scope?: SQL;
};

const attr = (key: string) => sql<string>`${contact.attributes} ->> ${key}`;

/**
 * Segment predicates.
 *  - Open order: carries an order reference (ref_1, written by the ERP order
 *    event) and the driver app has not marked it delivered.
 *  - Balance due: tagged with a tag whose name says "balance" — the team's own
 *    marker (e.g. "balance collection"). Connect holds no ERP balance.
 *  - Waiting on reply: has a conversation that is not closed in which the
 *    customer is waiting on us (lib/waiting.ts).
 */
function segmentWhere(seg: Segment | undefined): SQL | undefined {
  switch (seg) {
    case "open-order":
      return sql`(${attr("ref_1")}) is not null and coalesce(${attr("tms_status")}, '') !~* 'deliver'`;
    case "balance-due":
      return sql`exists (select 1 from connect.contact_tag ct join connect.tag t on t.id = ct.tag_id
        where ct.contact_id = ${contact.id} and t.name ilike '%balance%')`;
    case "waiting":
      return sql`exists (select 1 from connect.conversation c
        where c.contact_id = ${contact.id} and c.status <> 'CLOSED' and ${waitingSince(sql`c.id`)} is not null)`;
    case "blocked":
      return eq(contact.blocked, true);
    default:
      return undefined;
  }
}

export function contactsWhere(companyId: string, f: ContactFilters): SQL | undefined {
  const conds: (SQL | undefined)[] = [eq(contact.companyId, companyId), segmentWhere(f.segment), f.scope];
  if (f.q) {
    const like = `%${f.q.replace(/[%_\\]/g, "")}%`;
    conds.push(
      or(
        ilike(contact.name, like),
        ilike(contact.email, like),
        // Any order reference: the SO number (ref_1, ref_2, …) and the separate
        // "Ref No." (ref_no_1, …) — every attribute whose key starts with `ref`.
        sql`exists (select 1 from jsonb_each_text(${contact.attributes}) kv where kv.key like 'ref%' and kv.value ilike ${like})`,
        f.digits ? sql`${contact.phone} like ${`%${f.digits}%`}` : undefined
      )
    );
  }
  if (f.tagId) {
    conds.push(
      sql`exists (select 1 from connect.contact_tag ct where ct.contact_id = ${contact.id} and ct.tag_id = ${f.tagId})`
    );
  }
  if (f.source) {
    conds.push(f.source === "none" ? sql`${contact.source} is null` : eq(contact.source, f.source));
  }
  if (f.sales) conds.push(sql`${attr("sales_person")} = ${f.sales}`);
  if (f.state) conds.push(sql`${attr("address_state")} = ${f.state}`);
  return and(...conds);
}

/** Secondary-menu counts: segments, tags, sources. */
export async function menuCounts(companyId: string, scope: SQL | undefined) {
  const db = getDb();
  const tagCo = await tagCompanyId(db, companyId);
  const seg = (s: Segment) => db.$count(contact, contactsWhere(companyId, { segment: s, scope }));
  const [all, openOrder, balanceDue, waiting, blocked, tags, sources] = await Promise.all([
    seg("all"),
    seg("open-order"),
    seg("balance-due"),
    seg("waiting"),
    seg("blocked"),
    db
      .select({ id: tag.id, name: tag.name, color: tag.color, n: count(contact.id) })
      .from(tag)
      .leftJoin(contactTag, eq(contactTag.tagId, tag.id))
      // Only this company's contacts: a shared tag is also on the other company's.
      .leftJoin(contact, and(eq(contact.id, contactTag.contactId), eq(contact.companyId, companyId), scope))
      .where(eq(tag.companyId, tagCo))
      .groupBy(tag.id, tag.name, tag.color)
      .orderBy(asc(tag.name)),
    db
      .select({ source: contact.source, n: count() })
      .from(contact)
      .where(and(eq(contact.companyId, companyId), scope))
      .groupBy(contact.source)
      .orderBy(desc(count())),
  ]);
  return { all, openOrder, balanceDue, waiting, blocked, tags, sources };
}

/** Values offered by the Sales person / State filters. */
export async function filterOptions(companyId: string, scope: SQL | undefined) {
  const db = getDb();
  const [sales, states] = await Promise.all([
    db
      .selectDistinct({ v: attr("sales_person") })
      .from(contact)
      .where(and(eq(contact.companyId, companyId), scope, sql`${attr("sales_person")} is not null`))
      // Positional: the key is a bind parameter, so a repeated attr() is a
      // different expression to Postgres and DISTINCT would refuse it.
      .orderBy(sql`1`)
      .limit(100),
    db
      .selectDistinct({ v: attr("address_state") })
      .from(contact)
      .where(and(eq(contact.companyId, companyId), scope, sql`${attr("address_state")} is not null`))
      // Positional: the key is a bind parameter, so a repeated attr() is a
      // different expression to Postgres and DISTINCT would refuse it.
      .orderBy(sql`1`)
      .limit(50),
  ]);
  const shown = await shownAttrs();
  return { sales: sales.map((r) => shown({ sales_person: r.v }).sales_person).filter(Boolean), states: states.map((r) => r.v).filter(Boolean) };
}

/**
 * Each contact's newest message (body, direction, when), for one page of them.
 * `open`: whether `reader` may open that chat, so whether its words may show;
 * a customer can be theirs while a colleague holds the chat. null = a reader who
 * sees every contact.
 */
export async function lastMessages(contactIds: string[], reader: Parameters<typeof readableAmong>[1] | null) {
  const out = new Map<string, { open: boolean; body: string | null; type: string; fileName: string | null; direction: string; at: Date }>();
  if (!contactIds.length) return out;
  const db = getDb();
  const rows = await db
    .selectDistinctOn([conversation.contactId], {
      contactId: conversation.contactId,
      conversationId: conversation.id,
      body: message.body,
      type: message.type,
      payload: message.interactivePayload,
      direction: message.direction,
      at: message.createdAt,
    })
    .from(conversation)
    .innerJoin(message, eq(message.conversationId, conversation.id))
    .where(inArray(conversation.contactId, contactIds))
    .orderBy(conversation.contactId, desc(message.createdAt));
  const readable = reader && (await readableAmong(db, reader, rows.map((r) => r.conversationId)));
  for (const r of rows) {
    const fileName = (r.payload as { fileName?: unknown } | null)?.fileName;
    out.set(r.contactId, { open: !readable || readable.has(r.conversationId), body: r.body, type: r.type, fileName: typeof fileName === "string" ? fileName : null, direction: r.direction, at: r.at });
  }
  return out;
}

/**
 * Possible duplicates: two contacts whose phone numbers end in the same nine
 * digits (one stored with a country code, one without; or a username row next
 * to the number row). Phone is unique per company, so identical strings can't
 * collide — near-identical ones are the duplicates that slip through.
 */
export async function duplicates(companyId: string, scope: SQL | undefined) {
  const db = getDb();
  const rows = (await db.execute(sql`
    with t as (
      select id, name, phone, source, right(regexp_replace(phone, '\\D', '', 'g'), 9) as tail
      from connect.contact where company_id = ${companyId} and ${scope ?? sql`true`}
    )
    select a.id as a_id, a.name as a_name, a.phone as a_phone, a.source as a_source,
           b.id as b_id, b.name as b_name, b.phone as b_phone, b.source as b_source
    from t a join t b on a.tail = b.tail and length(a.tail) = 9 and a.id < b.id
    limit 50
  `)) as unknown as {
    a_id: string; a_name: string | null; a_phone: string; a_source: string | null;
    b_id: string; b_name: string | null; b_phone: string; b_source: string | null;
  }[];
  return rows.map((r) => ({
    a: { id: r.a_id, name: r.a_name, phone: r.a_phone, source: r.a_source },
    b: { id: r.b_id, name: r.b_name, phone: r.b_phone, source: r.b_source },
  }));
}

/** The detail panel: the contact, its tags, recent conversations, fields. */
export async function contactDetail(companyId: string, id: string, scope: SQL | undefined) {
  const db = getDb();
  const c = await db.query.contact.findFirst({
    where: and(eq(contact.id, id), eq(contact.companyId, companyId), scope),
    with: { tagLinks: { with: { tag: true } } },
  });
  if (!c) return null;
  const [convos, fields, allTags] = await Promise.all([
    db.query.conversation.findMany({
      where: eq(conversation.contactId, id),
      orderBy: desc(conversation.lastMessageAt),
      limit: 4,
      with: {
        assignedDepartment: true,
        messages: { orderBy: desc(message.createdAt), limit: 1 },
      },
    }),
    db.query.contactField.findMany({
      where: eq(contactField.companyId, companyId),
      orderBy: asc(contactField.createdAt),
    }),
    db.query.tag.findMany({ where: eq(tag.companyId, await tagCompanyId(db, companyId)), orderBy: asc(tag.name) }),
  ]);
  return { c, convos, fields, allTags };
}

const TZ = "Asia/Kuala_Lumpur";
const dayKey = (d: Date) => d.toLocaleDateString("en-CA", { timeZone: TZ });

/** "10:04" today, "Yesterday", else "28 Sep" — Malaysian time. */
export function shortWhen(d: Date, yesterday: string): string {
  const now = Date.now();
  if (dayKey(d) === dayKey(new Date(now))) {
    return d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: TZ });
  }
  if (dayKey(d) === dayKey(new Date(now - 86_400_000))) return yesterday;
  return d.toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: TZ }).replace("Sept", "Sep");
}
