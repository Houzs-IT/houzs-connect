// What else a change does by itself, one short sentence each. Every line was read from the code that does the work and is
// said only when this change causes it; nothing is said where that is not certain.
import type { Changes } from "./write-catalog";

type Effect = (c: Record<string, unknown>, view: Record<string, unknown> | null) => (string | false)[];
const yes = (v: unknown) => v === true || v === 1 || v === "1" || v === "true";
const REACHES = "It is sent to the customer on WhatsApp; if WhatsApp refuses it, they do not get it.";
const SENDS = () => [REACHES];
// A template still goes to someone who has marketing messages switched off: the card says so first.
const template = (key: "customerMarketingOptIn" | "marketingOptIn"): Effect => (_c, v) => [v?.[key] === false && "This person has turned marketing messages off.", REACHES];
const BLOCK: Effect = (c) => [yes(c.blocked) && "No message can be sent while blocked."];

export const EFFECTS: Readonly<Record<string, Effect>> = {
  set_conversation_status: (c) => [String(c.status).toUpperCase() === "CLOSED" && "The chat's unread count is cleared."],
  toggle_conversation_tag: (c) => [!yes(c.remove) && "An automation that starts on this tag may run and message the customer."],
  enroll_conversation_in_drip: () => ["If the drip campaign is live and the customer is not already in it, they start getting its messages."],
  set_drip_status: (c, v) => [yes(c.live) && String(v?.status).toLowerCase() !== "live" && "Anyone already enrolled in it starts getting its messages again."],
  set_contact_blocked: BLOCK,
  bulk_block_contacts: BLOCK,
  set_automation_enabled: (c) =>
    yes(c.enabled) ? ["It starts messaging customers by itself when what starts it happens."] : ["It stops starting by itself.", "Runs already waiting still finish and can still message."],
  send_template_message: template("customerMarketingOptIn"),
  start_conversation: template("marketingOptIn"),
  send_attachment: SENDS,
  send_contact_card: SENDS,
  resend_message: SENDS,
  send_broadcast: () => ["It is sent to each customer on the list who can be messaged."],
  send_campaign_now: () => ["The messages start going out to everyone in the audience who can be messaged."],
  // Only a scheduled campaign is sent by itself; a send time on any other status sends nothing.
  approve_campaign: (_c, v) => [!!v?.scheduleAt && String(v.status).toLowerCase() === "scheduled" && "It goes out by itself at its send time."],
  unschedule_campaign: (_c, v) => [String(v?.status).toLowerCase() === "scheduled" && "It will not go out at the old send time."],
  remove_member_access: () => ["They are signed out everywhere."],
  set_form_status: (c, v) => [
    yes(c.published)
      ? "If WhatsApp forms are connected, it is published at WhatsApp, which cannot be undone."
      : String(v?.status).toLowerCase() === "published" && "If it was published at WhatsApp, it stays published there.",
  ],
  add_contact: (c) => [
    `If the number is already a contact, its name is ${String(c.name ?? "").trim() ? "replaced with the one here" : "cleared"}${String(c.email ?? "").trim() ? " and its email replaced" : ""}.`,
  ],
};

export function alsoHappens(id: string, changes: Changes, view: Record<string, unknown> | null): string[] {
  return (EFFECTS[id]?.(changes as Record<string, unknown>, view) ?? []).filter((l): l is string => !!l);
}
