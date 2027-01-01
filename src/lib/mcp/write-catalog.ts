// The write catalog (owner 2026-12-13): EVERY write the app has, one typed
// entry each, the single source of truth for what the AI Connector may change.
//
// Connect writes almost only through Next.js server actions ("use server"
// exports, each a POST endpoint of its own); a few writes are route handlers
// under src/app/api. Both are listed here: every export of every "use server"
// module and every POST / PUT / PATCH / DELETE route handler. scripts/
// smoke-mcp-write-catalog.mjs is the ratchet: a new server action or route
// without an entry here fails CI.
//
// Tiers (re-checked per entry, not copied from a guess):
//   high      cancel / void that keeps the record; money (payments, the
//             Sales Order push to the ERP); people, roles, permissions, module
//             access, API keys; mass sends (campaigns, broadcasts, drips, bulk
//             changes over many contacts); anything irreversible or public.
//             Needs the module switch AND the high switch, and a second confirm.
//   normal    everything else, grouped by module.
//   excluded  never through the connector: every delete, remove, trash,
//             discard and archive-that-hides (owner rule: the connector never
//             deletes; no switch or tier turns it back on), sign-in / session / token
//             endpoints, webhooks, cron and internal endpoints, the connector's
//             own endpoints and settings, demo / staging-only endpoints, the file
//             uploads attach_file does not cover, and exports that only
//             read (a read is not a write; reads go through lib/mcp/reads.ts).
//
// `body` is the write fence: the only keys a proposal may carry, with their
// shape ("!" = required). `read` is the catalogue read (lib/mcp/reads.ts) that
// shows the record "before", as the person: "/contacts/:contactId" takes the
// id from the change; "/campaigns[campaigns]" reads the list and picks the row
// whose id is the change's `target` key.
//
// Pure data and pure helpers: no I/O, no "use server" import. The bindings
// that actually run each entry live in write-registry.ts.

import type { Module } from "@/lib/module-access";
import type { Capability } from "@/lib/permissions";
import type { RemovalRule } from "./removal";
import { applyRedLine, credentialRefusal } from "./red-line";
import { label } from "./words";
import type { FileRule } from "./ai-file-rules";

export type Tier = "normal" | "high" | "excluded";
/** The catalog's modules: Connect's own, plus the person's own settings and IT Support. */
export type WriteModule = Module | "account" | "it_support" | "system";
export type Effect = "create" | "update" | "delete" | "send" | "none";

export type WriteEntry = {
  /** Stable snake_case id: the action_id the connector uses. */
  id: string;
  kind: "server_action" | "route";
  method: "POST" | "PUT" | "PATCH" | "DELETE";
  /** A route's path pattern; a server action's "action:<file>#<export>". */
  path: string;
  module: WriteModule;
  tier: Tier;
  effect: Effect;
  summary: string;
  /** The permission the action / route itself checks, in words. */
  permission: string;
  /** The write fence: key -> shape ("id", "ids", "text", "str", "email", "num", "bool", "obj", "arr", "enum:a|b"), "!" = required. */
  body: Record<string, string>;
  /** The change key naming the record (the target of a diff). */
  target?: string;
  /** The catalogue read that shows the record before the change (see the header). */
  read?: string;
  /** Connect modules the person must have (the page gate the app's menus and requireModule apply). Default: [module] for a Connect module. */
  modules?: Module[];
  /** The role-matrix capability the action checks (any one of), checked before a proposal as a courtesy; the action checks it again itself. */
  caps?: Capability[];
  /** A role rule the action checks: "admin" = SUPER_ADMIN / OWNER / ADMIN, "super" = SUPER_ADMIN. */
  role?: "admin" | "super";
  /** Sends outside the company (WhatsApp to a customer, Meta, the ERP). */
  openWorld?: boolean;
  /** A server action that ends by redirecting on success: the redirect target that means "done". */
  successRedirect?: string;
  /** Why an excluded entry is never offered. */
  reason?: string;
  /** Body values that would delete or remove (owner rule: never through the connector), refused by the write fence. */
  never?: Record<string, unknown>;
  /** A list that replaces child rows wholesale: never fewer sent than the before-read counts on file (onFile names the count field). */
  keepCount?: { field: string; onFile: string };
  /** A read (path with :changes keys) whose body must pass the never-delete check too, e.g. the version a restore puts back. */
  checkRead?: string;
  /**
   * The change key holding a TAG id whose add direction runs the stage rules
   * (lib/automation/stage-apply.ts): putting it on takes that line's other
   * stages off the customer and off every chat they have, hands the chat over
   * and may add a watcher. The card must say so (catalog-actions.ts
   * stageDisclosure), or the person approves a hidden removal.
   */
  stageTag?: string;
  /**
   * The change this action makes is NOT in the change history, so the
   * connector cannot tell a success from a refusal by reading it back
   * (peer review, 24 Dec 2026). Either the column it moves is one the audit
   * trigger ignores on purpose (IGNORED_COLUMNS: counters and clocks that
   * move on their own, e.g. conversation.unread_count), or the handler writes
   * a ledger that is its own log. Without this flag such an action answered
   * "Nothing was changed — Houzs Connect refused it" every single time, while
   * doing exactly what was asked. With it the answer says plainly that the
   * connector cannot confirm it, and neither claims nor denies success.
   * NOT a way round a missing audit trigger: if the table simply is not
   * audited and the write belongs in the change history, audit the table
   * (see migration 0040) instead of setting this.
   */
  unlogged?: true;
  /** The action takes a file (its `fileId`, from attach_file): where it goes and what that place takes (ai-file-rules.ts). */
  file?: FileRule;
  /** List keys that may not be empty: an empty list replaces (deletes) every existing row (owner rule: never through the connector). */
  nonEmpty?: string[];
  /**
   * Set on every entry that REMOVES ROWS: how the removal card shows it
   * (lib/mcp/removal.ts). An entry with this is never proposed without the
   * record read first, and its card lists the row's own fields. Whether an
   * entry needs one is decided by its handler, not by its wording — the
   * ratchet (scripts/smoke-mcp-removal.mjs) walks the handler and fails if a
   * row-deleting action has none.
   */
  removal?: RemovalRule;
};

const CONNECT_MODULES: readonly string[] = ["dashboard", "inbox", "internal", "contacts", "automations", "campaigns", "broadcast", "drip", "payments", "logs", "settings"];

type Opt = Partial<Omit<WriteEntry, "id" | "kind" | "method" | "path" | "module" | "tier" | "effect" | "summary" | "permission" | "body">>;

/** A server action entry. */
function act(file: string, fn: string, id: string, module: WriteModule, tier: Tier, effect: Effect, summary: string, permission: string, body: Record<string, string> = {}, o: Opt = {}): WriteEntry {
  return { id, kind: "server_action", method: "POST", path: `action:${file}#${fn}`, module, tier, effect, summary, permission, body, ...o };
}
/** An excluded server action. */
function no(file: string, fn: string, id: string, module: WriteModule, summary: string, reason: string): WriteEntry {
  return { id, kind: "server_action", method: "POST", path: `action:${file}#${fn}`, module, tier: "excluded", effect: "none", summary, permission: "-", body: {}, reason };
}
/** A route handler entry. */
function route(method: WriteEntry["method"], path: string, id: string, module: WriteModule, tier: Tier, effect: Effect, summary: string, permission: string, body: Record<string, string> = {}, o: Opt = {}): WriteEntry {
  return { id, kind: "route", method, path, module, tier, effect, summary, permission, body, ...o };
}

const READ_ONLY = "Reads only (a server action that changes nothing); reads go through the connector's read catalogue.";
const OWN_CHOICE = "A person's own safety step (agreeing to the chat rules, reporting, blocking, closing a report): done by them on the screen.";
const LOOKED = "A person says they have looked for themselves (at the chat, or at the order in the ERP): done by them on the screen.";
const UPLOAD = "File upload not offered through the connector: no use of it was found in the 90 days to 25 Dec 2026. attach_file covers files to customers, internal chat and profile photos.";
const CONNECTOR = "The AI Connector's own access and settings: never changed through the connector itself.";
const SESSION = "Changes the browser session (sign-in cookie / company switch), not business data.";
const NO_PAGE_TO_READ = "Changes what a person may see or do, and Houzs Connect has no page the connector can read first, so a card could never show what they have now next to what they would have: it stays on the Team / Access page (owner 2026-12-23).";
const SIGN_IN_RULE = "Who is signed in: an admin's call on the Team page, never through the AI connector (owner 2026-12-16).";

/**
 * The rule as it was until 2026-12-23: the AI connector never deleted
 * anything. The owner replaced it for all three systems with the removal card
 * (lib/mcp/removal.ts): an action that removes rows IS offered, but only with
 * a card that shows the row's own contents, read as the person, and only after
 * that person's own click on Approve. So the refusal below now applies to a
 * removal with NO card — never to one that has one.
 */
export const NEVER_DELETE_REASON = "this could delete something and the card here cannot show what, so do it on the screen in Houzs Connect";

const AI_APPROVAL = "A person's own approval inside Houzs Connect of something proposed through the AI connector: the connector can never approve its own proposals.";

const CONVO = { conversationId: "id!" };
/** An Internal channel's settings and members as the person sees them (lib/mcp/reads-internal.ts). */
const CHANNEL_READ = "/internal/channels/:id";
const CONVO_READ = { target: "conversationId", read: "/conversations/:conversationId" };

// File paths, relative to src/app (as the ratchet reads them).
const ROOT = "actions.ts";
const AUTO = "(app)/automations/actions.ts";
const CAMP = "(app)/campaigns/actions.ts";
const CONT = "(app)/contacts/actions.ts";
const TAGS = "(app)/contacts/tag-actions.ts";
const DRIP = "(app)/drip-campaigns/actions.ts";
const FORMS = "(app)/forms/actions.ts";
const INBOX = "(app)/inbox/actions.ts";
const START = "(app)/inbox/conversation-actions.ts";
const MEDIA = "(app)/inbox/media-actions.ts";
const AI_DRAFT = "(app)/inbox/ai-draft-actions.ts";
const INTERNAL = "(app)/internal/actions.ts";
const SAFETY = "(app)/internal/safety-actions.ts";
const LOGS = "(app)/logs/actions.ts";
const PAY = "(app)/payments/actions.ts";
const SEARCH = "(app)/search-actions.ts";
const ACCESS = "(app)/settings/(center)/access/actions.ts";
const SETTINGS = "(app)/settings/(center)/actions.ts";
const AIC = "(app)/settings/(center)/ai-connector/actions.ts";
const AUTOASSIGN = "(app)/settings/(center)/auto-assign/actions.ts";
const AUTOREPLY = "(app)/settings/(center)/auto-replies/actions.ts";
const DEV = "(app)/settings/(center)/developers/actions.ts";
const INTEG = "(app)/settings/(center)/integrations/actions.ts";
const NUMBERS = "(app)/settings/(center)/numbers/actions.ts";
const PROFILE_WA = "(app)/settings/(center)/numbers/profile-actions.ts";
const MYPHOTO = "(app)/settings/(center)/profile/actions.ts";
const ROLES = "(app)/settings/(center)/roles/actions.ts";
const SYNC = "(app)/settings/(center)/sync-actions.ts";
const TEAMREQ = "(app)/settings/(center)/team/access-actions.ts";
const TEAM = "(app)/settings/(center)/team/actions.ts";
const TEAMPHOTO = "(app)/settings/(center)/team/photo-actions.ts";
const STAGING = "(app)/settings/(center)/team/staging-login-actions.ts";
const TEMPL = "(app)/templates/actions.ts";
const COMPANY = "company-actions.ts";
const LOGINAS = "login-as-actions.ts";
const LOGIN = "login/actions.ts";
const SECURITY = "(app)/settings/(center)/security/actions.ts";
const LOGINREQ = "login/request-actions.ts";
const NOTIFY = "notify-actions.ts";
const PRESENCE = "presence-actions.ts";

export const WRITE_CATALOG: WriteEntry[] = [
  // ── Service inbox (src/app/actions.ts: the composer and the chat header) ──
  act(ROOT, "sendMessage", "send_message", "inbox", "normal", "send", "Send a WhatsApp reply to the customer in a conversation as a reply, or add a staff-only internal note.", "Signed in; the conversation in the person's company and visible to them in the inbox rail; a reply also needs \"Reply to customers\" (lib/inbox-writes.ts authorizeInboxWrite).", { ...CONVO, body: "text!", kind: "enum:reply|note", replyTo: "str" }, { ...CONVO_READ, openWorld: true }),
  act(ROOT, "sendTemplateMessage", "send_template_message", "inbox", "normal", "send", "Send an approved WhatsApp template to the customer of a conversation (works outside the 24-hour window).", "Signed in; conversation visible to the person; \"Reply to customers\".", { ...CONVO, templateName: "str!", language: "str", preview: "text", params: "text" }, { ...CONVO_READ, openWorld: true }),
  no(ROOT, "listSendableTemplates", "list_sendable_templates", "inbox", "The approved templates for the composer.", READ_ONLY),
  no(ROOT, "listQuickReplies", "list_quick_replies", "inbox", "Quick replies for the composer.", READ_ONLY),
  act(ROOT, "assignConversation", "assign_conversation", "inbox", "normal", "update", "Assign a conversation to a person and/or department (empty = unassign that part).", "Signed in; conversation visible to the person; \"Assign chats\".", { ...CONVO, assignedAgentId: "str", assignedDepartmentId: "str" }, CONVO_READ),
  act(ROOT, "setConversationStatus", "set_conversation_status", "inbox", "normal", "update", "Change a conversation's status: open, waiting on reply, queue or closed (resolve / reopen).", "Signed in; conversation visible to the person.", { ...CONVO, status: "enum:OPEN|PENDING|QUEUE|CLOSED!" }, CONVO_READ),
  // Putting a tag on and taking one off are the SAME server action with one key
  // flipped, so this is one entry: remove=true makes it a removal, and the card
  // is then the removal card (lib/mcp/removal.ts `when`). Taking tags off a chat
  // was the single commonest thing staff did by hand that the connector could
  // not do at all (audit trail, 14-23 Dec 2026: 105 by three people).
  act(ROOT, "toggleConversationTag", "toggle_conversation_tag", "inbox", "high", "update", "Put a tag on a conversation and its contact (may start a tag automation), or with remove take that tag off both.", "Signed in; conversation visible to the person.", { ...CONVO, tagId: "id!", remove: "bool" }, { ...CONVO_READ, stageTag: "tagId", removal: { when: { key: "remove", value: true }, what: "the tag from this chat AND from the customer it belongs to", part: "The chat, its messages and the customer all stay", undo: "put the tag on again (an automation that fires on the tag being added would run again)" } }),
  no(ROOT, "demoTap", "demo_tap", "inbox", "DEMO: fake a customer's button tap.", "Demo / test endpoint (refused in LIVE)."),
  no(ROOT, "demoSendReceipt", "demo_send_receipt", "inbox", "DEMO: fake a customer's payment slip.", "Demo / test endpoint (refused in LIVE)."),
  act(ROOT, "setPaymentStatus", "set_payment_status", "payments", "high", "update", "Confirm, reject or reopen a captured payment from the inbox; confirming then sends it to the ERP Sales Order, which can still refuse it.", "\"Confirm payments\" (payments); payment in the person's company; an ERP-locked payment cannot be reopened or rejected.", { paymentId: "id!", status: "enum:VERIFIED|REJECTED|PENDING!" }, { target: "paymentId", read: "/payments/:paymentId", caps: ["payments"], openWorld: true }),
  no(ROOT, "demoCustomerText", "demo_customer_text", "inbox", "DEMO: fake a customer's text.", "Demo / test endpoint (refused in LIVE)."),

  // ── Service inbox (src/app/(app)/inbox) ──
  no(AI_DRAFT, "approveAiDraft", "approve_ai_draft", "inbox", "Approve (optionally edited) and send a reply the AI connector drafted.", AI_APPROVAL),
  no(AI_DRAFT, "rejectAiDraft", "reject_ai_draft", "inbox", "Reject a reply the AI connector drafted; nothing is sent.", AI_APPROVAL),
  no(AI_DRAFT, "approveAiAction", "approve_ai_action", "system", "Approve and run a high-risk action the person proposed through the AI connector.", AI_APPROVAL),
  no(AI_DRAFT, "rejectAiAction", "reject_ai_action", "system", "Reject a high-risk action proposed through the AI connector; nothing runs.", AI_APPROVAL),
  no(INBOX, "openConversationInScope", "open_conversation_in_scope", "inbox", "Open a chat of another company of the unified inbox (switches the session).", SESSION),
  no(INBOX, "fetchConversations", "fetch_conversations", "inbox", "The inbox rail's next page.", READ_ONLY),
  no(INBOX, "fetchOverdueChats", "fetch_overdue_chats", "inbox", "The inbox's Overdue tab, longest wait first.", READ_ONLY),
  no(INBOX, "searchConversations", "search_conversations", "inbox", "Search the inbox rail.", READ_ONLY),
  act(INBOX, "markConversationUnread", "mark_conversation_unread", "inbox", "normal", "update", "Mark a conversation unread.", "Signed in; conversation visible to the person.", CONVO, { ...CONVO_READ, unlogged: true }),
  // Review of #266: it sends the customer a read receipt at WhatsApp, which is a
  // message outside the company; nothing an AI needs to do, so not offered.
  // Opened and then closed again (owner 2026-12-23): the action does reach
  // WhatsApp (it tells Meta the customer's latest message was read), and the
  // rule for anything that leaves the company is the person's own Approve. A
  // read receipt behind an approval card would be theatre, and opening the
  // chat in the app sends the same receipt, so it stays shut.
  no(INBOX, "markConversationRead", "mark_conversation_read", "inbox", "Mark a conversation read (and the customer's latest message read at WhatsApp).", "Sends a read receipt to the customer at WhatsApp (outside the company); opening the chat in the app does it."),
  act(INBOX, "pushConversationToQueue", "push_conversation_to_queue", "inbox", "normal", "update", "Put a conversation back in the queue (unassigned, waiting).", "Signed in; conversation visible to the person.", CONVO, CONVO_READ),
  act(INBOX, "enrollConversationInDrip", "enroll_conversation_in_drip", "drip", "high", "send", "Enrol a conversation's customer in a drip campaign (timed WhatsApp messages start going out).", "Signed in; conversation visible to the person.", { ...CONVO, dripId: "id!" }, { ...CONVO_READ, modules: ["inbox", "drip"], openWorld: true }),
  act(INBOX, "setContactMarketingOptIn", "set_contact_marketing_opt_in", "inbox", "high", "update", "Set whether a conversation's customer accepts marketing messages.", "Signed in; conversation visible to the person.", { ...CONVO, optIn: "bool!" }, CONVO_READ),
  act(INBOX, "addChatMember", "add_chat_member", "inbox", "normal", "update", "Add a colleague as a member of a conversation (they can see and follow it).", "Signed in; conversation visible to the person; the colleague in the same company.", { ...CONVO, memberId: "id!" }, CONVO_READ),
  act(INBOX, "removeChatMember", "remove_chat_member", "inbox", "high", "update", "Take a colleague off a conversation's members (they may lose sight of it).", "Signed in; conversation visible to the person.", { ...CONVO, memberId: "id!" }, { ...CONVO_READ, removal: { what: "the colleague from this chat's members — they may lose sight of it", part: "The chat itself, and every message in it, stays in Houzs Connect", undo: "add them to the chat again in Houzs Connect" } }),
  act(INBOX, "unassignConversation", "unassign_conversation", "inbox", "normal", "update", "Unassign a conversation (no person, no department).", "Signed in; conversation visible to the person; \"Assign chats\".", CONVO, CONVO_READ),
  act(INBOX, "setAutomationRunPaused", "set_automation_run_paused", "inbox", "high", "update", "Pause or resume an automation running on a conversation.", "Signed in; conversation visible to the person; the run on that conversation.", { ...CONVO, runId: "id!", pause: "bool!" }, { ...CONVO_READ, unlogged: true }),
  act(INBOX, "setChatReminder", "set_chat_reminder", "inbox", "normal", "update", "Set or clear my own \"Remind me\" on a conversation (in an hour, tomorrow 09:00, in three days, a date and time, or clear).", "Signed in; conversation visible to the person.", { ...CONVO, choice: "str!" }, CONVO_READ),
  act(START, "startConversation", "start_conversation", "inbox", "high", "send", "Start a conversation with a contact by sending an approved template (one message to one customer).", "\"Reply to customers\"; the contact is the person's own customer (or in a chat they may reply in), and not blocked.", { contactId: "id!", templateName: "str!", language: "str", preview: "text", params: "text" }, { target: "contactId", read: "/contacts/:contactId", modules: ["inbox"], caps: ["reply"], openWorld: true }),
  act(MEDIA, "sendAttachment", "send_attachment", "inbox", "normal", "send", "Send a picture or PDF to the customer, with an optional caption.", "Conversation visible to the person; \"Reply to customers\".", { ...CONVO, fileId: "id!", caption: "text" }, { ...CONVO_READ, openWorld: true, file: { use: "customer", caption: { key: "caption", max: 1024 } } }),
  no(MEDIA, "sendVoiceNote", "send_voice_note", "inbox", "Send a voice note to the customer.", UPLOAD),
  no(MEDIA, "listInboxContacts", "list_inbox_contacts", "inbox", "Contacts for the contact-card picker.", READ_ONLY),
  act(MEDIA, "sendContactCard", "send_contact_card", "inbox", "normal", "send", "Send a contact card (name and phone of one of the person's own customers) to the customer.", "Conversation visible to the person; \"Reply to customers\"; the card's contact is the person's own customer.", { ...CONVO, contactId: "id!" }, { ...CONVO_READ, openWorld: true }),

  // ── Contacts ──
  act(CONT, "setContactCols", "set_contact_columns", "contacts", "normal", "update", "Choose which columns the person's own Contacts list shows.", "Signed in (the person's own preference).", { cols: "arr!" }),
  no(CONT, "recordContactsExport", "record_contacts_export", "contacts", "Log that the Contacts screen saved its list as an Excel file.", "Only the screen builds that file; the connector's own exports are already logged."),
  no(CONT, "ensureContactColumns", "ensure_contact_columns", "contacts", "Self-heal the contact table's columns.", "Internal schema upkeep the page runs; not a user action."),
  no(CONT, "normalisePhone", "normalise_phone", "contacts", "Format a phone number.", READ_ONLY),
  act(CONT, "addContact", "add_contact", "contacts", "high", "create", "Add a contact (phone, name, email).", "Signed in; the contact goes into the person's company.", { phone: "str!", name: "str", email: "str" }),
  act(CONT, "setContactBlocked", "set_contact_blocked", "contacts", "high", "update", "Block or unblock a contact (a blocked contact gets no messages).", "Signed in; contact in the person's company.", { contactId: "id!", blocked: "bool!" }, { target: "contactId", read: "/contacts/:contactId" }),
  act(CONT, "deleteContact", "delete_contact", "contacts", "high", "delete", "Delete a customer with their chats, messages, notes and payment slips (no undo).", "Contacts + \"Manage settings\" (mayDeleteContacts); contact in the person's company.", { contactId: "id!" }, { target: "contactId", read: "/contacts/:contactId", caps: ["settings"], removal: { what: "the customer, and with them every chat, message, internal note, payment slip, form answer and automation run on that customer", undo: "none", typed: "name" } }),
  act(CONT, "setContactRemarks", "set_contact_remarks", "contacts", "high", "update", "Replace a contact's Remarks (at most 2,000 characters).", "Signed in; the Contacts module, or a chat with the customer the person can see.", { contactId: "id!", remarks: "text!" }, { target: "contactId", read: "/contacts/:contactId", modules: ["contacts", "inbox"] }),
  act(CONT, "mergeContacts", "merge_contacts", "contacts", "high", "delete", "Merge a duplicate customer into another: the duplicate's chats, tags and payments move across, then the duplicate is deleted (no undo).", "Contacts + \"Manage settings\"; both contacts in the person's company.", { mergeId: "id!", keepId: "id!" }, { target: "mergeId", read: "/contacts/:mergeId", caps: ["settings"], removal: { what: "the DUPLICATE customer shown below — its chats, tags and payments move to the customer shown beside \"Is kept\", and then this record is deleted", undo: "none", typed: "name" } }),
  act(CONT, "updateContactProfile", "update_contact_profile", "contacts", "high", "update", "Change a contact's name, email or phone number. A new phone number is where every later message goes.", "Signed in; the Contacts module, or a chat with the customer the person can see. A new phone number: the Contacts module and \"Manage settings\".", { contactId: "id!", name: "str", email: "str", phone: "str" }, { target: "contactId", read: "/contacts/:contactId" }),
  act(CONT, "setContactStarred", "set_contact_starred", "contacts", "high", "update", "Star or unstar a contact.", "Signed in; the Contacts module, or a chat with the customer the person can see.", { contactId: "id!", starred: "bool!" }, { target: "contactId", read: "/contacts/:contactId" }),
  no(CONT, "previewImportPhones", "preview_import_phones", "contacts", "Check phone numbers before an import.", READ_ONLY),
  act(CONT, "importContactsChunk", "import_contacts_chunk", "contacts", "high", "create", "Import a chunk of contacts (up to hundreds of rows at once; may add tags that start automations).", "Someone who sees every contact (a file can overwrite any customer by phone number); rows go into the person's company.", { rows: "arr!", tagName: "str", final: "bool" }, { caps: ["seeAll"] }),
  act(CONT, "bulkTagContacts", "bulk_tag_contacts", "contacts", "high", "update", "Tag up to 500 contacts at once (tag automations may message each of them).", "Signed in; contacts and tag in the person's company.", { ids: "ids!", tagId: "id!" }),
  act(CONT, "bulkBlockContacts", "bulk_block_contacts", "contacts", "high", "update", "Block or unblock up to 500 contacts at once.", "Signed in; contacts in the person's company.", { ids: "ids!", blocked: "bool!" }),
  act(TAGS, "createTag", "create_tag", "contacts", "normal", "create", "Create a contact tag.", "\"Manage settings\".", { name: "str!", color: "str" }, { caps: ["settings"] }),
  act(TAGS, "updateTag", "update_tag", "contacts", "high", "update", "Rename or recolour a tag.", "\"Manage settings\"; tag in the person's company.", { id: "id!", name: "str!", color: "str" }, { target: "id", read: "/tags[tags]", caps: ["settings"] }),
  act(TAGS, "deleteTagEverywhere", "delete_tag_everywhere", "contacts", "high", "delete", "Delete a tag and take it off every contact and chat that carries it.", "Contacts; the tag in the person's tag list.", { tagId: "id!" }, { target: "tagId", read: "/tags[tags]", caps: ["settings"], removal: { what: "the tag itself, and the tag on every contact and chat that carries it (the count below is how many contacts carry it)", undo: "none" } }),
  act(TAGS, "setContactTag", "set_contact_tag", "contacts", "high", "update", "Put a tag on a contact, or take it off (this changes which tag-based campaigns and drips reach the contact).", "Contacts module; one of the person's own customers; tag in the person's company.", { contactId: "id!", tagId: "id!", on: "bool!" }, { target: "contactId", read: "/contacts/:contactId", removal: { when: { key: "on", value: false }, what: "the tag from this customer", part: "The customer, their chats and their other tags all stay", undo: "put the tag on again" } }),

  // ── Automations ──
  act(AUTO, "saveAutomationGraph", "save_automation_graph", "automations", "high", "update", "Save an automation's flow (steps and trigger); optionally publish it live. A flow with a step that removes or deletes anything is refused.", "\"Automations\"; automation in the person's company.", { automationId: "id!", graph: "obj!", opts: "obj" }, { target: "automationId", read: "/automations/:automationId", caps: ["automations"] }),
  act(AUTO, "createAutomation", "create_automation", "automations", "normal", "create", "Create an automation (name, trigger, description).", "\"Automations\".", { name: "str!", triggerType: "str", callbackId: "str", description: "text" }, { caps: ["automations"], successRedirect: "^/automations/[A-Za-z0-9_-]+$" }),
  act(AUTO, "renameAutomation", "rename_automation", "automations", "high", "update", "Rename an automation / change its description.", "\"Automations\"; automation in the person's company.", { automationId: "id!", name: "str!", description: "text" }, { target: "automationId", read: "/automations/:automationId", caps: ["automations"] }),
  act(AUTO, "duplicateAutomation", "duplicate_automation", "automations", "normal", "create", "Copy an automation (the copy starts as a draft).", "\"Automations\"; automation in the person's company.", { automationId: "id!" }, { target: "automationId", read: "/automations/:automationId", caps: ["automations"] }),
  act(AUTO, "deleteAutomation", "delete_automation", "automations", "high", "delete", "Delete an automation.", "\"Automations\"; automation in the person's company.", { automationId: "id!" }, { target: "automationId", read: "/automations/:automationId", caps: ["automations"], removal: { what: "the automation, every saved version of its flow, and its run history", undo: "none" } }),
  act(AUTO, "setAutomationEnabled", "set_automation_enabled", "automations", "high", "update", "Switch an automation on or off (on = it starts messaging customers by itself).", "\"Automations\"; automation in the person's company.", { automationId: "id!", enabled: "bool!" }, { target: "automationId", read: "/automations/:automationId", caps: ["automations"], openWorld: true }),
  no(AUTO, "listAutomationVersions", "list_automation_versions", "automations", "An automation's saved versions.", READ_ONLY),
  no(AUTO, "listStepTemplates", "list_step_templates", "automations", "The approved templates and contact fields an automation's Send template step can use.", READ_ONLY),
  act(AUTO, "restoreAutomationVersion", "restore_automation_version", "automations", "high", "update", "Put back an earlier saved version of an automation's flow. A version with a removing step (remove_tag, remove_from_drip) or an HTTP DELETE call is refused.", "\"Automations\"; automation in the person's company.", { automationId: "id!", versionId: "id!" }, { target: "automationId", read: "/automations/:automationId", caps: ["automations"], checkRead: "/automations/:automationId/versions/:versionId" }),
  act(AUTO, "testRunAutomation", "test_run_automation", "automations", "high", "create", "Test-run an automation on the company's test contact.", "\"Automations\"; automation in the person's company.", { automationId: "id!" }, { target: "automationId", read: "/automations/:automationId", caps: ["automations"], successRedirect: "^/inbox/[A-Za-z0-9_-]+$" }),

  // ── Campaigns and broadcasts (mass sends: all high) ──
  no(CAMP, "listCampaignTemplates", "list_campaign_templates", "campaigns", "Templates for the campaign wizard.", READ_ONLY),
  no(CAMP, "countAudience", "count_audience", "campaigns", "Count a campaign's audience.", READ_ONLY),
  act(CAMP, "saveCampaign", "save_campaign", "campaigns", "high", "update", "Create a campaign, or change a saved one (give its id and only what changes: name, channelId, spec, scheduleAt, requiresApproval). It sends nothing by itself; with a scheduleAt it goes out then. scheduleAt is Malaysia time, e.g. 2026-12-26T09:00; \"\" takes the send time off. channelId comes from /campaigns/numbers.", "\"Campaigns\"; campaign in the person's company; a sent campaign cannot change.", { id: "id", name: "str", channelId: "id", spec: "obj", scheduleAt: "str", requiresApproval: "bool" }, { target: "id", read: "/campaigns/:id", caps: ["campaigns"] }),
  act(CAMP, "deleteCampaign", "delete_campaign", "campaigns", "high", "delete", "Delete a campaign.", "\"Campaigns\"; campaign in the person's company.", { campaignId: "id!" }, { target: "campaignId", read: "/campaigns/:campaignId", caps: ["campaigns"], removal: { what: "the campaign and its send history", undo: "none" } }),
  act(CAMP, "duplicateCampaign", "duplicate_campaign", "campaigns", "high", "create", "Copy a campaign as a new draft.", "\"Campaigns\"; campaign in the person's company.", { id: "id!" }, { target: "id", read: "/campaigns/:id", caps: ["campaigns"] }),
  act(CAMP, "approveCampaign", "approve_campaign", "campaigns", "high", "send", "Mark a campaign that needs approval as approved. It then goes out at its send time; with no send time, nothing goes out.", "\"Campaigns\"; campaign in the person's company.", { id: "id!" }, { target: "id", read: "/campaigns/:id", caps: ["campaigns"], openWorld: true }),
  act(CAMP, "unscheduleCampaign", "unschedule_campaign", "campaigns", "high", "update", "Cancel a scheduled campaign (back to draft).", "\"Campaigns\"; campaign in the person's company.", { id: "id!" }, { target: "id", read: "/campaigns/:id", caps: ["campaigns"] }),
  act(CAMP, "sendTestMessage", "send_campaign_test", "campaigns", "high", "send", "Send a campaign's message once to one test phone number.", "\"Campaigns\"; an approved template; the number not blocked.", { spec: "obj!", channelId: "id!", phone: "str!" }, { caps: ["campaigns"], openWorld: true }),
  act(CAMP, "prepareSend", "prepare_campaign_send", "campaigns", "high", "update", "Save a campaign and get its send preview (who gets it).", "\"Campaigns\".", { id: "id", name: "str", channelId: "id", spec: "obj", scheduleAt: "str", requiresApproval: "bool" }, { target: "id", read: "/campaigns/:id", caps: ["campaigns"] }),
  no(CAMP, "prepareSavedSend", "prepare_saved_campaign_send", "campaigns", "A saved campaign's send preview.", READ_ONLY),
  act(CAMP, "sendCampaignNow", "send_campaign_now", "campaigns", "high", "send", "Send a saved campaign to its whole audience now (the first 20 at once, the rest by itself over the next minutes).", "\"Campaigns\"; campaign in the person's company, not sent before (claimed once).", { campaignId: "id!" }, { target: "campaignId", read: "/campaigns/:campaignId", caps: ["campaigns"], openWorld: true }),
  no(CAMP, "listBroadcastContacts", "list_broadcast_contacts", "broadcast", "Contacts for the broadcast picker.", READ_ONLY),
  act(CAMP, "sendBroadcast", "send_broadcast", "broadcast", "high", "send", "Send an approved template to a hand-picked list of contacts now.", "\"Campaigns\"; contacts in the person's company.", { contactIds: "ids!", templateName: "str!", templateLang: "str!", templateBody: "text!", bindings: "arr" }, { caps: ["campaigns"], openWorld: true }),

  // ── Drip campaigns (timed sequences: all high) ──
  act(DRIP, "createDrip", "create_drip", "drip", "high", "create", "Create a drip campaign.", "\"Campaigns\".", { name: "str!" }, { caps: ["campaigns"], successRedirect: "^/drip-campaigns\\?d=[A-Za-z0-9_-]+$" }),
  act(DRIP, "saveDrip", "save_drip", "drip", "high", "update", "Save a drip campaign's name and steps (never fewer steps than are on file: the rest would be deleted).", "\"Campaigns\"; drip in the person's company.", { dripId: "id!", name: "str!", steps: "arr!" }, { target: "dripId", read: "/drip-campaigns/:dripId", caps: ["campaigns"], nonEmpty: ["steps"], keepCount: { field: "steps", onFile: "stepCount" } }),
  act(DRIP, "setDripStatus", "set_drip_status", "drip", "high", "send", "Make a drip campaign live or pause it.", "\"Campaigns\"; drip in the person's company.", { dripId: "id!", live: "bool!" }, { target: "dripId", read: "/drip-campaigns[dripCampaigns]", caps: ["campaigns"], openWorld: true }),
  act(DRIP, "deleteDrip", "delete_drip", "drip", "high", "delete", "Delete a drip campaign.", "\"Campaigns\"; drip in the person's company.", { dripId: "id!" }, { target: "dripId", read: "/drip-campaigns[dripCampaigns]", caps: ["campaigns"], removal: { what: "the drip campaign, all of its steps, and every customer enrolled in it (their remaining timed messages stop)", undo: "none" } }),

  // ── WhatsApp forms (Settings → Forms) ──
  act(FORMS, "createForm", "create_form", "settings", "normal", "create", "Create a WhatsApp form (draft).", "Signed in; the form goes into the person's company.", { name: "str!", fields: "text" }, { successRedirect: "^/settings/forms\\?f=[A-Za-z0-9_-]+$" }),
  act(FORMS, "updateForm", "update_form", "settings", "high", "update", "Change a form's name and fields.", "Signed in; form in the person's company.", { formId: "id!", name: "str!", fields: "arr!" }, { target: "formId", read: "/settings/forms/:formId" }),
  act(FORMS, "setFormStatus", "set_form_status", "settings", "high", "update", "Publish a form to WhatsApp (Meta: publishing cannot be undone) or set it back to draft.", "Signed in; form in the person's company.", { formId: "id!", published: "bool!" }, { target: "formId", read: "/settings/forms/:formId", openWorld: true }),
  act(FORMS, "duplicateForm", "duplicate_form", "settings", "normal", "create", "Copy a form as a new draft.", "Signed in; form in the person's company.", { formId: "id!" }, { target: "formId", read: "/settings/forms/:formId" }),
  act(FORMS, "deleteForm", "delete_form", "settings", "high", "delete", "Delete a WhatsApp form.", "\"Manage settings\"; form in the person's company.", { formId: "id!" }, { target: "formId", read: "/settings/forms[forms]", caps: ["settings"], removal: { what: "the form and every answer customers have given it (the answers count below)", undo: "none" } }),

  // ── Internal chat (staff only, never leaves the company) ──
  act(INTERNAL, "postMessage", "post_internal_message", "internal", "normal", "create", "Post a message in an internal channel or DM (optionally in a thread, or about a customer conversation).", "Signed in; a member of the channel; posting allowed by the channel's settings.", { channelId: "id!", body: "text!", parentId: "id", alsoInChannel: "bool", conversationId: "id" }, { target: "channelId", read: "/internal/channels/:channelId" }),
  no(INTERNAL, "searchPeople", "search_people", "internal", "Find staff of every company for a new DM.", READ_ONLY),
  act(INTERNAL, "postAttachmentMessage", "post_internal_attachment", "internal", "high", "create", "Post a picture or PDF in an internal channel or DM, with an optional message.", "Signed in; a member of the channel; posting allowed by the channel's settings.", { channelId: "id!", fileId: "id!", body: "text", parentId: "id", conversationId: "id" }, { target: "channelId", read: "/internal/channels/:channelId", file: { use: "internal", caption: { key: "body", max: 4000 } } }),
  act(INTERNAL, "createChannel", "create_channel", "internal", "normal", "create", "Create an internal channel (open or private) with its first members.", "Signed in.", { name: "str!", topic: "str", access: "enum:open|approval", memberIds: "ids" }),
  act(INTERNAL, "updateChannel", "update_channel", "internal", "normal", "update", "Rename a channel, change its topic or who may join.", "A channel admin (or an app admin); changing access needs manage rights.", { id: "id!", name: "str!", topic: "str", access: "enum:open|approval" }, { target: "id", read: CHANNEL_READ }),
  no(INTERNAL, "setChannelIcon", "set_channel_icon", "internal", "Set a channel's photo.", UPLOAD),
  act(INTERNAL, "setChannelPermissions", "set_channel_permissions", "internal", "high", "update", "Change who may edit, post in or add people to a channel, and whether joining needs approval.", "Manage rights on the channel.", { id: "id!", edit: "enum:all|admins", post: "enum:all|admins", add: "enum:all|admins", approval: "bool" }, { target: "id", read: CHANNEL_READ }),
  act(INTERNAL, "setChannelMuted", "set_channel_muted", "internal", "normal", "update", "Mute or unmute a channel for the person.", "Signed in (the person's own setting).", { id: "id!", muted: "bool!" }, { target: "id", read: CHANNEL_READ }),
  act(INTERNAL, "deleteChannel", "delete_channel", "internal", "high", "delete", "Delete an internal channel and its messages.", "Manage rights on the channel.", { id: "id!" }, { target: "id", read: CHANNEL_READ, removal: { what: "the channel, its members, its join requests and every message ever posted in it", undo: "none" } }),
  act(INTERNAL, "joinChannel", "join_channel", "internal", "normal", "update", "Join a channel (or ask to, when it needs approval).", "Signed in; an open channel, or an app admin.", { id: "id!" }, { target: "id", read: CHANNEL_READ }),
  act(INTERNAL, "cancelJoinRequest", "cancel_join_request", "internal", "high", "update", "Withdraw my own request to join a channel.", "Signed in; the person's own request.", { id: "id!" }, { target: "id", read: CHANNEL_READ, removal: { what: "your own request to join this channel", part: "The channel itself, and everyone in it, stays", undo: "ask to join again" } }),
  act(INTERNAL, "leaveChannel", "leave_channel", "internal", "high", "update", "Leave an internal channel.", "Signed in; the person is a member.", { id: "id!" }, { target: "id", read: CHANNEL_READ, removal: { what: "your own membership of this channel — you stop seeing it and its messages", part: "The channel itself, and everyone else in it, stays", undo: "ask to join again (a channel that needs approval has to approve you again)" } }),
  act(INTERNAL, "decideJoinRequest", "decide_join_request", "internal", "high", "update", "Approve someone's request to join a channel (gives access). approve must be true: refusing deletes the request, so it is done in Houzs Connect.", "Manage rights on the channel.", { id: "id!", memberId: "id!", approve: "bool!" }, { target: "id", read: CHANNEL_READ, never: { approve: false } }),
  act(INTERNAL, "addChannelMembers", "add_channel_members", "internal", "normal", "update", "Add colleagues to a channel.", "Add rights on the channel.", { id: "id!", memberIds: "ids!" }, { target: "id", read: CHANNEL_READ }),
  act(INTERNAL, "removeChannelMember", "remove_channel_member", "internal", "high", "update", "Take a colleague out of an internal channel.", "Manage rights on the channel.", { id: "id!", memberId: "id!" }, { target: "id", read: CHANNEL_READ, removal: { what: "the colleague named beside \"Colleague\" from this channel — they stop seeing it and its messages", part: "The channel itself, its messages and everyone else in it stay", undo: "add them again in Houzs Connect" } }),
  act(INTERNAL, "setChannelRole", "set_channel_role", "internal", "high", "update", "Make a colleague a channel admin, or a plain member again.", "Manage rights on the channel.", { id: "id!", memberId: "id!", role: "enum:admin|member!" }, { target: "id", read: CHANNEL_READ }),
  act(INTERNAL, "openDm", "open_dm", "internal", "normal", "create", "Open (or find) a direct-message chat with a colleague.", "Signed in; the colleague in the same company.", { otherId: "id!" }),
  no(INTERNAL, "findConversations", "find_conversations_for_link", "internal", "Find a customer conversation to link in a post.", READ_ONLY),
  act(INTERNAL, "markChannelRead", "mark_channel_read", "internal", "normal", "update", "Mark a channel read for the person.", "Signed in (the person's own read marker).", { channelId: "id!" }, { target: "channelId" }),
  no(SAFETY, "agreeChatRules", "agree_chat_rules", "internal", "Agree to the chat rules.", OWN_CHOICE),
  no(SAFETY, "reportStaff", "report_staff", "internal", "Report a Team chat message or person.", OWN_CHOICE),
  no(SAFETY, "reportAiAnswer", "report_ai_answer", "internal", "Report an AI-written answer.", OWN_CHOICE),
  no(SAFETY, "setBlocked", "block_colleague", "internal", "Block or unblock a person in one-to-one chat.", OWN_CHOICE),
  no(SAFETY, "markReportDone", "close_report", "internal", "Mark a report as dealt with.", OWN_CHOICE),

  // ── System Logs ──
  act(LOGS, "resendMessage", "resend_message", "logs", "normal", "send", "Send a failed outgoing WhatsApp message again (text or template), to the same customer.", "Signed in; message in the person's company; only a FAILED outgoing message.", { messageId: "id!" }, { target: "messageId", openWorld: true }),
  no(LOGS, "closeForPerson", "close_webhook_event", "logs", "Close a delivery a person has dealt with.", LOOKED),

  // ── Payments (money: all high) ──
  act(PAY, "updatePaymentFields", "update_payment_fields", "payments", "high", "update", "Correct a payment slip's amount, reference, method or order number (only while it is To check). Give only what changes; \"\" clears a reference, method or order number.", "\"Confirm payments\"; payment in the person's company; not ERP-locked.", { paymentId: "id!", amount: "str", referenceNo: "str", method: "str", orderRef: "str" }, { target: "paymentId", read: "/payments/:paymentId", caps: ["payments"] }),
  act(PAY, "reviewPayment", "review_payment", "payments", "high", "update", "Confirm, reject or reopen a payment; confirming then sends it to the ERP Sales Order, which can still refuse it.", "\"Confirm payments\"; payment in the person's company; an ERP-locked payment cannot be reopened or rejected.", { paymentId: "id!", status: "enum:VERIFIED|REJECTED|PENDING!" }, { target: "paymentId", read: "/payments/:paymentId", caps: ["payments"], openWorld: true }),
  no(PAY, "markPaymentKeyed", "mark_payment_keyed", "payments", "Mark a payment as keyed in the ERP by hand, or take the mark back.", LOOKED),
  no(PAY, "findPaymentContacts", "find_payment_contacts", "payments", "Contacts for the Record payment picker.", READ_ONLY),
  act(PAY, "recordPayment", "record_payment", "payments", "high", "create", "Record a payment by hand (bank transfer, cash); it is saved in Connect only: without a slip image it does not reach the ERP.", "\"Confirm payments\"; the contact in the person's company.", { contactId: "id!", amount: "str!", method: "str", referenceNo: "str", orderRef: "str", confirmed: "bool" }, { target: "contactId", caps: ["payments"], openWorld: true }),

  // ── Search ──
  no(SEARCH, "globalSearch", "global_search", "inbox", "The top bar's search.", READ_ONLY),

  // ── Settings: access, roles, team (people and permissions: all high) ──
  no(ACCESS, "fetchAccess", "fetch_access", "settings", "Settings → Access: who opens which module.", READ_ONLY),
// Changing what a person may see and do: the owner's standing rule for all
// three systems is that such an action is offered ONLY where the connector can
// read the page it changes first, so the card shows what the person has NOW
// next to what they would have. Before 2026-12-23 every one of these was open
// at high tier with NO before-read at all, so the card said only
// `on: (not shown) -> false`, and reset_module_access showed no change lines
// whatsoever. The ones with a page now read it; the ones with no page are shut.
  act(ACCESS, "toggleModule", "toggle_module_access", "settings", "high", "update", "Turn one module on or off for one person (Settings → Access).", "Super Admin only.", { email: "email!", module: "str!", on: "bool!" }, { target: "email", read: "/settings/access[people:email]", role: "super" }),
  act(ACCESS, "resetAccess", "reset_module_access", "settings", "high", "update", "Put one person's modules back to their role's default (any module turned on or off just for them is dropped).", "Super Admin only.", { email: "email!" }, { target: "email", read: "/settings/access[people:email]", role: "super" }),
  act(ROLES, "setPermission", "set_role_permission", "settings", "high", "update", "Allow or forbid a capability for a role in this company (Settings → Roles).", "\"Manage system\" (Super Admin).", { role: "str!", capability: "str!", allowed: "bool!" }, { target: "role", read: "/settings/roles", caps: ["manageSys"] }),
  no(TEAM, "fetchTeam", "fetch_team", "settings", "Settings → Team list.", READ_ONLY),
  // Closed again on 2026-12-23: which OTHER companies a person may open is on no
  // page the connector can read, so the card could never show what they have now.
  no(TEAM, "toggleAccess", "toggle_company_access", "settings", "Give or take away a person's access to a company.", NO_PAGE_TO_READ),
  act(TEAM, "setRoleForm", "set_member_role", "settings", "high", "update", "Change a person's role (their role decides what they may do).", "Owner / Admin; granting or removing Super Admin is a Super Admin's call; the last Super Admin stays.", { email: "email!", role: "str!" }, { target: "email", read: "/settings/team[people:email]", role: "admin" }),
  no(TEAM, "signOutPerson", "sign_out_person", "settings", "Sign one person out on every device and AI app.", SIGN_IN_RULE),
  act(TEAM, "removeAccess", "remove_member_access", "settings", "high", "update", "Take away a person's access to Houzs Connect (they are signed out everywhere).", "Super Admin; an owner / admin only for someone wholly in their own company, never a Super Admin.", { email: "email!" }, { target: "email", read: "/settings/team[people:email]", role: "admin", removal: { what: "this person's access to Houzs Connect — every session of theirs ends at once and they cannot sign in again", part: "Their record stays on the Team page, and nothing they wrote is deleted", undo: "give it back with restore_member_access", typed: "email" } }),
  act(TEAM, "restoreAccess", "restore_member_access", "settings", "high", "update", "Give a removed person their access back.", "Super Admin; an owner / admin only for someone wholly in their own company, never a Super Admin or a Super Admin's removal.", { email: "email!" }, { target: "email", read: "/settings/team[people:email]", role: "admin" }),
  act(TEAM, "setOrg", "set_member_org", "settings", "high", "update", "Change a person's department, division or manager (decides which chats they and their managers see).", "Super Admin only; ERP-synced people are changed in the ERP.", { email: "email!", department: "str", division: "str", reportsTo: "str" }, { target: "email", read: "/settings/team[people:email]", role: "super" }),
  act(TEAMPHOTO, "uploadPhotoFor", "upload_member_photo", "settings", "high", "update", "Set a colleague's photo; it replaces the one they have.", "Owner or admin.", { email: "email!", fileId: "id!" }, { target: "email", read: "/settings/team[people:email]", role: "admin", file: { use: "photo" } }),
  act(TEAMPHOTO, "removePhotoFor", "remove_member_photo", "settings", "high", "update", "Take a colleague's photo off.", "\"Manage settings\"; the colleague in the person's company.", { email: "email!" }, { target: "email", read: "/settings/team[people:email]", caps: ["settings"], removal: { what: "the colleague's photo", part: "Their record, role and access stay exactly as they are", undo: "set a photo again" } }),
  no(STAGING, "createStagingLogin", "create_staging_login", "settings", "Create a staging-only sign-in.", "Staging / test endpoint that creates a sign-in."),
  // The three sign-up decisions are closed on the same rule: a pending request is
  // on no page the connector can read, and final approval hands out a role and
  // access to whole companies. They are decided on the Team page.
  no(TEAMREQ, "approveAsManager", "approve_access_request_manager", "settings", "Approve a sign-up request as the department manager (first step).", NO_PAGE_TO_READ),
  no(TEAMREQ, "approveFinal", "approve_access_request_final", "settings", "Give final approval to a sign-up request: the person gets a role and access to the chosen companies.", NO_PAGE_TO_READ),
  no(TEAMREQ, "rejectRequest", "reject_access_request", "settings", "Refuse a sign-up request.", NO_PAGE_TO_READ),
  // Closed again on 2026-12-23: it rewrites every person, department and
  // reporting line in the company at once, and there is nothing one card could
  // show as "before". It runs by itself once a day anyway (smoke-erp-org-daily).
  no(SYNC, "syncFromErp", "sync_org_from_erp", "settings", "Pull people, departments and reporting lines from the Houzs ERP now.", NO_PAGE_TO_READ),

  // ── Settings: inbox setup ──
  act(SETTINGS, "addQuickReply", "add_quick_reply", "settings", "normal", "create", "Add a quick reply (/shortcut and its text).", "Signed in; Settings module; saved in the person's company.", { shortcut: "str!", body: "text!" }),
  act(SETTINGS, "deleteQuickReply", "delete_quick_reply", "settings", "high", "delete", "Delete a quick reply.", "\"Manage settings\"; the quick reply in the person's company.", { id: "id!" }, { target: "id", read: "/settings/library[quickReplies]", caps: ["settings"], removal: { what: "the quick reply (its shortcut stops working in the composer)", undo: "add it again on Settings → Library" } }),
  act(SETTINGS, "addContactField", "add_contact_field", "settings", "high", "create", "Add a custom contact field.", "Signed in; Settings module; saved in the person's company.", { name: "str!", key: "str", type: "str" }),
  act(SETTINGS, "deleteContactField", "delete_contact_field", "settings", "high", "delete", "Delete a custom contact field.", "\"Manage settings\"; the field in the person's company.", { id: "id!" }, { target: "id", read: "/settings/library[contactFields]", caps: ["settings"], removal: { what: "the custom contact field, and its value on every contact that has one (a template that fills a {{n}} from it stops filling)", undo: "none" } }),
  act(SETTINGS, "addTag", "add_tag", "settings", "normal", "create", "Add a tag (Settings → Tags).", "Signed in; Settings module; saved in the person's company.", { name: "str!", color: "str" }),
  act(SETTINGS, "deleteTag", "delete_tag", "settings", "high", "delete", "Delete a tag (Settings → Library) and take it off every contact and chat.", "\"Manage settings\"; the tag in the person's tag list.", { id: "id!" }, { target: "id", read: "/tags[tags]", caps: ["settings"], removal: { what: "the tag itself, and the tag on every contact and chat that carries it (the count below is how many contacts carry it); any campaign or drip that picks its audience by this tag stops matching", undo: "none" } }),
  act(AUTOASSIGN, "saveAutoAssign", "save_auto_assign", "settings", "normal", "update", "Turn round-robin auto-assignment on or off, and for which department.", "Owner / Admin.", { enabled: "bool!", departmentId: "str" }, { role: "admin", read: "/settings/auto-assign" }),
  act(AUTOREPLY, "saveAutoReplies", "save_auto_replies", "settings", "high", "update", "Change the automatic replies (welcome, away, outside hours).", "Owner / Admin.", { settings: "obj!" }, { role: "admin", read: "/settings/auto-replies" }),
  no(DEV, "newApiKey", "new_api_key", "settings", "Create an API key (shown once).", "Creates a secret token: a token is never minted or shown through the AI chat."),
  // Closed again on 2026-12-23: no page lists the keys (a key is never shown at
  // all), so the card could not say which integration stops working.
  no(DEV, "revokeApiKey", "revoke_api_key", "settings", "Revoke an API key (whatever uses it stops working).", NO_PAGE_TO_READ),
  no(INTEG, "testReceiptAi", "test_receipt_ai", "settings", "Test the receipt-reading AI service.", "A connectivity test that calls the outside receipt-reading AI service and changes nothing; whether that service is on is read through /settings/integrations."),

  // ── Settings: WhatsApp numbers (Meta; admin) ──
  no(NUMBERS, "fetchNumbers", "fetch_numbers", "settings", "The WhatsApp numbers list.", READ_ONLY),
  act(NUMBERS, "addPhoneNumber", "add_phone_number", "settings", "high", "create", "Add a WhatsApp number to the business account at Meta.", "Super Admin only (one WhatsApp account for every company).", { cc: "str!", phoneNumber: "str!", verifiedName: "str!" }, { role: "super", openWorld: true }),
  no(NUMBERS, "sendVerificationCode", "send_number_verification_code", "settings", "Ask Meta for a number's verification code.", "Part of a verification-code (OTP) sign-up flow: codes are credentials."),
  no(NUMBERS, "confirmVerificationCode", "confirm_number_verification_code", "settings", "Enter a number's verification code.", "Takes a verification code (OTP): a credential is never typed through the AI chat."),
  no(NUMBERS, "registerForCloudApi", "register_number_cloud_api", "settings", "Register a number for the Cloud API with its two-step PIN.", "Takes the number's two-step PIN: a credential is never typed through the AI chat."),
  act(NUMBERS, "releaseFromCloudApi", "release_number_cloud_api", "settings", "high", "update", "Release a number from the Cloud API (it stops sending and receiving here).", "Super Admin, or an owner / admin of the company the number is assigned to (one WhatsApp account for every company).", { phoneId: "id!" }, { target: "phoneId", read: "/settings/numbers/:phoneId", role: "admin", openWorld: true }),
  act(NUMBERS, "assignNumberToCompany", "assign_number_to_company", "settings", "high", "update", "Choose which company a WhatsApp number's chats land in.", "Super Admin only; the number on this business account.", { phoneId: "id!", target: "obj!" }, { target: "phoneId", read: "/settings/numbers/:phoneId", role: "super" }),
  no(PROFILE_WA, "loadBusinessProfile", "load_business_profile", "settings", "A number's WhatsApp business profile.", READ_ONLY),
  act(PROFILE_WA, "saveBusinessProfile", "save_business_profile", "settings", "high", "update", "Change a number's public WhatsApp business profile at Meta. What is not named stays as it is.", "Super Admin, or an owner / admin of the company the number is assigned to (one WhatsApp account for every company).", { phoneId: "id!", about: "text", address: "text", description: "text", email: "str", websites: "arr", vertical: "str" }, { target: "phoneId", read: "/settings/numbers/:phoneId", role: "admin", openWorld: true }),
  no(PROFILE_WA, "uploadBusinessPhoto", "upload_business_photo", "settings", "Upload a number's profile photo.", UPLOAD),
  act(PROFILE_WA, "submitDisplayName", "submit_display_name", "settings", "high", "update", "Ask Meta to change a number's display name (Meta reviews it).", "Super Admin, or an owner / admin of the company the number is assigned to (one WhatsApp account for every company).", { phoneId: "id!", name: "str!" }, { target: "phoneId", read: "/settings/numbers/:phoneId", role: "admin", openWorld: true }),

  // ── Settings: WhatsApp templates (at Meta) ──
  no(TEMPL, "fetchTemplates", "fetch_templates", "settings", "The template list from Meta.", READ_ONLY),
  act(TEMPL, "submitTemplate", "submit_template", "settings", "high", "create", "Submit a new WhatsApp message template to Meta for approval.", "The Settings module and \"Manage settings\".", { draft: "obj!" }, { openWorld: true, caps: ["settings"] }),
  act(TEMPL, "submitTemplateWithBinding", "submit_template_with_binding", "settings", "high", "create", "Submit a template to Meta and save which contact fields fill its {{n}}.", "The Settings module and \"Manage settings\".", { payload: "obj!" }, { openWorld: true, caps: ["settings"] }),
  no(TEMPL, "submitMediaHeaderTemplate", "submit_media_header_template", "settings", "Submit a template with a header file.", UPLOAD),
  no(TEMPL, "setTemplateHeaderFile", "set_template_header_file", "settings", "Change a template's header file.", UPLOAD),
  no(TEMPL, "templateCurl", "template_curl", "settings", "Show a template as a curl command.", READ_ONLY),
  act(TEMPL, "saveBindingAction", "save_template_binding", "settings", "high", "update", "Save which contact fields fill a template's {{n}}.", "Signed in with the Settings module.", { templateName: "str!", language: "str!", bindings: "arr!" }, { target: "templateName" }),
  act(TEMPL, "setTemplateOwnerAction", "set_template_owner", "settings", "high", "update", "Set which company a template belongs to (or none = shared).", "\"Manage settings\"; the template is the person's company's and stays it or becomes shared (Super Admin: any).", { templateName: "str!", owner: "str" }, { target: "templateName", caps: ["settings"] }),
  act(TEMPL, "editTemplateAction", "edit_template", "settings", "high", "update", "Edit a template at Meta (Meta reviews it again). What is not named stays as it is.", "\"Manage settings\"; the template is the person's company's (shared ones: Super Admin).", { templateId: "id!", header: "text", body: "text", footer: "text", buttons: "arr", examples: "arr", bindings: "arr" }, { target: "templateId", read: "/settings/templates/:templateId", openWorld: true, caps: ["settings"] }),
  act(TEMPL, "removeTemplate", "remove_template", "settings", "high", "delete", "Delete a WhatsApp template at Meta (every language of that name).", "\"Manage settings\"; the template is the person's company's (a shared template is a Super Admin's).", { name: "str!" }, { target: "name", read: "/settings/templates[templates:name]", caps: ["settings"], openWorld: true, removal: { what: "the template at Meta — EVERY language of that name, not only the one shown below; any campaign, drip or automation that sends it stops sending", undo: "none", typed: "name" } }),
  act(TEMPL, "submitStarterSet", "submit_starter_templates", "settings", "high", "create", "Submit the starter set of templates to Meta.", "The Settings module and \"Manage settings\".", {}, { read: "/settings/templates/new", openWorld: true, caps: ["settings"] }),
  act(TEMPL, "syncTemplates", "sync_templates", "settings", "normal", "update", "Refresh the template list from Meta.", "Signed in with the Settings module.", {}),
  no(TEMPL, "submitCarouselTemplate", "submit_carousel_template", "settings", "Submit a carousel template with card images.", UPLOAD),

  // ── The AI Connector's own page (never through itself) ──
  no(AIC, "requestMcpAccess", "request_mcp_access", "system", "Ask for AI Connector access.", CONNECTOR),
  no(AIC, "disconnectMyApp", "disconnect_my_app", "system", "Disconnect one of my AI apps.", CONNECTOR),
  no(AIC, "decideMcpRequest", "decide_mcp_request", "system", "Approve / refuse an AI Connector request.", CONNECTOR),
  no(AIC, "turnOnMcp", "turn_on_mcp", "system", "Turn the AI Connector on for a person.", CONNECTOR),
  no(AIC, "removeMcpAccess", "remove_mcp_access", "system", "Take a person's AI Connector access away.", CONNECTOR),
  no(AIC, "disconnectConnection", "disconnect_connection", "system", "Disconnect one AI app.", CONNECTOR),
  no(AIC, "disconnectPerson", "disconnect_person", "system", "Disconnect all of a person's AI apps.", CONNECTOR),
  no(AIC, "setMcpActionSwitch", "set_mcp_action_switch", "system", "Turn an AI action switch on or off.", CONNECTOR),
  no(AIC, "leakCheck", "mcp_leak_check", "system", "Run the AI Connector leak check.", CONNECTOR),
  no(AIC, "saveMyBriefSettings", "save_my_brief_settings", "system", "My morning brief / alerts settings.", CONNECTOR),
  no(AIC, "previewMyBrief", "preview_my_brief", "system", "Preview my morning brief.", CONNECTOR),

  // ── The person's own settings ──
  act(MYPHOTO, "uploadMyPhoto", "upload_my_photo", "account", "high", "update", "Set my own photo; it replaces the one I have.", "Signed in (the person's own profile).", { fileId: "id!" }, { read: "/settings/profile", file: { use: "photo" } }),
  act(MYPHOTO, "removeMyPhoto", "remove_my_photo", "account", "high", "update", "Take my own photo off.", "Signed in (the person's own profile).", {}, { read: "/settings/profile", removal: { what: "your own photo", part: "Your profile, role and access stay exactly as they are", undo: "set a photo again" } }),
  act(NOTIFY, "setNotifyPref", "set_notify_pref", "account", "normal", "update", "Turn one kind of notification on or off for the person. Only browser alerts are sent; nothing is emailed.", "Signed in (their own preference).", { kind: "str!", channel: "enum:browser|email!", on: "bool!" }, { read: "/settings/notifications" }),
  no(NOTIFY, "checkNotices", "check_notices", "account", "New notices since a time.", READ_ONLY),
  no(NOTIFY, "recentNotices", "recent_notices", "account", "Recent notices.", READ_ONLY),
  no(PRESENCE, "pingPresence", "ping_presence", "account", "The browser's online heartbeat.", "Internal heartbeat the open page sends every minute; not a user action."),
  no(PRESENCE, "teamPresence", "team_presence", "account", "Who is online.", READ_ONLY),

  // ── Sign-in and company switching ──
  no(COMPANY, "switchCompany", "switch_company", "system", "Switch to another company.", SESSION),
  no(COMPANY, "createCompany", "create_company", "system", "Create a company and switch into it.", "Creates a new company (another tenant, outside the company the person connected from) and signs the creator into it: a sign-in / session change. A Super Admin does it from the company switcher."),
  no(LOGINAS, "logInAs", "log_in_as", "system", "Open Connect as another person for up to an hour.", SIGN_IN_RULE),
  no(LOGINAS, "backToMyAccount", "back_to_my_account", "system", "Leave \"Log in as\" and go back to my own account.", SESSION),
  no(LOGIN, "login", "login", "system", "Sign in.", "Sign-in endpoint."),
  no(LOGIN, "logout", "logout", "system", "Sign out.", "Sign-out endpoint."),
  no(SECURITY, "signOutAll", "sign_out_everywhere", "system", "Sign me out on every device and AI app.", "Sign-out endpoint."),
  no(LOGINREQ, "submitAccessRequest", "submit_access_request", "system", "Ask for an account (before sign-in).", "Public sign-up request, made before sign-in."),

  // ── Route handlers (src/app/api) ──
  route("POST", "/api/admin/sync-org", "api_admin_sync_org", "system", "excluded", "none", "Mirror the ERP org chart (ops).", "x-sync-token shared secret.", {}, { reason: "Internal ops endpoint behind a shared secret header, not a person's session." }),
  route("POST", "/api/ai-connector/admin/actions/all", "set_all_mcp_action_switches", "system", "excluded", "none", "Turn every AI action switch on or off at once.", "Connector admin (Super Admin), from Houzs Connect's own page.", {}, { reason: CONNECTOR }),
  route("POST", "/api/erp/password-changed", "api_erp_password_changed", "system", "excluded", "none", "Hookka or Conts says an account's password changed: its sessions end here.", "That ERP's sign-in key.", {}, { reason: "Called by the ERPs, not a person's session." }),
  route("POST", "/api/cron", "api_cron", "system", "excluded", "none", "The scheduler tick.", "Cron secret.", {}, { reason: "Cron endpoint." }),
  route("POST", "/api/demo/reply", "api_demo_reply", "system", "excluded", "none", "DEMO: fake a customer's reply.", "Signed in; refused in LIVE.", {}, { reason: "Demo / test endpoint (refused in LIVE)." }),
  route("POST", "/api/page-speed", "api_page_speed", "system", "excluded", "none", "Page timings from the browser.", "Signed in.", {}, { reason: "Internal telemetry, not a person's action." }),
  route("POST", "/api/screen-errors", "api_screen_errors", "system", "excluded", "none", "A screen that failed in the browser.", "Signed in.", {}, { reason: "Internal telemetry, not a person's action." }),
  route("POST", "/api/it-support/account-removal", "api_it_support_account_removal", "it_support", "excluded", "none", "Ask IT to remove the person's own account.", "Signed in.", {}, { reason: "Only the person's own press in Connect asks for their account to be removed." }),
  route("POST", "/api/it-support/tickets", "it_support_create_ticket", "it_support", "normal", "create", "Report a problem to IT (title, description, kind, urgency); files are not sent this way.", "Signed in (the IT Hub link checks the person).", { title: "str!", description: "text", type: "str", priority: "str", occurred_at: "str", page_url: "str", module: "str" }),
  route("POST", "/api/it-support/tickets/[code]/replies", "it_support_reply_ticket", "it_support", "normal", "create", "Reply to one of the person's IT requests (text only).", "Signed in; the person's own request at the IT Hub.", { code: "str!", body: "text!" }, { target: "code" }),
  route("POST", "/api/it-support/tickets/[code]/confirm", "it_support_confirm_fixed", "it_support", "normal", "update", "Confirm an IT request is fixed (Done -> Closed).", "Signed in; the person's own request at the IT Hub.", { code: "str!" }, { target: "code" }),
  route("POST", "/api/mcp/oauth/authorize", "api_mcp_oauth_authorize", "system", "excluded", "none", "AI Connector sign-in (OAuth).", "-", {}, { reason: "OAuth endpoint of the connector itself." }),
  route("POST", "/api/mcp/oauth/register", "api_mcp_oauth_register", "system", "excluded", "none", "AI Connector client registration (OAuth).", "-", {}, { reason: "OAuth endpoint of the connector itself." }),
  route("POST", "/api/mcp/oauth/token", "api_mcp_oauth_token", "system", "excluded", "none", "AI Connector tokens (OAuth).", "-", {}, { reason: "Token endpoint of the connector itself." }),
  route("POST", "/api/mcp", "api_mcp", "system", "excluded", "none", "The AI Connector (MCP) itself.", "Connector token.", {}, { reason: "The MCP endpoint itself." }),
  route("DELETE", "/api/mcp", "api_mcp_delete", "system", "excluded", "none", "The AI Connector (MCP) session end (always 405).", "-", {}, { reason: "The MCP endpoint itself." }),
  route("POST", "/api/v1/messages", "api_v1_messages", "system", "excluded", "none", "Send a template through the REST API.", "A company API key (hc_).", {}, { reason: "API-key integration endpoint, not a person's session; the same send is send_template_message / start_conversation." }),
  route("POST", "/api/webhooks/driver", "api_webhook_driver", "system", "excluded", "none", "Driver app webhook.", "Shared secret.", {}, { reason: "Third-party webhook." }),
  route("POST", "/api/webhooks/erp", "api_webhook_erp", "system", "excluded", "none", "ERP webhook.", "Shared secret.", {}, { reason: "Third-party webhook." }),
  route("POST", "/api/webhooks/whatsapp", "api_webhook_whatsapp", "system", "excluded", "none", "WhatsApp (Meta) webhook.", "Meta signature.", {}, { reason: "Third-party webhook." }),
];

// ── lookups ──────────────────────────────────────────────────────────────────

// The red line last: an entry named in MUST_NEVER_OPEN is excluded again here,
// whatever its line above says (lib/mcp/red-line.ts).
for (const [i, e] of applyRedLine(WRITE_CATALOG).entries()) WRITE_CATALOG[i] = e;

const BY_ID = new Map(WRITE_CATALOG.map((e) => [e.id, e]));
export const catalogEntry = (id: unknown): WriteEntry | null => (typeof id === "string" ? (BY_ID.get(id) ?? null) : null);

/** The modules that have a switch (every module with at least one offered write). */
export const WRITE_MODULES: WriteModule[] = [...new Set(WRITE_CATALOG.filter((e) => e.tier !== "excluded").map((e) => e.module))];

/** The Connect modules a person needs for an entry (any one of). Empty = none (their own settings, IT Support). */
export function entryModules(e: WriteEntry): Module[] {
  if (e.modules) return e.modules;
  return CONNECT_MODULES.includes(e.module) ? [e.module as Module] : [];
}

/** The counts the PR body and the admin page show. */
export function catalogCounts(list: WriteEntry[] = WRITE_CATALOG) {
  const by = (t: Tier) => list.filter((e) => e.tier === t).length;
  const perModule: Record<string, { normal: number; high: number; excluded: number }> = {};
  for (const e of list) {
    perModule[e.module] ??= { normal: 0, high: 0, excluded: 0 };
    perModule[e.module][e.tier]++;
  }
  return {
    total: list.length,
    serverActions: list.filter((e) => e.kind === "server_action").length,
    routes: list.filter((e) => e.kind === "route").length,
    normal: by("normal"),
    high: by("high"),
    excluded: by("excluded"),
    perModule,
  };
}

// ── never delete (owner rule) ───────────────────────────────────────────────
// Words that mean a record goes away or out of sight. Matched anywhere in a path
// ("action:<file>#<export>" for a server action) or an action id, so a value
// that holds one is refused too (the safe side). "unarchive" / "unhide" bring a
// record back and are not matched.
const DELETE_WORDS = /delete|remove|trash|discard|(?<!un)archive|(?<!un)hide|hidden|purge|destroy|erase|wipe|dispos(?:e|al)/i;
/** Body keys that delete or hide a record: deleted, is_trashed, archivedAt, hidden, remove, … */
export const DELETE_FLAG_KEY = /^(is_?)?(deleted?|trash(ed)?|archived?|removed?|discard(ed)?|hidden|hide|purged?|disposed?)(_?at)?$/i;
const DELETE_STATES = new Set(["deleted", "trashed", "archived", "removed", "discarded", "hidden", "purged", "disposed"]);

function deleteFlagIn(node: unknown, depth = 0): string | null {
  if (depth > 8 || node === null || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const element of node) {
      const found = deleteFlagIn(element, depth + 1);
      if (found) return found;
    }
    return null;
  }
  for (const [key, v] of Object.entries(node as Record<string, unknown>)) {
    const truthy = v !== null && v !== undefined && v !== false && v !== 0 && v !== "" && v !== "0" && v !== "false";
    if (DELETE_FLAG_KEY.test(key) && truthy) return key;
    if (/^(visible|is_?visible|shown)$/i.test(key) && (v === false || v === 0 || v === "false")) return key;
    if (/^(status|state)$/i.test(key) && typeof v === "string" && DELETE_STATES.has(v.trim().toLowerCase())) return `${key}: ${v}`;
    // A step that removes (an automation's remove_tag / remove_from_drip node), or an outside call with HTTP DELETE.
    if (/^(type|kind|action|op|nodeType)$/i.test(key) && typeof v === "string" && DELETE_WORDS.test(v)) return `${key}: ${v}`;
    if (/^method$/i.test(key) && typeof v === "string" && v.trim().toUpperCase() === "DELETE") return `${key}: ${v}`;
    const found = deleteFlagIn(v, depth + 1);
    if (found) return found;
  }
  return null;
}

/**
 * True for any entry that removes something and has NO removal card, whatever
 * its tier says. An entry with `removal` set is shown to the person field by
 * field and approved by them in the app, so it is not refused here.
 */
export function isDeleteEntry(e: WriteEntry): boolean {
  if (e.removal) return false;
  if (e.method === "DELETE" || e.effect === "delete") return true;
  if (DELETE_WORDS.test(e.id) || DELETE_WORDS.test(e.path)) return true;
  return Object.keys(e.body).some((key) => DELETE_FLAG_KEY.test(key));
}

/** The run-time refusal: method DELETE, a delete word in the path, a delete / hide flag in the body, or one of the entry's `never` values. */
export function neverDeleteRefusal(method: string, path: string, body?: unknown, never?: Record<string, unknown>): string | null {
  if (method.toUpperCase() === "DELETE") return `Not done: ${NEVER_DELETE_REASON}.`;
  const word = path.match(DELETE_WORDS);
  if (word) return `Not done: ${NEVER_DELETE_REASON}.`;
  const deleteFlag = deleteFlagIn(body);
  if (deleteFlag) return `Not done: ${NEVER_DELETE_REASON}.`;
  if (never && body && typeof body === "object") {
    const given = body as Record<string, unknown>;
    const hit = Object.entries(never).find(([key, v]) => given[key] === v);
    if (hit) return `Not done: ${NEVER_DELETE_REASON} (${label(hit[0])} would delete or remove).`;
  }
  return null;
}

/** The never-delete rule on one entry and its changes. */
export function entryDeleteRefusal(e: WriteEntry, changes?: unknown): string | null {
  const credential = credentialRefusal(changes);
  if (credential) return credential;
  if (isDeleteEntry(e)) return `This is never done through the AI Connector: ${NEVER_DELETE_REASON}.`;
  const given = changes && typeof changes === "object" ? (changes as Record<string, unknown>) : {};
  const emptied = (e.nonEmpty ?? []).find((key) => Array.isArray(given[key]) && (given[key] as unknown[]).length === 0);
  if (emptied) return `Not done: ${NEVER_DELETE_REASON} (an empty list of ${label(emptied).toLowerCase()} would delete every existing one).`;
  // A carded removal is MEANT to remove its own record: the word in its own id
  // and path, and the flag it sends, are the point of it. Everything the entry
  // does NOT declare — a delete flag the AI invented, an HTTP DELETE inside a
  // call it makes — is still refused.
  if (e.removal) return neverDeleteRefusal("POST", "", stripDeclared(e, changes), e.never);
  return neverDeleteRefusal(e.method, e.path, changes, e.never);
}

/** The changes without the keys the entry's own fence declares: what is left is what the AI added. */
function stripDeclared(e: WriteEntry, changes: unknown): unknown {
  if (!changes || typeof changes !== "object" || Array.isArray(changes)) return changes;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(changes as Record<string, unknown>)) if (!(k in e.body)) out[k] = v;
  return out;
}

// ── the write fence ─────────────────────────────────────────────────────────

const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_TEXT = 4096;
const MAX_STR = 300;
const MAX_JSON = 100_000;

export type Changes = Record<string, unknown>;

/** Does one value fit its shape? */
function fits(shape: string, v: unknown): boolean {
  if (shape.startsWith("enum:")) return typeof v === "string" && shape.slice(5).split("|").includes(v);
  switch (shape) {
    case "id":
      return typeof v === "string" && SAFE_ID.test(v);
    case "ids":
      return Array.isArray(v) && v.length > 0 && v.length <= 500 && v.every((x) => typeof x === "string" && SAFE_ID.test(x));
    case "text":
      return typeof v === "string" && v.length <= MAX_TEXT;
    case "str":
      return typeof v === "string" && v.length <= MAX_STR;
    case "email":
      return typeof v === "string" && v.length <= MAX_STR && /^[^\s@]+@[^\s@]+$/.test(v);
    case "num":
      return (typeof v === "number" && Number.isFinite(v)) || (typeof v === "string" && /^-?\d+(\.\d+)?$/.test(v.trim()));
    case "bool":
      return typeof v === "boolean";
    case "obj":
      return !!v && typeof v === "object" && !Array.isArray(v) && JSON.stringify(v).length <= MAX_JSON;
    case "arr":
      return Array.isArray(v) && JSON.stringify(v).length <= MAX_JSON;
    default:
      return false;
  }
}

/** Plain words for a shape, for list_write_actions and refusals. */
export function shapeWords(spec: string): string {
  const shape = spec.replace(/!$/, "");
  if (shape.startsWith("enum:")) return `one of ${shape.slice(5).split("|").join(", ")}`;
  return (
    { id: "an id", ids: "a list of ids (1-500)", text: `text (at most ${MAX_TEXT} characters)`, str: `short text (at most ${MAX_STR} characters)`, email: "an email address", num: "a number", bool: "true or false", obj: "an object", arr: "a list" } as Record<string, string>
  )[shape] ?? shape;
}

/**
 * The write fence: only the entry's keys, each in its shape, every required
 * key present. Returns the cleaned changes, or what is wrong in plain words.
 */
export function validateChanges(e: WriteEntry, raw: unknown): { ok: true; changes: Changes } | { ok: false; error: string } {
  if (e.tier === "excluded") return { ok: false, error: "This is never done through the AI Connector. Do it in Houzs Connect." };
  const neverDelete = entryDeleteRefusal(e, raw);
  if (neverDelete) return { ok: false, error: neverDelete };
  if (raw !== undefined && raw !== null && (typeof raw !== "object" || Array.isArray(raw))) return { ok: false, error: "Say what to change and its new value." };
  const given = (raw ?? {}) as Changes;
  const unknown = Object.keys(given).filter((k) => !(k in e.body));
  if (unknown.length) return { ok: false, error: `This change does not take ${unknown.map(label).join(", ")}. It takes: ${Object.keys(e.body).map(label).join(", ") || "nothing"}.` };
  const changes: Changes = {};
  for (const [k, spec] of Object.entries(e.body)) {
    const required = spec.endsWith("!");
    const v = given[k];
    if (v === undefined || v === null || v === "") {
      if (required) return { ok: false, error: `Give the ${label(k).toLowerCase()} (${shapeWords(spec)}).` };
      if (v === null || v === "") changes[k] = v;
      continue;
    }
    const value = typeof v === "string" ? v.trim() : v;
    if (!fits(spec.replace(/!$/, ""), value)) return { ok: false, error: `${label(k)} must be ${shapeWords(spec)}.` };
    changes[k] = value;
  }
  if (hasLiteralBinding(changes)) {
    return { ok: false, error: 'A template variable with fixed text (source "literal") cannot be set through the AI Connector: map it to a contact field, or set it in Houzs Connect yourself.' };
  }
  return { ok: true, changes };
}

/**
 * Re-review of #266: a template binding whose source is "literal" puts typed
 * text into every message a campaign, drip or broadcast sends. Text the AI wrote
 * must never become customer-facing that way, so the fence refuses it anywhere
 * in a change (bindings, a campaign spec, a template payload, drip steps).
 */
export function hasLiteralBinding(v: unknown, depth = 0): boolean {
  if (depth > 8 || v === null || typeof v !== "object") return false;
  if (Array.isArray(v)) return v.some((x) => hasLiteralBinding(x, depth + 1));
  const o = v as Record<string, unknown>;
  // asBindings reads String(source), so ["literal"] is a literal too.
  if (String(o.source ?? "").trim().toLowerCase() === "literal") return true;
  return Object.values(o).some((x) => hasLiteralBinding(x, depth + 1));
}

// ── the record "before" ─────────────────────────────────────────────────────

export type ReadPlan = { path: string; pick: { rowsKey: string; key: string; id: string } | null };

/**
 * The catalogue read for an entry and these changes, or null (no read for this
 * write). A list read is written "/path[rowsKey]" (the row is found by its id)
 * or "/path[rowsKey:matchKey]" when the row is named by something else — the
 * Access, Team and Roles pages list people by `email`, which is how the
 * actions on them name their target, so without this they had no before-read
 * at all and their card said only `on: (not shown) → false`.
 */
export function readPlan(e: WriteEntry, changes: Changes): ReadPlan | null {
  if (!e.read) return null;
  const list = e.read.match(/^(\/[^[]+)\[(\w+)(?::(\w+))?\]$/);
  if (list) {
    const id = e.target ? changes[e.target] : undefined;
    const key = list[3] ?? "id";
    // An email is not a SAFE_ID; any match value must still be a non-blank,
    // bounded string (see pickRow: a blank one used to match the first row
    // whose key is empty — the wrong row — and pin it as the record).
    const ok = typeof id === "string" && id.trim() !== "" && id.length <= 200 && (key === "id" ? SAFE_ID.test(id) : !/[\s<>]/.test(id));
    if (!ok) return null;
    return { path: list[1], pick: { rowsKey: list[2], key, id } };
  }
  let missing = false;
  const path = e.read.replace(/:(\w+)/g, (_, k: string) => {
    const v = changes[k];
    if (typeof v !== "string" || !SAFE_ID.test(v)) missing = true;
    return encodeURIComponent(String(v ?? ""));
  });
  return missing ? null : { path, pick: null };
}

/**
 * The row a list read picked, or null.
 *
 * A BLANK match value never picks a row. Without that line, a removal whose id
 * never reached the changes matched the first row whose own key is empty — a
 * different record from the one the person asked about — and the card then
 * showed that row as the one being removed (defect 5 of the Houzs ERP
 * pre-merge review; proven here against a list whose first row had id "").
 * Matching is exact, and on `pick.key` (id by default, e.g. email on the
 * Access / Team / Roles pages).
 */
export function pickRow(body: unknown, pick: NonNullable<ReadPlan["pick"]>): Record<string, unknown> | null {
  if (typeof pick.id !== "string" || pick.id.trim() === "") return null;
  const rows = body && typeof body === "object" ? (body as Record<string, unknown>)[pick.rowsKey] : null;
  if (!Array.isArray(rows)) return null;
  const want = pick.key === "email" ? pick.id.trim().toLowerCase() : pick.id;
  const got = (r: Record<string, unknown>) => (pick.key === "email" ? String(r[pick.key] ?? "").trim().toLowerCase() : r[pick.key]);
  return (rows.find((r) => r && typeof r === "object" && got(r as Record<string, unknown>) === want) as Record<string, unknown>) ?? null;
}

/**
 * What of the record the diff shows and the staleness check compares: the
 * record's own fields, without lists that move on their own (a conversation's
 * message history stays out, its newest message from us is kept, so a
 * colleague's reply after the proposal makes it stale).
 */
export function beforeView(path: string, body: unknown): Record<string, unknown> | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  if (/^\/conversations\/[^/]+$/.test(path)) {
    const msgs = Array.isArray(b.messages) ? (b.messages as Record<string, unknown>[]) : [];
    const ours = [...msgs].reverse().find((m) => m.from !== "customer");
    const customer = (b.customer ?? {}) as Record<string, unknown>;
    return {
      id: b.id,
      status: b.status,
      assignedTo: b.assignedTo ?? null,
      department: b.department ?? null,
      tags: b.tags ?? [],
      customer: customer.name ?? null,
      customerPhone: customer.phone ?? null,
      customerBlocked: customer.blocked ?? null,
      customerMarketingOptIn: customer.marketingOptIn ?? null,
      remarks: (customer.fields as Record<string, unknown> | undefined)?.remarks ?? null,
      lastReplyFromUs: ours ? `${String(ours.at ?? "")} ${String(ours.from ?? "")}`.trim() : null,
    };
  }
  if (/^\/contacts\/[^/]+$/.test(path)) {
    const { recentConversations: _drop, ...rest } = b;
    void _drop;
    return rest;
  }
  if (/^\/automations\/[^/]+$/.test(path)) {
    const { steps, graph: _g, ...rest } = b;
    void _g;
    return { ...rest, steps: Array.isArray(steps) ? steps.length : 0 };
  }
  if (/^\/campaigns\/[^/]+$/.test(path)) {
    // Who it reaches moves with every new contact; the card says it on its own line.
    const { reachesNow: _r, ...rest } = b;
    void _r;
    return rest;
  }
  if (/^\/payments\/[^/]+$/.test(path)) {
    // The reason the ERP gives moves with every try of the background send: nobody edited the payment.
    const { slipText: _t, erp, ...rest } = b;
    void _t;
    return erp && typeof erp === "object" ? { ...rest, erp: { ...(erp as Record<string, unknown>), reason: undefined } } : rest;
  }
  return b;
}

/** A stable fingerprint of a before view (key order does not matter). */
export function fingerprint(v: unknown): string {
  const norm = (x: unknown): unknown => {
    if (Array.isArray(x)) return x.map(norm);
    if (x && typeof x === "object") return Object.fromEntries(Object.keys(x as object).sort().map((k) => [k, norm((x as Record<string, unknown>)[k])]));
    return x instanceof Date ? x.toISOString() : x;
  };
  return JSON.stringify(norm(v ?? null));
}

/** keepCount: fewer rows sent than the before-read has on file (or no count to check against) is refused. */
export function keepCountRefusal(e: WriteEntry, changes: Changes, view: Record<string, unknown> | null): string | null {
  if (!e.keepCount) return null;
  const onFile = view?.[e.keepCount.onFile];
  const sent = changes[e.keepCount.field];
  if (typeof onFile !== "number") return `Not done: the ${label(e.keepCount.field).toLowerCase()} on file could not be counted just now, so it cannot be checked whether this would delete some of them. Try again in a minute.`;
  if (!Array.isArray(sent) || sent.length < onFile) return `Not done: ${NEVER_DELETE_REASON} (${onFile} ${label(e.keepCount.field).toLowerCase()} on file, ${Array.isArray(sent) ? sent.length : 0} sent: the rest would be deleted).`;
  return null;
}

/** checkRead's path for these changes, or null when an id is missing or unsafe. */
export function checkReadPath(e: WriteEntry, changes: Changes): string | null {
  if (!e.checkRead) return null;
  let missing = false;
  const path = e.checkRead.replace(/:(\w+)/g, (_, k: string) => {
    const v = changes[k];
    if (typeof v !== "string" || !SAFE_ID.test(v)) missing = true;
    return encodeURIComponent(String(v ?? ""));
  });
  return missing ? null : path;
}
