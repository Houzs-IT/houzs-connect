// The files the AI connector is holding for a proposal (connect.mcp_ai_file,
// migration 0042). attach_file stores one and returns its id; an action then
// names that id. The bytes stay out of the proposal, the approval row, the
// audit trail and the call log: those carry the id, and the card reads the
// name, type and size from here.
//
// A file belongs to the person who gave it and their company. It is dropped
// after KEEP_HOURS. A proposal may name it for GIVE_HOURS; an approval then waits
// at most 24 hours more, so the bytes are always still there when it is approved.

import { sql } from "drizzle-orm";
import type { DB } from "@/db/client";
import { ensureMcpTables } from "@/db/ensure-mcp";
import { AI_FILE_ID, type AiFileMeta, type FileCheck } from "./ai-file-rules";

export const GIVE_HOURS = 24;
export const KEEP_HOURS = 50;
/** What one person may have on hold at once: a bound on storage, not on actions (files go as they expire). */
export const HELD_MAX_BYTES = 200 * 1024 * 1024;
type Row = Record<string, unknown>;
const rows = async (db: DB, q: ReturnType<typeof sql>): Promise<Row[]> => (await db.execute(q)) as unknown as Row[];
const meta = (r: Row): AiFileMeta => ({ id: String(r.id), name: String(r.name), mime: String(r.mime), size: Number(r.size) });

/** Deletes files past KEEP_HOURS: on every cron tick, and before a new one is held. */
export async function dropOldAiFiles(db: DB): Promise<void> {
  await db.execute(sql`delete from connect.mcp_ai_file where created_at < now() - make_interval(hours => ${KEEP_HOURS})`);
}

/** Holds the file; null when this person already has HELD_MAX_BYTES on hold. */
export async function storeAiFile(db: DB, who: { id: string; companyId: string }, f: Extract<FileCheck, { ok: true }>): Promise<AiFileMeta | null> {
  await ensureMcpTables(db);
  await dropOldAiFiles(db);
  const id = `aif_${crypto.randomUUID().replace(/-/g, "")}`;
  // The total is read inside the insert. Files handed over at the same instant can
  // each pass it, so it is a bound to keep storage sane, not an exact figure.
  const put = await rows(db, sql`
    insert into connect.mcp_ai_file (id, company_id, member_id, name, mime, size, data)
    select ${id}, ${who.companyId}, ${who.id}, ${f.name}, ${f.mime}, ${f.size}::int, ${f.base64}
    where (select coalesce(sum(size), 0) from connect.mcp_ai_file where member_id = ${who.id}) + ${f.size}::int <= ${HELD_MAX_BYTES}::bigint
    returning id
  `);
  if (!put.length) return null;
  return { id, name: f.name, mime: f.mime, size: f.size };
}

/** Name, type and size, for a file this person gave; null for anyone else's. */
export async function aiFileMeta(db: DB, who: { id: string; companyId: string }, id: unknown): Promise<AiFileMeta | null> {
  if (typeof id !== "string" || !AI_FILE_ID.test(id)) return null;
  await ensureMcpTables(db);
  const r = (await rows(db, sql`
    select id, name, mime, size from connect.mcp_ai_file
    where id = ${id} and member_id = ${who.id} and company_id = ${who.companyId} and created_at > now() - make_interval(hours => ${GIVE_HOURS})
  `))[0];
  return r ? meta(r) : null;
}

/**
 * The bytes, for the approved run and for the approver's preview. By company,
 * not by giver: the chat's agent or a supervisor approves what a colleague
 * attached. Both callers have already checked the approval itself.
 */
export async function aiFileContent(db: DB, companyId: string, id: unknown): Promise<(AiFileMeta & { bytes: Uint8Array<ArrayBuffer> }) | null> {
  if (typeof id !== "string" || !AI_FILE_ID.test(id)) return null;
  await ensureMcpTables(db);
  const r = (await rows(db, sql`
    select id, name, mime, size, data from connect.mcp_ai_file
    where id = ${id} and company_id = ${companyId} and created_at > now() - make_interval(hours => ${KEEP_HOURS})
  `))[0];
  if (!r) return null;
  const raw = atob(String(r.data));
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return { ...meta(r), bytes };
}
