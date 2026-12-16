// get_document + get_file (owner 2026-12-12: "send me <number or name>" from
// Claude or ChatGPT gives the record's key data and lists its files; each file
// is fetched on demand). Pure: every read and file fetch comes in through
// GetDocumentDeps, which server.ts binds to the signed-in person (readEndpoint:
// module gate, the inbox rail's visibility, credential fields stripped).
// Tests: scripts/smoke-mcp-get-document.mjs (pure), scripts/smoke-mcp-db.mjs (real Postgres).
//
//   get_document {number}  the person's own search (documentCandidates) picks the ONE record whose
//                          name / order number / payment reference equals the input (case and spaces
//                          ignored) or whose phone equals it (0… = 60…); never a near miss. Also takes
//                          "conversation:<id>" / "contact:<id>" / "payment:<id>" from search, or a bare
//                          conversation id. The record is read as the person (a refusal passes through:
//                          no data, no files). Reply: text JSON {type, number, page, data, pdf: null,
//                          files [{fileId, name, mimeType, sizeKB}], notes}. No file bytes.
//   get_file {id, part?}   fileId = "<kind>:<recordId>:<fileKey>". Re-reads that record as the person,
//                          rebuilds its file list, serves the file only when it is on that list, through
//                          the loader the inbox / receipt page routes use (lib/chat-files.ts). The file
//                          itself, never a link (file-parts.ts): image -> image item; anything else ->
//                          embedded resource with its real type; over 10 MB in parts; over 100 MB refused.

import { FILE_MAX_BYTES, filePart, partArg, BAD_PART, safeName, tooBig, type ImageItem, type ResourceItem } from "./file-parts";
import { mediaFileName } from "@/lib/whatsapp/media-limits";
export type { ImageItem, ResourceItem };

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
const arr = (v: unknown): Obj[] => (Array.isArray(v) ? v.filter((x) => x && typeof x === "object").map(obj) : []);
const str = (v: unknown): string => (v === null || v === undefined ? "" : String(v).trim());
const enc = encodeURIComponent;

/** The text part's cap (core.MAX_RESULT_CHARS); file bytes ride outside it. */
export const MAX_TEXT_CHARS = 100_000;
/** A string in `data` longer than this is cut. */
export const MAX_STRING_CHARS = 2000;
/** A contact's files come from at most this many of its conversations (contactDetail's recent ones). */
export const CONTACT_CONVERSATIONS = 4;

export type DocRead = { ok: true; status: number; value: unknown } | { ok: false; status: number; message: string; note: string };
export type DocKind = "conversation" | "contact" | "payment";
/** Who owns a file get_file serves: a record get_document opens, or a colleague's photo / a template's header file (owner 2026-12-16). */
export type FileOwnerKind = DocKind | "member" | "template";
/** What tells two matching records apart (live test 12): when it was, how much, whose, which state. */
export type DocDetail = { contact: string | null; date: string | null; amount: string | null; status: string | null; reference?: string | null; order?: string | null };
export type DocCandidate = { kind: DocKind; id: string; label: string; names: string[]; phone: string | null; contactId: string | null; detail?: DocDetail };

/** One choice the person picks from: the id to call again with, and what tells it apart. */
export type DocChoice = { id: string; kind: DocKind; label: string; contact: string | null; date: string | null; amount: string | null; status: string | null; reference?: string | null; order?: string | null };
export const choiceOf = (c: DocCandidate): DocChoice => ({
  id: `${c.kind}:${c.id}`,
  kind: c.kind,
  label: c.label,
  contact: c.detail?.contact ?? null,
  date: c.detail?.date ?? null,
  amount: c.detail?.amount ?? null,
  status: c.detail?.status ?? null,
  ...(c.detail?.reference !== undefined ? { reference: c.detail.reference } : {}),
  ...(c.detail?.order !== undefined ? { order: c.detail.order } : {}),
});

/**
 * Live test 12 (owner 2026-12-14): a reference or number that matches more than
 * one record never opens one of them. The reply lists EVERY match (up to
 * MAX_CHOICES) with what tells them apart, and the person picks by id.
 */
export const MAX_CHOICES = 25;
export function severalReply(tool: string, number: string, exact: DocCandidate[]): string {
  const choices = exact.slice(0, MAX_CHOICES).map(choiceOf);
  return JSON.stringify({
    found: "several",
    message: `${exact.length} records match "${number}". None was opened: show the person this list (date, amount, contact, status) and ask which one, then call ${tool} again with that id.`,
    matches: choices,
    ...(exact.length > MAX_CHOICES ? { more: exact.length - MAX_CHOICES } : {}),
  });
}

/** One file a record's page shows: the record that owns it, its key there, and its safe name. */
export type FileRef = { owner: { kind: FileOwnerKind; id: string }; key: string; name: string; mimeType: string | null; size: number | null };
/** A fetched file: `body` null when it is over `max` and its size was known before reading. */
export type FetchedFile = { ok: true; mimeType: string; size: number | null; body: Uint8Array | null } | { ok: false; status: number; error: string };

export interface GetDocumentDeps {
  origin: string;
  modules: string[];
  /** One catalogue read as the person (server.readEndpoint). */
  read(path: string, query?: Record<string, unknown>): Promise<DocRead>;
  /** reads.documentCandidates as the person. */
  candidates(term: string): Promise<DocCandidate[]>;
  /** The file's bytes through lib/chat-files.ts. Called only for a ref on the record's freshly read list. */
  fetchFile(ref: FileRef, max: number): Promise<FetchedFile>;
  /** A listed file's type and size without its bytes (R2 head / Meta media info); null fields = not known. */
  describeFile?(ref: FileRef): Promise<{ mimeType: string | null; size: number | null }>;
}

export type GetDocumentReply = { text: string; isError: boolean; status: number; note: string; target: string; attached: Array<ImageItem | ResourceItem> };

/* ---------- matching ---------- */

/** Case and spaces ignored: "so 12 345" equals "SO12345". */
export const sameNumber = (a: unknown, b: unknown): boolean => {
  const n = (v: unknown) => str(v).toLowerCase().replace(/\s+/g, "");
  return n(a) !== "" && n(a) === n(b);
};

const PHONE_LIKE = /^\+?[\d\s()-]{7,20}$/;
/** A Malaysian phone as stored (60…): "012-345 6789", "+60 12-345 6789" and "60123456789" are the same number. */
export function phoneKey(v: unknown): string {
  const d = str(v).replace(/\D/g, "");
  return d.startsWith("0") ? `6${d}` : d;
}
/** The input is a phone and equals this one (after phoneKey). Never a part of a number. */
export const samePhone = (input: string, phone: string | null): boolean =>
  PHONE_LIKE.test(input.trim()) && !!phone && phoneKey(input).length >= 8 && phoneKey(input) === phoneKey(phone);

/**
 * The ONE candidate whose name / order number / reference equals `number`, or whose phone does.
 * A contact covers its own conversations (both match the same name), so those drop out. Several
 * exact records, or none, give no pick: they come back as choices with ids to call again.
 */
export function pickDocument(cands: DocCandidate[], number: string): { hit: DocCandidate | null; exact: DocCandidate[]; choices: string[] } {
  const seen = new Set<string>();
  const uniq = cands.filter((c) => !seen.has(`${c.kind}:${c.id}`) && !!seen.add(`${c.kind}:${c.id}`));
  let exact = uniq.filter((c) => c.names.some((n) => sameNumber(n, number)) || samePhone(number, c.phone));
  const contacts = new Set(exact.filter((c) => c.kind === "contact").map((c) => c.id));
  if (contacts.size) exact = exact.filter((c) => !(c.kind === "conversation" && c.contactId && contacts.has(c.contactId)));
  const choices = (exact.length > 1 ? exact : uniq).slice(0, MAX_CHOICES).map((c) => `${c.kind}:${c.id} (${c.label}${c.detail?.date ? `, ${c.detail.date.slice(0, 10)}` : ""}${c.detail?.status ? `, ${c.detail.status}` : ""})`);
  return { hit: exact.length === 1 ? exact[0] : null, exact, choices };
}

const EXPLICIT_ID = /^(conversation|contact|payment):([A-Za-z0-9_-]{1,64})$/;
const BARE_ID = /^[A-Za-z0-9_-]{8,64}$/;

/* ---------- the data digest ---------- */

const DATA_URL = /^data:[a-z0-9.+/-]+;base64,/i;

/** A record's JSON for the reply: no data-URLs, no string over MAX_STRING_CHARS, at most `rows` per list, 6 levels. */
export function digest(v: unknown, rows = 30, depth = 0): unknown {
  if (typeof v === "string") {
    if (DATA_URL.test(v.trim())) return "[picture left out]";
    return v.length > MAX_STRING_CHARS ? `${v.slice(0, MAX_STRING_CHARS)} [cut]` : v;
  }
  if (v === null || typeof v !== "object") return v;
  if (depth >= 6) return Array.isArray(v) ? `[${v.length} items]` : "[...]";
  if (Array.isArray(v)) {
    const kept = v.slice(0, rows).map((x) => digest(x, rows, depth + 1));
    if (v.length > rows) kept.push(`[${v.length - rows} more not shown]`);
    return kept;
  }
  const out: Obj = {};
  for (const [k, x] of Object.entries(v as Obj)) out[k] = digest(x, rows, depth + 1);
  return out;
}

/* ---------- files ---------- */

/** `<kind>:<recordId>:<fileKey>`: the owning record travels with the file, so get_file re-reads it first. */
export const fileIdOf = (ref: FileRef): string => `${ref.owner.kind}:${ref.owner.id}:${ref.key}`;

export function parseFileId(raw: unknown): { kind: FileOwnerKind; id: string; key: string } | null {
  const m = /^(conversation|payment|member|template):([A-Za-z0-9_-]{1,64}):(msg\/[A-Za-z0-9_-]{1,64}|receipt|photo|header\/[A-Za-z0-9_-]{1,64})$/.exec(str(raw));
  if (!m) return null;
  const keyKind = m[3].startsWith("msg/") ? "conversation" : m[3] === "receipt" ? "payment" : m[3] === "photo" ? "member" : "template";
  if (keyKind !== m[1]) return null;
  return { kind: m[1] as FileOwnerKind, id: m[2], key: m[3] };
}

/**
 * A colleague's photo (/people/:id) or a template's header file
 * (/settings/templates/:id): the owner re-read as the person, so the file is
 * served only while that read still lists it.
 */
async function openFileOwner(deps: GetDocumentDeps, kind: "member" | "template", id: string): Promise<{ page: string; refs: FileRef[] } | Refusal> {
  const r = await deps.read(kind === "member" ? `/people/${enc(id)}` : `/settings/templates/${enc(id)}`);
  if (!r.ok) return fromRead(r);
  const v = obj(r.value);
  if (kind === "member") {
    const listed = str(obj(v.photo).fileId) === `member:${id}:photo`;
    return {
      page: `${deps.origin}/settings/profile`,
      refs: listed ? [{ owner: { kind, id }, key: "photo", name: safeName(`${str(v.name) || "photo"}.jpg`), mimeType: "image/jpeg", size: null }] : [],
    };
  }
  const hf = obj(v.headerFile);
  const key = /^template:[A-Za-z0-9_-]{1,64}:(header\/[A-Za-z0-9_-]{1,64})$/.exec(str(hf.fileId))?.[1];
  return {
    page: `${deps.origin}/settings/templates/${enc(id)}`,
    refs: key ? [{ owner: { kind, id }, key, name: safeName(str(hf.name) || "header"), mimeType: null, size: null }] : [],
  };
}

/** A conversation's /files reply -> refs (get_file loads them as the inbox media route does). */
export function conversationRefs(conversationId: string, body: unknown): FileRef[] {
  return arr(obj(body).files)
    .filter((f) => /^msg\/[A-Za-z0-9_-]{1,64}$/.test(str(f.key)))
    .map((f) => ({
      owner: { kind: "conversation" as const, id: conversationId },
      key: str(f.key),
      name: safeName(f.name),
      mimeType: str(f.mimeType) || null,
      size: typeof f.sizeBytes === "number" ? f.sizeBytes : null,
    }));
}

/** A payment's slip (get_file loads it as the payment receipt route does). */
export const receiptRef = (paymentId: string, number: string): FileRef => ({
  owner: { kind: "payment", id: paymentId },
  key: "receipt",
  name: safeName(`Payment slip${number ? ` ${number}` : ""}`),
  mimeType: null,
  size: null,
});

/* ---------- filling a file list's type and size ---------- */

/** Most files one list looks up without reading them (R2 head / Meta media info), and how many at once. */
export const DESCRIBE_MAX = 60;
const DESCRIBE_AT_ONCE = 6;
/** Most files one list opens just to learn a size no lookup gave. */
export const MEASURE_MAX = 10;

const EXT_TYPES: Record<string, string> = {
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", gif: "image/gif", heic: "image/heic",
  pdf: "application/pdf", mp4: "video/mp4", "3gp": "video/3gpp", ogg: "audio/ogg", opus: "audio/ogg", mp3: "audio/mpeg", m4a: "audio/mp4", aac: "audio/aac", amr: "audio/amr",
  doc: "application/msword", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", txt: "text/plain", csv: "text/csv",
};
/** A type from the file name's extension, or the generic binary type. */
export const typeFromName = (name: string): string => EXT_TYPES[(/\.([a-z0-9]{1,5})$/i.exec(name)?.[1] ?? "").toLowerCase()] ?? "application/octet-stream";

async function inBatches<T>(items: T[], n: number, fn: (x: T) => Promise<void>): Promise<void> {
  for (let i = 0; i < items.length; i += n) await Promise.all(items.slice(i, i + n).map(fn));
}

/**
 * Live test 13 (owner 2026-12-14): a file list never says null for a file's type
 * or size. Unknown ones are looked up without reading the file (describeFile);
 * a size still unknown is measured by opening the file (fetchFile, the same
 * permission-checked loader get_file uses); a type still unknown comes from the
 * file name. Bounded per list; what could not be filled is said in a note.
 */
export async function fillFileFacts(deps: GetDocumentDeps, refs: FileRef[]): Promise<{ refs: FileRef[]; notes: string[] }> {
  const out = refs.map((r) => ({ ...r }));
  const unknown = () => out.filter((r) => r.mimeType === null || r.size === null);
  if (deps.describeFile) {
    await inBatches(unknown().slice(0, DESCRIBE_MAX), DESCRIBE_AT_ONCE, async (r) => {
      const f = await deps.describeFile!(r).catch(() => null);
      if (!f) return;
      r.mimeType ??= f.mimeType;
      r.size ??= f.size;
    });
  }
  await inBatches(out.filter((r) => r.size === null).slice(0, MEASURE_MAX), 3, async (r) => {
    const got = await deps.fetchFile(r, FILE_MAX_BYTES).catch(() => null);
    if (!got || !got.ok) return;
    r.mimeType ??= (got.mimeType.split(";")[0] || "").trim().toLowerCase() || null;
    r.size = got.body ? got.body.byteLength : got.size;
  });
  for (const r of out) r.mimeType ??= typeFromName(r.name);
  const sizeless = out.filter((r) => r.size === null).length;
  return { refs: out, notes: sizeless ? [`The size of ${sizeless} file(s) could not be found without opening them; get_file returns each one with its size.`] : [] };
}

/* ---------- reading one record as the person ---------- */

type Opened = { type: DocKind; number: string; page: string; data: unknown; refs: FileRef[]; notes: string[] };
type Refusal = { refused: { message: string; status: number; note: string } };
const refusal = (message: string, status: number, note: string): Refusal => ({ refused: { message, status, note } });
const fromRead = (r: Extract<DocRead, { ok: false }>): Refusal => refusal(r.message, r.status, r.note);

const NO_PDF = "Houzs Connect makes no PDF of a chat, a customer or a payment slip; the files people sent are listed under files.";

/**
 * Reads one record AS THE PERSON with the files its page shows. `filesOnly`
 * (get_file) skips the record's own data but still goes through the same
 * permission-checked read: a conversation's file list is the inbox rail's
 * visibility check itself.
 */
export async function openRecord(deps: GetDocumentDeps, kind: DocKind, id: string, filesOnly = false): Promise<Opened | Refusal> {
  const o = deps.origin;
  if (kind === "conversation") {
    const [r, files] = await Promise.all([
      filesOnly ? Promise.resolve(null) : deps.read(`/conversations/${enc(id)}`, { limit: 30 }),
      deps.read(`/conversations/${enc(id)}/files`),
    ]);
    if (r && !r.ok) return fromRead(r);
    if (!files.ok) return fromRead(files);
    const v = obj(r?.value);
    const notes = obj(files.value).more ? [`Only the newest files are listed (connect_get /conversations/${id}/files has the same list).`] : [];
    return {
      type: "conversation",
      number: str(obj(v.customer).name) || id,
      page: `${o}/inbox/open/${enc(id)}`,
      data: r?.value ?? null,
      refs: conversationRefs(id, files.value),
      notes: [...notes, NO_PDF],
    };
  }
  if (kind === "payment") {
    const r = await deps.read(`/payments/${enc(id)}`);
    if (!r.ok) return fromRead(r);
    const v = obj(r.value);
    const number = str(v.referenceNo) || str(v.orderRef);
    return {
      type: "payment",
      number: number || id,
      page: `${o}/payments?p=${enc(id)}`,
      data: r.value,
      refs: v.slipImage === true ? [receiptRef(id, number)] : [],
      notes: v.slipImage === true ? [NO_PDF] : ["No slip image is kept for this payment.", NO_PDF],
    };
  }
  // A contact: its data (company scope, the Contacts page), and the files of its conversations this person can open in Service.
  const r = await deps.read(`/contacts/${enc(id)}`);
  if (!r.ok) return fromRead(r);
  const v = obj(r.value);
  const convoIds = arr(v.recentConversations).map((c) => str(c.id)).filter((x) => /^[A-Za-z0-9_-]{1,64}$/.test(x)).slice(0, CONTACT_CONVERSATIONS);
  const notes: string[] = [];
  let refs: FileRef[] = [];
  if (!deps.modules.includes("inbox")) {
    if (convoIds.length) notes.push("Files sent in this customer's chats are in Service, which is not turned on for your account.");
  } else {
    const reads = await Promise.all(convoIds.map((c) => deps.read(`/conversations/${enc(c)}/files`)));
    let hidden = 0;
    reads.forEach((f, i) => {
      if (f.ok) refs = refs.concat(conversationRefs(convoIds[i], f.value));
      else hidden++;
    });
    if (hidden) notes.push(`${hidden} of this customer's conversations are not ones you can see in Service; their files are not listed.`);
  }
  notes.push("Payment slips: get_document with the payment's reference or order number.", NO_PDF);
  return { type: "contact", number: str(v.name) || id, page: `${o}/contacts?id=${enc(id)}`, data: r.value, refs, notes };
}

/* ---------- the replies ---------- */

const sizeKB = (n: number | null) => (n === null ? null : Math.max(1, Math.round(n / 1024)));

/** The JSON text, cut to fit: fewer rows per list first, then a hard cut. */
function fitText(build: (rows: number) => unknown): string {
  for (const rows of [30, 10, 3]) {
    const t = JSON.stringify(build(rows));
    if (t.length <= MAX_TEXT_CHARS) return t;
  }
  return JSON.stringify(build(1)).slice(0, MAX_TEXT_CHARS);
}

/** get_document: one record by its exact name, number, phone or id, as the person. */
export async function runGetDocument(deps: GetDocumentDeps, rawNumber: unknown, withFiles: boolean): Promise<GetDocumentReply> {
  const number = str(rawNumber).slice(0, 100);
  const target = `document:${number}`.slice(0, 200);
  const fail = (text: string, status: number, note: string): GetDocumentReply => ({ text, isError: true, status, note, target, attached: [] });
  if (!number) return fail("Give a customer name, phone, order number, payment reference, or an id from search.", 400, "invalid");

  let kind: DocKind | null = null;
  let recordId = "";
  let nearMisses: string[] = [];
  const notFound = () =>
    fail(`No record named or numbered exactly "${number}" that you can see.${nearMisses.length ? ` Close matches (call get_document with the id): ${nearMisses.join("; ")}.` : ""}`, 404, "not found");
  const explicit = EXPLICIT_ID.exec(number);
  if (explicit) {
    kind = explicit[1] as DocKind;
    recordId = explicit[2];
  } else {
    const { hit, exact, choices } = pickDocument(await deps.candidates(number), number);
    nearMisses = exact.length ? [] : choices;
    if (hit) {
      kind = hit.kind;
      recordId = hit.id;
    } else if (exact.length > 1) {
      return fail(severalReply("get_document", number, exact), 409, "several");
    } else if (BARE_ID.test(number) && deps.modules.includes("inbox")) {
      // A conversation id as the inbox shows it in its address.
      kind = "conversation";
      recordId = number;
    } else {
      return notFound();
    }
  }
  const opened = await openRecord(deps, kind, recordId);
  if ("refused" in opened) {
    if (!explicit && opened.refused.status === 404) return notFound();
    return fail(opened.refused.message, opened.refused.status, opened.refused.note);
  }
  const filled = withFiles ? await fillFileFacts(deps, opened.refs) : { refs: opened.refs, notes: [] };
  const files = filled.refs.map((f) => ({ fileId: fileIdOf(f), name: f.name, mimeType: f.mimeType, sizeKB: sizeKB(f.size) }));
  const notes = [...opened.notes, ...filled.notes];
  if (withFiles && files.length) notes.unshift("Files are listed, not attached: call get_file {id: fileId} for the one the person wants; it returns the file itself (over 10 MB in parts, part=1..N).");
  const text = fitText((rows) => ({
    type: opened.type,
    number: opened.number,
    page: opened.page,
    data: digest(opened.data, rows),
    pdf: null,
    ...(withFiles ? { files } : { files: `${files.length} listed when attachments is true` }),
    notes,
  }));
  return { text, isError: false, status: 200, note: `files ${files.length}`, target: `${target} -> ${kind}:${recordId}`.slice(0, 200), attached: [] };
}

/** get_file: ONE file by the fileId get_document listed, as the file itself; the owning record is re-read as the person first. */
export async function runGetFile(deps: GetDocumentDeps, rawId: unknown, rawPart?: unknown): Promise<GetDocumentReply> {
  const fileId = str(rawId).slice(0, 300);
  const target = `file:${fileId}`.slice(0, 200);
  const fail = (text: string, status: number, note: string): GetDocumentReply => ({ text, isError: true, status, note, target, attached: [] });
  const parsed = parseFileId(fileId);
  if (!parsed) return fail("Use a fileId exactly as get_document listed it.", 400, "bad id");
  const part = partArg(rawPart);
  if (part === null) return fail(BAD_PART, 400, "bad part");
  const opened = parsed.kind === "member" || parsed.kind === "template" ? await openFileOwner(deps, parsed.kind, parsed.id) : await openRecord(deps, parsed.kind, parsed.id, true);
  if ("refused" in opened) return fail(opened.refused.message, opened.refused.status, opened.refused.note);
  const ref = opened.refs.find((f) => f.key === parsed.key);
  if (!ref) return fail("That file is not on this record (or no longer is). Call get_document again for the current list.", 404, "not listed");
  const got = await deps.fetchFile(ref, FILE_MAX_BYTES);
  if (!got.ok) {
    const why = got.status === 404 ? "The file is no longer available (WhatsApp keeps files for about 30 days and no copy was kept)." : `The file could not be read just now (${got.error}).`;
    return fail(`${why} Open the chat in Houzs Connect: ${opened.page}`, got.status, `file ${got.status}`);
  }
  const mime = (got.mimeType.split(";")[0] || "").trim().toLowerCase() || ref.mimeType || "application/octet-stream";
  const name = safeName(mediaFileName(ref.name, "file", mime));
  if (!got.body) {
    return fail(tooBig(name, got.size ?? FILE_MAX_BYTES + 1).message, 413, `too big ${got.size ?? "?"}B`);
  }
  const fp = await filePart({
    bytes: got.body,
    fileName: name,
    mimeType: mime,
    uriKind: parsed.kind,
    uriId: parsed.id,
    part,
    callFor: (n) => `get_file ${JSON.stringify({ id: fileId, part: n })}`,
  });
  if (!fp.ok) return fail(fp.message, fp.status, fp.status === 413 ? "too big" : "bad part");
  const out = { fileId, ...fp.meta, sizeKB: sizeKB(fp.meta.size) };
  return { text: JSON.stringify(out), isError: false, status: 200, note: fp.note, target, attached: [fp.item] };
}
