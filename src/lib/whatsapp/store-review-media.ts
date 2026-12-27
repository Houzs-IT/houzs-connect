// A file or voice note sent in the store review demo company (lib/store-review.ts).
//
// Such a send never reaches Meta, so there is no media id to keep: the bytes go
// into our own R2 bucket under the key lib/chat-files.ts already prefers, and
// the thread serves them back like any other attachment.

import { createId } from "@paralleldrive/cuid2";
import { eq } from "drizzle-orm";
import type { DB } from "@/db/client";
import { conversation, message } from "@/db/schema";

export type DemoBucket = { put: (key: string, value: ArrayBuffer, options?: { httpMetadata?: { contentType?: string } }) => Promise<unknown> };

export async function storeDemoMedia(
  db: DB,
  bucket: DemoBucket | null | undefined,
  send: {
    companyId: string;
    conversationId: string;
    memberId: string;
    file: Blob;
    type: "IMAGE" | "DOCUMENT" | "AUDIO";
    body: string;
    mimeType: string;
    fileName: string;
    durationMs?: number;
  }
): Promise<{ ok: boolean; error?: string }> {
  if (!bucket) return { ok: false, error: "File storage is not set up on this server." };
  const mediaId = `store-review-${createId()}`;
  const key = `whatsapp/${send.companyId}/${send.conversationId}/${mediaId}`;
  await bucket.put(key, await send.file.arrayBuffer(), { httpMetadata: { contentType: send.mimeType } });
  await db.insert(message).values({
    conversationId: send.conversationId,
    direction: "OUT",
    type: send.type,
    body: send.body,
    mediaUrl: `whatsapp-media:${mediaId}`,
    isBot: false,
    sentByMemberId: send.memberId,
    status: "SENT",
    interactivePayload: {
      kind: "media",
      mediaId,
      mimeType: send.mimeType,
      fileName: send.fileName,
      r2Key: key,
      size: send.file.size,
      ...(send.durationMs ? { durationMs: send.durationMs } : {}),
    },
  });
  await db.update(conversation).set({ lastMessageAt: new Date(), unreadCount: 0 }).where(eq(conversation.id, send.conversationId));
  return { ok: true };
}
