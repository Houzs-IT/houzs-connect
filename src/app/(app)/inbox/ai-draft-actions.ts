"use server";

// The in-app half of everything the AI connector proposes that is not completed
// from the chat (lib/ai-drafts.ts): Approve & send / Edit / Reject for a reply
// to a customer (owner rule "in-app approval of AI replies"), and Approve /
// Reject for a high-risk action (security review round 2 A). Each run is the
// app's own action (write-registry.runBinding) as the person who clicks, in
// their normal signed-in session, so every check of that path applies.

import { revalidatePath } from "next/cache";
import { getDb } from "@/db/client";
import { getCurrentMember } from "@/lib/current-member";
import { myModules } from "@/lib/full-access";
import { decideAction, decideDraft, type Decision } from "@/lib/ai-drafts";
import { runBinding } from "@/lib/mcp/write-registry";
import { catalogDeps, sessionIdentity } from "@/lib/mcp/server";
import { runApproved } from "@/lib/mcp/catalog-actions";
import { readSwitches, switchRefusal } from "@/lib/mcp/actions";
import { catalogEntry, validateChanges } from "@/lib/mcp/write-catalog";

const DRAFT_ID = /^aid_[a-f0-9]{32}$/;

async function decide(draftId: string, decision: "approve" | "reject", edited?: string | null): Promise<Decision> {
  const me = await getCurrentMember();
  if (!me) return { ok: false, error: "forbidden" };
  if (!DRAFT_ID.test(String(draftId ?? ""))) return { ok: false, error: "That AI draft was not found." };
  const r = await decideDraft(getDb(), me, draftId, decision, (id, changes, as) => runBinding(id, changes, as), edited);
  if (r.conversationId) revalidatePath(`/inbox/${r.conversationId}`);
  return r;
}

/** Send the AI draft as drafted, or with the approver's edited words (a plain reply only). */
export async function approveAiDraft(draftId: string, editedText?: string | null): Promise<Decision> {
  return decide(draftId, "approve", editedText ?? null);
}

/** Never send this AI draft. */
export async function rejectAiDraft(draftId: string): Promise<Decision> {
  return decide(draftId, "reject");
}

const ACTION_ID = /^aia_[a-f0-9]{32}$/;

async function decideHigh(id: string, decision: "approve" | "reject"): Promise<{ ok: true; message: string } | { ok: false; error: string }> {
  const me = await getCurrentMember();
  if (!me) return { ok: false, error: "forbidden" };
  if (!ACTION_ID.test(String(id ?? ""))) return { ok: false, error: "That AI action was not found." };
  const db = getDb();
  const deps = catalogDeps(db, sessionIdentity(me, await myModules()));
  const r = await decideAction(db, me, id, decision, async (d) => {
    const e = catalogEntry(d.actionId);
    if (!e) return { ok: false, status: 409, text: "That action is from an older version of the connector. Propose it again." };
    // The admin may have switched it off since: refused, nothing runs.
    const off = switchRefusal(await readSwitches(db), e);
    if (off) return { ok: false, status: 403, text: off };
    const v = validateChanges(e, d.changes);
    if (!v.ok) return { ok: false, status: 400, text: "Blocked by the AI connector's write fence." };
    // The same run as a normal confirm: module gate, BEFORE re-read and refused if it changed, the action, AFTER, audit.
    return runApproved(deps, e, v.changes, d.id, d.beforeFp, d.before);
  });
  revalidatePath("/ai-actions");
  return r;
}

/** Run a high-risk action this person proposed through the AI connector. */
export async function approveAiAction(id: string) {
  return decideHigh(id, "approve");
}

/** Drop a high-risk action this person proposed through the AI connector; nothing runs. */
export async function rejectAiAction(id: string) {
  return decideHigh(id, "reject");
}
