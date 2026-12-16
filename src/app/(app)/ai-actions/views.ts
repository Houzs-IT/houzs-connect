import type { Draft } from "@/lib/ai-drafts";
import { catalogEntry } from "@/lib/mcp/write-catalog";
import type { AiActionView } from "./AiActionsList";

/** The approval list's rows (/ai-actions, and section 3 of Settings → AI Connector). */
export function aiActionViews(items: Draft[]): AiActionView[] {
  return items.map((d) => ({
    id: d.id,
    action: catalogEntry(d.actionId)?.summary ?? d.actionId,
    actionId: d.actionId,
    target: d.target,
    summary: d.preview,
    before: d.before === null ? null : JSON.stringify(d.before, null, 2),
    viaApp: d.viaApp,
    createdAt: d.createdAt.toISOString(),
    expiresAt: d.expiresAt.toISOString(),
    status: d.status,
    decidedBy: d.decidedByName,
    note: d.note,
  }));
}
