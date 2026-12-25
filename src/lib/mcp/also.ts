// What else a change does by itself, one short sentence each. Every line was read from the code that does the work and is
// said only when this change causes it; nothing is said where that is not certain.
import type { Changes } from "./write-catalog";

type Effect = (c: Record<string, unknown>, view: Record<string, unknown> | null) => (string | false)[];
const yes = (v: unknown) => v === true || v === 1 || v === "1" || v === "true";
const REACHES = () => ["The customer receives it on WhatsApp."];
const BLOCK: Effect = (c) => [yes(c.blocked) && "No message can be sent while blocked."];

export const EFFECTS: Readonly<Record<string, Effect>> = {
  set_conversation_status: (c) => [String(c.status).toUpperCase() === "CLOSED" && "The chat's unread count is cleared."],
  toggle_conversation_tag: (c) => [!yes(c.remove) && "An automation that starts on this tag may run and message the customer."],
  enroll_conversation_in_drip: () => ["If the drip campaign is live and the customer is not already in it, they start getting its messages."],
  set_contact_blocked: BLOCK,
  bulk_block_contacts: BLOCK,
  set_automation_enabled: (c) => [yes(c.enabled) ? "It starts messaging customers by itself when what starts it happens." : "It stops starting by itself."],
  send_template_message: REACHES,
  start_conversation: REACHES,
  send_attachment: REACHES,
  send_contact_card: REACHES,
  resend_message: REACHES,
  send_broadcast: () => ["Each customer on the list receives it on WhatsApp."],
  send_campaign_now: () => ["The messages start going out to the campaign's whole audience."],
  approve_campaign: (_c, v) => [!!v?.scheduleAt && "It goes out by itself at its send time."],
  unschedule_campaign: (_c, v) => [String(v?.status).toLowerCase() === "scheduled" && "It will not go out at the old send time."],
  remove_member_access: () => ["They are signed out everywhere."],
  set_form_status: (c) => [yes(c.published) && "If WhatsApp forms are connected, it is published at WhatsApp, which cannot be undone."],
  add_contact: () => ["If the number is already a contact, that contact's name is replaced with the one here."],
};

export function alsoHappens(id: string, changes: Changes, view: Record<string, unknown> | null): string[] {
  return (EFFECTS[id]?.(changes as Record<string, unknown>, view) ?? []).filter((l): l is string => !!l);
}
