// Pure smoke for get_document + get_file (src/lib/mcp/get-document.ts, owner 2026-12-12):
// exact-only resolution, the data digest, no file bytes in get_document, get_file's
// image / resource shapes, the record re-read before any file, the list check and the
// 15 MB link-only rule. Every read and fetch is a fake; no DB, no network.
// The same tools through the real handlers on a real Postgres: scripts/smoke-mcp-db.mjs.

import { register as registerCjs } from "tsx/cjs/api";
import { register as registerEsm } from "tsx/esm/api";

registerCjs();
registerEsm();

let n = 0;
function assert(cond, msg) {
  n++;
  if (!cond) throw new Error(`ASSERT FAILED: ${msg}`);
}

const g = await import("../src/lib/mcp/get-document.ts");
const ORIGIN = "https://chat.example.test";

// ── matching: exact only ──
assert(g.sameNumber("so 12 345", "SO12345") && !g.sameNumber("SO1234", "SO12345") && !g.sameNumber("", ""), "sameNumber: case and spaces ignored, never a part");
assert(g.samePhone("012-345 6789", "60123456789") && g.samePhone("+60 12-345 6789", "60123456789"), "a phone typed with 0 or +60 equals the stored 60… number");
assert(!g.samePhone("3456789", "60123456789") && !g.samePhone("Wong", "60123456789"), "a part of a phone, or a name, is not the phone");

const C = (kind, id, names, phone = null, contactId = null) => ({ kind, id, label: `${kind} ${id}`, names, phone, contactId });
let p = g.pickDocument([C("contact", "c1", ["Wong Ah Kow", "SO-1"], "60111111111", "c1")], "Wong");
assert(p.hit === null && p.exact.length === 0 && p.choices[0].startsWith("contact:c1"), "a near miss is never picked; it comes back as a choice");
p = g.pickDocument([C("contact", "c1", ["Wong Ah Kow"], "60111111111", "c1"), C("conversation", "v1", ["Wong Ah Kow"], "60111111111", "c1")], "wong ah kow");
assert(p.hit?.kind === "contact" && p.hit.id === "c1", "a contact covers its own conversation (same name)");
p = g.pickDocument([C("conversation", "v1", ["Wong Ah Kow"], "60111111111", "c1")], "011-111 1111");
assert(p.hit?.id === "v1", "a person without Contacts gets the conversation by phone");
p = g.pickDocument([C("contact", "c1", ["Lim"], "601", "c1"), C("contact", "c2", ["Lim"], "602", "c2")], "Lim");
assert(p.hit === null && p.exact.length === 2 && p.choices.length === 2, "two exact records → no pick, both offered");
p = g.pickDocument([C("payment", "p1", ["REF-77", "SO-9"]), C("contact", "c9", ["Tan", "SO-8"], "60", "c9")], "ref-77");
assert(p.hit?.kind === "payment", "a payment by its reference number");

// ── digest ──
const big = "x".repeat(5000);
const d = g.digest({ pic: "data:image/png;base64,iVBORw0KGgo=", note: big, list: Array.from({ length: 40 }, (_, i) => i) });
assert(d.pic === "[picture left out]", "data-URLs are left out of the data");
assert(d.note.length < 2100 && d.note.endsWith("[cut]"), "a long string is cut to 2000");
assert(d.list.length === 31 && String(d.list[30]).includes("10 more"), "a long list is trimmed with a count");

// ── fileIds ──
assert(g.parseFileId("conversation:v1:msg/m1")?.key === "msg/m1" && g.parseFileId("payment:p1:receipt")?.kind === "payment", "fileIds parse");
assert(!g.parseFileId("payment:p1:msg/m1") && !g.parseFileId("conversation:v1:receipt") && !g.parseFileId("contact:c1:msg/m1") && !g.parseFileId("conversation:v1:msg/../x"), "a fileId whose kind and key do not belong together is refused");

// ── fakes: what the person can read ──
const PDF = new TextEncoder().encode("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF");
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const filesOf = {
  v1: [
    { key: "msg/m1", name: "sofa.jpg", mimeType: "image/jpeg", sizeBytes: 2048, type: "IMAGE" },
    { key: "msg/m2", name: "quotation.pdf", mimeType: "application/pdf", sizeBytes: PDF.byteLength, type: "DOCUMENT" },
    { key: "msg/m3", name: "voice.ogg", mimeType: "audio/ogg", sizeBytes: 900, type: "AUDIO" },
    { key: "msg/m4", name: "walkthrough.mp4", mimeType: "video/mp4", sizeBytes: 40 * 1024 * 1024, type: "VIDEO" },
  ],
};
const bytes = { m1: { mime: "image/jpeg", body: PNG }, m2: { mime: "application/pdf", body: PDF }, m3: { mime: "audio/ogg; codecs=opus", body: new Uint8Array(900) }, m4: { mime: "video/mp4", size: 40 * 1024 * 1024, body: null } };

function deps({ visible = ["v1"], modules = ["inbox", "contacts", "payments"], cands = [] } = {}) {
  const log = { reads: [], fetched: [] };
  const no = (status, message) => ({ ok: false, status, message, note: message.slice(0, 40) });
  return {
    log,
    origin: ORIGIN,
    modules,
    async read(path, query) {
      log.reads.push(path);
      let m = /^\/conversations\/([^/]+)\/files$/.exec(path);
      if (m) return visible.includes(m[1]) ? { ok: true, status: 200, value: { conversationId: m[1], files: filesOf[m[1]] ?? [], more: false } } : no(404, "Conversation not found, or not one this person can see in Service.");
      m = /^\/conversations\/([^/]+)$/.exec(path);
      if (m) return visible.includes(m[1]) ? { ok: true, status: 200, value: { id: m[1], customer: { name: "Wong Ah Kow", fields: { photo: "data:image/png;base64,AAAA" } }, messages: [{ text: "hi" }], q: query } } : no(404, "Conversation not found, or not one this person can see in Service.");
      m = /^\/contacts\/([^/]+)$/.exec(path);
      if (m) return modules.includes("contacts") ? { ok: true, status: 200, value: { id: m[1], name: "Wong Ah Kow", recentConversations: [{ id: "v1" }, { id: "v2" }] } } : no(403, 'Not available to your role: "contacts" is not turned on for this account in Houzs Connect.');
      m = /^\/payments\/([^/]+)$/.exec(path);
      if (m) return m[1] === "p1" ? { ok: true, status: 200, value: { id: "p1", referenceNo: "REF-77", slipImage: true } } : no(404, "Payment not found in this company.");
      return no(404, "Unknown path");
    },
    async candidates() {
      return cands;
    },
    async fetchFile(ref, max) {
      log.fetched.push(ref.key);
      if (ref.key === "receipt") return { ok: true, mimeType: "image/png", size: PNG.byteLength, body: PNG };
      const b = bytes[ref.key.slice(4)];
      if (!b) return { ok: false, status: 404, error: "No file" };
      if (b.body === null) return { ok: true, mimeType: b.mime, size: b.size, body: b.size > max ? null : new Uint8Array(b.size) };
      return { ok: true, mimeType: b.mime, size: b.body.byteLength, body: b.body };
    },
  };
}
const J = (r) => JSON.parse(r.text);

// ── get_document ──
let dp = deps({ cands: [C("conversation", "v1", ["Wong Ah Kow", "SO-1"], "60111111111", "c1")] });
let r = await g.runGetDocument(dp, "so-1", true);
let doc = J(r);
assert(!r.isError && doc.type === "conversation" && doc.page === `${ORIGIN}/inbox/open/v1`, "an order number opens the one conversation it belongs to");
assert(r.attached.length === 0 && !r.text.includes("JVBERi0") && !r.text.includes("iVBOR"), "get_document carries no file bytes");
assert(doc.files.length === 4 && doc.files[0].fileId === "conversation:v1:msg/m1" && doc.files[1].mimeType === "application/pdf" && doc.files[0].sizeKB === 2, "its files are LISTED with fileId, name, type and size");
assert(doc.data.customer.fields.photo === "[picture left out]" && doc.pdf === null, "data digested; no PDF in Connect");
assert(dp.log.fetched.length === 0, "get_document fetches no file");
r = await g.runGetDocument(dp, "so-1", false);
assert(!r.isError && typeof J(r).files === "string", "attachments:false lists no files");

r = await g.runGetDocument(deps({ cands: [C("contact", "c1", ["Wong"], "6011", "c1")] }), "Wong Ah", true);
assert(r.isError && r.status === 404 && r.text.includes("Close matches") && r.text.includes("contact:c1"), "no exact match → not found, near misses offered with ids");
r = await g.runGetDocument(deps({ cands: [C("contact", "c1", ["Lim"], "601", "c1"), C("contact", "c2", ["Lim"], "602", "c2")] }), "Lim", true);
assert(r.isError && r.status === 409 && r.text.includes("contact:c1") && r.text.includes("contact:c2"), "several exact → asked to choose");

// A contact: files only from the conversations the person can open in Service.
dp = deps({ cands: [C("contact", "c1", ["Wong Ah Kow"], "60111111111", "c1")] });
r = await g.runGetDocument(dp, "60111111111", true);
doc = J(r);
assert(!r.isError && doc.type === "contact" && doc.files.length === 4 && doc.files.every((f) => f.fileId.startsWith("conversation:v1:")), "a contact lists the files of its visible conversation, owned by that conversation");
assert(doc.notes.some((x) => x.includes("1 of this customer's conversations are not ones you can see")), "a conversation the person cannot open is left out and counted");
r = await g.runGetDocument(deps({ modules: ["contacts"] }), "contact:c1", true);
doc = J(r);
assert(!r.isError && doc.files.length === 0 && doc.notes.some((x) => x.includes("Service, which is not turned on")), "no Service → no chat files, said plainly");

// Refusals pass through: no data, no files.
dp = deps({ visible: [] });
r = await g.runGetDocument(dp, "conversation:v9", true);
assert(r.isError && r.status === 404 && !r.text.includes("files") && dp.log.fetched.length === 0, "a conversation the person cannot see → refused, nothing listed");
r = await g.runGetDocument(deps({ modules: ["inbox"] }), "contact:c1", true);
assert(r.isError && r.status === 403 && r.text.startsWith("Not available to your role"), "a 403 passes through as-is");
r = await g.runGetDocument(deps({ visible: [] }), "abcdefghijklmnopqrst", true);
assert(r.isError && r.status === 404 && r.text.startsWith("No record named or numbered exactly"), "a bare id that does not open says not found");
r = await g.runGetDocument(deps({ visible: [], cands: [C("contact", "c1", ["Wong Ah Kow"], "6011", "c1")] }), "WongAhKo", true);
assert(r.isError && r.status === 404 && r.text.includes("contact:c1"), "near misses still offered after a word that is not a conversation id");
r = await g.runGetDocument(deps(), "payment:p1", true);
doc = J(r);
assert(!r.isError && doc.type === "payment" && doc.files[0].fileId === "payment:p1:receipt" && doc.page === `${ORIGIN}/payments?p=p1`, "a payment lists its slip");
assert((await g.runGetDocument(deps(), "  ", true)).status === 400, "empty input refused");

// ── get_file ──
dp = deps();
r = await g.runGetFile(dp, "conversation:v1:msg/m1");
let f = J(r);
assert(!r.isError && r.attached.length === 1 && r.attached[0].type === "image" && r.attached[0].mimeType === "image/jpeg" && r.attached[0].data === Buffer.from(PNG).toString("base64"), "an image comes back as MCP image content");
assert(f.downloadUrl === `${ORIGIN}/inbox/v1/media/m1` && f.embedded === true, "always with the page route's link");
assert(dp.log.reads[0] === "/conversations/v1/files", "the owning record is re-read as the person before the file");
r = await g.runGetFile(dp, "conversation:v1:msg/m2");
assert(r.attached[0].type === "resource" && r.attached[0].resource.mimeType === "application/pdf" && r.attached[0].resource.blob.startsWith("JVBERi0") && r.attached[0].resource.uri === `${ORIGIN}/inbox/v1/media/m2`, "a PDF is an embedded resource (blob starts JVBERi0) with its link as uri");
r = await g.runGetFile(dp, "conversation:v1:msg/m3");
assert(r.attached[0].type === "resource" && r.attached[0].resource.mimeType === "audio/ogg", "a voice note is a resource with its real type");
r = await g.runGetFile(dp, "conversation:v1:msg/m4");
f = J(r);
assert(!r.isError && r.attached.length === 0 && f.embedded === false && f.why.includes("15 MB") && f.downloadUrl.endsWith("/media/m4") && f.sizeKB === 40960, "over 15 MB → the link only");
r = await g.runGetFile(dp, "payment:p1:receipt");
assert(!r.isError && r.attached[0].type === "image" && J(r).downloadUrl === `${ORIGIN}/payments/p1/receipt`, "a payment slip through the receipt route");

dp = deps({ visible: [] });
r = await g.runGetFile(dp, "conversation:v1:msg/m1");
assert(r.isError && r.status === 404 && dp.log.fetched.length === 0, "the record read fails → no file, nothing fetched");
dp = deps({ modules: [] });
dp.read = async () => ({ ok: false, status: 403, message: "Not available to your role", note: "no permission" });
r = await g.runGetFile(dp, "conversation:v1:msg/m1");
assert(r.isError && r.status === 403 && dp.log.fetched.length === 0, "403 when the record read is refused");
dp = deps();
r = await g.runGetFile(dp, "conversation:v1:msg/zzz");
assert(r.isError && r.status === 404 && r.text.includes("not on this record") && dp.log.fetched.length === 0, "an id not on the record's list is refused, never fetched");
r = await g.runGetFile(dp, "m1");
assert(r.isError && r.status === 400, "a raw message id is refused");
r = await g.runGetFile(deps(), "payment:p2:receipt");
assert(r.isError && r.status === 404, "another company's / unknown payment → refused");
dp = deps();
dp.fetchFile = async () => ({ ok: false, status: 404, error: "No file" });
r = await g.runGetFile(dp, "conversation:v1:msg/m1");
assert(r.isError && r.text.includes("no longer available") && r.text.includes("/inbox/open/v1"), "an expired WhatsApp file says so, with the chat link");

console.log(`smoke-mcp-get-document: ok (${n} assertions)`);
