// Which connector actions become an AI reply draft instead of a send, and how a
// draft reads to the person who approves it. Pure (no database), so the
// connector's confirm step and its tests use it without a connection;
// lib/ai-drafts.ts holds the store and the approval.

const str = (v: unknown) => (v == null ? "" : String(v));

/** Catalog actions that send to the customer of ONE conversation: drafted, never sent by the connector. */
export const DRAFTED_ACTIONS = ["send_message", "send_template_message", "send_contact_card", "resend_message", "enroll_conversation_in_drip"] as const;

/** True when confirming this action must make a draft instead of sending (an internal note is not a send). */
export function needsInAppApproval(actionId: string, changes: Record<string, unknown>): boolean {
  if (!(DRAFTED_ACTIONS as readonly string[]).includes(actionId)) return false;
  return !(actionId === "send_message" && changes.kind === "note");
}

/** Only a plain reply's words can be edited; a template, card, resend or drip is approved or rejected as drafted. */
export const editable = (actionId: string): boolean => actionId === "send_message";

/** What the approver reads: the exact words, or the template / card / resend in plain terms. */
export function draftPreview(actionId: string, c: Record<string, unknown>): string {
  switch (actionId) {
    case "send_message":
      return str(c.body);
    case "send_template_message":
      return `Template "${str(c.templateName)}"${c.language ? ` (${str(c.language)})` : ""}${c.preview ? `: ${str(c.preview)}` : ""}${c.params ? ` [variables: ${str(c.params)}]` : ""}`;
    case "send_contact_card":
      return `Contact card of contact ${str(c.contactId)}`;
    case "resend_message":
      return `Send failed message ${str(c.messageId)} again`;
    case "enroll_conversation_in_drip":
      return `Enrol the customer in drip campaign ${str(c.dripId)} (its timed messages start going out)`;
    default:
      return actionId;
  }
}
