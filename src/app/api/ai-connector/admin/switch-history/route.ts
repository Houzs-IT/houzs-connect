import { getDb } from "@/db/client";
import { switchHistory } from "@/lib/mcp/admin";
import { switchAdmin } from "@/lib/mcp/switch-access";
import { mcpDb } from "@/lib/mcp/store";
import { reviewer } from "@/lib/review-writes";
import { reviewSwitchHistory } from "@/lib/review-examples";

// GET /api/ai-connector/admin/switch-history?page= — the "Change history" section
// of Settings → AI Connector: every AI action switch change, newest first (who,
// when, which switch, before and after), 25 a page. Connector admins only, never
// with a connector token (lib/mcp/switch-guard.ts).

export async function GET(req: Request) {
  // The store review account: invented changes, the real ones are not read.
  if (await reviewer()) return Response.json(reviewSwitchHistory(), { headers: { "Cache-Control": "no-store" } });
  const g = await switchAdmin("GET", req.url);
  if (!g.ok) return Response.json({ error: g.error }, { status: g.status, headers: { "Cache-Control": "no-store" } });
  const page = new URL(req.url).searchParams.get("page");
  const db = await mcpDb(getDb());
  return Response.json(await switchHistory(db, page), { headers: { "Cache-Control": "no-store" } });
}
