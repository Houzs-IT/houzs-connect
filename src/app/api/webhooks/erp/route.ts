import { NextRequest, NextResponse } from "next/server";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import type { ErpWebhookPayload } from "@/lib/automation/dispatch";
import { receiveErpWebhook } from "@/lib/automation/erp-once";
import { companyKeyRefusal, erpWebhookCaller } from "@/lib/webhook-auth";
import { noteWebhookIntake } from "@/lib/webhook-intake";

/**
 * ERP → Houzs Connect webhook. The ERP POSTs an order event here; we upsert the
 * contact and fire the matching WEBHOOK automation (which sends the first message).
 *
 * Auth: the caller must send the Worker secret ERP_WEBHOOK_SECRET as
 * `x-connect-key: <secret>` (or `Authorization: Bearer <secret>`); 401 otherwise.
 * The Conts ERP sends its own key, THECONTS_WEBHOOK_SECRET, which works only for
 * `companySlug: "the-conts"` with a named automation; 403 / 400 otherwise.
 * If the secret is not set, every call is refused with 503 unless
 * WHATSAPP_MODE=DEMO (see src/lib/webhook-auth.ts).
 *
 * Two optional fields make sending again safe (src/lib/automation/erp-once.ts):
 * `requestId`, the same for every copy of one event, and `sentAt`. A repeat gets the
 * first answer with `duplicate: true`; 409 means it was received but its result is not
 * known or not there yet, and nothing was sent a second time.
 *
 * Example:
 *   curl -X POST https://chat.houzscentury.com/api/webhooks/erp \
 *     -H 'content-type: application/json' -H 'x-connect-key: <ERP_WEBHOOK_SECRET>' -d '{
 *     "phone":"60123456789","name":"Wong","automation":"New Delivery Follow-up",
 *     "attributes":{"ref_1":"znt7001","amount":"1500","delivery_date_1":"2026/08/10"}}'
 */
export async function POST(req: NextRequest) {
  const { env } = getCloudflareContext();
  const caller = await erpWebhookCaller(
    req.headers,
    env.ERP_WEBHOOK_SECRET,
    [{ companySlug: "the-conts", secret: env.THECONTS_WEBHOOK_SECRET }],
    process.env.WHATSAPP_MODE
  );
  if (caller.auth === "unconfigured") {
    console.error(
      "[webhooks/erp] ERP_WEBHOOK_SECRET is not set on the Worker — refusing every call. " +
        "Set it with `wrangler secret put ERP_WEBHOOK_SECRET`."
    );
    return NextResponse.json({ ok: false, error: "webhook auth not configured" }, { status: 503 });
  }
  if (caller.auth !== "ok") {
    return NextResponse.json({ ok: false, error: "unauthorized" }, { status: 401 });
  }
  // The Conts ERP and its own key are alive: said on the health report's services list.
  if (caller.onlyCompany === "the-conts") await noteWebhookIntake("theconts");

  let body: ErpWebhookPayload;
  try {
    body = (await req.json()) as ErpWebhookPayload;
  } catch {
    return NextResponse.json({ ok: false, error: "invalid json" }, { status: 400 });
  }
  if (!body?.phone) {
    return NextResponse.json({ ok: false, error: "phone required" }, { status: 400 });
  }
  const refusal = companyKeyRefusal(caller.onlyCompany, body);
  if (refusal) {
    return NextResponse.json({ ok: false, error: refusal }, { status: refusal === "automation required" ? 400 : 403 });
  }

  const result = await receiveErpWebhook(body);
  return NextResponse.json(result.body, { status: result.status });
}

export async function GET() {
  return NextResponse.json({ ok: true, service: "erp-webhook" });
}
