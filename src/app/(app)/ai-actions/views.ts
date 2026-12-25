import { approvalFileView, type Draft } from "@/lib/ai-drafts";
import { catalogEntry } from "@/lib/mcp/write-catalog";
import { isRemoval, STAGE_REMOVAL_MARK, typedConfirmation } from "@/lib/mcp/removal";
import { audienceChange } from "@/lib/mcp/group-card";
import { recordLines } from "@/lib/mcp/words";
import type { DB } from "@/db/client";
import type { CurrentMember } from "@/lib/current-member";
import type { AiActionView } from "./AiActionsList";

/** Waiting group actions whose audience is no longer what the card says. */
export async function changedAudiences(db: DB, me: CurrentMember, items: Draft[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const d of items) {
    if (d.status !== "PENDING") continue;
    const w = await audienceChange(db, me, d.actionId, d.changes, d.before).catch(() => null);
    if (w) out.set(d.id, w);
  }
  return out;
}

/** The approval list's rows (/ai-actions, and section 3 of Settings → AI Connector). */
/** The record as it was; the connector's own mark of the other records is not part of it. */
function shownBefore(before: Draft["before"]): string | null {
  if (before === null) return null;
  const { refsWhenProposed: _mark, ...row } = before as Record<string, unknown>;
  void _mark;
  return Object.keys(row).length ? recordLines(row) || null : null;
}

export function aiActionViews(items: Draft[], changed: Map<string, string> = new Map()): AiActionView[] {
  return items.map((d) => {
  const e = catalogEntry(d.actionId);
  // A removal that cannot be undone asks the person to type the record's own
  // field before Approve does anything (lib/mcp/removal.ts). The page is given
  // the field NAME and the value to match; decideAction checks it again.
  const typed = typedConfirmation(e ?? ({} as never), d.before, d.changes);
  // The banner follows THIS change, not the catalogue line. One entry serves
  // both directions (a tag going on and coming off), and showing a red "This
  // removes…" box over an add both misdescribes it and teaches people to click
  // past the box when it is real.
  const removes =
    e && isRemoval(e, d.changes) && e.removal
      ? { what: e.removal.what, part: e.removal.part ?? null, undo: e.removal.undo }
      : d.preview.includes(STAGE_REMOVAL_MARK)
        ? {
            what: "the other stages of this tag's line, off the customer AND off every chat they have (named in the card above)",
            part: "The customer, this chat and the tag being put on all stay",
            undo: "put those tags back by hand, one by one",
          }
        : null;
  return ({
    id: d.id,
    removes,
    changed: changed.get(d.id) ?? null,
    typedField: typed?.field ?? null,
    typedValue: typed?.value ?? null,
    action: e?.summary ?? "A change from an older version of the connector",
    actionId: d.actionId,
    target: d.target,
    summary: d.preview,
    before: shownBefore(d.before),
    viaApp: d.viaApp,
    createdAt: d.createdAt.toISOString(),
    expiresAt: d.expiresAt.toISOString(),
    status: d.status,
    decidedBy: d.decidedByName,
    note: d.note,
    file: approvalFileView(d),
  });
  });
}
