// The first line of a card: THIS change on THIS record, in the screens' own words. Pure. The catalogue's long summary
// is for the AI (it travels in the answer's own field); a person reads this.
// "{the chat with|this chat}" says "the chat with <name>" when the record has a name, else "this chat".
import type { Changes } from "./write-catalog";

type Title = string | ((c: Record<string, unknown>) => string);
const either = (key: string, on: string, off: string, isOff: (v: unknown) => boolean = (v) => v === false || v === 0 || v === "false"): Title =>
  (c) => (isOff(c[key]) ? off : on);

export const TITLES: Readonly<Record<string, Title>> = {
  send_message: (c) => (c.kind === "note" ? "Add a staff-only note to {the chat with|this chat}" : "Reply to {|the customer}"),
  send_template_message: "Send a template message to {|the customer}",
  assign_conversation: "Assign {the chat with|this chat}",
  set_conversation_status: "Change the status of {the chat with|this chat}",
  toggle_conversation_tag: either("remove", "Take a tag off {|this customer}", "Put a tag on {|this customer}", (v) => !(v === true || v === 1 || v === "1" || v === "true")),
  set_payment_status: "Change the status of the payment {|on this chat}",
  mark_conversation_unread: "Mark {the chat with|this chat} unread",
  push_conversation_to_queue: "Put {the chat with|this chat} back in the queue",
  enroll_conversation_in_drip: "Add {|this customer} to a drip campaign",
  set_contact_marketing_opt_in: either("optIn", "Allow marketing messages to {|this customer}", "Stop marketing messages to {|this customer}"),
  add_chat_member: "Add a colleague to {the chat with|this chat}",
  remove_chat_member: "Take a colleague off {the chat with|this chat}",
  unassign_conversation: "Unassign {the chat with|this chat}",
  set_automation_run_paused: either("pause", "Pause an automation on {the chat with|this chat}", "Resume an automation on {the chat with|this chat}"),
  set_chat_reminder: "Change your reminder on {the chat with|this chat}",
  start_conversation: "Start a chat with {|this customer}",
  send_attachment: "Send a file to {|the customer}",
  send_contact_card: "Send a contact card to {|the customer}",
  set_contact_columns: "Change the columns of your Contacts list",
  add_contact: "Add the contact {|with this number}",
  set_contact_blocked: either("blocked", "Block {|this contact}", "Unblock {|this contact}"),
  delete_contact: "Delete the contact {|shown below}",
  set_contact_remarks: "Change the remarks on {|this contact}",
  merge_contacts: "Merge two customer records",
  update_contact_profile: "Change the details of {|this contact}",
  set_contact_starred: either("starred", "Star {|this contact}", "Remove the star from {|this contact}"),
  import_contacts_chunk: "Import contacts",
  bulk_tag_contacts: "Tag several contacts",
  bulk_block_contacts: either("blocked", "Block several contacts", "Unblock several contacts"),
  create_tag: "Create the tag {|below}",
  update_tag: "Change the tag {|below}",
  delete_tag_everywhere: "Delete the tag {|below} everywhere",
  set_contact_tag: either("on", "Put a tag on {|this contact}", "Take a tag off {|this contact}"),
  save_automation_graph: "Save the flow of the automation {|below}",
  create_automation: "Create the automation {|below}",
  rename_automation: "Rename the automation {|below}",
  duplicate_automation: "Copy the automation {|below}",
  delete_automation: "Delete the automation {|below}",
  set_automation_enabled: either("enabled", "Switch on the automation {|below}", "Switch off the automation {|below}"),
  restore_automation_version: "Put back an earlier version of the automation {|below}",
  test_run_automation: "Test the automation {|below}",
  save_campaign: (c) => (c.id ? "Change the campaign {|below}" : "Create the campaign {|below}"),
  delete_campaign: "Delete the campaign {|below}",
  duplicate_campaign: "Copy the campaign {|below}",
  approve_campaign: "Approve the campaign {|below}",
  unschedule_campaign: "Cancel the send time of the campaign {|below}",
  send_campaign_test: "Send a test campaign message",
  prepare_campaign_send: "Save the campaign {|below} and preview who gets it",
  send_campaign_now: "Send the campaign {|below} now",
  send_broadcast: "Send a template message to a list of customers",
  create_drip: "Create the drip campaign {|below}",
  save_drip: "Change the drip campaign {|below}",
  set_drip_status: either("live", "Make the drip campaign {|below} live", "Pause the drip campaign {|below}"),
  delete_drip: "Delete the drip campaign {|below}",
  create_form: "Create the form {|below}",
  update_form: "Change the form {|below}",
  set_form_status: either("published", "Publish the form {|below}", "Put the form {|below} back to draft"),
  duplicate_form: "Copy the form {|below}",
  delete_form: "Delete the form {|below}",
  post_internal_message: "Post a message in {|the team chat}",
  post_internal_attachment: "Post a file in {|the team chat}",
  create_channel: "Create the channel {|below}",
  update_channel: "Change the channel {|below}",
  set_channel_permissions: "Change who may do what in the channel {|below}",
  set_channel_muted: either("muted", "Mute the channel {|below}", "Unmute the channel {|below}"),
  delete_channel: "Delete the channel {|below}",
  join_channel: "Join the channel {|below}",
  cancel_join_request: "Withdraw your request to join the channel {|below}",
  leave_channel: "Leave the channel {|below}",
  decide_join_request: "Approve a request to join the channel {|below}",
  add_channel_members: "Add colleagues to the channel {|below}",
  remove_channel_member: "Take a colleague out of the channel {|below}",
  set_channel_role: "Change a colleague's role in the channel {|below}",
  open_dm: "Open a direct chat with a colleague",
  mark_channel_read: "Mark a channel read",
  resend_message: "Send a failed message again to {|the customer}",
  update_payment_fields: "Correct the payment {|shown below}",
  review_payment: "Change the status of the payment {|shown below}",
  record_payment: "Record a payment from {|this customer}",
  toggle_module_access: "Change which screens {|this person} can open",
  reset_module_access: "Reset which screens {|this person} can open",
  set_role_permission: "Change what a role may do",
  set_member_role: "Change the role of {|this person}",
  remove_member_access: "Remove {|this person} from Houzs Connect",
  restore_member_access: "Give {|this person} access again",
  set_member_org: "Change the department or manager of {|this person}",
  upload_member_photo: "Change the photo of {|this person}",
  remove_member_photo: "Remove the photo of {|this person}",
  add_quick_reply: "Add a quick reply",
  delete_quick_reply: "Delete the quick reply {|below}",
  add_contact_field: "Add the contact field {|below}",
  delete_contact_field: "Delete the contact field {|below}",
  add_tag: "Add the tag {|below}",
  delete_tag: "Delete the tag {|below}",
  save_auto_assign: "Change automatic assignment of chats",
  save_auto_replies: "Change the automatic replies",
  add_phone_number: "Add a WhatsApp number",
  release_number_cloud_api: "Release a WhatsApp number",
  assign_number_to_company: "Choose the company of a WhatsApp number",
  save_business_profile: "Change the public business profile of a number",
  submit_display_name: "Ask to change the display name of a number",
  submit_template: "Send a new message template for approval",
  submit_template_with_binding: "Send a new message template and its blanks for approval",
  save_template_binding: "Change what fills the blanks of a message template",
  set_template_owner: "Choose which company a message template belongs to",
  edit_template: "Change a message template",
  remove_template: "Delete the message template {|below}",
  submit_starter_templates: "Send the starter message templates for approval",
  sync_templates: "Refresh the list of message templates",
  upload_my_photo: "Change your photo",
  remove_my_photo: "Remove your photo",
  set_notify_pref: "Change your notifications",
  it_support_create_ticket: "Report a problem to IT",
  it_support_reply_ticket: "Reply to your IT request {|below}",
  it_support_confirm_fixed: "Confirm your IT request {|below} is fixed",
};

export function title(id: string, changes: Changes, record: string, fallback: string): string {
  const t = TITLES[id];
  if (!t) return fallback;
  const text = typeof t === "function" ? t(changes as Record<string, unknown>) : t;
  return text.replace(/\{([^|}]*)\|([^}]*)\}/g, (_, prefix: string, none: string) => (record ? `${prefix} ${record}`.trim() : none));
}

/** The name staff know the record by, from the record that was read, else what this change names it. "" when nothing does. */
export function recordName(about: readonly string[], view: Record<string, unknown> | null, changes: Changes): string {
  const flat = (v: unknown) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "");
  const line = about.find((l) => l.startsWith("Customer: ") || l.startsWith("Payment: "));
  if (line) {
    const who = line.startsWith("Payment: ") ? /^Payment: (.+? from .+?)(?: \([+\d][^)]*\))?, /.exec(line)?.[1] : /^Customer: (.+?)(?: \([+\d][^)]*\))?$/.exec(line)?.[1];
    if (who && !who.includes("could not be read") && who !== "no name") return line.startsWith("Payment: ") ? `of ${who}` : who;
    return "";
  }
  const c = changes as Record<string, unknown>;
  for (const v of [view?.name, view?.shortcut, view?.code, c.name, c.email, c.code, c.phone, view?.customer, view?.phone]) if (flat(v)) return flat(v);
  return "";
}
