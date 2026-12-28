// audit_trail (owner 2026-12-13): a record's change history by its number or
// name — who, when, what, and the changed fields before and after. Read-only.
// The record is found exactly as get_document finds it and opened AS THE PERSON
// first (the same read its own page needs: module gate, the inbox rail's
// visibility, company scope); a refusal there is the answer, and no history is
// read. Secrets were masked when the trail was written (connect.audit_mask);
// they are masked again here by field name, in case an older row slipped by.
// Pure: the reads come in through AuditTrailDeps. Tests: scripts/smoke-audit-trail.mjs.

import { openRecord, pickDocument, severalReply, type DocKind, type GetDocumentDeps } from "./get-document";
import type { TrailRow, TrailScope } from "@/lib/audit-trail";

type Obj = Record<string, unknown>;
const str = (v: unknown): string => (v === null || v === undefined ? "" : String(v).trim());

const EXPLICIT_ID = /^(conversation|contact|payment):([A-Za-z0-9_-]{1,64})$/;
const BARE_ID = /^[A-Za-z0-9_-]{8,64}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

export const AUDIT_TRAIL_TOOL = {
  name: "audit_trail",
  anyModule: ["inbox", "contacts", "payments"],
  title: "Change history of a record",
  description:
    'Who changed one record, when, and what: each entry has the time, the person (and the real person behind a shared login or API key), the action (create, update, status, approve, reject, delete, reply, sign-in) and the changed fields with their before and after values. The record is given like get_document: EXACT customer name, phone, order number, payment reference, or an id ("conversation:…", "contact:…", "payment:…"). Only records this person can open. from / to are YYYY-MM-DD (Malaysia time, to inclusive). Read-only.',
  inputSchema: {
    type: "object",
    properties: {
      number: { type: "string", description: "Customer name, phone, order number, payment reference, or an id from search" },
      from: { type: "string", description: "First day, YYYY-MM-DD" },
      to: { type: "string", description: "Last day, YYYY-MM-DD" },
      limit: { type: "number", description: "Most entries, newest first (default 50, at most 200)" },
    },
    required: ["number"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
};

export interface AuditTrailDeps extends GetDocumentDeps {
  /** connect.audit_trail rows for the record (lib/audit-trail.ts readTrail). Called only after the record was opened as the person. */
  trail(scope: TrailScope, from: Date | null, to: Date | null, limit: number): Promise<TrailRow[]>;
}

export type AuditTrailReply = { text: string; isError: boolean; status: number; note: string; target: string };

/** The same field names connect.audit_secret_key masks. */
export function isSecretField(k: string): boolean {
  const n = k.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
  return (
    /(^|[_. -])(password|passwd|pwd|secret|secrets|token|tokens|pin|otp|cvv|cvc|hash|salt|iban|apikey|credential|credentials|signature)([_. -]|$)/.test(n) ||
    /(api_key|access_key|private_key|card_(no|num|number)|account_(no|num|number)|bank_account|acct_no|code_challenge|code_verifier)/.test(n)
  );
}

export function maskDeep(v: unknown, depth = 0): unknown {
  if (depth > 8 || v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map((x) => maskDeep(x, depth + 1));
  const out: Obj = {};
  for (const [k, x] of Object.entries(v as Obj)) out[k] = isSecretField(k) && x !== null && x !== undefined ? "***" : maskDeep(x, depth + 1);
  return out;
}

/** YYYY-MM-DD as the start of that Malaysia day (UTC+8); `end` gives the start of the next day. */
export function dayBound(raw: unknown, end: boolean): Date | null | "bad" {
  const s = str(raw);
  if (!s) return null;
  if (!DAY.test(s)) return "bad";
  const d = new Date(`${s}T00:00:00+08:00`);
  if (Number.isNaN(d.getTime())) return "bad";
  return end ? new Date(d.getTime() + 86_400_000) : d;
}

const VIA: Record<string, string> = { web: "Connect", ai_connector: "AI Connector", api: "API", erp_webhook: "ERP", tms_webhook: "TMS", system: "system" };

function entry(r: TrailRow) {
  const who = r.actorName || r.actorEmail || (r.actorKind === "system" ? "System (automation, webhook or schedule)" : r.actorKind);
  const real = r.onBehalfOf && (r.onBehalfOf.name || r.onBehalfOf.email) ? maskDeep(r.onBehalfOf) : null;
  const before = (maskDeep(r.before) as Obj | null) ?? {};
  const after = (maskDeep(r.after) as Obj | null) ?? {};
  const fields = r.action === "update" || r.action === "status" || r.action === "approve" || r.action === "reject" || r.action === "revoke"
    ? (r.changed ?? Object.keys(after)).map((f) => ({ field: f, before: before[f] ?? null, after: after[f] ?? null }))
    : null;
  return {
    at: r.at.toISOString(),
    who,
    ...(r.actorEmail && r.actorEmail !== who ? { email: r.actorEmail } : {}),
    ...(real ? { realPerson: real } : {}),
    via: VIA[r.via ?? "system"] ?? r.via,
    action: r.action,
    what: r.table,
    recordId: r.recordId,
    ...(fields ? { changed: fields } : {}),
    ...(r.action === "create" || r.action === "reply" ? { after } : {}),
    ...(r.action === "delete" ? { before } : {}),
    ...(r.detail ? { detail: maskDeep(r.detail) } : {}),
  };
}

/** audit_trail {number, from?, to?, limit?} as the person. */
export async function runAuditTrail(deps: AuditTrailDeps, args: Obj): Promise<AuditTrailReply> {
  const number = str(args.number).slice(0, 100);
  const target = `audit:${number}`.slice(0, 200);
  const fail = (text: string, status: number, note: string): AuditTrailReply => ({ text, isError: true, status, note, target });
  if (!number) return fail("Give a customer name, phone, order number, payment reference, or an id from search.", 400, "invalid");
  const from = dayBound(args.from, false);
  const to = dayBound(args.to, true);
  if (from === "bad" || to === "bad") return fail("from and to are days written YYYY-MM-DD.", 400, "invalid");
  const limit = Math.max(1, Math.min(200, Math.floor(Number(args.limit) || 50)));

  let kind: DocKind | null = null;
  let recordId = "";
  const explicit = EXPLICIT_ID.exec(number);
  const notFound = () => fail(`No record named or numbered exactly "${number}" that you can see.`, 404, "not found");
  if (explicit) {
    kind = explicit[1] as DocKind;
    recordId = explicit[2];
  } else {
    const { hit, exact } = pickDocument(await deps.candidates(number), number);
    if (hit) {
      kind = hit.kind;
      recordId = hit.id;
    } else if (exact.length > 1) {
      return fail(severalReply("audit_trail", number, exact), 409, "several");
    } else if (BARE_ID.test(number) && deps.modules.includes("inbox")) {
      kind = "conversation";
      recordId = number;
    } else {
      return notFound();
    }
  }

  // The record's own page permission, as the person, before any history is read.
  const opened = await openRecord(deps, kind, recordId, kind === "conversation");
  if ("refused" in opened) {
    if (!explicit && opened.refused.status === 404) return notFound();
    return fail(opened.refused.message, opened.refused.status, opened.refused.note);
  }
  const data = (opened.data ?? {}) as Obj;
  const scope: TrailScope =
    kind === "payment"
      ? { kind, id: recordId, orderRef: str(data.orderRef) || null }
      : { kind, id: recordId, withPayments: deps.modules.includes("payments") };
  const rows = await deps.trail(scope, from, to, limit);
  const body = {
    type: opened.type,
    number: kind === "conversation" ? recordId : opened.number,
    page: opened.page,
    from: from ? from.toISOString() : null,
    to: to ? to.toISOString() : null,
    entries: rows.map(entry),
    notes: [
      "Newest first. Times are UTC: add 8 hours for Malaysia time before telling the person. Passwords, PINs, tokens, keys and card or bank numbers are never kept: they show as ***.",
      ...(rows.length === limit ? [`Only the newest ${limit}; narrow with from / to or raise limit (at most 200).`] : []),
      ...(kind === "contact" ? ["Changes to this customer's chats (assignment, status, tags, notes, replies) are under audit_trail with the conversation."] : []),
      ...(rows.length === 0 ? ["Nothing recorded for this record in that period. The trail starts on the day it was switched on (2026-12-13)."] : []),
    ],
  };
  let text = JSON.stringify(body);
  while (text.length > 100_000 && body.entries.length > 1) {
    body.entries = body.entries.slice(0, Math.ceil(body.entries.length / 2));
    text = JSON.stringify(body);
  }
  return { text, isError: false, status: 200, note: `entries ${body.entries.length}`, target: `${target} -> ${kind}:${recordId}`.slice(0, 200) };
}
