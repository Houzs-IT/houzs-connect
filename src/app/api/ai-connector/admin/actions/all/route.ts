import { revalidatePath } from "next/cache";
import { getDb } from "@/db/client";
import { setSwitches, switchName } from "@/lib/mcp/actions";
import { switchAdmin } from "@/lib/mcp/switch-access";
import { OTHER_COMPANY_NOW } from "@/lib/mcp/switch-guard";
import { allSwitchKeys } from "@/lib/mcp/switch-rows";
import { mcpDb } from "@/lib/mcp/store";

// POST /api/ai-connector/admin/actions/all {enabled, expected, companyId} — "Turn all on" /
// "Turn all off" on Settings → AI Connector (owner 2026-12-14). Every switch of
// this one company on
// the page (the main one, each module, high-risk) in ONE statement with its
// change-history rows (lib/mcp/actions.ts setSwitches), and only if the switches
// it would change are exactly `expected`, the ones the confirm dialog listed;
// otherwise nothing changes and the answer is 409. The same check as the single
// switch: a connector admin, from this site's own page, never with a connector
// token or inside a confirmed AI action (lib/mcp/switch-guard.ts). Excluded from
// the write catalog, so the AI can never propose it. The person's yes, their own
// permissions and Approve for high-risk actions are untouched.

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
const STALE = "The switches changed since you opened this. Check the list again.";

export async function POST(req: Request) {
  const g = await switchAdmin("POST", req.url);
  if (!g.ok) return json({ error: g.error }, g.status);
  const body = (await req.json().catch(() => null)) as { enabled?: unknown; expected?: unknown; companyId?: unknown } | null;
  const expected = Array.isArray(body?.expected) && body.expected.every((k) => typeof k === "string") ? (body.expected as string[]) : null;
  if (typeof body?.enabled !== "boolean" || !expected) return json({ error: "enabled must be true or false, and expected the list of switch keys you were shown." }, 400);
  // The company the page showed must still be the one this session is in.
  if (body.companyId !== g.me.companyId) return json({ error: OTHER_COMPANY_NOW }, 400);
  const db = await mcpDb(getDb());
  const r = await setSwitches(db, {
    companyId: g.me.companyId, // this company only
    keys: allSwitchKeys(),
    enabled: body.enabled,
    expected,
    actor: { memberId: g.me.id, name: g.me.name, email: g.me.email, companyId: g.me.companyId },
    note: body.enabled ? "Turn all on" : "Turn all off",
  });
  if (!r.matches) return json({ error: STALE, code: "switches_changed", wouldChange: r.wouldChange }, 409);
  revalidatePath("/settings/ai-connector");
  return json({ ok: true, changed: r.changes.map((c) => c.key), names: r.changes.map((c) => switchName(c.key)) });
}
