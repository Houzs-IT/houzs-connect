import { asc, eq, inArray, sql } from "drizzle-orm";
import { getDb } from "@/db/client";
import { channel, company, member, message } from "@/db/schema";
import { getCurrentMember } from "@/lib/current-member";
import { myModules } from "@/lib/full-access";
import { authorizeInboxWrite } from "@/lib/inbox-writes";
import { mediaPayloadOf, payloadFileName } from "@/lib/chat-files";
import { contentDisposition } from "@/lib/whatsapp/media-limits";
import { displayName } from "@/lib/format";
import { logActivity } from "@/lib/activity";
import { recordExport } from "@/lib/export-log";
import { getLang } from "@/lib/i18n/server";
import { buildZip } from "@/lib/zip";
import {
  EXPORT_WORDS,
  chatHtml,
  chatText,
  exportBaseName,
  messageText,
  type ExportMedia,
  type ExportMessage,
} from "@/lib/chat-export";
import { NOT_ALLOWED, NOT_FOUND, SIGNED_OUT } from "@/lib/plain-answers";
import { reviewMaySee } from "@/lib/store-review";

const MEDIA_KINDS = new Set(["IMAGE", "DOCUMENT", "AUDIO", "VIDEO"]);

/**
 * "Export chat" from the conversation menu (HC-0303): a .zip like WhatsApp's
 * own export — a .txt with each message's date, time, sender and words, and the
 * same as chat bubbles in a .html. Photos and files are named, not included.
 * ?format=png gives the bubble page for the browser to draw as PNG pictures,
 * which do show the photos.
 * ?info=1 gives about how big each of the two is, for the menu to show beside its
 * choices: one sum in the database, no message read out. It is not an export, so
 * it is not logged.
 *
 * Who may: the person must have the Service (inbox) module — a route handler
 * does not run the inbox layout's check (CN-07) — and be able to see this
 * conversation by the same rule as every inbox write (lib/inbox-guard.ts:
 * company, then the rail's org-chart visibility or being a chat member). Each
 * export is written to the conversation's activity log.
 */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const me = await getCurrentMember();
  if (!me) return new Response(SIGNED_OUT, { status: 401 });
  if (!(await myModules()).includes("inbox")) return new Response(NOT_ALLOWED, { status: 403 });
  const { id } = await params;
  const db = getDb();
  const auth = await authorizeInboxWrite(db, me, id, "read");
  if (!auth.ok) return auth.unread ? new Response(auth.error, { status: 503 }) : new Response(NOT_FOUND, { status: 404 });
  const convo = auth.convo;
  const q = new URL(req.url).searchParams;
  // format=png: the bubble page only, as JSON, for the browser to draw as PNG pages
  // (components/inbox/export-png.ts). Each photo points at the media route, which
  // checks the person again; nothing is loaded here.
  const forPng = q.get("format") === "png";
  if (!forPng && q.get("info") === "1") {
    // Rough on purpose, and cheap: the database counts the messages and photos and adds
    // up the words, so a new or deleted message is in the next sum with nothing kept up
    // to date.
    const m = message.interactivePayload;
    const [row] = await db
      .select({
        messages: sql<number>`count(*)::int`,
        words: sql<number>`coalesce(sum(octet_length(coalesce(${message.body}, ''))), 0)::float8`,
        photos: sql<number>`(count(*) filter (where ${message.type} = 'IMAGE' and (${m} ->> 'mediaId') is not null))::int`,
      })
      .from(message)
      .where(eq(message.conversationId, id));
    // Each message is about 200 bytes of date, name and bubble across the .txt and .html,
    // and its words are in both.
    const text = row.messages * 210 + row.words * 2;
    // The PNG pictures: about 19 messages to a 1,500px page, a drawn photo as tall as 8 of
    // them (only the first MAX_PHOTOS are drawn), and a page about 470 KB at 2x.
    const pages = Math.max(1, Math.ceil((row.messages + Math.min(row.photos, 60) * 8) / 19));
    return Response.json(
      { text: Math.round(text), pictures: pages * 470 * 1024 },
      { headers: { "cache-control": "private, no-store" } }
    );
  }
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
      ? (await db.select({ id: member.id, name: member.name }).from(member).where(inArray(member.id, memberIds))).filter((m) => reviewMaySee(me, m.id)).map((m) => [m.id, m.name])
      : []
  );

  const contactName = displayName(convo.contact.name, convo.contact.phone);
  const ours = line?.companyName ?? "Houzs";
  const messages: ExportMessage[] = [];
  for (const r of rows) {
    const payload = mediaPayloadOf(r.interactivePayload);
    const isMedia = MEDIA_KINDS.has(r.type) && typeof payload.mediaId === "string";
    let media: ExportMedia | null = null;
    if (isMedia) {
      media = {
        kind: r.type as ExportMedia["kind"],
        fileName: payloadFileName(payload),
        path: forPng ? `/inbox/${id}/media/${r.id}` : null,
      };
    }
    const p = r.interactivePayload as { kind?: unknown; fields?: unknown } | null;
    const fields =
      p && p.kind === "flow_reply" && p.fields && typeof p.fields === "object" ? (p.fields as Record<string, string>) : null;
    // A customer's tap on a date opener, by the chat page's own rule (Thread.tsx tapMark).
    const t = r.direction === "IN" ? (r.interactivePayload as { proposedDate?: unknown; stale?: unknown } | null) : null;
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
      proposedDate: typeof t?.proposedDate === "string" ? t.proposedDate : null,
      stale: t?.stale === true,
      failed: r.status === "FAILED",
    });
  }

  const base = exportBaseName(contactName);
  await logActivity(db, {
    companyId: convo.contact.companyId,
    actorMemberId: me.id,
    entityType: "conversation",
    entityId: convo.id,
    action: "exported",
    detail: { messages: String(messages.length), format: forPng ? "png" : "text" },
  });
  await recordExport({ companyId: convo.contact.companyId }, "chat", messages.length, { conversationId: convo.id });
  const html = chatHtml(contactName, messages, lang);
  // JSON, not text/html: the page is customer text, and it must never render on our origin.
  if (forPng) return Response.json({ html, base }, { headers: { "cache-control": "private, no-store" } });

  const enc = new TextEncoder();
  const now = new Date();
  // The BOM makes Windows Notepad read the Chinese right; WhatsApp's own file has none and phones do not mind it.
  const zip = buildZip([
    { name: `${base}.txt`, data: enc.encode("\uFEFF" + chatText(messages, lang)), modified: now },
    { name: `${base}.html`, data: enc.encode(html), modified: now },
  ]);
  return new Response(zip, {
    headers: {
      "content-type": "application/zip",
      "content-disposition": contentDisposition("attachment", `${base}.zip`),
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
    },
  });
}
