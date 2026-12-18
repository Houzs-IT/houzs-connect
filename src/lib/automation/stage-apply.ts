// Putting a tag on a conversation — the database half of stages.ts.
//
// One entry point for every way a tag goes on (a flow's add_tag node, the clock,
// an agent in the inbox), so a stage always takes its line's other stages off,
// hands the conversation to the right person and records its day, whoever put
// it there.

import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { getDb, type DB } from "@/db/client";
import {
  automation as automationTable,
  company,
  contact as contactTable,
  contactTag,
  conversation as conversationTable,
  conversationMember,
  conversationTag,
  member as memberTable,
  tag as tagTable,
} from "@/db/schema";
import { tagCompanyId } from "@/lib/tag-scope";
import { asGraph } from "./types";
import { earliestDate, roleMemberName, stageDateKey, stageDateSource, stageLine, tagEffect, type StageRole } from "./stages";

const DEFAULT_TAG_COLOR = "#16695f";

async function roleMemberId(db: DB, companyId: string, role: StageRole): Promise<string | null> {
  const co = await db.query.company.findFirst({ where: eq(company.id, companyId), columns: { slug: true } });
  const name = roleMemberName(co?.slug, role);
  if (!name) return null;
  const hits = await db.query.member.findMany({
    where: and(
      eq(memberTable.companyId, companyId),
      eq(memberTable.active, true),
      sql`lower(trim(${memberTable.name})) = ${name.toLowerCase()}`
    ),
    columns: { id: true },
  });
  // Nobody, or two people, by that name: assign no one rather than guess.
  return hits.length === 1 ? hits[0].id : null;
}

/** Take these tags (by name) off a contact and every conversation it has. */
export async function removeTagsByName(companyId: string, contactId: string, names: readonly string[]): Promise<void> {
  if (names.length === 0) return;
  const db = getDb();
  // The tags live in the contact's tag owner's list (tag-scope.ts).
  const tagCo = await tagCompanyId(db, companyId);
  const rows = await db
    .select({ id: tagTable.id })
    .from(tagTable)
    .where(and(eq(tagTable.companyId, tagCo), inArray(tagTable.name, [...names])));
  const ids = rows.map((r) => r.id);
  if (ids.length === 0) return;
  await db.delete(contactTag).where(and(eq(contactTag.contactId, contactId), inArray(contactTag.tagId, ids)));
  await db.delete(conversationTag).where(
    and(
      inArray(conversationTag.tagId, ids),
      inArray(
        conversationTag.conversationId,
        db.select({ id: conversationTable.id }).from(conversationTable).where(eq(conversationTable.contactId, contactId))
      )
    )
  );
}

/**
 * Put `tag` on a conversation and its contact, with everything that tag means
 * (stages.ts tagEffect). `attributes` are the values the flow that set the
 * stage was running with; a stage that is for a day reads its day from them.
 * Without them (an agent's click, the clock) the recorded day is left as it is.
 */
export async function applyTag(args: {
  companyId: string;
  contactId: string;
  conversationId: string;
  tag: string;
  attributes?: Record<string, unknown> | null;
}): Promise<{ tagId: string }> {
  const { companyId, contactId, conversationId, tag } = args;
  const db = getDb();
  const effect = tagEffect(tag);

  const [row] = await db
    .insert(tagTable)
    .values({ companyId: await tagCompanyId(db, companyId), name: tag, color: effect.color ?? DEFAULT_TAG_COLOR })
    .onConflictDoUpdate({ target: [tagTable.companyId, tagTable.name], set: { name: tag } })
    .returning();
  await db.insert(contactTag).values({ contactId, tagId: row.id }).onConflictDoNothing();
  await db.insert(conversationTag).values({ conversationId, tagId: row.id }).onConflictDoNothing();

  await removeTagsByName(companyId, contactId, effect.remove);

  if (effect.owner === "none") {
    await db.update(conversationTable).set({ assignedAgentId: null }).where(eq(conversationTable.id, conversationId));
  } else if (effect.owner) {
    const memberId = await roleMemberId(db, companyId, effect.owner);
    if (memberId) {
      await db.update(conversationTable).set({ assignedAgentId: memberId }).where(eq(conversationTable.id, conversationId));
    }
  }
  if (effect.watcher) {
    const memberId = await roleMemberId(db, companyId, effect.watcher);
    if (memberId) {
      await db
        .insert(conversationMember)
        .values({ conversationId, memberId, addedByMemberId: null })
        .onConflictDoNothing({ target: [conversationMember.conversationId, conversationMember.memberId] });
    }
  }

  const line = stageLine(tag);
  const source = stageDateSource(tag);
  if (line && source && args.attributes) {
    const day = earliestDate(String(args.attributes[source] ?? "")) ?? "";
    const patch = JSON.stringify({ [stageDateKey(line)]: day });
    await db
      .update(contactTable)
      .set({ attributes: sql`coalesce(${contactTable.attributes}, '{}'::jsonb) || ${patch}::jsonb` })
      .where(eq(contactTable.id, contactId));
  }

  return { tagId: row.id };
}

/**
 * Apply an ERP stage signal (stages.ts STAGE_SIGNALS) for a phone: the tag steps
 * of the company's enabled automation of that name, on the customer's latest
 * conversation on that automation's number. Starts no run, sends nothing, and
 * creates nothing — an unknown phone, or a customer with no conversation on that
 * number, is left alone and reported as not triggered.
 */
export async function applyStageSignal(args: {
  companyId: string;
  phone: string;
  automation: string;
}): Promise<{ contactId: string | null; conversationId: string | null; triggered: string[] }> {
  const db = getDb();
  const none = { contactId: null, conversationId: null, triggered: [] };
  const who = await db.query.contact.findFirst({
    where: and(eq(contactTable.companyId, args.companyId), eq(contactTable.phone, args.phone)),
    columns: { id: true },
  });
  if (!who) return none;
  const flow = await db.query.automation.findFirst({
    where: and(
      eq(automationTable.companyId, args.companyId),
      eq(automationTable.name, args.automation),
      eq(automationTable.enabled, true),
      eq(automationTable.triggerType, "WEBHOOK")
    ),
  });
  if (!flow) return { ...none, contactId: who.id };
  const convo = await db.query.conversation.findFirst({
    where: and(eq(conversationTable.contactId, who.id), eq(conversationTable.channelId, flow.channelId)),
    orderBy: desc(conversationTable.createdAt),
    columns: { id: true },
  });
  if (!convo) return { ...none, contactId: who.id };

  for (const node of asGraph(flow.graph).nodes) {
    const tag = typeof node.data?.tag === "string" ? node.data.tag : "";
    if (!tag) continue;
    if (node.type === "add_tag") {
      await applyTag({ companyId: args.companyId, contactId: who.id, conversationId: convo.id, tag });
    } else if (node.type === "remove_tag") {
      await removeTagsByName(args.companyId, who.id, [tag]);
    }
  }
  return { contactId: who.id, conversationId: convo.id, triggered: [flow.name] };
}
