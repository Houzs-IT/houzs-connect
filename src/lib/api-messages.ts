import { and, asc, desc, eq } from "drizzle-orm";
import { getDb } from "@/db/client";
import { channel, contact } from "@/db/schema";
import { getOrCreateConversation, sendOutbound } from "@/lib/whatsapp/transport";

export type ApiMessage = { phone?: string; template?: string; language?: string; params?: unknown; body?: string };

/** What POST /api/v1/messages does once it knows the company; also for a call kept during maintenance (lib/system-upgrade/kept-calls.ts). */
export async function sendApiMessage(companyId: string, input: ApiMessage): Promise<Response> {
  const phone = String(input.phone ?? "").replace(/\D/g, "");
  const template = String(input.template ?? "").trim();
  if (!phone || !template) return Response.json({ error: "phone and template are required." }, { status: 400 });
  const params = Array.isArray(input.params) ? input.params.map((p) => String(p)) : [];

  const db = getDb();
  const who = await db.query.contact.findFirst({ where: and(eq(contact.companyId, companyId), eq(contact.phone, phone)) });
  if (!who) return Response.json({ error: "No contact with that phone in this company." }, { status: 404 });
  const ch = await db.query.channel.findFirst({
    where: eq(channel.companyId, companyId),
    orderBy: [desc(channel.isDefault), asc(channel.displayName)],
  });
  if (!ch) return Response.json({ error: "This company has no WhatsApp number." }, { status: 409 });

  const convo = await getOrCreateConversation(ch.id, who.id);
  const shown = String(input.body ?? "").trim() || `[template ${template}] ${params.join(" · ")}`.trim();
  const msg = await sendOutbound(convo.id, shown, {
    isBot: true,
    type: "TEMPLATE",
    template: { name: template, lang: String(input.language ?? "en"), params },
  });
  if (!msg) return Response.json({ error: "This contact is blocked." }, { status: 409 });
  const row = await db.query.message.findFirst({ where: (m, { eq: e }) => e(m.id, msg.id) });
  const stopped = msg.interactivePayload as { optedOut?: boolean; unchecked?: boolean; reason?: string } | null;
  if (stopped?.unchecked) return Response.json({ error: stopped.reason }, { status: 503, headers: { "Retry-After": "60" } });
  // Not a failure to retry: the customer has switched these messages off.
  if (stopped?.optedOut) return Response.json({ error: stopped.reason }, { status: 409 });
  return Response.json(
    { id: msg.id, conversationId: convo.id, status: row?.status ?? msg.status, waMessageId: row?.waMessageId ?? null },
    { status: row?.status === "FAILED" ? 502 : 201 }
  );
}
