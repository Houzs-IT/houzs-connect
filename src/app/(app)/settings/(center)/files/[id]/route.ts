import { getDb } from "@/db/client";
import { getCurrentMember } from "@/lib/current-member";
import { authorizeConversationRead } from "@/lib/inbox-writes";
import { mediaHeaders } from "@/lib/media-serve";
import { downloadMedia, mediaIdOf } from "@/lib/whatsapp/download";
import { mediaFileName } from "@/lib/whatsapp/media-limits";

/**
 * A photo, file or voice note from a chat, streamed from Meta for members of
 * the message's own company who can see its conversation in Service (security
 * audit 2026-12-15, CN-07). `?download=1` saves instead of showing it; only
 * safe types are ever shown inline (lib/media-serve.ts, CN-14).
 */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const me = await getCurrentMember();
  if (!me) return new Response("Unauthorized", { status: 401 });
  const { id } = await params;
  const row = await getDb().query.message.findFirst({
    where: (m, { eq }) => eq(m.id, id),
    with: { conversation: { with: { contact: true } } },
  });
  if (!row || row.conversation.contact.companyId !== me.companyId) return new Response("Not found", { status: 404 });
  if (!(await authorizeConversationRead(getDb(), me, row.conversationId))) return new Response("Not found", { status: 404 });
  const mediaId = mediaIdOf(row.mediaUrl);
  if (!mediaId) return new Response("No file", { status: 404 });
  const file = await downloadMedia(mediaId);
  if (!file.ok) return new Response(file.error, { status: file.status });
  const download = new URL(req.url).searchParams.get("download") === "1";
  const caption = (row.body ?? "").trim().split("\n")[0].replace(/[^\w.\- ]+/g, "").slice(0, 80);
  return new Response(file.bytes, {
    headers: mediaHeaders({ mime: file.mimeType, fileName: mediaFileName(caption, `file-${id}`, file.mimeType), download }),
  });
}
