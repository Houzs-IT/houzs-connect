// What a card must say about an action that reaches many people (campaigns,
// broadcasts, bulk tag / block) or that rewrites a flow: who gets it, how many
// are left out and why, which number it leaves from, the message, the time. It
// runs the app's own resolver (campaigns/audience.ts), so the count on the card
// is the count the send would use at that moment.

import { and, eq, inArray } from "drizzle-orm";
import type { DB } from "@/db/client";
import { automation, campaign, contact, tag } from "@/db/schema";
import { resolveAudience, type ContactRow } from "@/app/(app)/campaigns/audience";
import { APPROVERS, noChannel, pickChannel, readyBindings, varContext } from "@/app/(app)/campaigns/review";
import { approveWords, audienceGap, audienceLabel, packAudience, sendBlocker, unpackSpec, whenWords, type CampaignSpec } from "@/app/(app)/campaigns/spec";
import { applyParams, resolveSendParams } from "@/lib/automation/vars";
import { isTriggerEvent, TRIGGER_EVENT_TO_TYPE } from "@/lib/automation/types";
import { contactIdsInScope } from "@/lib/contact-scope";
import { tagCompanyId } from "@/lib/tag-scope";
import { waDigits } from "@/lib/contact-edit-guard";
import { redactSecrets } from "./core";
import { listDiff } from "./list-diff";
import { blockedWords } from "./refs";
import { templateSource } from "./real-template";

type Obj = Record<string, unknown>;
const s = (v: unknown): string => (v === undefined || v === null ? "" : String(v));
const flat = (v: unknown) => s(v).replace(/\s+/g, " ").trim();

export type GroupCounts = { matched: number; recipients: number; blocked: number; optedOut: number; who?: string };

/** A short mark of exactly which people, so the same number of other people is noticed. */
function whoMark(ids: string[]): string {
  let h = 2166136261;
  for (const ch of [...ids].sort().join(",")) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
  return h.toString(36);
}
export type GroupCard = { lines: string[]; warnings: string[]; counts: GroupCounts | null } | { error: string };

const NAMES = 8;
const people = (n: number) => `${n} ${n === 1 ? "person" : "people"}`;
const names = (rows: { name: string | null; phone: string }[], total: number) =>
  rows.length ? `Including: ${rows.slice(0, NAMES).map((r) => `${flat(r.name) || "no name"} (${r.phone})`).join(", ")}${total > NAMES ? ` and ${total - NAMES} more` : ""}` : "";

/** Marketing switched off is said, never called "asked to stop": the switch is also off for people nobody asked. */
const offWarning = (n: number, of: number) => `${n} of these ${of} have marketing messages switched off in Houzs Connect, and would still get this. Check they are happy to receive it.`;

/** Who a campaign reaches now, in numbers and words. `tried`: who a half-sent one already wrote to; the send skips them (send.ts), so the card does too. */
export async function audienceNow(db: DB, companyId: string, spec: CampaignSpec, tried: string[] = []) {
  const all = await resolveAudience(db, companyId, spec.audience);
  const had = new Set(tried);
  const r = { ...all, recipients: all.recipients.filter((c) => !had.has(c.id)) };
  const past = all.recipients.length - r.recipients.length;
  const out = [r.blocked ? `${r.blocked} blocked` : "", r.optedOut ? `${r.optedOut} with marketing messages switched off` : ""].filter(Boolean).join(" and ");
  // A hand-picked list keeps people with marketing off (audience.ts), so they are counted here to be said.
  const off = spec.audience.kind === "ids" ? r.recipients.filter((c) => !c.marketingOptIn).length : 0;
  const counts: GroupCounts = { matched: r.matched, recipients: r.recipients.length, blocked: r.blocked, optedOut: r.optedOut, who: whoMark(r.recipients.map((c) => c.id)) };
  return { counts, recipients: r.recipients, off, past, words: `${audienceLabel(packAudience(spec))}: ${people(counts.recipients)} would get it${out ? ` (${out} left out)` : ""}${past ? `. It is half sent: ${people(past)} of this list ${past === 1 ? "was" : "were"} already written to and will not get it again` : ""}` };
}

/** The message as one real recipient would read it. */
async function sampleLines(companyId: string, spec: CampaignSpec, first: ContactRow | undefined): Promise<{ lines: string[]; error?: string }> {
  const no = sendBlocker(spec);
  if (no) return { lines: [], error: no };
  const ready = await readyBindings(companyId, spec);
  if (!ready.ok) return { lines: [], error: ready.error };
  if (!first) return { lines: [] };
  const { params, blank } = resolveSendParams(spec.templateBody, varContext(first), ready.bindings);
  return {
    lines: [
      `Message, as ${flat(first.name) || first.phone} would read it (template "${spec.templateName}", ${ready.language}):\n${applyParams(spec.templateBody, params)}`,
      ...(blank.length ? [`Nothing on file for ${blank.map((n) => `{{${n}}}`).join(", ")} for this person: a dash shows there.`] : []),
    ],
  };
}

async function numberLine(db: DB, companyId: string, channelId: unknown): Promise<{ line: string } | { error: string }> {
  const ch = await pickChannel(db, companyId, s(channelId) || null);
  if (!ch) return { error: `${noChannel(s(channelId))} /campaigns/numbers lists them.` };
  return { line: `Sent from: ${ch.displayName} (${ch.phone})${s(channelId) ? "" : ", the company's default number"}` };
}

/** The card's facts for one action, or null when it is not one of these. */
export async function groupCard(db: DB, me: { id: string; role: string; companyId: string; name: string }, actionId: string, c: Obj): Promise<GroupCard | null> {
  const saved = async (id: unknown) => db.query.campaign.findFirst({ where: and(eq(campaign.id, s(id)), eq(campaign.companyId, me.companyId)) });
  switch (actionId) {
    case "send_campaign_now":
    case "approve_campaign": {
      const row = await saved(c.campaignId ?? c.id);
      if (!row) return { error: "That campaign was not found in this company." };
      if (actionId === "approve_campaign") {
        if (!APPROVERS.has(me.role)) return { error: "Only a manager or above can approve a campaign." };
        if (!row.requiresApproval) return { error: "This campaign is not waiting for approval: it was saved without that rule." };
        if (row.approvedByMemberId) return { error: "This campaign is already approved." };
      } else if (row.requiresApproval && !row.approvedByMemberId) return { error: "This campaign is waiting for a manager to approve it first (approve_campaign)." };
      if (!["draft", "scheduled"].includes(row.status) && !(row.status === "sending" && actionId === "send_campaign_now")) return { error: `This campaign is ${row.status} already. Duplicate it to send again.` };
      const spec = unpackSpec(row.audience);
      if (!spec) return { error: "This campaign has no stored message: build it again in Houzs Connect." };
      const [aud, num] = await Promise.all([audienceNow(db, me.companyId, spec, (row.stats as { doneIds?: string[] } | null)?.doneIds), numberLine(db, me.companyId, row.channelId)]);
      const msg = await sampleLines(me.companyId, spec, aud.recipients[0]);
      if (actionId === "send_campaign_now") {
        if ("error" in num) return { error: "The WhatsApp number this campaign was saved with is no longer one of this company's. Save it again with another number." };
        if (msg.error) return { error: msg.error };
        if (!aud.counts.recipients && aud.past) return { error: "Everyone on this campaign's list was already written to, so there is nobody left to send to." };
        if (!aud.counts.recipients) return { error: aud.counts.matched ? "Everyone this campaign reaches is blocked or has marketing messages switched off." : "This campaign's audience matches nobody." };
      }
      return {
        lines: [
          `Campaign: ${flat(row.name)}`,
          `Goes to: ${aud.words}`,
          names(aud.recipients, aud.counts.recipients),
          "error" in num ? "Sent from: a number that is no longer this company's" : num.line,
          ...msg.lines,
          ...(actionId === "approve_campaign" ? [approveWords(row)] : []),
        ].filter(Boolean),
        warnings: [...(aud.off ? [offWarning(aud.off, aud.counts.recipients)] : []), ...(actionId === "approve_campaign" && msg.error ? [msg.error] : [])],
        counts: aud.counts,
      };
    }
    case "save_campaign":
    case "prepare_campaign_send":
    case "send_campaign_test": {
      const num = await numberLine(db, me.companyId, c.channelId);
      if ("error" in num) return num;
      if (actionId === "send_campaign_test") {
        const to = waDigits(s(c.phone));
        const who = to ? await db.query.contact.findFirst({ where: and(eq(contact.companyId, me.companyId), eq(contact.phone, to)), columns: { name: true, blocked: true, marketingOptIn: true } }) : null;
        // The app's own rules for a test (sendTestMessage), said before the yes.
        if (!who) return { error: `${to || "That number"} is not in Contacts. A test goes only to a contact of this company: add them first.` };
        const name = flat(who.name) || to;
        if (who.blocked) return { error: blockedWords(name) };
        if (!who.marketingOptIn) return { error: `${name} has marketing messages switched off, so a test cannot go to them.` };
        const no = sendBlocker(c.spec as CampaignSpec);
        if (no) return { error: no };
        return { lines: [`Goes to: ${name} (${to})`, num.line], warnings: [], counts: null };
      }
      const gap = audienceGap((c.spec as Obj | undefined)?.audience);
      if (gap) return { error: gap };
      const spec = unpackSpec({ spec: c.spec })!;
      const aud = await audienceNow(db, me.companyId, spec);
      if (c.scheduleAt && !(new Date(s(c.scheduleAt)).getTime() > Date.now())) return { error: `The send time ${whenWords(new Date(s(c.scheduleAt)))} has already passed. Propose it again with a later time.` };
      if (actionId === "prepare_campaign_send" && !aud.counts.recipients) return { error: aud.counts.matched ? "Everyone this audience matches is blocked or has marketing messages switched off, so nothing was saved." : "This audience matches nobody, so nothing was saved." };
      const at = c.scheduleAt ? whenWords(new Date(s(c.scheduleAt))) : null;
      const old = c.id ? await saved(c.id) : null;
      return {
        lines: [
          `Campaign: ${flat(c.name)}`,
          `Goes to: ${aud.words}`,
          names(aud.recipients, aud.counts.recipients),
          num.line,
          at ? `Send time: ${at}${c.requiresApproval ? ", once a manager has approved it" : ""}` : "Send time: none. It is saved as a draft and nothing goes out.",
        ].filter(Boolean),
        warnings: [
          ...(aud.counts.recipients ? [] : ["this audience reaches nobody now."]),
          ...(aud.off ? [offWarning(aud.off, aud.counts.recipients)] : []),
          ...(old?.approvedByMemberId ? ["a manager had approved this campaign; saving a change cancels that approval."] : []),
        ],
        counts: aud.counts,
      };
    }
    case "send_broadcast": {
      const ids = [...new Set((Array.isArray(c.contactIds) ? c.contactIds : []).map(s).filter(Boolean))];
      const spec = unpackSpec({ spec: { audience: { kind: "ids", contactIds: ids } } })!;
      const [aud, num] = await Promise.all([audienceNow(db, me.companyId, spec), numberLine(db, me.companyId, null)]);
      if ("error" in num) return num;
      const gone = ids.length - aud.counts.matched;
      if (!aud.counts.recipients) return { error: aud.counts.matched ? "Everyone on this list is blocked." : "None of these contacts is in this company." };
      return {
        lines: [`Goes to: ${people(aud.counts.recipients)} picked by hand${aud.counts.blocked ? ` (${aud.counts.blocked} blocked left out)` : ""}`, names(aud.recipients, aud.counts.recipients), num.line],
        warnings: [...(aud.off ? [offWarning(aud.off, aud.counts.recipients)] : []), ...(gone ? [`${gone} of the ${ids.length} ids given are not contacts of this company and are skipped.`] : [])],
        counts: aud.counts,
      };
    }
    case "bulk_tag_contacts":
    case "bulk_block_contacts": {
      const ids = [...new Set((Array.isArray(c.ids) ? c.ids : []).map(s).filter(Boolean))];
      const mine = await contactIdsInScope(db, me, ids);
      const rows = mine.length ? await db.query.contact.findMany({ where: and(eq(contact.companyId, me.companyId), inArray(contact.id, mine)), columns: { name: true, phone: true, blocked: true } }) : [];
      if (!rows.length) return { error: "None of these contacts is one you can change." };
      let what = c.blocked ? "Block" : "Unblock";
      if (actionId === "bulk_tag_contacts") {
        const t = await db.query.tag.findFirst({ where: and(eq(tag.id, s(c.tagId)), eq(tag.companyId, await tagCompanyId(db, me.companyId))), columns: { name: true } });
        if (!t) return { error: "That tag was not found in this company." };
        what = `Tag "${flat(t.name)}" on`;
      }
      const same = actionId === "bulk_block_contacts" ? rows.filter((r) => r.blocked === c.blocked).length : 0;
      return {
        lines: [`${what}: ${people(rows.length)}${same ? ` (${same} already ${c.blocked ? "blocked" : "not blocked"})` : ""}`, names(rows, rows.length)],
        warnings: ids.length > rows.length ? [`${ids.length - rows.length} of the ${ids.length} ids given are not contacts you can change and are skipped.`] : [],
        counts: { matched: ids.length, recipients: rows.length, blocked: 0, optedOut: 0 },
      };
    }
    case "save_automation_graph": {
      const a = await db.query.automation.findFirst({ where: and(eq(automation.id, s(c.automationId)), eq(automation.companyId, me.companyId)), columns: { graph: true, name: true } });
      if (!a) return null; // the read refuses it already
      const now = (a.graph ?? {}) as Obj;
      // The AI reads this flow without its credential-shaped fields: saved back, they would be gone.
      const hidden = [...redactSecrets(now).removed];
      if (hidden.length) return { error: `This automation holds a value the AI is not shown (${hidden.join(", ")}). Saving it from here would lose that value: change it in Houzs Connect.` };
      if (!Array.isArray((c.graph as Obj | null)?.nodes)) return { error: "Give the whole flow: graph.nodes must be the list of steps (/automations/:id returns it)." };
      const odd = Object.keys((c.opts as Obj | undefined) ?? {}).filter((k) => !["publish", "trigger", "label"].includes(k));
      if (odd.length) return { error: `opts takes publish, trigger and label, not ${odd.join(", ")}.` };
      const event = ((c.opts as Obj | undefined)?.trigger as Obj | undefined)?.event;
      if ((c.opts as Obj | undefined)?.trigger !== undefined && !isTriggerEvent(event)) return { error: `opts.trigger.event must be one of ${Object.keys(TRIGGER_EVENT_TO_TYPE).join(", ")}.` };
      const links = (g: unknown) => (Array.isArray((g as Obj | null)?.edges) ? ((g as Obj).edges as Obj[]) : null);
      if ((links(now)?.length ?? 0) > 0 && !links(c.graph)) return { error: "Give the whole flow, graph.edges too (/automations/:id returns both): without them the links between the steps would be lost." };
      const id = (x: Obj) => s(x.id);
      const steps = (g: unknown) => (Array.isArray((g as Obj | null)?.nodes) ? ((g as Obj).nodes as Obj[]) : []);
      const ids = steps(c.graph).map((x) => s(x?.id));
      if (ids.some((x, i) => !x || ids.indexOf(x) !== i)) return { error: "Every step in graph.nodes needs its own id: one is missing or used twice." };
      return { lines: [`Automation: ${flat(a.name)}`].concat(listDiff("Step", steps(now), steps(c.graph), id).concat(listDiff("Link", links(now) ?? [], links(c.graph) ?? [], (x) => `${s(x.from)} → ${s(x.to)}${x.branch ? ` (${s(x.branch)})` : ""}`))), warnings: [], counts: null };
    }
    default:
      return null;
  }
}

/** For the Approve page: how the audience differs now from what the card says, or null. */
export async function audienceChange(db: DB, me: { id: string; role: string; companyId: string; name: string }, actionId: string, changes: Obj, before: unknown): Promise<string | null> {
  const then = (before as Obj | null)?.audienceWhenProposed as GroupCounts | undefined;
  if (!then) return null;
  const now = await groupCard(db, me, actionId, changes);
  if (!now) return null;
  if ("error" in now) return `This can no longer run: ${now.error}`;
  if (!now.counts) return null;
  if (now.counts.recipients === then.recipients) return then.who && now.counts.who && then.who !== now.counts.who ? `The audience changed since this was proposed: still ${people(then.recipients)}, but not all the same ones. Check the names in Houzs Connect.` : null;
  return `The audience changed since this was proposed: ${people(then.recipients)} then, ${people(now.counts.recipients)} now. Approve reaches the ${now.counts.recipients}.`;
}

/** A MARKETING template to one customer whose marketing switch is off, in words; null for every other send. */
export async function optOutWords(db: DB, companyId: string, actionId: string, c: Obj): Promise<string | null> {
  const drip = actionId === "enroll_conversation_in_drip";
  if (!drip && actionId !== "send_template_message" && actionId !== "start_conversation") return null;
  const conv = c.conversationId ? await db.query.conversation.findFirst({ where: (t, q) => q.eq(t.id, s(c.conversationId)), columns: { contactId: true } }) : null;
  const who = conv?.contactId ?? s(c.contactId);
  if (!who) return null;
  const p = await db.query.contact.findFirst({ where: and(eq(contact.id, who), eq(contact.companyId, companyId)), columns: { marketingOptIn: true } });
  if (!p || p.marketingOptIn) return null;
  if (drip) return "this customer has marketing messages switched off in Houzs Connect, and a drip sends them messages by itself. Check they are happy to receive it.";
  const kind = await templateSource.category?.(s(c.templateName).trim());
  return kind === "MARKETING" ? "this is a marketing message, and this customer has marketing messages switched off in Houzs Connect. Check they are happy to receive it." : null;
}

/** The same, as a card with no lines of its own (the customer is already named). */
export async function optOutCard(db: DB, me: { companyId: string }, actionId: string, c: Obj): Promise<GroupCard | null> {
  const w = await optOutWords(db, me.companyId, actionId, c);
  return w ? { lines: [], warnings: [w], counts: null } : null;
}
