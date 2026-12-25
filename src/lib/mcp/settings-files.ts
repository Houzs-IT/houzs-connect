// The bytes of the two file kinds the settings reads list (owner 2026-12-16):
// a colleague's profile photo and a template's header file. Called by
// server.ts get_file ONLY for a ref on the owner's freshly re-read list
// (get-document.ts openFileOwner). That re-read is what scopes both kinds to the
// person's company. The photo load also checks the company again, as
// app/api/member-photo/[id] does; the header load does not (the
// page's own app/api/template-media/[id] does), so a header is served only
// because the person's own /settings/templates/:id read listed it.

import { and, eq } from "drizzle-orm";
import type { DB } from "@/db/client";
import { member, memberPhoto } from "@/db/schema";
import { ensureMemberPhotoTable } from "@/db/ensure-member-photo";
import { base64ToBytes, photoKey } from "@/lib/member-photo";
import { storedHeaderFile } from "@/lib/whatsapp/templateMedia";
import type { FetchedFile, FileRef } from "./get-document";
import { NO_FILE } from "@/lib/plain-answers";

const NONE: FetchedFile = { ok: false, status: 404, error: NO_FILE };

function capped(bytes: Uint8Array, mimeType: string, max: number): FetchedFile {
  return { ok: true, mimeType, size: bytes.byteLength, body: bytes.byteLength > max ? null : bytes };
}

/** A member photo or template header, or null when the ref is neither. */
export async function loadSettingsFile(db: DB, companyId: string, ref: FileRef, max: number): Promise<FetchedFile | null> {
  if (ref.owner.kind === "member" && ref.key === "photo") {
    const who = await db.query.member.findFirst({ columns: { email: true }, where: and(eq(member.id, ref.owner.id), eq(member.companyId, companyId)) });
    if (!who) return NONE;
    await ensureMemberPhotoTable(db);
    const [row] = await db.select({ data: memberPhoto.data }).from(memberPhoto).where(eq(memberPhoto.email, photoKey(who.email))).limit(1);
    return row ? capped(base64ToBytes(row.data), "image/jpeg", max) : NONE;
  }
  if (ref.owner.kind === "template" && ref.key.startsWith("header/")) {
    const file = await storedHeaderFile(db, ref.key.slice("header/".length));
    return file ? capped(file.bytes, file.mimeType, max) : NONE;
  }
  return null;
}
