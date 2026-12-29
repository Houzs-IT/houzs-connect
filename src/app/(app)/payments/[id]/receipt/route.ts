import { getCloudflareContext } from "@opennextjs/cloudflare";
import { eq } from "drizzle-orm";
import { getDb } from "@/db/client";
import { payment } from "@/db/schema";
import { getStaffMember as getCurrentMember } from "@/lib/current-member"; // not the store review account
import { fileRefusal, mayOpenChatPage } from "@/lib/file-access";
import { mayReadChat } from "@/lib/chat-read";
import { loadReceipt } from "@/lib/chat-files";
import { mediaFileName, mediaHeaders } from "@/lib/whatsapp/media-limits";
import { NOT_FOUND, SIGNED_OUT } from "@/lib/plain-answers";
import { reviewer } from "@/lib/review-writes";
import { reviewReceipt } from "@/lib/review-files";

/**
 * The receipt image a customer sent, streamed from our own copy or Meta. Only for the
 * payment's own company, and only someone who may open a screen it is on
 * (lib/file-access.ts). The WhatsApp token stays on the server.
 */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const demo = await reviewer();
  const me = demo ?? (await getCurrentMember());
  if (!me) return new Response(SIGNED_OUT, { status: 401 });
  const { id } = await params;
  const row = await getDb().query.payment.findFirst({ where: eq(payment.id, id), with: { contact: true } });
  if (!row || row.contact.companyId !== me.companyId) return new Response(NOT_FOUND, { status: 404 });
  if (demo) {
    const f = reviewReceipt(); // drawn for it: a demo payment has no picture of its own
    return new Response(f.bytes, { headers: mediaHeaders(f.mimeType, f.name) });
  }
  const refused = await fileRefusal(async (mods) => mods.includes("payments") || mods.includes("settings") || (mayOpenChatPage(me, mods, row.contact.companyId) && !!row.conversationId && (await mayReadChat(getDb(), me, row.conversationId))));
  if (refused) return refused;
  // lib/chat-files.ts — the AI Connector's get_file serves through the same loader.
  const file = await loadReceipt(getDb(), row, getCloudflareContext().env.FILES);
  if (!file.ok) return new Response(file.error, { status: file.status });
  return new Response(file.body, { headers: mediaHeaders(file.mimeType, mediaFileName(null, `receipt-${id}`, file.mimeType)) });
}
