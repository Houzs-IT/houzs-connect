import { eq } from "drizzle-orm";
import { getDb } from "@/db/client";
import { payment } from "@/db/schema";
import { getCurrentMember } from "@/lib/current-member";
import { loadReceipt } from "@/lib/chat-files";
import { myModules } from "@/lib/full-access";
import { authorizeConversationRead } from "@/lib/inbox-writes";
import { mediaHeaders } from "@/lib/media-serve";
import { can } from "@/lib/permissions";
import { mediaFileName } from "@/lib/whatsapp/media-limits";

/**
 * The receipt image a customer sent, streamed from Meta. Signed-in members of
 * the payment's own company only, and of those only someone with the Payments
 * module and "payments", or who can see the chat it came from in Service
 * (security audit 2026-12-15, CN-07). The WhatsApp token stays on the server.
 */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const me = await getCurrentMember();
  if (!me) return new Response("Unauthorized", { status: 401 });
  const { id } = await params;
  const row = await getDb().query.payment.findFirst({ where: eq(payment.id, id), with: { contact: true } });
  if (!row || row.contact.companyId !== me.companyId) return new Response("Not found", { status: 404 });
  const payments = (await myModules()).includes("payments") && (await can(me, "payments"));
  if (!payments && !(row.conversationId && (await authorizeConversationRead(getDb(), me, row.conversationId)))) {
    return new Response("Not found", { status: 404 });
  }
  // lib/chat-files.ts — the AI Connector's get_file serves through the same loader.
  const file = await loadReceipt(row.receiptMediaUrl);
  if (!file.ok) return new Response(file.error, { status: file.status });
  // Private: a receipt is customer data. An hour saves a Meta round trip
  // while someone flips between receipts.
  return new Response(file.body, {
    headers: mediaHeaders({ mime: file.mimeType, fileName: mediaFileName(null, `receipt-${id}`, file.mimeType) }),
  });
}
