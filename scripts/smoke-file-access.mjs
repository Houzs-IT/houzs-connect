// Files open for the people who may open the screen they are on, and are served
// so they cannot run as a page. Real route handlers, real Postgres.
//
//   DATABASE_URL='postgres://postgres:postgres@localhost:5432/postgres?sslmode=disable' node scripts/smoke-file-access.mjs

import { harness, counter } from "./lib/db-harness.mjs";

const bytes = () => new Response(new Uint8Array([1, 2, 3])).body;
const h = await harness({
  env: { FILES: { get: async (key) => ({ body: bytes(), httpMetadata: { contentType: key.split("|")[1] } }) } },
});
const { check, done } = counter();
const { client, id, mail } = h;

const route = (p) => h.app(`src/app/${p}/route.ts`);
const chatMedia = route("(app)/inbox/[id]/media/[messageId]");
const staffMedia = route("(app)/internal/media/[id]");
const req = new Request("http://zz.localhost/x");
const params = (p) => ({ params: Promise.resolve(p) });

try {
  await h.company("a");
  await h.company("b");
  await h.member("agent", "a", "AGENT");
  await h.member("colleague", "a", "AGENT");
  await h.member("noinbox", "a", "AGENT");
  await h.member("other", "b", "ADMIN");
  await client`insert into connect.module_access (company_id, email, module, allowed) values
    (${id("a")}, ${mail("noinbox")}, 'inbox', false), (${id("a")}, ${mail("noinbox")}, 'internal', false)`;
  await client`insert into connect.channel (id, company_id, display_name, phone) values (${id("ch")}, ${id("a")}, 'ZZTEST', '60000000001')`;
  await client`insert into connect.contact (id, company_id, name, phone) values (${id("cust")}, ${id("a")}, 'ZZTEST Customer', '60000000009')`;
  await client`insert into connect.conversation (id, channel_id, contact_id, assigned_agent_id) values (${id("cv")}, ${id("ch")}, ${id("cust")}, ${id("colleague")})`;
  for (const [key, type] of [["pic", "image/jpeg"], ["pdf", "application/pdf"], ["page", "text/html"]]) {
    await client`insert into connect.message (id, conversation_id, direction, type, interactive_payload)
      values (${id(key)}, ${id("cv")}, 'IN', 'DOCUMENT', ${JSON.stringify({ r2Key: `k|${type}` })}::jsonb)`;
  }
  await client`insert into connect.payment (id, contact_id, amount, receipt_media_url) values (${id("pay")}, ${id("cust")}, 1, 'whatsapp-media:1')`;
  await client`update connect.payment set conversation_id = ${id("cv")} where id = ${id("pay")}`;
  const open = (who, msg) => h.as(who).then(() => chatMedia.GET(req, params({ id: id("cv"), messageId: id(msg) })));

  check((await open("agent", "pic")).status === 403, "a colleague's chat keeps its pictures to who may open the chat");
  let res = await open("colleague", "pic");
  check(res.status === 200, "whoever holds the chat sees its pictures");
  check(res.headers.get("content-type") === "image/jpeg" && res.headers.get("x-content-type-options") === "nosniff", "with its type, nosniff");
  check(/^sandbox/.test(res.headers.get("content-security-policy") ?? ""), "a chat file is served sandboxed");
  res = await open("colleague", "pdf");
  check(res.status === 200 && res.headers.get("content-type") === "application/pdf" && !res.headers.get("content-security-policy").includes("sandbox"), "a PDF still opens in the browser's viewer");
  res = await open("colleague", "page");
  check(res.headers.get("content-type") === "application/octet-stream" && /^attachment/.test(res.headers.get("content-disposition") ?? "") && /^sandbox/.test(res.headers.get("content-security-policy") ?? ""), "any other type downloads, sandboxed");
  res = await open("noinbox", "pic");
  check(res.status === 403 && /do not have access/.test(await res.text()), "without the Inbox module the chat's files do not open, and it says so");
  check((await open("other", "pic")).status === 404, "another company's chat is not found");

  await h.app("src/db/ensure-internal.ts").ensureInternalTables(h.db);
  await client`insert into connect.internal_channel (id, company_id, name, kind) values (${id("room")}, ${id("a")}, 'zz', 'private')`;
  await client`insert into connect.internal_channel_member (channel_id, member_id) values (${id("room")}, ${id("noinbox")}), (${id("room")}, ${id("agent")})`;
  await client`insert into connect.internal_attachment (id, message_id, channel_id, company_id, kind, r2_key, name, mime, size)
    values (${id("att")}, ${id("im")}, ${id("room")}, ${id("a")}, 'image', 'k|image/png', 'a.png', 'image/png', 3)`;
  const staff = (who) => h.as(who).then(() => staffMedia.GET(req, params({ id: id("att") })));
  res = await staff("agent");
  check(res.status === 200 && /^sandbox/.test(res.headers.get("content-security-policy") ?? ""), "a channel member opens its file, sandboxed");
  check((await staff("noinbox")).status === 403, "without the Internal module the staff chat's files do not open");
  const receipt = route("(app)/payments/[id]/receipt");
  const files = route("(app)/settings/(center)/files/[id]");
  const slip = (who) => h.as(who).then(() => receipt.GET(req, params({ id: id("pay") })));
  check((await slip("noinbox")).status === 403, "a receipt needs the Payments page, Settings or the chat");
  check((await slip("agent")).status === 403, "not from a colleague's chat");
  check((await slip("colleague")).status !== 403, "someone who may open the chat still opens its receipt");
  await client`insert into connect.module_access (company_id, email, module, allowed) values (${id("a")}, ${mail("noinbox")}, 'payments', true)`;
  check((await slip("noinbox")).status !== 403, "the receipt check screen keeps its images without the Inbox module");
  await h.as("noinbox");
  check((await files.GET(req, params({ id: id("pic") }))).status === 403, "a chat file from Settings needs that page or the chat");
} finally {
  await client`delete from connect.internal_attachment where id like ${h.T + "%"}`.catch(() => {});
  await client`delete from connect.internal_channel_member where channel_id like ${h.T + "%"}`.catch(() => {});
  await client`delete from connect.internal_channel where id like ${h.T + "%"}`.catch(() => {});
  await h.cleanup();
}
done("smoke-file-access");
