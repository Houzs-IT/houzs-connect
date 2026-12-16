import { and, eq } from "drizzle-orm";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { getDb } from "@/db/client";
import { message } from "@/db/schema";
import { getCurrentMember } from "@/lib/current-member";
import { loadMessageMedia, mediaPayloadOf, payloadFileName } from "@/lib/chat-files";
import { authorizeConversationRead } from "@/lib/inbox-writes";
import { mediaHeaders } from "@/lib/media-serve";
import { mediaFileName } from "@/lib/whatsapp/media-limits";

/**
 * A picture or file in a chat — sent by the customer or by us — so the thread
 * can show it. Only someone who can see the conversation in Service (the rail's
 * visibility, security audit 2026-12-15 CN-07); the WhatsApp token stays on the
 * server. Served per lib/media-serve.ts (CN-14).
 *
 * We keep our own copy of inbound media in R2 at receipt (store-inbound-media.ts),
 * so this serves it from us — it outlives Meta's ~30-day retention. Only when
 * there is no R2 copy (an older message, or a store that failed) do we fall back
 * to fetching from Meta, which answers 404 once the window passes, and then the
 * thread says the file is no longer available.
 */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string; messageId: string }> }) {
  const me = await getCurrentMember();
  if (!me) return new Response("Unauthorized", { status: 401 });
  const { id, messageId } = await params;

  const row = await getDb().query.message.findFirst({
    where: and(eq(message.id, messageId), eq(message.conversationId, id)),
    with: { conversation: { with: { channel: true } } },
  });
  if (!row || row.conversation.channel.companyId !== me.companyId) return new Response("Not found", { status: 404 });
  if (!(await authorizeConversationRead(getDb(), me, id))) return new Response("Not found", { status: 404 });

  const fileName = payloadFileName(mediaPayloadOf(row.interactivePayload));
  // Our own copy first, else Meta (lib/chat-files.ts — the AI Connector's get_file serves through the same loader).
  const file = await loadMessageMedia(row, getCloudflareContext().env.FILES);
  if (!file.ok) return new Response(file.error, { status: file.status });
  // Private: chat media is customer data. An hour saves a round trip while
  // someone scrolls the thread.
  return new Response(file.body, {
    headers: mediaHeaders({ mime: file.mimeType, fileName: mediaFileName(fileName, `whatsapp-${messageId}`, file.mimeType) }),
  });
}
