// Real-Postgres smoke for what the inbox chat list reads from the database.
//
// The list refreshes every few seconds and loads 200 chats, so it must not carry
// what it never draws: a contact's other attributes, the rest of a message's
// payload. Every field it does draw must stay the same.
// LOCALHOST ONLY (scripts/lib/db-harness.mjs). Made-up rows.
//   DATABASE_URL='postgres://postgres:postgres@localhost:5432/postgres?sslmode=disable' node scripts/smoke-inbox-list-columns.mjs

import { counter, harness } from "./lib/db-harness.mjs";

const h = await harness();
const { check, done } = counter();
const { client, id } = h;
const actions = h.app("src/app/(app)/inbox/actions.ts");

await h.company("a");
await h.member("boss", "a", "ADMIN");
await client`insert into connect.department (id, company_id, name) values (${id("dep")}, ${id("a")}, 'ZZTEST Service')`;
await client`insert into connect.channel (id, company_id, display_name, phone) values (${id("ch")}, ${id("a")}, 'ZZTEST', ${id("ph")})`;
await client`insert into connect.tag (id, company_id, name, color) values (${id("tag")}, ${id("a")}, ${id("tag")}, '#112233')`;

const UNUSED = "ZZUNUSED".repeat(4000);
const now = Date.now();
const at = (min) => new Date(now - min * 60_000).toISOString();
async function chat(key, min, { attributes = null, type = "TEXT", body = "hello", payload = null, agent = null, dep = null } = {}) {
  await client`insert into connect.contact (id, company_id, name, phone, source_url, attributes)
    values (${id(`ct-${key}`)}, ${id("a")}, ${`ZZTEST ${key}`}, ${id(`n-${key}`)}, ${UNUSED}, ${attributes && JSON.stringify(attributes)}::text::jsonb)`;
  await client`insert into connect.conversation (id, channel_id, contact_id, status, assigned_agent_id, assigned_department_id, unread_count, last_message_at)
    values (${id(key)}, ${id("ch")}, ${id(`ct-${key}`)}, 'OPEN', ${agent && id(agent)}, ${dep && id(dep)}, 3, ${at(min)})`;
  await client`insert into connect.message (id, conversation_id, direction, type, body, media_url, interactive_payload, created_at)
    values (${id(`m-${key}`)}, ${id(key)}, 'IN', ${type}, ${body}, ${UNUSED}, ${payload && JSON.stringify(payload)}::text::jsonb, ${at(min)})`;
}

const erp = { ref_1: "HC-SO-ZZ1", delivery_date_1: "2026-12-30", starred: "1", other: UNUSED };
await chat("file", 1, {
  attributes: erp,
  type: "DOCUMENT",
  body: "[document] plan.pdf\nplease check",
  payload: { fileName: "plan.pdf", other: UNUSED },
  agent: "boss",
  dep: "dep",
});
await client`insert into connect.conversation_tag (conversation_id, tag_id) values (${id("file")}, ${id("tag")})`;
await client`insert into connect.conversation_member (id, conversation_id, member_id) values (${id("cm")}, ${id("file")}, ${id("boss")})`;
await chat("plain", 2);
await chat("astext", 3, { attributes: JSON.stringify({ ref_1: "HC-SO-ZZ3", starred: "1" }) });

const reads = [];
const log = console.log;
console.log = (...a) => (a[0]?.msg === "pooler-bytes" || String(a[0]).includes("pooler-bytes") ? reads.push(a[0]) : log(...a));

await h.as("boss");
const { items } = await actions.fetchConversations(0);
console.log = log;
const row = (key) => items.find((c) => c.id === id(key));

const want = {
  id: id("file"),
  phone: id("n-file"),
  name: "ZZTEST file",
  status: "OPEN",
  unread: 3,
  lastMessage: "please check",
  lastMedia: { kind: "DOCUMENT", fileName: "plan.pdf" },
  lastAt: at(1),
  waitingSince: at(1),
  agent: "ZZTEST boss",
  agentId: id("boss"),
  agentPhoto: null,
  departmentId: id("dep"),
  department: "ZZTEST Service",
  tags: [{ id: id("tag"), name: id("tag"), color: "#112233" }],
  watcherIds: [id("boss")],
  orderRef: "HC-SO-ZZ1",
  deliveryDate: "2026-12-30",
  starred: true,
  lastType: "DOCUMENT",
  botActive: false,
  companyLabel: null,
  companyId: id("a"),
  channelPhone: id("ph"),
};
check(items.length === 3, `three chats (got ${items.length})`);
for (const k of new Set([...Object.keys(want), ...Object.keys(row("file") ?? {})])) {
  check(JSON.stringify(row("file")?.[k]) === JSON.stringify(want[k]), `${k}: ${JSON.stringify(row("file")?.[k])?.slice(0, 80)}, not ${JSON.stringify(want[k])}`);
}
const plain = row("plain");
check(plain?.orderRef === null && plain.deliveryDate === null && plain.starred === false, "a contact without attributes");
check(plain?.lastMessage === "hello" && plain.lastMedia === null && plain.agent === null && plain.department === null && plain.tags.length === 0, "a plain unassigned chat");
check(row("astext")?.orderRef === "HC-SO-ZZ3" && row("astext").starred === true, "attributes saved as JSON text are still read");

const bytes = reads.map((l) => (typeof l === "string" ? JSON.parse(l) : l).bytes);
check(bytes.length > 0, "the database reads were counted");
const most = Math.max(0, ...bytes);
check(most < 5_000, `the list does not read what it never draws (largest read ${most} bytes)`);

done("smoke-inbox-list-columns");
