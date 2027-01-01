import { NextRequest, NextResponse } from "next/server";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { getDb } from "@/db/client";
import { callingErp } from "@/lib/calling-erp";
import { endSessionsOpenedBy } from "@/lib/member-login";
import { recordAuditEvent } from "@/lib/audit-trail";

/**
 * POST /api/erp/password-changed { email }: Hookka or Conts says one of its
 * accounts changed its password, was switched off or was taken away. The sessions
 * that password opens end here too. The caller shows the key Connect signs people
 * in there with; each ERP can only end its own accounts' sessions.
 */
export async function POST(req: NextRequest) {
  const { env } = getCloudflareContext();
  const system = await callingErp(req.headers, env);
  if (!system) return NextResponse.json({ error: "Not allowed." }, { status: 401 });
  const body = (await req.json().catch(() => null)) as { email?: unknown } | null;
  const email = typeof body?.email === "string" ? body.email.trim().toLowerCase().slice(0, 200) : "";
  if (!email.includes("@")) return NextResponse.json({ error: "email is required." }, { status: 400 });
  const db = getDb();
  const ended = await endSessionsOpenedBy(db, system, email, null);
  if (ended) await recordAuditEvent(db, { table: "auth", recordId: email, action: "sessions_ended", actor: { kind: "system", email, via: "erp" }, detail: { reason: "password changed in the ERP", system } });
  return NextResponse.json({ ok: true });
}
