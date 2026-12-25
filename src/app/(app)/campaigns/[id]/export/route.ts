import { and, eq } from "drizzle-orm";
import { getDb } from "@/db/client";
import { campaign } from "@/db/schema";
import { exportGate } from "@/lib/export-gate";
import { recordExport } from "@/lib/export-log";
import { campaignMessages } from "@/lib/campaign-messages";
import { NOT_FOUND } from "@/lib/plain-answers";

/**
 * Campaign → Download: one row per message this campaign sent, as CSV.
 * Company-scoped: the campaign must belong to the signed-in member's company.
 */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  // The Campaigns module and "campaigns" (lib/export-rule.ts, CN-07).
  const gate = await exportGate("campaign");
  if ("res" in gate) return gate.res;
  const { me } = gate;
  const { id } = await params;
  const row = await getDb().query.campaign.findFirst({
    where: and(eq(campaign.id, id), eq(campaign.companyId, me.companyId)),
  });
  if (!row) return new Response(NOT_FOUND, { status: 404 });
  const msgs = await campaignMessages(row.id, 100_000).catch(() => null);
  // Never a file with only its header: it reads as "nobody was messaged".
  if (!msgs) return new Response("The messages could not be read just now. Nothing was downloaded. Try again in a minute.", { status: 503 });

  const cell = (v: unknown) => {
    const t = v == null ? "" : String(v);
    return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
  };
  const line = (...v: unknown[]) => v.map(cell).join(",");
  const lines = [
    line("Customer", "Phone", "Status", "Replied", "Sent at (UTC)", "Message"),
    ...msgs.map((m) => line(m.contactName, m.phone, m.status, m.replied ? "yes" : "no", m.createdAt.toISOString(), m.body)),
  ];
  await recordExport(me, "campaign", msgs.length, { campaignId: row.id });
  const safe = row.name.replace(/[^\w.-]+/g, "_").slice(0, 60) || "campaign";
  return new Response("﻿" + lines.join("\r\n"), {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="campaign-${safe}.csv"`,
    },
  });
}
