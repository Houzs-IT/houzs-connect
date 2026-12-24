// What a campaign's review needs and nothing that sends: the number it leaves
// from, who may approve it, and its {{n}} mapping. Shared by the campaign actions,
// the send loop and the AI Connector's cards. Not a "use server" module.

import { and, desc, eq } from "drizzle-orm";
import type { DB } from "@/db/client";
import { channel as channelTable } from "@/db/schema";
import { templateBindingGaps, type VarBinding, type VarContext } from "@/lib/automation/vars";
import { resolveSendBindings } from "@/lib/whatsapp/templateBindings";
import type { ContactRow } from "./audience";
import type { CampaignSpec } from "./spec";

/** Said when a number was named but is not one of the company's. Never replaced by the default (owner 2026-12-25). */
export const NO_SUCH_NUMBER = "That WhatsApp number is not one of this company's numbers. Choose one of its own numbers.";

/**
 * The channel a campaign sends from, checked against the caller's company. The
 * company default ONLY when no id is given; an id that is unknown or another
 * company's gives undefined, so the caller refuses instead of quietly sending
 * from a different number.
 */
export async function pickChannel(db: DB, companyId: string, channelId?: string | null) {
  if (channelId) {
    return db.query.channel.findFirst({ where: and(eq(channelTable.id, channelId), eq(channelTable.companyId, companyId)) });
  }
  return db.query.channel.findFirst({ where: eq(channelTable.companyId, companyId), orderBy: desc(channelTable.isDefault) });
}

/** Why there is no number to send from. */
export const noChannel = (channelId?: string | null): string => (channelId ? NO_SUCH_NUMBER : "No WhatsApp number is configured for this company.");

/** Who may approve a campaign that is held for approval. */
export const APPROVERS = new Set(["SUPER_ADMIN", "OWNER", "ADMIN", "MANAGER"]);

/** A contact row as the variable resolver wants it. */
export function varContext(c: ContactRow): VarContext {
  return {
    full_name: c.name,
    phone: c.phone,
    email: c.email,
    source: c.source,
    sourceId: c.sourceId,
    sourceUrl: c.sourceUrl,
    attributes: c.attributes,
  };
}

export interface Ready {
  ok: true;
  language: string;
  bindings: VarBinding[];
}

/**
 * Steps 1 and 2 of the send contract: merge the template's saved mapping with
 * this campaign's override, then refuse outright if any {{n}} is still unmapped.
 * An unmapped slot does not fail loudly at Meta — it sends, and the customer
 * reads "Reference No. : -", so refusing a whole broadcast of that is right.
 */
export async function readyBindings(
  companyId: string,
  spec: CampaignSpec
): Promise<Ready | { ok: false; error: string }> {
  const resolution = await resolveSendBindings(
    companyId,
    spec.templateName,
    spec.templateLang,
    spec.bindings
  );
  const gaps = templateBindingGaps(spec.templateBody, resolution.bindings);
  if (gaps.length > 0) {
    return {
      ok: false,
      error: `${gaps.map((n) => `{{${n}}}`).join(", ")} ${gaps.length === 1 ? "has" : "have"} nothing to fill ${gaps.length === 1 ? "it" : "them"}. Map ${gaps.length === 1 ? "it" : "them"} in step 4, or every recipient reads a dash there.`,
    };
  }
  return { ok: true, language: resolution.language, bindings: resolution.bindings };
}
