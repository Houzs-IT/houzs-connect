import { getCloudflareContext } from "@opennextjs/cloudflare";
import { NextRequest, NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { getDb } from "@/db/client";
import { ensureContactColumns } from "@/db/ensure";
import { webhookEvent } from "@/db/schema";
import { loadRoutingTable } from "@/lib/whatsapp/channels";
import { mustRefuse, signatureState, type SignatureState } from "@/lib/whatsapp/signature";
import { sharedSecretMatches } from "@/lib/webhook-auth";
import { processDelivery, type WaEntry } from "@/lib/whatsapp/process-inbound";

/**
 * Meta WhatsApp Cloud API webhook.
 * - GET: verification handshake (Meta sends hub.challenge on subscribe).
 * - POST: inbound messages (text / interactive button taps) and delivery statuses.
 * Active in LIVE; harmless in DEMO (no traffic). Set WHATSAPP_VERIFY_TOKEN.
 */
export async function GET(req: NextRequest) {
  const p = req.nextUrl.searchParams;
  // No token set on the Worker: nothing to subscribe with, so refused.
  if (p.get("hub.mode") === "subscribe" && (await sharedSecretMatches(p.get("hub.verify_token"), process.env.WHATSAPP_VERIFY_TOKEN))) {
    return new NextResponse(p.get("hub.challenge") ?? "", { status: 200 });
  }
  return new NextResponse("forbidden", { status: 403 });
}

export async function POST(req: NextRequest) {
  const raw = await req.text().catch(() => "");
  const body = (() => {
    try {
      return JSON.parse(raw) as { entry?: WaEntry[] } | null;
    } catch {
      return null;
    }
  })();

  const db = getDb();

  // Contact columns that may not exist in Postgres yet (see db/ensure.ts).
  // Drizzle selects the full column list, so without this a deploy that lands
  // before the migration drops customer messages on the floor — the one failure
  // mode here that loses data rather than showing an error page.
  await ensureContactColumns(db).catch(() => {});

  // Did Meta send this? (src/lib/whatsapp/signature.ts) A forged delivery is
  // refused before it can reach an inbox or trigger an automatic reply.
  const sig: SignatureState = await signatureState(
    raw,
    req.headers.get("x-hub-signature-256"),
    process.env.WHATSAPP_APP_SECRET,
    process.env.WHATSAPP_MODE
  );
  if (mustRefuse(sig)) {
    // The forged body is not kept: it is not a customer's, and storing it
    // would hand the sender a way to write into System Logs.
    await db
      .insert(webhookEvent)
      .values({ source: "whatsapp", eventType: `rejected:signature-${sig}`, payload: { bytes: raw.length }, processed: false })
      .catch(() => {});
    return NextResponse.json({ ok: false }, { status: 401 });
  }

  // Record EVERY delivery before interpreting it. Without this the only way to
  // tell "Meta never called us" from "Meta called and we dropped it" was to
  // guess — the handler used to return 200 and write nothing on any payload it
  // could not resolve to a channel. System Logs reads these rows.
  const logged = await db
    .insert(webhookEvent)
    .values({
      source: "whatsapp",
      eventType: body?.entry?.[0]?.changes?.[0]?.value?.messages?.length
        ? "message"
        : body?.entry?.[0]?.changes?.[0]?.value?.statuses?.length
          ? "status"
          : "unknown",
      payload: (body ?? { unparseable: raw.slice(0, 2000) }) as object,
      processed: false,
    })
    .returning({ id: webhookEvent.id })
    .catch(() => [] as { id: string }[]);
  const eventId = logged[0]?.id ?? null;

  /** Stamp the outcome onto the row so the log says what we DID with it. */
  const finish = async (note: string, processed: boolean) => {
    if (!eventId) return;
    await db
      .update(webhookEvent)
      // "|sig:valid": System Logs > Webhooks reads it to say the secret works.
      .set({ processed, eventType: sig === "off" ? note : `${note}|sig:${sig}` })
      .where(eq(webhookEvent.id, eventId))
      .catch(() => {});
  };

  if (!body?.entry) {
    await finish("ignored:no-entry", false);
    return NextResponse.json({ ok: true });
  }

  // Which company a message belongs to is decided by the number it was SENT TO:
  // value.metadata.phone_number_id -> the channel holding that number -> its
  // company. One account carries several companies' numbers, so the channel is
  // picked per change, never once per request; the table itself is a handful of
  // rows and is read once. Delivery statuses need none of this — they match our
  // own message row by Meta's message id.
  const routing = await loadRoutingTable(db).catch(() => null);
  if (!routing) {
    await finish("failed:routing-table-unreadable", false);
    // Non-2xx so Meta retries: this is our failure, and the message is not lost.
    return NextResponse.json({ ok: false }, { status: 500 });
  }

  // Acknowledge FIRST, process AFTER. Meta expects a 2xx within seconds and
  // redelivers otherwise; a tap that opens a run sends templates, forms and the
  // ERP callback before the loop ends, which is longer than that. The work
  // continues under waitUntil (the Worker keeps running after the response);
  // outside the Worker (tests, scripts) it simply runs inline.
  const entries = body.entry;
  const work = processDelivery(db, { eventId, entries, routing })
    .then((r) => (r.busy ? undefined : finish(r.note, r.processed)))
    .catch(async (e) => {
      console.error("WEBHOOK_WORK_FAIL", e);
      // "failed:..." is picked up again by the scheduled sweep (lib/whatsapp/pick-up.ts).
      await finish(`failed:${String((e as Error)?.message ?? e).slice(0, 120)}`, false).catch(() => {});
    });
  try {
    getCloudflareContext().ctx.waitUntil(work);
  } catch {
    await work;
  }
  return NextResponse.json({ ok: true });
}
