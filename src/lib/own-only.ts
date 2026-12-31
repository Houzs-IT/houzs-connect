// What stays the person's own when a Super Admin is logged in as them
// (lib/login-as.ts), as in the Houzs ERP: signing them out everywhere, connecting
// an AI app or deciding what it asked for, and asking for the account's removal.

import { getCurrentMember } from "@/lib/current-member";
import { nothingSent, reviewer } from "@/lib/review-writes";

export const ONLY_THEY = "You are logged in as somebody else. Only they can do this: go back to your own account first.";

/** Is this request a Super Admin logged in as somebody else? */
export async function loggedInAsOther(): Promise<boolean> {
  return !!(await getCurrentMember())?.loginAs;
}

/** The refusal for an action only the person themselves may take, or null (the store review account included). */
export async function ownOnly(): Promise<{ ok: false; error: string } | null> {
  if (await reviewer()) return nothingSent;
  return (await loggedInAsOther()) ? { ok: false, error: ONLY_THEY } : null;
}
