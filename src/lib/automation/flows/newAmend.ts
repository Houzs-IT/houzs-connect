import type { SeedFlow } from "./types";
import { buildDeliveryGraph, SHARED_FORMS } from "./shared";

/**
 * New Amend — the WS-A single-order flow for an ERP-INITIATED reschedule
 * (decision B).
 *
 * The difference from New Delivery is the entry context: the ERP fires this (by
 * name, trigger WEBHOOK) when delivery scheduling on our side forces a new date,
 * so the opening proposes the revised date and the same Confirm / Amend handling
 * follows. Everything downstream — confirm-lock, balance, Property Details form,
 * amend sub-flow, ERP callback — is the shared delivery graph (shared.ts).
 *
 * Scope: single order (one ref). The multi-order batch version the owner walked
 * (3 orders per message, looped for N) needs a batch loop the static engine
 * cannot express on its own — that is a separate piece with the ERP driving the
 * batches (one batch = one run). See docs/connect-rebuild-spec.zh.md section 3.
 */

const OPENING = `Hi {full_name} 👋 We're reaching out about your order *{ref_1}*.

Due to our current delivery scheduling, we'd like to arrange a revised delivery date with you.

Proposed Delivery Date: *{delivery_date_1}*
Branding: *{brand_1}*

Please tap *"Confirm Date"* if this works for you. If you'd prefer another date, tap *"Amend Date"* 👇`;

export const newAmendFlow: SeedFlow = {
  key: "new_amend",
  name: "New Amend",
  description:
    "A new date for one order, asked for by the ERP: offer the date, the customer confirms or changes it, balance, property and disposal questions, the date is then locked and the ERP is told.",
  triggerType: "WEBHOOK",
  triggerConfig: { source: "erp", event: "reschedule" },
  forms: SHARED_FORMS,
  build: (formIds) =>
    buildDeliveryGraph({
      opening: OPENING,
      openerTemplate: "hc_order_amend_follow_up_1_order",
      openerParams: ["{full_name}", "{ref_1}", "{delivery_date_1}", "{brand_1}"],
      // The amend family puts order_total SECOND in every multi-order template
      // (Connect /templates bindings) — unlike the delivery family.
      openers: {
        "2": {
          templateName: "hc_order_amend_follow_up_2_order",
          params: ["{full_name}", "{order_total}", "{ref_1}", "{delivery_date_1}", "{brand_1}", "{ref_2}", "{delivery_date_2}", "{brand_2}"],
        },
        "3": {
          templateName: "hc_order_amend_follow_up_3_order",
          params: ["{full_name}", "{order_total}", "{ref_1}", "{delivery_date_1}", "{brand_1}", "{ref_2}", "{delivery_date_2}", "{brand_2}", "{ref_3}", "{delivery_date_3}", "{brand_3}"],
        },
        "4": {
          templateName: "hc_order_amend_follow_up_4_order",
          params: ["{full_name}", "{order_total}", "{ref_1}", "{delivery_date_1}", "{brand_1}", "{ref_2}", "{delivery_date_2}", "{brand_2}", "{ref_3}", "{delivery_date_3}", "{brand_3}"],
        },
      },
      formIds,
    }),
};
