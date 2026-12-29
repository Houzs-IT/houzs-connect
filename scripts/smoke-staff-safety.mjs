// Team chat safety: the chat rules before a first message, reporting a message,
// a person or an AI answer, and blocking a person in one-to-one chat. The app's
// own server actions against real Postgres. Nothing is sent.
//
//   DATABASE_URL='postgres://postgres:postgres@localhost:5432/postgres?sslmode=disable' node scripts/smoke-staff-safety.mjs

import { harness, counter } from "./lib/db-harness.mjs";

const h = await harness({});
const { check, done } = counter();
const { client, id, mail } = h;

const internal = h.app("src/app/(app)/internal/actions.ts");
const safety = h.app("src/app/(app)/internal/safety-actions.ts");
const data = h.app("src/app/(app)/internal/data.ts");
const lib = h.app("src/lib/staff-safety.ts");
const { noticesSince } = h.app("src/lib/notifications.ts");

try {
  await h.company("a");
  await h.company("b");
  for (const [key, role, co] of [
    ["ann", "AGENT", "a"],
    ["bob", "AGENT", "a"],
    ["cat", "AGENT", "a"],
    ["boss", "ADMIN", "a"],
    ["other", "ADMIN", "b"],
  ])
    await h.member(key, co, role);
  await h.app("src/db/ensure-internal.ts").ensureInternalTables(h.db);
  const me = (k, co = "a") => ({ id: id(k), email: mail(k), companyId: id(co) });
  await client`insert into connect.internal_channel (id, company_id, name, kind) values (${id("room")}, ${id("a")}, 'zz', 'channel')`;
  await client`insert into connect.internal_channel_member (channel_id, member_id, state) values (${id("room")}, ${id("ann")}, 'member'), (${id("room")}, ${id("bob")}, 'member')`;
  const as = (k) => h.as(k);
  const post = async (k, channelId, body) => (await as(k), internal.postMessage({ channelId, body }));

  // ── the chat rules ──
  let r = await post("ann", id("room"), "hello");
  check(!r.ok && r.error === lib.NOT_AGREED, "nothing is posted before the chat rules are agreed");
  for (const k of ["ann", "bob", "cat"]) {
    await as(k);
    check((await safety.agreeChatRules()).ok, "agreeing is remembered");
  }
  const bobs = await post("bob", id("room"), "a rude line");
  check(bobs.ok, `after agreeing it is posted (${bobs.error ?? ""})`);

  // ── report a message and a person ──
  const report = async (k, input) => (await as(k), safety.reportStaff({ reason: "rude", note: "", ...input }));
  check((await report("ann", { what: "message", messageId: bobs.id })).ok, "a message in my channel can be reported");
  check((await report("ann", { what: "message", messageId: bobs.id })).ok, "sending it again still says thank you");
  const count = async () => Number((await client`select count(*)::int as n from connect.staff_report where company_id = ${id("a")}`)[0].n);
  check((await count()) === 1, "and stores nothing twice");
  check(!(await report("cat", { what: "message", messageId: bobs.id })).ok, "someone who cannot see the message cannot report it");
  check(!(await report("bob", { what: "message", messageId: bobs.id })).ok, "nobody reports their own message");
  check(!(await report("ann", { what: "message", messageId: bobs.id, reason: "nonsense" })).ok, "an unknown reason is refused");
  check((await report("ann", { what: "person", messageId: bobs.id })).ok && (await count()) === 2, "the person can be reported from their message");

  // ── who sees a report ──
  const list = (k, co) => lib.listReports(h.db, me(k, co));
  const seen = await list("boss");
  check(seen.length === 2 && seen.every((x) => x.reporter === "ZZTEST ann" && x.reported === "ZZTEST bob"), "the company's manager sees both");
  check(seen.some((x) => x.excerpt === "a rude line"), "with what was written");
  check((await list("other", "b")).length === 0, "another company does not");
  check((await list("bob")).length === 0, "the reported person never does");
  const bell = async (k, co = "a") =>
    (await noticesSince({ id: id(k), companyId: id(co) }, new Date(Date.now() - 60_000), { approver: false, all: true, userAdmin: { email: mail(k) } })).filter((n) => n.kind === "report");
  const told = await bell("boss");
  check(told.length === 2 && !JSON.stringify(told).includes("ZZTEST ann"), "the bell tells the manager, without naming who sent it");
  check((await bell("bob")).length === 0 && (await bell("other", "b")).length === 0, "and nobody else");
  await lib.closeReport(h.db, me("other", "b"), seen[0].id);
  check((await list("boss")).filter((x) => x.done).length === 0, "another company cannot close it");
  await lib.closeReport(h.db, me("boss"), seen[0].id);
  check((await list("boss")).filter((x) => x.done).length === 1, "the manager closes it");

  // ── the hourly limit ──
  await as("ann");
  const results = [];
  for (let i = 0; i < lib.REPORTS_PER_HOUR; i++) {
    const m = await post("bob", id("room"), `line ${i}`);
    results.push(await report("ann", { what: "message", messageId: m.id }));
  }
  check(results.at(-1).ok === false && results.at(-1).why === "tooMany" && (await count()) === lib.REPORTS_PER_HOUR, "no more than the hourly limit is stored");

  // ── blocking in one-to-one chat ──
  await as("ann");
  const dm = (await internal.openDm(id("bob"))).id;
  const first = await post("bob", dm, `@ZZTEST ann private words`);
  check(first.ok, "a one-to-one message is sent");
  check((await data.channelMessages(dm, id("ann"))).length === 1, "and read");
  await as("cat");
  check(!(await safety.setBlocked(dm, true)).ok, "someone outside the chat cannot block in it");
  await as("ann");
  check((await safety.setBlocked(dm, true)).ok, "a person blocks the other");
  check((await data.channelMessages(dm, id("ann"))).length === 0, "the one-to-one messages are hidden from them");
  check((await data.searchMessages(id("a"), id("ann"), "private words")).length === 0, "in search too");
  check((await data.sidebar(id("a"), id("ann"))).dms[0].unread === 0, "and not counted as unread");
  check((await data.channelMessages(id("room"), id("ann"))).length > 0, "group messages stay");
  r = await post("bob", dm, "still there?");
  check(!r.ok && r.error === lib.CANNOT_SEND, "the blocked person cannot send");
  r = await post("ann", dm, "no");
  check(!r.ok && r.error === lib.YOU_BLOCKED, "nor can the one who blocked, until they unblock");
  check((await post("bob", id("room"), "work talk")).ok, "the channel is still open to both");
  await as("ann");
  check((await safety.setBlocked(dm, false)).ok && (await post("bob", dm, "back")).ok, "unblock opens it again");
  check((await data.channelMessages(dm, id("ann"))).length === 2, "and the messages are back");
  check((await report("ann", { what: "person", channelId: dm })).why === "tooMany", "the person of a one-to-one chat is a valid report target (limit still holds)");

  // ── an AI answer in a customer chat ──
  await client`insert into connect.channel (id, company_id, display_name, phone) values (${id("ch")}, ${id("a")}, 'ZZTEST', '60000000001')`;
  await client`insert into connect.contact (id, company_id, name, phone) values (${id("cu")}, ${id("a")}, 'Zzcust', '60000001001')`;
  await client`insert into connect.conversation (id, channel_id, contact_id) values (${id("cv")}, ${id("ch")}, ${id("cu")})`;
  await client`insert into connect.message (id, conversation_id, direction, type, body, is_bot, interactive_payload)
    values (${id("ai")}, ${id("cv")}, 'OUT', 'TEXT', 'an AI answer', true, ${JSON.stringify({ ai: true })}::jsonb),
           (${id("flow")}, ${id("cv")}, 'OUT', 'TEXT', 'a flow line', true, null)`;
  const ai = async (k, messageId) => (await as(k), safety.reportAiAnswer({ conversationId: id("cv"), messageId, reason: "other", note: "wrong" }));
  check((await ai("boss", id("ai"))).ok, "an AI answer can be reported");
  check(!(await ai("boss", id("flow"))).ok, "a message that is not AI-written is not one");
  check(!(await ai("other", id("ai"))).ok, "nor can another company's person report it");
  check((await list("boss")).some((x) => x.kind === "ai" && x.excerpt === "an AI answer"), "the manager sees it");
} finally {
  await client.unsafe("delete from connect.staff_report where company_id like $1", [`${h.T}%`]).catch(() => {});
  await client.unsafe("delete from connect.staff_block where blocker_email like $1", [`${h.T}%`]).catch(() => {});
  await client.unsafe("delete from connect.staff_rules_agreed where email like $1", [`${h.T}%`]).catch(() => {});
  for (const t of ["internal_message", "internal_channel_member", "internal_channel_event"])
    await client.unsafe(`delete from connect.${t} where channel_id in (select id from connect.internal_channel where company_id like $1)`, [`${h.T}%`]).catch(() => {});
  await client.unsafe("delete from connect.internal_channel where company_id like $1", [`${h.T}%`]).catch(() => {});
  await h.cleanup();
}
done("staff safety");
