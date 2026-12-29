import { and, eq } from "drizzle-orm";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { getDb } from "@/db/client";
import { message } from "@/db/schema";
import { getCurrentMember } from "@/lib/current-member";
import { chatIsOfCompany, fileRefusal, mayOpenChatPage } from "@/lib/file-access";
import { mayReadChat } from "@/lib/chat-read";
import { loadMessageMedia, mediaPayloadOf, payloadFileName } from "@/lib/chat-files";
import { mediaFileName, mediaHeaders } from "@/lib/whatsapp/media-limits";
import { NOT_FOUND, SIGNED_OUT } from "@/lib/plain-answers";

/**
 * A picture or file in a chat — sent by the customer or by us — so the thread
 * can show it. Only someone who may open the chat page (lib/file-access.ts); the
 * WhatsApp token stays on the server.
 *
 * We keep our own copy of inbound media in R2 at receipt (store-inbound-media.ts),
 * so this serves it from us — it outlives Meta's ~30-day retention. Only when
 * there is no R2 copy (an older message, or a store that failed) do we fall back
 * to fetching from Meta, which answers 404 once the window passes, and then the
 * thread says the file is no longer available.
 */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string; messageId: string }> }) {
  const me = await getCurrentMember();
  if (!me) return new Response(SIGNED_OUT, { status: 401 });
  const { id, messageId } = await params;

  const row = await getDb().query.message.findFirst({
    where: and(eq(message.id, messageId), eq(message.conversationId, id)),
    with: { conversation: { with: { contact: true } } },
  });
  if (!row || !chatIsOfCompany(me, row.conversation.contact.companyId)) return new Response(NOT_FOUND, { status: 404 });
  const refused = await fileRefusal(async (mods) => mayOpenChatPage(me, mods, row.conversation.contact.companyId) && (await mayReadChat(getDb(), me, id)));
  if (refused) return refused;

  const fileName = payloadFileName(mediaPayloadOf(row.interactivePayload));
  // Our own copy first, else Meta (lib/chat-files.ts — the AI Connector's get_file serves through the same loader).
  const file = await loadMessageMedia(row, getCloudflareContext().env.FILES);
  if (!file.ok) return new Response(file.error, { status: file.status });
  return new Response(file.body, { headers: mediaHeaders(file.mimeType, mediaFileName(fileName, `whatsapp-${messageId}`, file.mimeType)) });
}
