import type { FlowGraph } from "../types";
import type { FormField } from "@/app/(app)/forms/fields";

/** A WhatsApp Flow form a seeded flow sends. Upserted by (companyId, name). */
export interface SeedForm {
  /** Local handle the flow graph references; resolved to the form row id. */
  key: string;
  /** Form row name (also what the owner sees in /forms). */
  name: string;
  /** `options` on a `select` field become the Flow's dropdown choices; the
   *  chosen option's TEXT is what the submission writes onto the contact.
   *  `required` makes the Flow refuse Submit until the question is answered. */
  fields: (FormField & { options?: string[]; required?: boolean })[];
}

/**
 * A rebuild conversation flow authored in code and upserted into
 * `connect.automation` by (companyId, name). `build` takes the resolved form
 * ids (because send_form nodes reference a form row id that only exists after
 * the form is seeded) and returns the graph.
 */
export interface SeedFlow {
  /** Stable identity for logs / de-duplication; not stored. */
  key: string;
  /** Automation name — also the value the ERP sends as `automation`. */
  name: string;
  description: string;
  /** Column value the dispatcher matches (e.g. "WEBHOOK"). */
  triggerType: string;
  triggerConfig: Record<string, unknown> | null;
  forms: SeedForm[];
  /**
   * "service" marks a service-line copy of a shared flow (automation/service-line.ts).
   * The seed inserts it on the number the company's Service Arrangement flow sends
   * from, in that flow's published state, instead of the default number as a draft.
   */
  line?: "service";
  /**
   * The flow sends the customer nothing (flows/stageSignals.ts). The seed inserts
   * it PUBLISHED / enabled: there is no message to review, and a draft would
   * swallow the ERP signal it exists to receive.
   */
  silent?: true;
  /**
   * Always insert it DRAFT / disabled, even in a company set marked `enabled`
   * (companies.ts). For a flow that is prepared but not yet cleared to send.
   */
  draft?: true;
  build(formIds: Record<string, string>): FlowGraph;
}
