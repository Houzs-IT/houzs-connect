import { DEMO_NOTHING_SENT } from "@/lib/review-screens";

/** What a settings form action answers when it changes nothing: the screen says why. */
export type Said = { ok: boolean; why?: "ownCompany" | "lastSuper" | "superOnly" | "erpGrant" | "gone" | "demoCompany" | "demo"; error?: string };

export const DONE: Said = { ok: true };

const ENGLISH = {
  ownCompany: "You cannot remove yourself from the company you are in.",
  lastSuper: "This is the last Super Admin. Make someone else a Super Admin first.",
  superOnly: "Only a Super Admin can change this.",
  erpGrant: "The Houzs ERP gives this access. Change it there.",
  gone: "This person's row changed. Reload the page and try again.",
  demoCompany: "This company is only for the app store review. Nobody else can be added to it.",
  demo: DEMO_NOTHING_SENT,
} as const;

export const refused = (why: NonNullable<Said["why"]>): Said => ({ ok: false, why, error: ENGLISH[why] });
