import { asc, eq, inArray } from "drizzle-orm";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { getDb } from "@/db/client";
import { channel, company, member, message } from "@/db/schema";
import { getCurrentMember } from "@/lib/current-member";
import { myModules } from "@/lib/full-access";
import { authorizeInboxWrite } from "@/lib/inbox-writes";
import { loadMessageMedia, mediaPayloadOf, payloadFileName } from "@/lib/chat-files";
import { contentDisposition, mediaFileName } from "@/lib/whatsapp/media-limits";
import { displayName, formatPhone } from "@/lib/format";
import { logActivity } from "@/lib/activity";
import { buildZip, type ZipEntry } from "@/lib/zip";
import {
  chatHtml,
  chatText,
  exportBaseName,
  mediaPath,
  messageText,
  type ExportHeader,
  type ExportMedia,
  type ExportMessage,
} from "@/lib/chat-export";

/** The whole zip is built in the Worker's memory (128 MB): keep the files well under it. */
const MAX_MEDIA_BYTES = 25 * 1024 * 1024;
/** Each file is a subrequest (R2, or Meta for an old one). */
const MAX_MEDIA_FILES = 150;
const MEDIA_KINDS = new Set(["IMAGE", "DOCUMENT", "AUDIO", "VIDEO"]);

/**
 * "Export chat" from the conversation menu (HC-0303): a .zip like WhatsApp's
 * own export — a .txt with each message's date, time, sender and words, the
 * same as chat bubbles in a .html, and with ?media=1 the photos and files.
 * ?format=png gives the bubble page for the browser to draw as PNG pictures.
 *
 * Who may: the person must have the Service (inbox) module — a route handler
 * does not run the inbox layout's check (CN-07) — and be able to see this
 * conversation by the same rule as every inbox write (lib/inbox-guard.ts:
 * company, then the rail's org-chart visibility or being a chat member). Each
 * export is written to the conversation's activity log.
 */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const me = await getCurrentMember();
  if (!me) return new Response("Unauthorized", { status: 401 });
  if (!(await myModules()).includes("inbox")) return new Response("Forbidden", { status: 403 });
  const { id } = await params;
  const db = getDb();
  const auth = await authorizeInboxWrite(db, me, id, "other");
  if (!auth.ok) return new Response("Not found", { status: 404 });
  const convo = auth.convo;
  const q = new URL(req.url).searchParams;
  // format=png: the bubble page only, as JSON, for the browser to draw as PNG pages
  // (components/inbox/export-png.ts). Each photo points at the media route, which
  // checks the person again; nothing is loaded here.
  const forPng = q.get("format") === "png";
  const withMedia = !forPng && q.get("media") === "1";

  const [rows, line] = await Promise.all([
    db.query.message.findMany({ where: eq(message.conversationId, id), orderBy: [asc(message.createdAt), asc(message.id)] }),
    db
      .select({ phone: channel.phone, companyName: company.name })
      .from(channel)
      .innerJoin(company, eq(company.id, channel.companyId))
      .where(eq(channel.id, convo.channelId))
      .then((r) => r[0] ?? null),
  ]);
  const memberIds = [...new Set(rows.map((r) => r.sentByMemberId).filter((x): x is string => !!x))];
  const names = new Map(
    memberIds.length
      ? (await db.select({ id: member.id, name: member.name }).from(member).where(inArray(member.id, memberIds))).map((m) => [m.id, m.name])
      : []
  );

  const contactName = displayName(convo.contact.name, convo.contact.phone);
  const ours = line?.companyName ?? "Houzs";
  const bucket = withMedia ? getCloudflareContext().env.FILES : null;
  const files: ZipEntry[] = [];
  let mediaBytes = 0;
  let mediaCount = 0;

  const messages: ExportMessage[] = [];
  for (const r of rows) {
    const payload = mediaPayloadOf(r.interactivePayload);
    const isMedia = MEDIA_KINDS.has(r.type) && typeof payload.mediaId === "string";
    let media: ExportMedia | null = null;
    if (isMedia) {
      const kind = r.type as ExportMedia["kind"];
      const fileName = payloadFileName(payload);
      media = { kind, fileName, path: null, omitted: "not_included" };
      if (forPng) media = { kind, fileName, path: `/inbox/${id}/media/${r.id}` };
      else if (withMedia) {
        if (mediaCount >= MAX_MEDIA_FILES || mediaBytes >= MAX_MEDIA_BYTES) media.omitted = "too_large";
        else {
          // One at a time: a thread's files can be many, and memory is the limit here, not time.
          const file = await loadMessageMedia(r, bucket).catch(() => null);
          if (!file || !file.ok) media.omitted = "unavailable";
          else {
            const data = new Uint8Array(await new Response(file.body).arrayBuffer());
            if (mediaBytes + data.length > MAX_MEDIA_BYTES) media.omitted = "too_large";
            else {
              mediaCount++;
              mediaBytes += data.length;
              const name = mediaFileName(fileName, { IMAGE: "photo", VIDEO: "video", AUDIO: "voice", DOCUMENT: "document" }[kind], file.mimeType);
              const path = mediaPath(mediaCount, name, kind, null);
              files.push({ name: path, data, modified: r.createdAt });
              media = { kind, fileName, path };
            }
          }
        }
      }
    }
    const p = r.interactivePayload as { kind?: unknown; fields?: unknown } | null;
    const fields =
      p && p.kind === "flow_reply" && p.fields && typeof p.fields === "object" ? (p.fields as Record<string, string>) : null;
    messages.push({
      at: r.createdAt,
      out: r.direction === "OUT",
      sender:
        r.direction === "IN"
          ? contactName
          : r.isBot
            ? `${ours} (Bot)`
            : r.sentByMemberId
              ? (names.get(r.sentByMemberId) ?? ours)
              : ours,
      // A form submission shows its fields, not its "[form submitted]" placeholder.
      text: fields ? "" : messageText(r, isMedia),
      fields,
      media,
      failed: r.status === "FAILED",
    });
  }

  const now = new Date();
  const header: ExportHeader = {
    contactName,
    contactPhone: formatPhone(convo.contact.phone),
    line: line ? formatPhone(line.phone) : null,
    exportedBy: me.name,
    exportedAt: now,
    withMedia: forPng ? "inline" : withMedia,
  };
  const base = exportBaseName(contactName);
  if (forPng) {
    await logActivity(db, {
      companyId: convo.contact.companyId,
      actorMemberId: me.id,
      entityType: "conversation",
      entityId: convo.id,
      action: "exported",
      detail: { messages: String(messages.length), format: "png" },
    });
    // JSON, not text/html: the page is customer text, and it must never render on our origin.
    return Response.json({ html: chatHtml(header, messages), base }, { headers: { "cache-control": "private, no-store" } });
  }
  const enc = new TextEncoder();
  // The BOM makes Windows Notepad read the Chinese right; WhatsApp's own file has none and phones do not mind it.
  const zip = buildZip([
    { name: `${base}.txt`, data: enc.encode("\uFEFF" + chatText(header, messages)), modified: now },
    { name: `${base}.html`, data: enc.encode(chatHtml(header, messages)), modified: now },
    ...files,
  ]);

  await logActivity(db, {
    companyId: convo.contact.companyId,
    actorMemberId: me.id,
    entityType: "conversation",
    entityId: convo.id,
    action: "exported",
    detail: { messages: String(messages.length), withMedia: withMedia ? "yes" : "no", files: String(mediaCount) },
  });

  return new Response(zip, {
    headers: {
      "content-type": "application/zip",
      "content-disposition": contentDisposition("attachment", `${base}.zip`),
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
    },
  });
}
