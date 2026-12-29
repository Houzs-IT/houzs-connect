import { getDb } from "@/db/client";
import { getStaffMember as getCurrentMember } from "@/lib/current-member"; // not the store review account
import { fileRefusal, mayOpenChatPage } from "@/lib/file-access";
import { mayReadChat } from "@/lib/chat-read";
import { downloadMedia, mediaIdOf } from "@/lib/whatsapp/download";
import { mediaFileName, mediaHeaders } from "@/lib/whatsapp/media-limits";
import { NOT_FOUND, NO_FILE, SIGNED_OUT } from "@/lib/plain-answers";
import { reviewer } from "@/lib/review-writes";
import { reviewFile } from "@/lib/review-files";

/**
 * A photo, file or voice note from a chat, streamed from Meta for members of
 * the message's own company. `?download=1` saves instead of showing it.
 */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  if (await reviewer()) {
    const f = reviewFile((await params).id);
    if (!f) return new Response(NOT_FOUND, { status: 404 });
    return new Response(f.bytes, { headers: mediaHeaders(f.mimeType, f.name, new URL(req.url).searchParams.get("download") === "1") });
  }
  const me = await getCurrentMember();
  if (!me) return new Response(SIGNED_OUT, { status: 401 });
  const { id } = await params;
  const row = await getDb().query.message.findFirst({
    where: (m, { eq }) => eq(m.id, id),
    with: { conversation: { with: { contact: true } } },
  });
  if (!row || row.conversation.contact.companyId !== me.companyId) return new Response(NOT_FOUND, { status: 404 });
  const refused = await fileRefusal(async (mods) => mods.includes("settings") || (mayOpenChatPage(me, mods, row.conversation.contact.companyId) && (await mayReadChat(getDb(), me, row.conversationId))));
  if (refused) return refused;
  const mediaId = mediaIdOf(row.mediaUrl);
  if (!mediaId) return new Response(NO_FILE, { status: 404 });
  const file = await downloadMedia(mediaId);
  if (!file.ok) return new Response(file.error, { status: file.status });
  const download = new URL(req.url).searchParams.get("download") === "1";
  const caption = (row.body ?? "").trim().split("\n")[0].replace(/[^\w.\- ]+/g, "").slice(0, 80);
  return new Response(file.bytes, { headers: mediaHeaders(file.mimeType, mediaFileName(caption, `file-${id}`, file.mimeType), download) });
}
