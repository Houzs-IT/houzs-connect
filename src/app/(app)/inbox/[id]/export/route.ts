import { asc, eq, inArray } from "drizzle-orm";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { getDb } from "@/db/client";
import { channel, company, member, message } from "@/db/schema";
import { getCurrentMember } from "@/lib/current-member";
import { myModules } from "@/lib/full-access";
import { authorizeInboxWrite } from "@/lib/inbox-writes";
import { loadMessageMedia, mediaPayloadOf, payloadFileName, type R2Like } from "@/lib/chat-files";
import { contentDisposition, mediaFileName } from "@/lib/whatsapp/media-limits";
import { displayName } from "@/lib/format";
import { logActivity } from "@/lib/activity";
import { getLang } from "@/lib/i18n/server";
import { zipStream } from "@/lib/zip";
import {
  EXPORT_WORDS,
  chatHtml,
  chatText,
  exportBaseName,
  mediaPath,
  messageText,
  type ExportMedia,
  type ExportMessage,
} from "@/lib/chat-export";

/** The zip streams through (lib/zip.ts zipStream), so memory is no limit. This keeps it
 *  well under 4 GB (no Zip64) and its CRC work inside the Worker's CPU time. */
const MAX_MEDIA_BYTES = 1024 * 1024 * 1024;
/** Each file is a subrequest (R2, or Meta for an old one); a Worker request may make
 *  1,000 on the paid plan, and the page's own reads need some of them. */
const MAX_MEDIA_FILES = 800;
const MEDIA_WORD = { IMAGE: "photo", VIDEO: "video", AUDIO: "voice", DOCUMENT: "document" } as const;
const MEDIA_KINDS = new Set(["IMAGE", "DOCUMENT", "AUDIO", "VIDEO"]);

/**
 * "Export chat" from the conversation menu (HC-0303): a .zip like WhatsApp's
 * own export — a .txt with each message's date, time, sender and words, the
 * same as chat bubbles in a .html, and with ?media=1 the photos and files.
 * ?format=png gives the bubble page for the browser to draw as PNG pictures.
 * ?info=1 (with or without media=1) gives what that zip will hold and about how
 * big it is, for the menu to show before the download starts; nothing is read
 * but sizes, and it is not an export, so it is not logged.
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
  const forInfo = !forPng && q.get("info") === "1";
  // The export's own words (Photo, Not delivered, Bot…) in the exporter's EN / 中文 choice.
  const lang = await getLang();

  const [rows, line] = await Promise.all([
    db.query.message.findMany({ where: eq(message.conversationId, id), orderBy: [asc(message.createdAt), asc(message.id)] }),
    db
      .select({ companyName: company.name })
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
  const messages: ExportMessage[] = [];
  // Include media: the files are read later, while the zip streams out; each knows its message.
  const jobs: { at: number; row: (typeof rows)[number]; kind: ExportMedia["kind"]; fileName: string | null }[] = [];
  for (const r of rows) {
    const payload = mediaPayloadOf(r.interactivePayload);
    const isMedia = MEDIA_KINDS.has(r.type) && typeof payload.mediaId === "string";
    let media: ExportMedia | null = null;
    if (isMedia) {
      const kind = r.type as ExportMedia["kind"];
      const fileName = payloadFileName(payload);
      media = { kind, fileName, path: null, omitted: "not_included" };
      if (forPng) media = { kind, fileName, path: `/inbox/${id}/media/${r.id}` };
      else if (withMedia) jobs.push({ at: messages.length, row: r, kind, fileName });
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
            ? `${ours} (${EXPORT_WORDS[lang].bot})`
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
  const base = exportBaseName(contactName);
  if (forInfo) {
    const enc = new TextEncoder();
    // The chat's own two files, near enough: the media lines change a few words each.
    let bytes = enc.encode(chatText(messages, lang)).length + enc.encode(chatHtml(contactName, messages, lang)).length;
    let files = 0;
    let unknown = 0;
    let overCap = 0;
    if (withMedia) {
      // Sizes only, never the files: the size the row recorded, else our R2 copy's head.
      // A file only Meta has is not asked about (that is slow, and it may be gone); it is
      // counted as "size not known" instead.
      // R2Like: the env type in cloudflare-env.d.ts leaves out head(); the binding has it.
      const bucket = getCloudflareContext().env.FILES as unknown as R2Like | undefined;
      const sizes: (number | null)[] = [];
      for (let i = 0; i < jobs.length; i += 25) {
        sizes.push(
          ...(await Promise.all(
            jobs.slice(i, i + 25).map(async ({ row }) => {
              const p = mediaPayloadOf(row.interactivePayload);
              if (typeof p.size === "number") return p.size;
              if (typeof p.r2Key === "string" && p.r2Key && bucket?.head) {
                const h = await bucket.head(p.r2Key).catch(() => null);
                if (h && typeof h.size === "number") return h.size;
              }
              return null;
            })
          ))
        );
      }
      for (const size of sizes) {
        if (files >= MAX_MEDIA_FILES || bytes >= MAX_MEDIA_BYTES) overCap++;
        else if (size === null) unknown++;
        else {
          files++;
          bytes += size;
        }
      }
    }
    // Each file's name sits twice in the zip, with about 100 bytes of headers.
    bytes += (files + 2) * 200;
    return Response.json(
      { messages: messages.length, files, unknown, overCap, bytes },
      { headers: { "cache-control": "private, no-store" } }
    );
  }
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
    return Response.json({ html: chatHtml(contactName, messages, lang), base }, { headers: { "cache-control": "private, no-store" } });
  }
  await logActivity(db, {
    companyId: convo.contact.companyId,
    actorMemberId: me.id,
    entityType: "conversation",
    entityId: convo.id,
    action: "exported",
    detail: { messages: String(messages.length), withMedia: withMedia ? "yes" : "no", files: String(jobs.length) },
  });

  const zip = zipStream();
  const bucket = withMedia ? getCloudflareContext().env.FILES : null;
  const write = async () => {
    // One file at a time, each passed straight through to the download: nothing is held
    // whole, so a chat's photos and videos can be any size up to the caps above.
    let count = 0;
    for (const job of jobs) {
      const m = messages[job.at];
      if (count >= MAX_MEDIA_FILES || zip.size >= MAX_MEDIA_BYTES) {
        m.media = { kind: job.kind, fileName: job.fileName, path: null, omitted: "too_large" };
        continue;
      }
      const file = await loadMessageMedia(job.row, bucket).catch(() => null);
      if (!file || !file.ok) {
        m.media = { kind: job.kind, fileName: job.fileName, path: null, omitted: "unavailable" };
        continue;
      }
      const path = mediaPath(count + 1, mediaFileName(job.fileName, MEDIA_WORD[job.kind], file.mimeType), job.kind, null);
      let complete = true;
      if (file.body instanceof ArrayBuffer) await zip.add(path, new Uint8Array(file.body), job.row.createdAt);
      else ({ complete } = await zip.addStream(path, file.body, job.row.createdAt));
      count++;
      // A file cut off part way stays in the zip, but the chat says it is not all there.
      m.media = complete ? { kind: job.kind, fileName: job.fileName, path } : { kind: job.kind, fileName: job.fileName, path: null, omitted: "unavailable" };
    }
    // The chat goes last: only now is it known which files made it in. Order in a zip
    // does not matter to whoever opens it.
    const enc = new TextEncoder();
    // The BOM makes Windows Notepad read the Chinese right; WhatsApp's own file has none and phones do not mind it.
    await zip.add(`${base}.txt`, enc.encode("\uFEFF" + chatText(messages, lang)), now);
    await zip.add(`${base}.html`, enc.encode(chatHtml(contactName, messages, lang)), now);
    await zip.finish();
  };
  // Runs while the download is read; waitUntil keeps the Worker alive to the last byte.
  getCloudflareContext().ctx.waitUntil(write().catch((e) => zip.abort(e)));

  return new Response(zip.readable, {
    headers: {
      "content-type": "application/zip",
      "content-disposition": contentDisposition("attachment", `${base}.zip`),
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
    },
  });
}
