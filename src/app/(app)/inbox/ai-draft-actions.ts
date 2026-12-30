"use server";

// The in-app half of everything the AI connector proposes that is not completed
// from the chat (lib/ai-drafts.ts): Approve & send / Edit / Reject for a reply
// to a customer (owner rule "in-app approval of AI replies"), and Approve /
// Reject for a high-risk action (security review round 2 A). Each run is the
// app's own action (write-registry.runBinding) as the person who clicks, in
// their normal signed-in session, so every check of that path applies.

import { revalidatePath } from "next/cache";
import { getDb } from "@/db/client";
import { getStaffMember as getCurrentMember } from "@/lib/current-member"; // not the store review account
import { myModules } from "@/lib/full-access";
import { decideAction, decideDraft, type Decision } from "@/lib/ai-drafts";
import { runBinding } from "@/lib/mcp/write-registry";
import { catalogDeps, sessionIdentity } from "@/lib/mcp/server";
import { runQueued } from "@/lib/mcp/catalog-actions";
import { ownOnly } from "@/lib/own-only";

const DRAFT_ID = /^aid_[a-f0-9]{32}$/;

async function decide(draftId: string, decision: "approve" | "reject", edited?: string | null, seenLast?: string | null): Promise<Decision> {
  const me = await getCurrentMember();
  if (!me) return { ok: false, error: "forbidden" };
  if (!DRAFT_ID.test(String(draftId ?? ""))) return { ok: false, error: "That AI draft was not found." };
  const r = await decideDraft(getDb(), me, draftId, decision, (id, changes, as) => runBinding(id, changes, as), edited, seenLast);
  if (r.conversationId) revalidatePath(`/inbox/${r.conversationId}`);
  return r;
}

/** Send the AI draft as drafted, or with the approver's edited words (a plain reply only). */
export async function approveAiDraft(draftId: string, editedText?: string | null, seenLast?: string | null): Promise<Decision> {
  const no = await ownOnly();
  if (no) return no;
  return decide(draftId, "approve", editedText ?? null, typeof seenLast === "string" ? seenLast : null);
}

/** Never send this AI draft. */
export async function rejectAiDraft(draftId: string): Promise<Decision> {
  const no = await ownOnly();
  if (no) return no;
  return decide(draftId, "reject");
}

const ACTION_ID = /^aia_[a-f0-9]{32}$/;

async function decideHigh(id: string, decision: "approve" | "reject", typed?: string | null): Promise<{ ok: true; message: string } | { ok: false; error: string }> {
  const me = await getCurrentMember();
  if (!me) return { ok: false, error: "forbidden" };
  if (!ACTION_ID.test(String(id ?? ""))) return { ok: false, error: "That AI action was not found." };
  const db = getDb();
  const deps = catalogDeps(db, sessionIdentity(me, await myModules()));
  const r = await decideAction(db, me, id, decision, (d) => runQueued(deps, d), typed ?? null);
  revalidatePath("/ai-actions");
  revalidatePath("/settings/ai-connector");
  return r;
}

/** Run a high-risk action this person proposed through the AI connector. */
export async function approveAiAction(id: string, typed?: string | null) {
  const no = await ownOnly();
  if (no) return no;
  return decideHigh(id, "approve", typed ?? null);
}

/** Drop a high-risk action this person proposed through the AI connector; nothing runs. */
export async function rejectAiAction(id: string) {
  const no = await ownOnly();
  if (no) return no;
  return decideHigh(id, "reject");
}
