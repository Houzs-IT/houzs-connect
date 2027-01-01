"use client";

import { useEffect } from "react";
import { claimDrafts } from "@/lib/drafts";

/** Mounted once in the (app) shell: drops text another person left in this tab (lib/drafts.ts). */
export function DraftOwner({ who }: { who: string }) {
  useEffect(() => claimDrafts(who), [who]);
  return null;
}
