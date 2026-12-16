import type { SeedFlow } from "./types";
import { SERVICE, STAGE_SIGNALS, WATCH } from "../stages";

/**
 * Stage signals — flows that send the customer NOTHING. The ERP fires one (by
 * name, trigger WEBHOOK) when something happened that only it knows, and the
 * flow moves the conversation's stage tag (automation/stages.ts):
 *
 *  - Service Leg Completed — one leg of a Service Case (pickup / inspection /
 *    delivery) was done. Without it the clock can only see that the day passed,
 *    and would mark the leg Not Completed.
 *  - Service Case Closed — the case is closed; nobody owns the conversation.
 *  - Balance Paid — the balance was received; the balance tag comes off.
 *
 * (A normal delivery needs none: a real proof of delivery already fires
 * Delivery Completed, which thanks the customer and sets the stage.)
 *
 * They are seeded PUBLISHED / enabled (SeedFlow.silent): a draft would swallow
 * the ERP's signal, and there is no message for anyone to review first.
 *
 * A signal never starts a run: the dispatcher applies the graph's tag steps to
 * the customer's existing conversation and opens none (applyStageSignal).
 */

function signalFlow(opts: {
  key: string;
  name: string;
  description: string;
  event: string;
  step: { type: "add_tag" | "remove_tag"; tag: string };
  /** "service" = runs on the after-sales number, where the case's conversation is. */
  line?: "service";
}): SeedFlow {
  return {
    key: opts.key,
    name: opts.name,
    description: opts.description,
    triggerType: "WEBHOOK",
    triggerConfig: { source: "erp", event: opts.event },
    forms: [],
    silent: true,
    line: opts.line,
    build: () => ({
      nodes: [
        { id: "trigger", type: "trigger", data: {}, x: 40, y: 120 },
        { id: "stage", type: opts.step.type, x: 240, y: 120, data: { tag: opts.step.tag } },
        { id: "done", type: "end", x: 460, y: 120, data: {} },
      ],
      edges: [
        { from: "trigger", to: "stage" },
        { from: "stage", to: "done" },
      ],
    }),
  };
}

export const serviceLegCompletedFlow = signalFlow({
  key: "service_leg_completed",
  name: STAGE_SIGNALS.serviceLegCompleted,
  description: "ERP signal, no message: one Service Case leg was done. Sets the Service · Completed stage.",
  event: "service_leg_completed",
  step: { type: "add_tag", tag: SERVICE.completed },
  line: "service",
});

export const serviceCaseClosedFlow = signalFlow({
  key: "service_case_closed",
  name: STAGE_SIGNALS.serviceCaseClosed,
  description: "ERP signal, no message: the Service Case was closed. Sets the Service · Closed stage and unassigns the conversation.",
  event: "service_case_closed",
  step: { type: "add_tag", tag: SERVICE.closed },
  line: "service",
});

export const balancePaidFlow = signalFlow({
  key: "balance_paid",
  name: STAGE_SIGNALS.balancePaid,
  description: "ERP signal, no message: the balance was received. Takes the Payment · Balance Due tag off.",
  event: "balance_paid",
  step: { type: "remove_tag", tag: WATCH.balanceDue },
});
