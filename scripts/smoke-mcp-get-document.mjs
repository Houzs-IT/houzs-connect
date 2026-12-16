// Pure smoke for get_document + get_file (src/lib/mcp/get-document.ts, owner 2026-12-12) and
// the file-in-the-reply rules (src/lib/mcp/file-parts.ts, owner 2026-12-13): exact-only
// resolution, the data digest, no file bytes in get_document, get_file's image / resource
// shapes with no link anywhere, the record re-read before any file, the list check, 10 MB
// parts (a PDF by pages, anything else by bytes), the 100 MB refusal, bad parts, safe names
// and a 403 that fetches nothing. Every read and fetch is a fake; no DB, no network.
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
const fp = await import("../src/lib/mcp/file-parts.ts");
const { PDFDocument, PDFName } = await import("pdf-lib");
const { randomBytes } = await import("node:crypto");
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
// Owner 2026-12-16: a colleague's photo and a template's header file, each re-read through its own read first.
assert(g.parseFileId("member:mb1:photo")?.kind === "member" && g.parseFileId("template:123:header/tm1")?.key === "header/tm1", "photo and template-header fileIds parse");
assert(!g.parseFileId("member:mb1:header/x") && !g.parseFileId("template:1:photo") && !g.parseFileId("member:mb1:receipt") && !g.parseFileId("template:1:header/../x") && !g.parseFileId("conversation:v1:photo"), "photo / header keys only on their own kind");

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
// A PDF of `pages` pages, each carrying `perPage` random (incompressible) bytes in a stream the page refers to.
async function bigPdf(pages, perPage) {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pages; i++) {
    const page = doc.addPage([200, 200]);
    page.drawText(`page ${i + 1}`, { x: 20, y: 100, size: 12 });
    page.node.set(PDFName.of("Blob"), doc.context.register(doc.context.stream(new Uint8Array(randomBytes(perPage)))));
  }
  return doc.save();
}
const BIG_PDF = await bigPdf(5, 3 * 1024 * 1024);
const BIG_BIN = new Uint8Array(randomBytes(25 * 1024 * 1024));
const WEIRD = "Qi Qi Chong 中文 %20.pdf";
filesOf.v3 = [
  { key: "msg/b1", name: "catalogue.pdf", mimeType: "application/pdf", sizeBytes: BIG_PDF.byteLength, type: "DOCUMENT" },
  { key: "msg/b2", name: "site video.mp4", mimeType: "video/mp4", sizeBytes: BIG_BIN.byteLength, type: "VIDEO" },
  { key: "msg/b3", name: WEIRD, mimeType: "application/pdf", sizeBytes: PDF.byteLength, type: "DOCUMENT" },
  { key: "msg/b4", name: "huge.mov", mimeType: "video/quicktime", sizeBytes: 120 * 1024 * 1024, type: "VIDEO" },
];
const bytes = { b1: { mime: "application/pdf", body: BIG_PDF }, b2: { mime: "video/mp4", body: BIG_BIN }, b3: { mime: "application/pdf", body: PDF }, b4: { mime: "video/quicktime", size: 120 * 1024 * 1024, body: null }, m1: { mime: "image/jpeg", body: PNG }, m2: { mime: "application/pdf", body: PDF }, m3: { mime: "audio/ogg; codecs=opus", body: new Uint8Array(900) }, m4: { mime: "video/mp4", size: 40 * 1024 * 1024, body: null } };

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

// ── get_file: the file itself, never a link ──
const noLink = (r) => !/https?:|\/media\/|\/receipt|%[0-9A-Fa-f]{2}/.test(JSON.stringify(r));
dp = deps();
r = await g.runGetFile(dp, "conversation:v1:msg/m1");
let f = J(r);
assert(!r.isError && r.attached.length === 1 && r.attached[0].type === "image" && r.attached[0].mimeType === "image/jpeg" && r.attached[0].data === Buffer.from(PNG).toString("base64"), "a small image comes back as MCP image content");
assert(noLink(r) && !("downloadUrl" in f) && f.parts === 1 && f.fileName === "sofa.jpg", "no URL anywhere in the image reply");
assert(dp.log.reads[0] === "/conversations/v1/files", "the owning record is re-read as the person before the file");
r = await g.runGetFile(dp, "conversation:v1:msg/m2");
assert(r.attached[0].type === "resource" && r.attached[0].resource.mimeType === "application/pdf" && r.attached[0].resource.blob.startsWith("JVBERi0") && r.attached[0].resource.uri === "connect-file://conversation/v1/quotation.pdf", "a small PDF is an embedded resource with a blob and a safe, non-link uri");
assert(noLink(r), "no URL anywhere in the PDF reply");
r = await g.runGetFile(dp, "conversation:v1:msg/m3");
assert(r.attached[0].type === "resource" && r.attached[0].resource.mimeType === "audio/ogg", "a voice note is a resource with its real type");
r = await g.runGetFile(dp, "conversation:v1:msg/m4");
f = J(r);
assert(!r.isError && f.parts === 4 && f.partName === "walkthrough.mp4.part1of4" && r.attached[0].resource.blob.length > 0 && noLink(r), "a 40 MB video is no longer link-only: it comes in 4 parts");
r = await g.runGetFile(dp, "payment:p1:receipt");
f = J(r);
assert(!r.isError && r.attached[0].type === "image" && noLink(r) && /^Payment-slip-REF-77\.png$/.test(f.fileName), `a payment slip as an image, safe name with its extension (${f.fileName})`);

// Big PDF: parts by pages, each a PDF that opens on its own.
dp = deps({ visible: ["v1", "v3"] });
r = await g.runGetFile(dp, "conversation:v3:msg/b1");
f = J(r);
assert(!r.isError && f.parts === 2 && f.part === 1 && f.pages === "1-3" && f.partName === "catalogue-pages-1-3-of-5.pdf" && f.next.includes('"part":2'), `a ${(BIG_PDF.byteLength / 1048576).toFixed(1)} MB PDF comes in 2 page parts (${r.text.slice(0, 300)})`);
let pagesSeen = 0;
for (let n = 1; n <= f.parts; n++) {
  const pr = await g.runGetFile(dp, "conversation:v3:msg/b1", n);
  const item = pr.attached[0];
  const buf = Buffer.from(item.resource.blob, "base64");
  const re = await PDFDocument.load(buf);
  assert(item.type === "resource" && item.resource.mimeType === "application/pdf" && buf.byteLength <= fp.PART_MAX_BYTES && re.getPageCount() === J(pr).pages.split("-").map(Number).reduce((x, y) => y - x + 1), `PDF part ${n} re-parses with its own pages`);
  assert(/^connect-file:\/\/conversation\/v3\/[A-Za-z0-9._-]+$/.test(item.resource.uri) && noLink(pr), "a part's uri is a safe name");
  pagesSeen += re.getPageCount();
}
assert(pagesSeen === 5, "the PDF parts hold every page once");
r = await g.runGetFile(dp, "conversation:v3:msg/b1", 3);
assert(r.isError && r.status === 400 && r.text.includes("has 2 parts; part 3 does not exist") && r.attached.length === 0, "a part past the last is refused");

// Big binary: 10 MB byte parts that join back to the original.
r = await g.runGetFile(dp, "conversation:v3:msg/b2");
f = J(r);
assert(!r.isError && f.parts === 3 && f.partName === "site-video.mp4.part1of3" && f.howToJoin.includes("copy /b") && !f.howToJoin.includes('"'), `a 25 MB video comes in 3 byte parts (${r.text.slice(0, 300)})`);
const chunks = [];
for (let n = 1; n <= 3; n++) {
  const pr = await g.runGetFile(dp, "conversation:v3:msg/b2", n);
  assert(pr.attached[0].type === "resource" && pr.attached[0].resource.mimeType === "application/octet-stream" && pr.attached[0].resource.uri === `connect-file://conversation/v3/site-video.mp4.part${n}of3`, `byte part ${n}: octet-stream with a safe uri`);
  chunks.push(Buffer.from(pr.attached[0].resource.blob, "base64"));
}
assert(Buffer.concat(chunks).equals(Buffer.from(BIG_BIN)) && chunks[0].byteLength === fp.PART_MAX_BYTES, "the byte parts join back to the original");

// A PDF pdf-lib cannot read falls back to byte parts.
const junk = new Uint8Array(3000).fill(0x25);
let x = await fp.filePart({ bytes: junk, fileName: "broken.pdf", mimeType: "application/pdf", uriKind: "t", uriId: "1", part: 2, callFor: (n) => `x ${n}` }, 1000);
assert(x.ok && x.meta.parts === 3 && x.meta.partName === "broken.pdf.part2of3" && x.item.resource.mimeType === "application/octet-stream", "an unreadable PDF is sent as byte parts");

// Over 100 MB: refused with its name and size, nothing sent.
r = await g.runGetFile(dp, "conversation:v3:msg/b4");
assert(r.isError && r.status === 413 && r.text.includes("huge.mov is 120.0 MB") && r.attached.length === 0, `a file over 100 MB is refused with name and size (${r.text})`);
x = await fp.filePart({ bytes: new Uint8Array(fp.FILE_MAX_BYTES + 1), fileName: "big.bin", mimeType: "application/octet-stream", uriKind: "t", uriId: "1", part: 1, callFor: () => "" });
assert(!x.ok && x.status === 413 && x.message.startsWith("big.bin is 100.0 MB"), "filePart refuses 100 MB + 1 byte");

// Bad part numbers.
for (const bad of [0, -1, 1.5, "two", "x"]) {
  const br = await g.runGetFile(deps(), "conversation:v1:msg/m1", bad);
  assert(br.isError && br.status === 400 && br.text.startsWith("part must be") && br.attached.length === 0, `part ${JSON.stringify(bad)} is refused`);
}
r = await g.runGetFile(deps(), "conversation:v1:msg/m1", 2);
assert(r.isError && r.status === 400 && r.text.includes("has 1 part; part 2 does not exist"), "part 2 of a one-part file is refused");
assert(fp.partArg(undefined) === 1 && fp.partArg("3") === 3 && fp.partArg(0) === null, "partArg: absent is 1");

// Safe names: no %, no spaces, no Chinese, never percent-encoded.
assert(fp.safeName(WEIRD) === "Qi-Qi-Chong-20.pdf" && fp.safeName("中文") === "file" && fp.safeName("") === "file" && fp.safeName("--x--") === "x", `safeName (${fp.safeName(WEIRD)})`);
assert(fp.fileUri("conversation", "v 1", WEIRD) === "connect-file://conversation/v-1/Qi-Qi-Chong-20.pdf", "every uri segment is sanitised");
r = await g.runGetDocument(deps({ visible: ["v3"] }), "conversation:v3", true);
assert(J(r).files.some((x) => x.name === "Qi-Qi-Chong-20.pdf") && !r.text.includes("%20") && !r.text.includes("中文"), "get_document lists the safe name");
r = await g.runGetFile(deps({ visible: ["v3"] }), "conversation:v3:msg/b3");
f = J(r);
assert(!r.isError && f.fileName === "Qi-Qi-Chong-20.pdf" && f.partName === f.fileName && r.attached[0].resource.uri === "connect-file://conversation/v3/Qi-Qi-Chong-20.pdf" && !JSON.stringify(r).includes("%"), "get_file reports and names the safe name, no % anywhere");
x = await fp.filePart({ bytes: BIG_PDF, fileName: WEIRD, mimeType: "application/pdf", uriKind: "conversation", uriId: "v3", part: 2, callFor: () => "" });
assert(x.ok && x.meta.partName === "Qi-Qi-Chong-20-pages-4-5-of-5.pdf" && /^[A-Za-z0-9._\/:-]+$/.test(x.item.resource.uri), `a PDF part of a weird name is safe too (${x.ok && x.meta.partName})`);

// A 403 still fetches nothing.
dp = deps();
dp.read = async () => ({ ok: false, status: 403, message: "Not available to your role", note: "no permission" });
r = await g.runGetFile(dp, "conversation:v1:msg/m1");
assert(r.isError && r.status === 403 && r.attached.length === 0 && dp.log.fetched.length === 0, "403: nothing fetched, nothing attached");
r = await g.runGetFile(dp, "conversation:v3:msg/b1", 2);
assert(r.isError && r.status === 403 && r.attached.length === 0 && dp.log.fetched.length === 0, "403 on a later part: nothing fetched either");

dp = deps({ visible: [] });
r = await g.runGetFile(dp, "conversation:v1:msg/m1");
assert(r.isError && r.status === 404 && dp.log.fetched.length === 0, "the record read fails → no file, nothing fetched");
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

// ── Live test 12 (owner 2026-12-14): a reference matching several records never opens one ──
{
  const P = (id, date, amount, status, contact) => ({ kind: "payment", id, label: `payment ${id}`, names: ["HMC5W8RENK", ""], phone: null, contactId: null, detail: { contact, date, amount, status, reference: "HMC5W8RENK", order: null } });
  const two = [P("p1", "2026-12-01T03:00:00.000Z", "MYR 100.00", "PENDING", "ZZTEST Wong"), P("p2", "2026-12-05T03:00:00.000Z", "MYR 250.00", "VERIFIED", "ZZTEST Tan")];
  const dp2 = deps({ cands: two });
  const r2 = await g.runGetDocument(dp2, "HMC5W8RENK", true);
  const v = JSON.parse(r2.text);
  assert(r2.isError && r2.status === 409 && v.found === "several" && v.matches.length === 2, "a reference on two payment slips → both listed, none opened");
  assert(v.matches.every((m) => m.date && m.amount && m.contact && m.status && m.id.startsWith("payment:")), "each match says its date, amount, contact and status, with the id to pick");
  assert(dp2.log.reads.length === 0 && dp2.log.fetched.length === 0, "nothing was read or fetched for either");
  const r3 = await g.runGetDocument(dp2, "payment:p1", true);
  assert(!r3.isError && JSON.parse(r3.text).type === "payment", "the picked id opens that one");
  const many = Array.from({ length: 30 }, (_, i) => P(`p${i}`, "2026-12-01T00:00:00.000Z", "MYR 1", "PENDING", "ZZTEST"));
  const v2 = JSON.parse((await g.runGetDocument(deps({ cands: many }), "HMC5W8RENK", true)).text);
  assert(v2.matches.length === g.MAX_CHOICES && v2.more === 5, "a long list says how many more");
}

// ── Live test 13: a file list never gives a null type or size ──
{
  filesOf.v9 = [
    { key: "msg/n1", name: "slip", mimeType: null, sizeBytes: null, type: "IMAGE" },
    { key: "msg/n2", name: "contract.pdf", mimeType: null, sizeBytes: null, type: "DOCUMENT" },
    { key: "msg/n3", name: "note", mimeType: "audio/ogg", sizeBytes: null, type: "AUDIO" },
  ];
  bytes.n3 = { mime: "audio/ogg", body: new Uint8Array(3000) };
  const dp3 = deps({ visible: ["v9"], cands: [C("conversation", "v9", ["ZZTEST-NULLS"], null, "c9")] });
  dp3.describeFile = async (ref) => (ref.key === "msg/n1" ? { mimeType: "image/jpeg", size: 5120 } : { mimeType: null, size: null });
  const v3 = JSON.parse((await g.runGetDocument(dp3, "ZZTEST-NULLS", true)).text);
  const by = Object.fromEntries(v3.files.map((f) => [f.fileId.split(":").pop(), f]));
  assert(by["msg/n1"].mimeType === "image/jpeg" && by["msg/n1"].sizeKB === 5, "looked up without reading the file");
  assert(by["msg/n3"].sizeKB === 3 && dp3.log.fetched.includes("msg/n3"), "a size no lookup knows is measured through the person's own file loader");
  assert(by["msg/n2"].mimeType === "application/pdf", "a type no lookup knows comes from the file name");
  assert(v3.files.every((f) => typeof f.mimeType === "string" && f.mimeType), "no null type in the list");
  const pay = JSON.parse((await g.runGetDocument(deps({ cands: [C("payment", "p1", ["REF-77"])] }), "REF-77", true)).text);
  assert(pay.files[0].mimeType === "image/png" && pay.files[0].sizeKB === 1, "a payment slip's type and size are filled");
  assert(g.typeFromName("x.JPG") === "image/jpeg" && g.typeFromName("noext") === "application/octet-stream", "typeFromName");
}

console.log(`smoke-mcp-get-document: ok (${n} assertions)`);
