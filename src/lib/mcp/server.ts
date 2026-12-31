// POST /api/mcp — the AI Connector (MCP Streamable HTTP, stateless JSON-RPC).
//
// READ-ONLY and OWN-PERMISSIONS, by construction:
//
// 1. The connector token (hcmcp_…) is accepted in exactly one place: this
//    handler. Every page, route handler and server action of the app
//    authenticates with the hc_session cookie (lib/current-member.ts) or an
//    hc_ API key (lib/api-keys.ts); neither ever looks at an hcmcp_ token, so a
//    leaked connector token cannot open a page, call /api/v1, or invoke a server
//    action. Nothing new was added to the app's own auth.
// 2. A tool call does not re-enter the app at all. It runs one function from a
//    fixed catalogue (lib/mcp/reads.ts), each of which is SELECT-only and imports
//    no "use server" module (pinned by scripts/smoke-mcp.mjs). The only writes on
//    this path are the connector's own bookkeeping (mcp_calls, last_used_at) —
//    and, since round 4b, the three confirmed actions (write-actions.ts): off
//    until the admin switches them on, each one proposed first and run only on
//    the person's confirm_action, through Connect's own write cores
//    (lib/inbox-writes.ts, the code the inbox buttons run), never a new path.
// 3. Each call runs as the real person: their member row is re-read on every
//    request (inactive, access removed on the Team page, or AI Connector access
//    taken away → 401), their modules come from the same Settings → Access
//    rules requireModule() uses, and conversations go through the inbox rail's
//    own company + org-chart visibility predicate.
// 4. Credential-shaped fields are stripped from every reply; replies are capped.
//
// Speed (2026-11-25, owner: searching felt slow): quick answers (inbox_overview,
// service_performance) answer the common questions in one call; search / fetch
// in the shape ChatGPT requires; the door check is ONE query (store.ts
// checkAccessToken) plus the member read; the person's conversation scope is
// worked out once per request; the call log is one insert per request, written
// after the answer (waitUntil) instead of before it.

import { isReviewEmail } from "@/lib/store-review";
import { mayUse } from "@/lib/member-login";
import { errorForLog } from "@/lib/safe-error";
import { and, eq, sql } from "drizzle-orm";
import type { DB } from "@/db/client";
import { contact, member, message, payment } from "@/db/schema";
import { describeMessageMedia, describeReceipt, loadMessageMedia, loadReceipt, type LoadedFile, type R2Like } from "@/lib/chat-files";
import { bypassReadCache } from "@/db/fresh";
import { resolveModules, type Module } from "@/lib/module-access";
import { can } from "@/lib/permissions";
import { ALL_PAGES_MAX_ROWS, joinedReply, pageShape, readAllPages } from "./all-pages";
import { CORS_HEADERS, appLabel, classifyPath, fitReply, isBlockedPath, isExactPath, isMcpAdminRole, MAX_RESULT_CHARS, MCP_PROTOCOL_VERSIONS, MCP_BLOCKED_PREFIXES, redactSecrets } from "./core";
import { checkDraft, createDraft, findTwin, queueAction } from "@/lib/ai-drafts";
import { groupCard, optOutCard } from "./group-card";
import { checkRefs } from "./refs";
import { conversationDoc, contactDoc, markQuoted, parseFetchId, PROMPTS, promptText, QUOTED_KEY, quotedText, recordUrl } from "./quick";
import { erpAccountState } from "@/lib/session-ends";
import { loadSettingsFile } from "./settings-files";
import { ENDPOINTS, ReadError, companyName, documentCandidates, endpointOpenTo, findEndpoint, moduleCatalog, searchRecords, type McpMember, type ReadCtx } from "./reads";
import { runGetDocument, runGetFile, type FetchedFile, type FileRef, type GetDocumentDeps, type GetDocumentReply, type ImageItem, type ResourceItem } from "./get-document";
import { checkAccessToken, countRecentCalls, getClient, logCalls, mcpDb, pgFeedbackStore, type McpCallRow } from "./store";
import { clientVersionOf, errorClassOf, noteOrRefusal, questionOf, reportWrongAnswer, WRONG_ANSWER_TOOL, type HubConfig } from "./wrong-answer";
import { GLOSSARY } from "./howto-ref";
import {
  buildDailyBrief,
  DAILY_BRIEF_PROMPT,
  DAILY_BRIEF_TEXT,
  EXPORT_LISTS,
  exportFileName,
  exportRows,
  MOOD_SCAN_REFUSAL,
  moodScanAllowed,
  myToday,
  pickColumns,
  unknownFields,
  RATE_LIMITS,
  rateLimitMessage,
  type BriefPart,
} from "./round3";
import { BAD_PART, base64, filePart, PART_SCHEMA, partArg } from "./file-parts";
import { addConversationLinks, buildDataGaps, CHAT_SUMMARY_MESSAGES, chatContentRefusal, PERIOD_SCHEMA, summariseCustomerChat } from "./round4";
import { buildXlsx, XLSX_TYPE } from "./xlsx";
import { ACTION_TTL_MS, CONFIRMATION_ID, howToTurnActionsOn, pgActionStore, readSwitches, switchRefusal, type Switches } from "./actions";
import { confirmChange, listWriteActions, proposeChange, usableEntries, type CatalogDeps } from "./catalog-actions";
import { AI_FILE_MAX_BYTES, AI_FILE_MIMES, checkAiFile } from "./ai-file-rules";
import { aiFileContent, aiFileMeta, storeAiFile } from "./ai-files";
import { catalogEntry, entryModules, WRITE_CATALOG, type WriteEntry } from "./write-catalog";
import { planWrapper, WRAPPER_ACTION } from "./write-actions";
import { connectExec } from "./write-exec";
import { NO_FILE } from "@/lib/plain-answers";
import { recordAuditEvent } from "@/lib/audit-trail";
import { HOWTO_INSTRUCTIONS, HOWTO_PROMPT_TOOL, HOWTO_PROMPTS, HOWTO_TOOLS, howtoPromptText, isHowtoTool, runHowtoTool } from "./howto";
import { capsFor, type Viewer } from "./howto-types";
import { runScreenTool, SCREEN_TOOLS } from "./howto-screen";
import { hasShot, resolveShot, SHOW_ME_TOOL, showMeText, type ShotHit } from "./howto-shots";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { AUDIT_TRAIL_TOOL, runAuditTrail } from "./audit-trail";
import { actAs, memberActor, readTrail } from "@/lib/audit-trail";
import { accessTablesReady, readSavedAccess } from "@/lib/saved-access";
import { AnswerCache, CACHED_TOOLS, parseAnswer, PROMPT_TOOL, QUICK_OUTPUT_SCHEMA, ROLE_PROMPTS, rolePromptText, STRUCTURED_TOOLS, withLinks } from "./round4c";

export const SERVER_INFO = { name: "houzs-connect", title: "Houzs Connect", version: "1.0.0" };

/** One request's caller. `memo` is per request (made fresh by mcpIdentity) — see ReadCtx. */
export type Identity = {
  tokenId: string; clientId: string; me: McpMember; modules: Module[]; memo: Map<string, Promise<unknown>>;
  /** The MCP client's User-Agent (wrong-answer.ts clientVersionOf), for mcp_calls.client_version. */
  clientVersion?: string | null;
};
type RpcReq = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> };
/** MCP content: text, plus an image (show_me, get_file) or an embedded resource (get_file, export_excel) — the bytes ride outside the text cap. */
export type ContentItem = { type: "text"; text: string } | ImageItem | ResourceItem;
export type ToolResult = { content: ContentItem[]; isError?: boolean; structuredContent?: Record<string, unknown> };
/** A result's first text item ("" when it has none). */
export const firstText = (r: ToolResult): string => {
  const c = r.content[0];
  return c?.type === "text" ? c.text : "";
};
const text = (t: string, isError = false): ToolResult => ({ content: [{ type: "text", text: t }], ...(isError ? { isError: true } : {}) });

const INSTRUCTIONS_READS = `You are connected to Houzs Connect — the company's WhatsApp customer-service and follow-up platform (Service inbox, customers/contacts, payment slips, campaigns, automations, dashboard, message logs) — as the signed-in staff member.
Everything is limited to what this person can see in Houzs Connect, and READ-ONLY unless the admin switched AI actions on (below). Never guess figures a call did not return.
ANSWER FAST — use a quick answer first; it is one call and already summarised:
- Inbox now (open / waiting for our reply, by channel and by person, longest waits, today's and this week's messages, contacts added): inbox_overview.
- Who is waiting for a reply right now, longest first, and who has the chat: waiting_now.
- How fast are we replying today, who is slow, who waits past the reply SLA right now: reply_speed.
- Per person for a period (open chats now, replies, first reply time, on time): agent_workload {period}.
- What do I need to look at today: daily_brief.
- Response times / reply rate / who replied most, message volume vs the period before: service_performance {days: 7 | 30 | 90}.
- Failed / undelivered messages: message_delivery. Customers in numbers: contacts_summary. Campaigns: campaign_summary.
- Which customers are unhappy or complaining (supervisors and admins only): customer_mood_scan — summarise, never paste messages back.
- Chat review for a period — who was not replied, who was and what we said, who keeps complaining, quality vs the period before (supervisors and admins only): chat_review {period}.
- One customer's recent conversation by name / phone / order number (supervisors and admins only): customer_chat_summary {query}.
- Data to clean up (contacts with no name / phone, chats with no one assigned): data_gaps.
- period = today | week (Monday to now) | month | last_month | quarter | year | custom (from / to); each is compared with the period before (last week up to the same weekday, and so on).
- A list as an Excel file: export_excel {list, filters?, fields?} returns the .xlsx file itself in the reply.
- A customer, phone or order number: search {query}, then fetch {id} for the conversation or contact.
- When a person asks for a record by its number or name ("send me SO-1234", "the chat with 0123456789", "Wong's payment slip"): call get_document {number}. It returns the record and a LIST of its files (photos, voice notes, videos, documents, payment slips) with fileIds; call get_file {id} for the file the person wants (a picture comes back as an image, anything else as the file itself).
- Who changed a record, when, and what it was before and after (assignment, replies, status, payments confirmed, contact edits): audit_trail {number, from?, to?} with the same number or name get_document takes.
- FILES: every tool that gives a file returns the file itself in the reply, never a download link. A file over 10 MB comes in parts: call the same tool again with part=2..N as the reply's next says (a PDF in parts of whole pages, anything else in byte parts to join in order). Over 100 MB a file is not sent; say its name and size.
Only when no quick answer fits: connect_get with a path from list_endpoints (e.g. /conversations?status=OPEN, /messages?from=YYYY-MM-DD&to=YYYY-MM-DD for the actual chat messages, /conversations/{id}?before=<oldest at> for older messages of one chat, /payments?status=PENDING). Pass q / status / days / limit to keep replies small; all_pages: true reads a whole list in one call.
A field missing from a reply means it is empty. Times are UTC ISO unless a reply says Malaysia time: convert them to Malaysia time (+8 hours) before telling the person, the date too.
If a call says "Not available to your role", tell the person they do not have access to that part of Houzs Connect.
Settings pages (/settings, /settings/templates, /settings/library, /settings/files, …), Internal chat (/internal/channels, /internal/search) and the person's own pages (/settings/profile, /settings/notifications, /ai-actions) are read like any other path, each with its page's own gate; API keys, sign-in security and the AI Connector page are never read.
Each person may make ${RATE_LIMITS.perMinute} tool calls a minute, with no daily limit; over that a call says so — wait instead of retrying at once.
WRONG NUMBER: when the person says a number they see in Houzs Connect disagrees with a number you gave, call report_wrong_answer {question, mcp_value, staff_value, metric_id?, call_id?, note?} once. Write the question as what was counted (which figure, page and dates): never a customer's name, number or message. It files an IT ticket (no confirmation needed, nothing in Connect changes); tell them the ticket number it returns. If it says IT must set the hub key, tell them exactly that.`;

/** The ACTIONS paragraph, for a connector whose actions ARE open. */
const INSTRUCTIONS_ACTIONS = `ACTIONS (only while the admin switched them on; list_write_actions shows what this person can do): named tools for the common ones — propose_chat_reply and propose_send_template (messages to the customer: confirming only DRAFTS them; they are sent after the chat's agent or a supervisor approves them inside Houzs Connect), propose_conversation_assign, propose_unassign_conversation, propose_close_conversation, propose_reopen_conversation, propose_tag_conversation, propose_contact_note, propose_update_contact, propose_block_contact, propose_confirm_payment / propose_reject_payment / propose_record_payment (high risk), propose_resend_message — and propose_change {action_id, target, changes} for any other action in list_write_actions. A picture or PDF the person gave you goes through attach_file first, which returns a fileId for propose_change (send_attachment and the other file actions). They do NOTHING yet — they return a summary (before → after) and a confirmationId. Show the person that summary word for word and ask them to confirm. Only call confirm_action after they explicitly say yes; if they say no or want changes, call cancel_action (and propose again). Never confirm on your own, never confirm something the person has not seen. A message to a customer (a reply, a template, a contact card, a resend, a drip enrolment) is never sent by confirm_action: it becomes a draft that the chat's agent or a supervisor approves, edits or rejects in Houzs Connect; tell the person exactly what confirm_action answers (who must approve). An action that REMOVES something (a delete, a merge, taking a tag off, taking someone out of a chat or channel, taking a person's access away) is offered where Houzs Connect has a page the connector can read first: the proposal reads that record and the card lists its own fields one by one, so the person sees exactly what goes before anything happens. Every removal is high risk, so it is never done from the chat: it waits for that person's own Approve inside Houzs Connect, and the worst of them (deleting a customer, merging customers, deleting a template at Meta, taking a person's access away) also ask them to type the record's own name or email there first. Where there is no page to read, the removal is not offered at all — say so and let them do it in Houzs Connect. Sign-ins, verification codes, PINs, API keys, webhooks and the AI Connector's own switches are never touched, whatever is asked. A HIGH-RISK action (cancels, money, people and access, campaigns, broadcasts, automations going live, templates) is never run from the chat: confirm_action stores it, and only the person's own click on Approve inside Houzs Connect (AI actions page, within 24 hours) runs it — there is no code or phrase to pass on. A confirmation is single use and expires after ${ACTION_TTL_MS / 60_000} minutes. There is no daily limit on the number of actions. The action runs as the person, through Houzs Connect's own code, so its own permission, company and state checks still apply (a typed reply only inside the 24-hour window, only chats this person can see).`;

/**
 * What the connector says about actions while it cannot take any (peer review,
 * 24 Dec): the paragraph above describes proposing things, so saying it while
 * every switch is off is the card-honesty defect one level up — the system
 * tells the person what it can do and then cannot. With the switches off this
 * paragraph is said instead, and it names the switch, the page and who may
 * change it.
 */
function instructionsActionsOff(how: NonNullable<ReturnType<typeof howToTurnActionsOn>>): string {
  return [
    `ACTIONS: this connector CANNOT change anything in Houzs Connect right now. ${how.whyNothingCanChange} Do not offer to reply, assign, close, tag, edit, pay, send or remove anything, and do not say an action is waiting: nothing is. Answer with what you can read, and tell the person to do the change in Houzs Connect itself.`,
    `To open them: "${how.setting}" on ${how.page}, turned on by ${how.who} Also needed: ${how.alsoNeeded.join("; ")}.`,
    `What that would allow: ${how.whatItWouldAllow}`,
  ].join("\n");
}

/** The instructions for THIS connector as its switches stand (initialize). */
export function instructionsFor(sw: Switches): string {
  const how = howToTurnActionsOn(sw);
  return `${INSTRUCTIONS_READS}\n${how ? instructionsActionsOff(how) : INSTRUCTIONS_ACTIONS}\n${HOWTO_INSTRUCTIONS}`;
}

const RO = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const NO_ARGS = { type: "object", properties: {}, additionalProperties: false };
/**
 * Tools tied to one module are only listed to a person who has it (`module`);
 * a composite tool needs at least one of `anyModule` (round 4c P1). Write
 * tools (`wrapper`: the catalog action a named tool proposes) and confirm / cancel (`actionTool`) are listed only
 * while the admin's switches allow them. These keys are stripped from tools/list.
 */
export type ToolDef = { name: string; module?: Module; anyModule?: Module[]; supervisorOnly?: boolean; wrapper?: string; actionTool?: boolean } & Record<string, unknown>;
/** A write tool's annotations: destructive for the high tier (and confirm_action), open-world when it reaches outside the company. */
const WRITE_ANN = (openWorld: boolean, destructive = false) => ({ readOnlyHint: false, destructiveHint: destructive, idempotentHint: false, openWorldHint: openWorld });
/** A named tool's annotations follow the catalog entry it proposes. */
const WRAP_ANN = (actionId: string) => {
  const e = catalogEntry(actionId);
  return WRITE_ANN(!!e?.openWorld, e?.tier === "high");
};
const NEXT_STEP = "Nothing is done yet: it returns a summary and a confirmationId. Show the summary to the person word for word and ask them to confirm. Only call confirm_action after they explicitly say yes.";
const CONVO_ARGS = {
  conversationId: { type: "string", description: "The conversation id (from waiting_now, search, customer_chat_summary or another answer)" },
  query: { type: "string", description: "Instead of conversationId: a customer name, phone or order number that matches exactly one chat you can see" },
};
export const TOOLS: ToolDef[] = [
  {
    name: "inbox_overview",
    module: "inbox",
    title: "Inbox overview (quick answer)",
    description:
      "The Service inbox right now in ONE call: open / pending / queued conversations, how many wait for our reply, by channel and by person, the 5 longest waits, and messages, new conversations and contacts added today and in the last 7 days. Only conversations this person can see.",
    inputSchema: NO_ARGS,
    annotations: RO,
  },
  {
    name: "waiting_now",
    module: "inbox",
    title: "Waiting for a reply now (quick answer)",
    description:
      "Customers waiting for our reply RIGHT NOW in ONE call (not closed, nobody has answered their last message), longest wait first: how long, unanswered messages, assigned agent, department, channel, their last message (short), a link. Only conversations this person can see.",
    inputSchema: { type: "object", properties: { limit: { type: "number", description: "1-100, default 50" } }, additionalProperties: false },
    annotations: RO,
  },
  {
    name: "service_performance",
    module: "dashboard",
    title: "Service performance (quick answer)",
    description:
      "Customer-service figures for the last 7, 30 or 90 days in ONE call: reply rate, average first reply and reply time (overall and per person), conversations by status, messages in/out vs the period before. Same numbers as the Dashboard.",
    inputSchema: { type: "object", properties: { days: { type: "number", enum: [7, 30, 90], description: "Default 7" } }, additionalProperties: false },
    annotations: RO,
  },
  {
    name: "reply_speed",
    module: "dashboard",
    title: "Reply speed (quick answer)",
    description:
      "How fast we reply, in ONE call: average first human reply, average reply and reply rate for today, yesterday and the last 7 days (the Dashboard's own measurement), per member (who is slow), and every conversation waiting on us longer than the reply SLA (customer, how long, assigned to).",
    inputSchema: NO_ARGS,
    annotations: RO,
  },
  {
    name: "agent_workload",
    module: "dashboard",
    title: "Agent workload (quick answer)",
    description:
      "Per team member in ONE call: open and waiting chats right now, and for the period (default today) replies sent, conversations handled, average first reply and reply time, first reply on time vs the SLA — the Dashboard's agents report — plus the team's reply figures against the previous period.",
    inputSchema: { type: "object", properties: { ...PERIOD_SCHEMA }, additionalProperties: false },
    annotations: RO,
  },
  {
    name: "message_delivery",
    module: "logs",
    title: "Message delivery (quick answer)",
    description: "Today's outbound WhatsApp messages by where they got to (sent / delivered / read / failed / waiting) and the failed ones of the last N days with Meta's reason. ONE call.",
    inputSchema: { type: "object", properties: { days: { type: "number", description: "Failed messages of the last N days, 1-30 (default 7)" } }, additionalProperties: false },
    annotations: RO,
  },
  {
    name: "contacts_summary",
    module: "contacts",
    title: "Contacts in numbers (quick answer)",
    description: "Customers in ONE call: total, with an open order, with a balance due, waiting, blocked, added today and in the last 7 days, and the most used tags.",
    inputSchema: NO_ARGS,
    annotations: RO,
  },
  {
    name: "campaign_summary",
    module: "campaigns",
    title: "Campaigns (quick answer)",
    description: "Broadcast campaigns in ONE call: how many by status, total audience / sent / failed, and the latest 10 with their numbers.",
    inputSchema: NO_ARGS,
    annotations: RO,
  },
  {
    name: "customer_mood_scan",
    module: "inbox",
    supervisorOnly: true,
    title: "Unhappy customers (supervisors and admins)",
    description:
      "SUPERVISORS AND ADMINS ONLY. Customers' own messages of a day (default today; or from/to, at most 7 days), grouped by conversation, most active first, clipped to 300 characters, at most 200 messages, with flags: unanswered messages in a row, waiting past the reply SLA, complaint keywords. Use it to find who is unhappy or complaining and SUMMARISE them (who, what about, how long they waited, who has the chat, what to do) — never paste the messages back.",
    inputSchema: {
      type: "object",
      properties: {
        date: { type: "string", description: "YYYY-MM-DD, default today (Malaysia time)" },
        from: { type: "string", description: "YYYY-MM-DD" },
        to: { type: "string", description: "YYYY-MM-DD, at most 7 days after from" },
      },
      additionalProperties: false,
    },
    annotations: RO,
  },
  {
    name: "chat_review",
    module: "inbox",
    supervisorOnly: true,
    title: "Chat review (supervisors and admins)",
    description:
      "SUPERVISORS AND ADMINS ONLY. Review the chats of a period (default today; week = Monday to now) in ONE call: conversations NOT replied by a person (longest wait first, with the customer's last message, short), conversations replied (with a short snippet of what we replied and who), customers who complain repeatedly, and a quality view — reply rate, first reply time, unresolved, negative mood, reply times per person — against the previous period. SUMMARISE for a supervisor; never paste the messages back.",
    inputSchema: { type: "object", properties: { ...PERIOD_SCHEMA }, additionalProperties: false },
    annotations: RO,
  },
  {
    name: "customer_chat_summary",
    module: "inbox",
    supervisorOnly: true,
    title: "One customer's chat (supervisors and admins)",
    description:
      "SUPERVISORS AND ADMINS ONLY. A customer's name, phone or order number (or a conversationId) → their most recent conversation this person can see, in ONE call: status, who has it, order ref, flags (unanswered in a row, waiting, complaint hints), the latest messages (clipped), internal notes, and other matching conversations. SUMMARISE it; never paste the messages back.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Customer name, phone or order number" },
        conversationId: { type: "string", description: "A conversation id (from otherMatches or another answer) instead of query" },
        messages: { type: "number", description: `Latest messages to read, 1-100 (default ${CHAT_SUMMARY_MESSAGES})` },
      },
      additionalProperties: false,
    },
    annotations: RO,
  },
  {
    name: "daily_brief",
    anyModule: ["inbox", "payments", "logs"],
    title: "My day (quick answer)",
    description:
      "What this person needs to look at today in ONE call: conversations assigned to them that wait for their reply, the inbox's longest waits, payment slips to check and failed messages. A part they may not read says so; the rest still answers.",
    inputSchema: NO_ARGS,
    annotations: RO,
  },
  {
    name: "data_gaps",
    anyModule: ["contacts", "inbox"],
    title: "Data gaps (quick answer)",
    description:
      "Data to clean up in ONE call: contacts with no name (or only a number), no phone or a phone too short to be real, and not-closed conversations with no one assigned (with examples and links). A part this person may not read says so.",
    inputSchema: NO_ARGS,
    annotations: RO,
  },
  {
    name: "export_excel",
    anyModule: ["inbox", "contacts", "payments", "logs", "campaigns"],
    title: "Export a list to Excel",
    description: `Build an .xlsx of a list as this person sees it and return the file itself (no link; over 10 MB in parts, part=1..N), the row count and whether it was cut at ${ALL_PAGES_MAX_ROWS} rows. Lists: conversations (q, status, unread, assigned=me), contacts (q, segment, tag), payments (q, status), logs (q, status, direction, days), campaigns. Customer message text is never exported. "fields" picks columns (keys or headers).`,
    inputSchema: {
      type: "object",
      properties: {
        list: { type: "string", enum: Object.keys(EXPORT_LISTS) },
        filters: { type: "object", description: 'Filters for that list, e.g. {"status":"PENDING"}', additionalProperties: { type: ["string", "number", "boolean"] } },
        fields: { type: "array", items: { type: "string" }, description: 'Columns to keep, e.g. ["customer","amount","status"]' },
        part: PART_SCHEMA,
      },
      required: ["list"],
      additionalProperties: false,
    },
    annotations: RO,
  },
  {
    name: "search",
    anyModule: ["inbox", "contacts"],
    title: "Search conversations and contacts",
    description:
      'Search the conversations and customers this person can see by name, phone, order number or message text. Returns {"results":[{"id","title","url"}]}; open one with fetch.',
    inputSchema: { type: "object", properties: { query: { type: "string", description: "Name, phone, order number or words from a message" } }, required: ["query"], additionalProperties: false },
    annotations: RO,
  },
  {
    name: "fetch",
    anyModule: ["inbox", "contacts"],
    title: "Open a conversation or contact",
    description: 'Open one search result by its id (e.g. "conversation:abc123" or "contact:abc123"). Returns {"id","title","text","url","metadata"}.',
    inputSchema: { type: "object", properties: { id: { type: "string", description: "An id from search" } }, required: ["id"], additionalProperties: false },
    annotations: RO,
  },
  {
    name: "get_document",
    anyModule: ["inbox", "contacts", "payments"],
    title: "Get a record by its number or name, with its files",
    description:
      'One record this person can see, by EXACT customer name, phone, order number, payment reference, or an id from search ("conversation:…", "contact:…", "payment:…"). Returns {type, number, page, data, files:[{fileId, name, mimeType, sizeKB}], notes}. Files are only listed: open one with get_file. Several or no exact matches come back as choices.',
    inputSchema: {
      type: "object",
      properties: {
        number: { type: "string", description: "Customer name, phone, order number, payment reference, or an id from search" },
        attachments: { type: "boolean", description: "List the record's files (default true)" },
      },
      required: ["number"],
      additionalProperties: false,
    },
    annotations: RO,
  },
  {
    name: "get_file",
    anyModule: ["inbox", "contacts", "payments"],
    title: "Get one file of a record",
    description: "One file get_document listed, by its fileId, as the file itself (never a link). A picture comes back as an image; a PDF, document, voice note or video as an embedded file with its real type. Over 10 MB it comes in parts (part=1..N; a PDF by pages, anything else as byte parts to join); over 100 MB it is refused. The record is re-checked first: only a file on a record this person can open.",
    inputSchema: { type: "object", properties: { id: { type: "string", description: "A fileId from get_document" }, part: PART_SCHEMA }, required: ["id"], additionalProperties: false },
    annotations: RO,
  },
  { ...AUDIT_TRAIL_TOOL } as ToolDef,
  // Round 5: process help — no Connect data, every person (canDo follows their own access).
  ...HOWTO_TOOLS.map((t) => ({ ...t }) as ToolDef),
  ...SCREEN_TOOLS.map((t) => ({ ...t }) as ToolDef),
  { ...SHOW_ME_TOOL } as ToolDef,
  WRONG_ANSWER_TOOL,
  { name: "whoami", title: "Who am I connected as", description: "The Houzs Connect account this connection uses: name, company, role and which modules it can read.", inputSchema: NO_ARGS, annotations: RO },
  { name: "list_modules", title: "List modules", description: "The Houzs Connect modules this person can read, with how many read endpoints each has.", inputSchema: NO_ARGS, annotations: RO },
  {
    name: "list_endpoints",
    title: "List read endpoints",
    description: "The read endpoints (paths, what they return, query parameters). Optionally only one module.",
    inputSchema: { type: "object", properties: { module: { type: "string", description: "Module name from list_modules, e.g. inbox" } }, additionalProperties: false },
    annotations: RO,
  },
  {
    name: "connect_get",
    title: "Read from Houzs Connect",
    description: `Read one endpoint (from list_endpoints) as the signed-in person and return its JSON. Prefer a quick answer or search first. Long lists are trimmed to whole rows to fit; narrow them with query parameters. For a paged list set all_pages to read every page in one call (up to ${ALL_PAGES_MAX_ROWS} rows, one lookup).`,
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Endpoint path with real ids in place of :id, e.g. /conversations or /contacts/abc123" },
        query: { type: "object", description: 'Query parameters, e.g. {"q":"wong","limit":10}', additionalProperties: { type: ["string", "number", "boolean"] } },
        all_pages: { type: "boolean", description: `Read the list page after page (query offset 0, then the next rows...) and join the rows, up to ${ALL_PAGES_MAX_ROWS} rows. Set limit to its largest. The reply starts with allPages: rowsRead, pagesRead and why reading stopped.` },
      },
      required: ["path"],
      additionalProperties: false,
    },
    annotations: RO,
  },
  // ── write actions (round 4b; the whole catalog since 2026-12-13): behind the admin's switches ──
  {
    name: "list_write_actions",
    actionTool: true,
    title: "List the actions this person can propose",
    description: "The Houzs Connect actions this person may propose now (the admin's switches, their modules and role), with what each takes, its tier (high-risk ones run only after the person approves them inside Houzs Connect) and whether it sends outside the company. Use an action_id with propose_change.",
    inputSchema: { type: "object", properties: { module: { type: "string", description: "Only this module (e.g. inbox, contacts, campaigns, payments, settings)" } }, additionalProperties: false },
    annotations: RO,
  },
  {
    name: "propose_change",
    actionTool: true,
    title: "Propose any Houzs Connect action (needs a yes)",
    description: `Propose ONE action from list_write_actions: action_id, the target record (its id) and the changes. It checks the switches, the person's access and the record as they see it, and returns before → after per field, the tier and a confirmationId. ${"Nothing is done yet: it returns a summary and a confirmationId. Show the summary to the person word for word and ask them to confirm. Only call confirm_action after they explicitly say yes."}`,
    inputSchema: {
      type: "object",
      properties: {
        action_id: { type: "string", description: "An action_id from list_write_actions" },
        target: { type: "string", description: "The record's id (the action's target key), if not given inside changes" },
        changes: { type: "object", description: "The action's fields, as list_write_actions shows them" },
      },
      required: ["action_id"],
      additionalProperties: false,
    },
    annotations: WRITE_ANN(false),
  },
  {
    name: "attach_file",
    actionTool: true,
    title: "Hand over a file for a proposal",
    description: `The person gave you ONE picture (JPEG, PNG) or PDF, at most ${AI_FILE_MAX_BYTES / 1024 / 1024} MB, to use in Houzs Connect. This only holds it (use it within 24 hours) and returns a fileId: nothing is sent or saved anywhere. Then call propose_change with that fileId: send_attachment (to the customer of a chat), post_internal_attachment (internal chat), upload_my_photo or upload_member_photo (a plain square JPEG, at most 1024 x 1024 and 300 KB, without camera data). The person sees the file itself in Houzs Connect before they approve it.`,
    inputSchema: {
      type: "object",
      properties: {
        file_name: { type: "string", description: "The file's name, e.g. quotation.pdf" },
        mime: { type: "string", enum: [...AI_FILE_MIMES] },
        base64: { type: "string", description: "The file's content, base64 (a data: URL prefix is accepted)" },
      },
      required: ["file_name", "mime", "base64"],
      additionalProperties: false,
    },
    annotations: WRITE_ANN(false),
  },
  {
    name: "propose_chat_reply",
    wrapper: WRAPPER_ACTION.propose_chat_reply,
    title: "Propose a reply to a customer (SENDS TO THE CUSTOMER after a yes)",
    description: `Draft a WhatsApp reply in a customer conversation this person can see. Confirming does NOT send it: it waits as an AI draft on the chat until the chat's agent or a supervisor approves (or edits, or rejects) it inside Houzs Connect; only then is it sent, through the inbox's own send. Only inside the 24-hour reply window (outside it WhatsApp refuses typed text; use propose_send_template). If anyone writes in the chat before that, the approver is shown the new messages and has to decide again before it is sent. ${NEXT_STEP}`,
    inputSchema: {
      type: "object",
      properties: { ...CONVO_ARGS, text: { type: "string", description: `The reply, plain text, at most 4096 characters` } },
      required: ["text"],
      additionalProperties: false,
    },
    annotations: WRAP_ANN(WRAPPER_ACTION.propose_chat_reply),
  },
  {
    name: "propose_send_template",
    wrapper: WRAPPER_ACTION.propose_send_template,
    title: "Propose sending an approved template (SENDS TO THE CUSTOMER after a yes)",
    description: `Draft an approved WhatsApp template for a conversation this person can see (works outside the 24-hour window). Confirming does NOT send it: the chat's agent or a supervisor approves it inside Houzs Connect first. ${NEXT_STEP}`,
    inputSchema: {
      type: "object",
      properties: {
        ...CONVO_ARGS,
        template: { type: "string", description: "The approved template's name" },
        language: { type: "string", description: "Its language code. Needed only when the template is approved in more than one language" },
        params: { type: "array", items: { type: "string" }, description: "The template's {{1}}, {{2}} … values in order. /inbox/templates lists the templates with their text and how many values each takes" },
      },
      required: ["template"],
      additionalProperties: false,
    },
    annotations: WRAP_ANN(WRAPPER_ACTION.propose_send_template),
  },
  {
    name: "propose_conversation_assign",
    wrapper: WRAPPER_ACTION.propose_conversation_assign,
    title: "Propose assigning a conversation, or changing its status (needs a yes)",
    description: `Assign or reassign a conversation this person can see (to a person of the company, "me" or "nobody", and/or a department) — the inbox's Assign button — OR change its status (open, pending, resolved). One change per proposal. Nothing is sent to the customer. ${NEXT_STEP}`,
    inputSchema: {
      type: "object",
      properties: {
        ...CONVO_ARGS,
        assign_to: { type: "string", description: 'A person\'s name or email, "me", or "nobody"' },
        department: { type: "string", description: 'A department name, or "none"' },
        status: { type: "string", enum: ["open", "pending", "resolved"] },
      },
      additionalProperties: false,
    },
    annotations: WRAP_ANN(WRAPPER_ACTION.propose_conversation_assign),
  },
  {
    name: "propose_unassign_conversation",
    wrapper: WRAPPER_ACTION.propose_unassign_conversation,
    title: "Propose putting a conversation back in the queue (needs a yes)",
    description: `Unassign a conversation this person can see (the inbox's Unassign). ${NEXT_STEP}`,
    inputSchema: { type: "object", properties: { ...CONVO_ARGS }, additionalProperties: false },
    annotations: WRAP_ANN(WRAPPER_ACTION.propose_unassign_conversation),
  },
  {
    name: "propose_close_conversation",
    wrapper: WRAPPER_ACTION.propose_close_conversation,
    title: "Propose resolving (closing) a conversation (needs a yes)",
    description: `Resolve a conversation this person can see (the inbox's Resolve). ${NEXT_STEP}`,
    inputSchema: { type: "object", properties: { ...CONVO_ARGS }, additionalProperties: false },
    annotations: WRAP_ANN(WRAPPER_ACTION.propose_close_conversation),
  },
  {
    name: "propose_reopen_conversation",
    wrapper: WRAPPER_ACTION.propose_reopen_conversation,
    title: "Propose reopening a conversation (needs a yes)",
    description: `Reopen a resolved conversation this person can see. ${NEXT_STEP}`,
    inputSchema: { type: "object", properties: { ...CONVO_ARGS }, additionalProperties: false },
    annotations: WRAP_ANN(WRAPPER_ACTION.propose_reopen_conversation),
  },
  {
    name: "propose_tag_conversation",
    wrapper: WRAPPER_ACTION.propose_tag_conversation,
    title: "Propose adding a tag on a conversation (needs a yes)",
    description: `Add one of the company's tags on a conversation this person can see. To take a tag off, use propose_change with toggle_conversation_tag and remove: true: its card lists what goes, and it waits for the person's own Approve. ${NEXT_STEP}`,
    inputSchema: { type: "object", properties: { ...CONVO_ARGS, tag: { type: "string", description: "The tag's name" } }, required: ["tag"], additionalProperties: false },
    annotations: WRAP_ANN(WRAPPER_ACTION.propose_tag_conversation),
  },
  {
    name: "propose_contact_note",
    wrapper: WRAPPER_ACTION.propose_contact_note,
    title: "Propose a note on a contact or a chat (needs a yes)",
    description: `Add a dated line to a contact's Remarks (as="remarks", the default) or a staff-only internal note on a chat (as="internal_note"). Never sent to the customer. Give a conversationId (a chat this person can see), or for Remarks a contact (name, phone or id) from the Contacts page. ${NEXT_STEP}`,
    inputSchema: {
      type: "object",
      properties: {
        ...CONVO_ARGS,
        contact: { type: "string", description: "For Remarks without a chat: the contact's name, phone or id" },
        as: { type: "string", enum: ["remarks", "internal_note"], description: "Default remarks" },
        note: { type: "string", description: "The note, one short paragraph (at most 1000 characters)" },
      },
      required: ["note"],
      additionalProperties: false,
    },
    annotations: WRAP_ANN(WRAPPER_ACTION.propose_contact_note),
  },
  {
    name: "propose_update_contact",
    wrapper: WRAPPER_ACTION.propose_update_contact,
    title: "Propose changing a contact's name, email or phone (needs a yes)",
    description: `Change a contact's name, email and/or phone number (the Contacts page's edit). What is not given stays as it is. A new phone number is where every later message goes. ${NEXT_STEP}`,
    inputSchema: { type: "object", properties: { contact: { type: "string", description: "The contact's name, phone or id" }, name: { type: "string" }, email: { type: "string" }, phone: { type: "string", description: "The new number, with its country code" } }, required: ["contact"], additionalProperties: false },
    annotations: WRAP_ANN(WRAPPER_ACTION.propose_update_contact),
  },
  {
    name: "propose_block_contact",
    wrapper: WRAPPER_ACTION.propose_block_contact,
    title: "Propose blocking or unblocking a contact (needs a yes)",
    description: `Block a contact (blocked=true, the default) or unblock them (blocked=false). ${NEXT_STEP}`,
    inputSchema: { type: "object", properties: { contact: { type: "string", description: "The contact's name, phone or id" }, blocked: { type: "boolean" } }, required: ["contact"], additionalProperties: false },
    annotations: WRAP_ANN(WRAPPER_ACTION.propose_block_contact),
  },
  {
    name: "propose_confirm_payment",
    wrapper: WRAPPER_ACTION.propose_confirm_payment,
    title: "Propose confirming a payment (HIGH RISK: then sent to the ERP Sales Order; approved in Houzs Connect)",
    description: `Mark a payment VERIFIED — Payments' own Confirm, which then sends it to the ERP Sales Order. The ERP can still refuse it: read connect_get /payments/:id afterwards and tell the person its erp state. High risk: after confirm_action it waits for the person's own Approve inside Houzs Connect. ${NEXT_STEP}`,
    inputSchema: { type: "object", properties: { payment: { type: "string", description: "The payment's id, reference, order number or customer" } }, required: ["payment"], additionalProperties: false },
    annotations: WRAP_ANN(WRAPPER_ACTION.propose_confirm_payment),
  },
  {
    name: "propose_reject_payment",
    wrapper: WRAPPER_ACTION.propose_reject_payment,
    title: "Propose rejecting a payment (HIGH RISK; approved in Houzs Connect)",
    description: `Mark a payment REJECTED (Payments' own Reject). ${NEXT_STEP}`,
    inputSchema: { type: "object", properties: { payment: { type: "string", description: "The payment's id, reference, order number or customer" } }, required: ["payment"], additionalProperties: false },
    annotations: WRAP_ANN(WRAPPER_ACTION.propose_reject_payment),
  },
  {
    name: "propose_record_payment",
    wrapper: WRAPPER_ACTION.propose_record_payment,
    title: "Propose recording a payment (HIGH RISK; approved in Houzs Connect)",
    description: `Record a payment a customer made (Payments' Record payment). It is saved in Connect only: with no slip image it does not reach the ERP, so say it must be entered there too. ${NEXT_STEP}`,
    inputSchema: {
      type: "object",
      properties: {
        contact: { type: "string", description: "The customer: name, phone or id" },
        amount: { type: "string", description: "In full: 500, 1200.50 or RM 1,200.50 (never 1.5k)" },
        method: { type: "string" },
        reference: { type: "string" },
        order: { type: "string", description: "The Sales Order number" },
        confirmed: { type: "boolean", description: "Record it as already confirmed" },
      },
      required: ["contact", "amount"],
      additionalProperties: false,
    },
    annotations: WRAP_ANN(WRAPPER_ACTION.propose_record_payment),
  },
  {
    name: "propose_resend_message",
    wrapper: WRAPPER_ACTION.propose_resend_message,
    title: "Propose resending a failed message (SENDS TO THE CUSTOMER after a yes)",
    description: `Resend one failed outbound message (System Logs' Resend). Confirming does NOT resend it: the chat's agent or a supervisor approves it inside Houzs Connect first. ${NEXT_STEP}`,
    inputSchema: { type: "object", properties: { ...CONVO_ARGS, messageId: { type: "string", description: "The failed message's messageId (message_delivery, /logs/messages or /conversations/:id give it). Without it, give the chat: its newest failed message is taken" } }, additionalProperties: false },
    annotations: WRAP_ANN(WRAPPER_ACTION.propose_resend_message),
  },
  {
    name: "confirm_action",
    actionTool: true,
    title: "Confirm a proposed action (only after the person said yes)",
    description:
      "Carry out ONE proposed action after the person explicitly said yes to its summary. A message to a customer is not sent here: it becomes a draft that the chat's agent or a supervisor approves in Houzs Connect (the answer says who). A high-risk action is not run here either: it waits for the person's own click on Approve inside Houzs Connect (AI actions page). Single use; expires 10 minutes after the proposal.",
    inputSchema: {
      type: "object",
      properties: {
        confirmationId: { type: "string", description: "The confirmationId from propose_change (or a propose_… tool)" },
      },
      required: ["confirmationId"],
      additionalProperties: false,
    },
    annotations: WRITE_ANN(true, true),
  },
  {
    name: "cancel_action",
    actionTool: true,
    title: "Cancel a proposed action",
    description: "Drop a proposed action the person said no to (or wants changed). Nothing is sent or changed.",
    inputSchema: { type: "object", properties: { confirmationId: { type: "string" } }, required: ["confirmationId"], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
];

/** Round 4c P4: heavy summaries reused for 60 s per person (this isolate only). */
const answerCache = new AnswerCache<ToolResult>();
/** For scripts: forget every cached answer. */
export const clearAnswerCache = () => answerCache.clear();

/** Is this catalog entry switched on, and in one of the person's modules? (The role rules are the action's own.) */
const entryOpen = (e: WriteEntry, modules: Module[], sw: Switches) => !switchRefusal(sw, e) && (entryModules(e).length === 0 || entryModules(e).some((m) => modules.includes(m)));

/** Round 4c P1: may this person use this tool now? The same answer tools/list gives. */
export function toolAllowed(t: ToolDef, modules: Module[], role: string | null | undefined, sw: Switches | null): boolean {
  if (t.module && !modules.includes(t.module)) return false;
  if (t.anyModule && !t.anyModule.some((m) => modules.includes(m))) return false;
  if (t.supervisorOnly && !moodScanAllowed(role)) return false;
  if (t.wrapper) {
    const e = catalogEntry(t.wrapper);
    return !!sw && !!e && entryOpen(e, modules, sw);
  }
  if (t.actionTool) return !!sw && sw.main && WRITE_CATALOG.some((e) => entryOpen(e, modules, sw));
  return true;
}

/** Round 4c P3 + P5: a quick answer also as structuredContent, with its Connect page link; the text carries the same JSON. */
/**
 * Every JSON answer carries the quoted-data notice as its first field (and in
 * structuredContent), security review 13. Plain-text answers (how-to guides,
 * refusals) are Connect's own words and pass through; files are not text.
 */
/**
 * ChatGPT reads search / fetch in an exact shape ({results} / {id, title, text,
 * url, metadata}): no extra top-level field. fetch's text starts with the
 * quoted-data prefix instead (quick.ts conversationDoc / contactDoc) and its
 * metadata carries the notice; search returns only ids and short titles.
 */
const FIXED_SHAPE_TOOLS = new Set(["search", "fetch"]);

function quoted(r: ToolResult): ToolResult {
  const content = r.content.map((c) => {
    if (c.type !== "text") return c;
    const i = c.text.indexOf("{");
    const v = parseAnswer(c.text);
    // A list, or an answer cut at the size cap, has no first field to carry the notice: it goes above.
    if (!v) return { ...c, text: quotedText(c.text) };
    if (QUOTED_KEY in v) return c;
    return { ...c, text: c.text.slice(0, i) + JSON.stringify(markQuoted(v)) };
  });
  const sc = r.structuredContent && typeof r.structuredContent === "object" && !Array.isArray(r.structuredContent) ? markQuoted(r.structuredContent as Record<string, unknown>) : r.structuredContent;
  return { ...r, content, ...(sc !== undefined ? { structuredContent: sc } : {}) } as ToolResult;
}

function structured(name: string, r: ToolResult, origin: string): ToolResult {
  const raw = firstText(r);
  const v = parseAnswer(raw);
  if (!v) return { ...r, structuredContent: { text: raw, truncated: true } };
  const value = withLinks(name, v, origin);
  const head = raw.slice(0, raw.indexOf("{"));
  let body = JSON.stringify(value);
  if (head.length + body.length > MAX_RESULT_CHARS) body = JSON.stringify(v); // links never push an answer over the cap
  return { ...r, content: [{ type: "text", text: head + body }], structuredContent: value };
}

/** A catalogue read as the person, in the shape the write code takes. */
const readAs = (db: DB, id: Identity) => async (path: string, query?: Record<string, unknown>) => {
  const r = await readEndpoint(db, id, path, query ?? {});
  return { status: r.status, body: r.body, message: firstText(r.result) };
};

/**
 * The write path's I/O (catalog-actions.ts): the store, reads as the person,
 * the role matrix, ONE call of the app's own action as the person
 * (write-registry.ts, loaded only when a person confirms), and the audit row.
 */
/** The AI app a token belongs to, as the approval screens show it (never the bare typed client_name). */
async function viaApp(db: DB, id: Identity): Promise<string> {
  if (!id.clientId) return "Houzs Connect";
  const cl = await getClient(db, id.clientId).catch(() => null);
  return appLabel(cl?.clientName, cl?.redirectUris ?? []);
}

/**
 * The person signed in to the app, as the write path's identity: the in-app
 * Approve of a high-risk AI action runs the same runApproved as the person who
 * clicks (their session, their modules), never with a connector token.
 */
export function sessionIdentity(me: McpMember, modules: Module[]): Identity {
  return { tokenId: "in-app", clientId: "", me, modules, memo: new Map() };
}

export function catalogDeps(db: DB, id: Identity): CatalogDeps {
  return {
    store: pgActionStore(db),
    tokenId: id.tokenId,
    me: { id: id.me.id, email: id.me.email, name: id.me.name, role: String(id.me.role), companyId: id.me.companyId },
    modules: id.modules,
    read: readAs(db, id),
    can: (cap) => can(id.me, cap),
    run: async (e, changes, confirmationId) => (await import("./write-registry")).runBinding(e.id, changes, { memberId: id.me.id, confirmationId }),
    companyName: () => companyName(db, id.me.companyId),
    file: async (fileId, withBytes) => {
      const f = await aiFileMeta(db, id.me, fileId);
      return f && withBytes ? aiFileContent(db, id.me.companyId, fileId) : f;
    },
    // Same company only, as the app's own handlers check it.
    contact: async (cid) => {
      const c = await db.query.contact.findFirst({ where: and(eq(contact.id, cid), eq(contact.companyId, id.me.companyId)), columns: { name: true, phone: true } });
      return c ? { name: c.name ?? "", phone: c.phone } : null;
    },
    message: async (mid) => {
      const m = await db.query.message.findFirst({ where: eq(message.id, mid), columns: { conversationId: true, type: true, body: true, direction: true, createdAt: true }, with: { conversation: { columns: {}, with: { contact: { columns: { companyId: true } } } } } });
      return m && m.direction === "OUT" && m.conversation.contact.companyId === id.me.companyId ? { conversationId: m.conversationId, type: m.type, body: m.body ?? "", at: m.createdAt } : null;
    },
    twin: (e, changes) => findTwin(db, id.me, e.id, changes),
    refs: (e, changes) => checkRefs(db, id.me, e.id, changes),
    group: async (e, changes) => (await optOutCard(db, id.me, e.id, changes)) ?? groupCard(db, id.me, e.id, changes),
    draftCheck: async (e, changes) => {
      const r = await checkDraft(db, { actionId: e.id, changes, drafter: { id: id.me.id, companyId: id.me.companyId } });
      return "error" in r ? r.error : null;
    },
    draft: async (e, changes, confirmationId) => {
      const r = await createDraft(db, { actionId: e.id, tier: e.tier, changes, confirmationId, viaApp: await viaApp(db, id), drafter: { id: id.me.id, name: id.me.name, email: id.me.email, companyId: id.me.companyId } });
      return "error" in r ? r : { id: r.id, approver: r.approver, changes: r.changes, twin: r.twin };
    },
    queue: async (e, changes, confirmationId, summary, before, beforeFp) => {
      const twin = await findTwin(db, id.me, e.id, changes);
      const q = await queueAction(db, {
        actionId: e.id,
        tier: e.tier,
        target: e.target ? String(changes[e.target] ?? "") || null : null,
        changes,
        summary,
        before,
        beforeFp,
        confirmationId,
        viaApp: await viaApp(db, id),
        proposer: { id: id.me.id, name: id.me.name, email: id.me.email, companyId: id.me.companyId },
      });
      return { ...q, twin };
    },
    clock: async () => {
      const r = (await db.execute(sql`select clock_timestamp() as now`)) as unknown as { now: Date | string }[];
      const v = r[0]?.now;
      return v instanceof Date ? v.toISOString() : String(v);
    },
    writesSince: async (sinceIso) => {
      try {
        const r = (await db.execute(sql`
          select count(*)::int as n from connect.audit_trail
          where actor_member_id = ${id.me.id} and via = 'ai_connector' and at >= ${sinceIso}::timestamptz and table_name <> 'mcp_action'
        `)) as unknown as { n: number }[];
        return Number(r[0]?.n ?? 0);
      } catch {
        return null;
      }
    },
    audit: async (a) => {
      // The action's own row changes are already in the trail (the trigger, via ai_connector);
      // this row ties them to the proposal: who, before, after, confirmationId, action_id.
      await recordAuditEvent(db, {
        table: "mcp_action",
        recordId: a.confirmationId,
        action: a.entry.id,
        companyId: id.me.companyId,
        before: a.before ?? null,
        after: a.after ?? null,
        // The changes as stored for approval (a template send: the approved body, not the AI's text).
        detail: { via: "ai_connector", confirmationId: a.confirmationId, action_id: a.entry.id, tier: a.entry.tier, module: a.entry.module, status: a.status, outcome: a.outcome.slice(0, 300), changes: a.changes },
      });
    },
  };
}

/** Which actions are on, in words (whoami / list_modules). */
function actionsInWords(sw: Switches): string {
  if (!sw.main) return "switched off";
  const on = Object.entries(sw.modules).filter(([, v]) => v).map(([m]) => m);
  if (!on.length) return "switched on, but no module's actions are turned on";
  return `${on.join(", ")}${sw.high ? " (including high-risk actions)" : ""} — each only after the person confirms; list_write_actions shows them`;
}

/**
 * The person behind a connector token, or null (unknown / expired / revoked /
 * inactive / access removed / AI Connector access taken away). Two queries: the
 * token + every access rule (store.checkAccessToken), then the member row with
 * its department. Both bypass Hyperdrive's read cache. `onUnknown`: told when the
 * null only means the ERP account could not be read right now.
 */
export async function mcpIdentity(db: DB, token: string, onUnknown?: () => void): Promise<Identity | null> {
  await Promise.all([mcpDb(db), accessTablesReady(db)]);
  const t = await checkAccessToken(db, token);
  if (!t || !t.active || t.removed) return null;
  // Their ERP account: still active, password not changed since they connected (lib/session-ends.ts).
  const account = await erpAccountState(db, t.memberId, t.connectedAt);
  if (account === "unknown") onUnknown?.();
  if (account !== "ok") return null;
  // Fresh (db/fresh.ts): a person switched off a moment ago must not get one more answer.
  const me = await db.query.member.findFirst({ where: and(eq(member.id, t.memberId), bypassReadCache()), with: { department: true } });
  if (!me || !mayUse(me) || isReviewEmail(me.email)) return null; // no connector for the store review account
  // Connector admins always may; everyone else needs an approval (store.hasMcpAccess's rule).
  if (!isMcpAdminRole(me.role) && !t.approved) return null;
  const modules = resolveModules(me.role, t.moduleChoices);
  await actAs(db, memberActor(me, "ai_connector"));
  return { tokenId: t.tokenId, clientId: t.clientId, me: { ...me, loginAs: null }, modules, memo: new Map() };
}

export type ReadOutcome = { result: ToolResult; status: number; note: string; target: string; body: unknown; removed: string[] };

/** Read one catalogue endpoint as the person; shared with the leak check. */
export async function readEndpoint(db: DB, id: Identity, rawPath: unknown, query: unknown): Promise<ReadOutcome> {
  const d = classifyPath(rawPath);
  if (!d.ok) return { result: text(d.reason, true), status: 400, note: "blocked path", target: String(rawPath ?? "").slice(0, 200), body: null, removed: [] };
  const q: Record<string, unknown> = {};
  if (query && typeof query === "object" && !Array.isArray(query)) {
    for (const [k, v] of Object.entries(query as Record<string, unknown>)) {
      if (v === undefined || v === null || typeof v === "object") continue;
      q[k.slice(0, 40)] = typeof v === "string" ? v.slice(0, 200) : v;
    }
  }
  const qs = new URLSearchParams(Object.entries(q).map(([k, v]) => [k, String(v)])).toString();
  const target = d.path + (qs ? `?${qs}` : "");
  const found = findEndpoint(d.path);
  // The blocklist again, on the route that will answer (its catalogue pattern), not only the path typed.
  if (found && (isBlockedPath(found.ep.path) || !isExactPath(d.path))) {
    return { result: text("That part of Houzs Connect is not available through the AI connector.", true), status: 400, note: "blocked path", target, body: null, removed: [] };
  }
  if (!found) {
    return { result: text("Unknown path — call list_endpoints to see what can be read.", true), status: 404, note: "unknown path", target, body: null, removed: [] };
  }
  if (!endpointOpenTo(found.ep, id.modules)) {
    return {
      result: text(`Not available to your role: "${found.ep.module}" is not turned on for this account in Houzs Connect.`, true),
      status: 403,
      note: "no permission",
      target,
      body: null,
      removed: [],
    };
  }
  // The data's capability too, as on the web (review of #277): Payments needs "payments", like its CSV.
  if (found.ep.cap && !(await can(id.me, found.ep.cap))) {
    return {
      result: text(`Not available to your role: it needs the "${found.ep.cap}" permission (Settings → Roles & permissions).`, true),
      status: 403,
      note: "no permission",
      target,
      body: null,
      removed: [],
    };
  }
  let body: unknown;
  try {
    const ctx: ReadCtx = { db, me: id.me, modules: id.modules, memo: id.memo, bucket: filesBucket() };
    body = await found.ep.run(ctx, found.params, q);
  } catch (e) {
    if (e instanceof ReadError) return { result: text(e.message, true), status: e.status, note: e.message.slice(0, 120), target, body: null, removed: [] };
    console.error("[mcp] read failed:", errorForLog(e));
    return { result: text("Houzs Connect could not read that just now. Try again, or narrow the query.", true), status: 500, note: "read failed", target, body: null, removed: [] };
  }
  const { value, removed } = redactSecrets(body);
  const notes = removed.size ? [`Credential fields removed: ${[...removed].join(", ")}.`] : [];
  return { result: text(fitReply(value, notes).text), status: 200, note: "", target, body: value, removed: [...removed] };
}

/**
 * connect_get with all_pages: the same readEndpoint (module gate, the person's
 * conversation scope, redaction) page after page by offset, the offset moving
 * by the rows actually read, joined and fitted to whole rows.
 */
export async function readAllPagesEndpoint(db: DB, id: Identity, rawPath: unknown, query: unknown): Promise<ReadOutcome> {
  const base = query && typeof query === "object" && !Array.isArray(query) ? (query as Record<string, unknown>) : {};
  let offset = Math.max(0, Math.floor(Number(base.offset ?? 0)) || 0);
  let target = String(rawPath ?? "").slice(0, 200);
  const removed = new Set<string>();
  const pages = await readAllPages(async (page) => {
    const r = await readEndpoint(db, id, rawPath, { limit: 200, ...base, offset });
    if (page === 1) target = r.target;
    if (r.result.isError) return { ok: false, status: r.status, message: r.result.content[0]?.type === "text" ? r.result.content[0].text : "Read failed.", note: r.note };
    for (const k of r.removed) removed.add(k);
    offset += pageShape(r.body)?.rows.length ?? 0;
    return { ok: true, value: r.body };
  }, 1);
  if (!pages.ok) return { result: text(pages.message, true), status: pages.status, note: pages.note, target, body: null, removed: [] };
  const joined = joinedReply(pages) as Record<string, unknown> & { allPages: Record<string, unknown> };
  joined.allPages = { ...joined.allPages, nextPage: null, nextOffset: /cap|failed|not a list/.test(pages.stoppedBecause) ? offset : null };
  if ("hasMore" in joined) delete joined.hasMore;
  const notes = removed.size ? [`Credential fields removed: ${[...removed].join(", ")}.`] : [];
  return { result: text(fitReply(joined, notes).text), status: 200, note: `all_pages: ${pages.pagesRead} pages, ${pages.rows.length} rows`, target: `${target} [all_pages]`, body: joined, removed: [...removed] };
}

/** A quick answer is a catalogue endpoint with its own tool name: same gate, redaction and log. */
const QUICK_PATHS: Record<string, (args: Record<string, unknown>) => { path: string; query: Record<string, unknown> }> = {
  inbox_overview: () => ({ path: "/inbox/overview", query: {} }),
  service_performance: (a) => ({ path: "/dashboard/service", query: a.days === undefined ? {} : { days: a.days } }),
  reply_speed: () => ({ path: "/dashboard/reply-speed", query: {} }),
  message_delivery: (a) => ({ path: "/logs/delivery", query: a.days === undefined ? {} : { days: a.days } }),
  contacts_summary: () => ({ path: "/contacts/summary", query: {} }),
  campaign_summary: () => ({ path: "/campaigns/summary", query: {} }),
  customer_mood_scan: (a) => ({ path: "/inbox/mood-scan", query: { date: a.date, from: a.from, to: a.to } }),
  waiting_now: (a) => ({ path: "/inbox/waiting", query: a.limit === undefined ? {} : { limit: a.limit } }),
  agent_workload: (a) => ({ path: "/dashboard/agents", query: { period: a.period, from: a.from, to: a.to } }),
};

/** Quick answers whose rows carry a conversationId: the reply gets each row's inbox link. */
const LINKED = new Set(["waiting_now", "customer_mood_scan"]);

/** A read's body with inbox links added, re-fitted under the reply cap. */
function relink(r: ReadOutcome, body: unknown, origin: string): ReadOutcome {
  const notes = r.removed.length ? [`Credential fields removed: ${r.removed.join(", ")}.`] : [];
  return { ...r, result: text(fitReply(addConversationLinks(body, origin), notes).text) };
}

const strArg = (v: unknown, n = 200) => (typeof v === "string" ? v.trim().slice(0, n) : typeof v === "number" ? String(v) : "");

/**
 * chat_review: /inbox/chat-review (inbox visibility; the endpoint itself holds the
 * supervisor gate) + /dashboard/agents for reply times in the Dashboard's own
 * measurement — a person without the Dashboard gets that part as "no access".
 */
async function chatReviewTool(db: DB, id: Identity, args: Record<string, unknown>, origin: string): Promise<ReadOutcome> {
  const q = { period: args.period, from: args.from, to: args.to };
  const [rev, agents] = await Promise.all([readEndpoint(db, id, "/inbox/chat-review", q), readEndpoint(db, id, "/dashboard/agents", q)]);
  if (rev.result.isError) return rev;
  const a = briefPart(agents, "the Dashboard");
  const ag = a.ok ? (a.value as Record<string, unknown>) : null;
  const replyTimes = ag
    ? {
        timing: ag.timing,
        team: ag.team,
        previousPeriod: ag.previousPeriod,
        byAgent: ((ag.byAgent as Record<string, unknown>[] | undefined) ?? []).slice(0, 15).map((p) => ({ name: p.name, replies: p.replies, avgFirstReply: p.avgFirstReply, avgReply: p.avgReply, firstReplyOnTime: p.firstReplyOnTime })),
      }
    : { unavailable: (a as { message: string }).message };
  return relink(rev, { ...(rev.body as Record<string, unknown>), replyTimes }, origin);
}

/** customer_chat_summary: /conversations?q= (to find the customer) then /conversations/:id, both as the person. */
async function customerChatSummary(db: DB, id: Identity, args: Record<string, unknown>, origin: string): Promise<ReadOutcome> {
  const query = strArg(args.query, 100);
  let pick = strArg(args.conversationId, 100);
  const target = `customer_chat:${(query || pick).slice(0, 100)}`;
  let matches: Record<string, unknown>[] = [];
  if (!pick) {
    if (!query) return { result: text("Give a customer name, phone or order number (query), or a conversationId.", true), status: 400, note: "no query", target, body: null, removed: [] };
    const s = await readEndpoint(db, id, "/conversations", { q: query, limit: 25 });
    if (s.result.isError) return { ...s, target };
    matches = ((s.body as Record<string, unknown>)?.conversations as Record<string, unknown>[] | undefined) ?? [];
    if (!matches.length) return { ...s, target, result: asJson({ found: false, message: `No conversation you can see in Service matches "${query}".` }), note: "no match" };
    // Live test 12 (owner 2026-12-14): several matches → every one listed with what tells them
    // apart, and the person picks; never the newest one silently.
    if (matches.length > 1) {
      return {
        ...s,
        target,
        note: "several",
        result: asJson({
          found: "several",
          message: `${matches.length >= 25 ? "25 or more" : matches.length} conversations match "${query}". None was opened: ask the person which one, then call customer_chat_summary with its conversationId.`,
          matches: matches.map((m) => ({
            conversationId: String(m.id),
            customer: m.customer ?? null,
            status: m.status ?? null,
            assignedTo: m.assignedTo ?? null,
            department: m.department ?? null,
            lastMessageAt: (m.lastMessage as Record<string, unknown> | undefined)?.at ?? m.lastMessageAt ?? null,
          })),
        }),
      };
    }
    pick = String(matches[0].id);
  }
  const msgs = typeof args.messages === "number" ? Math.min(100, Math.max(1, Math.floor(args.messages))) : CHAT_SUMMARY_MESSAGES;
  const t = await readEndpoint(db, id, `/conversations/${pick}`, { limit: msgs });
  if (t.result.isError) return { ...t, target };
  return relink({ ...t, target }, summariseCustomerChat(t.body, matches.filter((m) => String(m.id) !== pick)), origin);
}

/** data_gaps: three catalogue reads as the person; each keeps its own module gate. */
async function dataGaps(db: DB, id: Identity, origin: string): Promise<unknown> {
  const [contacts, overview, unassigned] = await Promise.all([
    readEndpoint(db, id, "/contacts/gaps", {}),
    readEndpoint(db, id, "/inbox/overview", {}),
    readEndpoint(db, id, "/conversations", { assigned: "none", open: "true", limit: 10 }),
  ]);
  return addConversationLinks(
    buildDataGaps({ contacts: briefPart(contacts, "Contacts"), overview: briefPart(overview, "the Service inbox"), unassigned: briefPart(unassigned, "the Service inbox") }),
    origin
  );
}

/** One read of a composite answer as a brief part: refused / failed reads become one plain line. */
function briefPart(r: ReadOutcome, what: string): BriefPart {
  if (!r.result.isError) return { ok: true, value: r.body };
  return r.status === 403 ? { ok: false, message: `You do not have access to ${what} in Houzs Connect.` } : { ok: false, message: firstText(r.result).slice(0, 200), notRead: true };
}

async function dailyBrief(db: DB, id: Identity, origin: string): Promise<unknown> {
  // Four catalogue reads as the person, side by side; each keeps its own module gate.
  const [overview, mine, payments, delivery] = await Promise.all([
    readEndpoint(db, id, "/inbox/overview", {}),
    readEndpoint(db, id, "/conversations", { assigned: "me", open: "true", limit: 50 }),
    readEndpoint(db, id, "/payments", { status: "PENDING", limit: 5 }),
    readEndpoint(db, id, "/logs/delivery", { days: 1 }),
  ]);
  return buildDailyBrief(
    { overview: briefPart(overview, "the Service inbox"), mine: briefPart(mine, "the Service inbox"), payments: briefPart(payments, "payments"), delivery: briefPart(delivery, "System Logs") },
    { name: id.me.name },
    origin
  );
}

/** export_excel: page through one catalogue list as the person, through the one all_pages rule (readAllPages, ALL_PAGES_MAX_ROWS), into an .xlsx returned in the reply itself. */
async function exportExcel(db: DB, id: Identity, args: Record<string, unknown>): Promise<ReadOutcome> {
  const listName = String(args.list ?? "");
  const cfg = EXPORT_LISTS[listName];
  const target0 = `export:${listName.slice(0, 40)}`;
  if (!cfg) return { result: text(`Unknown list. Lists you can export: ${Object.keys(EXPORT_LISTS).join(", ")}.`, true), status: 400, note: "unknown list", target: target0, body: null, removed: [] };
  const part = partArg(args.part);
  if (part === null) return { result: text(BAD_PART, true), status: 400, note: "bad part", target: target0, body: null, removed: [] };
  const given = args.filters && typeof args.filters === "object" && !Array.isArray(args.filters) ? (args.filters as Record<string, unknown>) : {};
  const filters: Record<string, unknown> = {};
  for (const k of cfg.filters) if (given[k] !== undefined && given[k] !== null && typeof given[k] !== "object") filters[k] = given[k];
  // Live test 13 (owner 2026-12-14): a filter or field the list does not have is said, never dropped silently.
  const filtersIgnored = Object.keys(given).filter((k) => !cfg.filters.includes(k) || given[k] === null || typeof given[k] === "object");
  const fieldsNotFound = unknownFields(cfg.columns, args.fields);
  const target = `${target0}${Object.keys(filters).length ? `?${new URLSearchParams(Object.entries(filters).map(([k, v]) => [k, String(v)])).toString()}` : ""}`.slice(0, 480);
  const removed = new Set<string>();
  let offset = 0;
  const pages = await readAllPages(async () => {
    const r = await readEndpoint(db, id, cfg.path, { ...filters, limit: cfg.page, offset });
    if (r.result.isError) return { ok: false, status: r.status, message: firstText(r.result), note: r.note };
    for (const k of r.removed) removed.add(k);
    const got = ((r.body as Record<string, unknown>)?.[cfg.rowsKey] as unknown[] | undefined) ?? [];
    offset += got.length;
    return { ok: true, value: { [cfg.rowsKey]: got } };
  }, 1);
  if (!pages.ok) return { result: text(pages.message, true), status: pages.status, note: pages.note, target, body: null, removed: [] };
  const rows = pages.rows as Record<string, unknown>[];
  const truncated = /cap|failed/.test(pages.stoppedBecause);
  const columns = pickColumns(cfg.columns, args.fields);
  const fileName = exportFileName(listName, myToday());
  const bytes = await buildXlsx(cfg.title, columns, exportRows(rows, columns));
  const again = { list: listName, ...(Object.keys(filters).length ? { filters } : {}), ...(Array.isArray(args.fields) ? { fields: args.fields } : {}) };
  const fp = await filePart({ bytes, fileName, mimeType: XLSX_TYPE, uriKind: "export", uriId: listName, part, callFor: (n) => `export_excel ${JSON.stringify({ ...again, part: n })}` });
  if (!fp.ok) return { result: text(fp.message, true), status: fp.status, note: fp.status === 413 ? "too big" : "bad part", target, body: null, removed: [...removed] };
  const meta = {
    ...fp.meta,
    rows: rows.length,
    truncated,
    ...(truncated ? { note: `Stopped early (${pages.stoppedBecause}) — narrow the filters for the rest.` } : {}),
    columns: columns.map((c) => c.header),
    ...(fieldsNotFound.length
      ? {
          fieldsNotFound,
          fieldsNote: `${fieldsNotFound.length === (Array.isArray(args.fields) ? args.fields.length : 0) ? "None of the requested fields exist, so every column is included." : "These requested fields do not exist in this list and are not in the file."} Fields this list has: ${cfg.columns.map((c) => c.key).join(", ")}.`,
        }
      : {}),
    ...(filtersIgnored.length ? { filtersIgnored, filtersNote: `Not applied (this list does not filter by them, or the value was not a plain value). Filters this list takes: ${cfg.filters.join(", ") || "none"}.` } : {}),
    ...(removed.size ? { credentialFieldsRemoved: [...removed] } : {}),
  };
  return {
    result: { content: [{ type: "text", text: JSON.stringify(meta) }, fp.item] },
    status: 200,
    note: `${rows.length} rows${truncated ? ", truncated" : ""}, ${fp.note}`,
    target,
    body: null,
    removed: [...removed],
  };
}

const asJson = (v: unknown) => text(JSON.stringify(v));

/** The R2 FILES bucket (chat media copies), or null outside a Worker. */
function filesBucket(): R2Like | null {
  try {
    return ((getCloudflareContext().env as unknown as { FILES?: R2Like }).FILES ?? null) as R2Like | null;
  } catch {
    return null;
  }
}

/**
 * get_file's bytes: called by get-document.ts ONLY for a ref on the list it has
 * just re-read as the person. Loads through lib/chat-files.ts — the loader the
 * inbox media and payment receipt routes use. A file known to be over `max` is
 * not read into memory.
 */
async function fetchRecordFile(db: DB, id: Identity, ref: FileRef, max: number): Promise<FetchedFile> {
  const settingsFile = await loadSettingsFile(db, id.me.companyId, ref, max);
  if (settingsFile) return settingsFile;
  let loaded: LoadedFile;
  if (ref.owner.kind === "conversation" && ref.key.startsWith("msg/")) {
    const row = await db.query.message.findFirst({
      where: and(eq(message.id, ref.key.slice(4)), eq(message.conversationId, ref.owner.id)),
      columns: { interactivePayload: true, mediaUrl: true },
    });
    if (!row) return { ok: false, status: 404, error: NO_FILE };
    loaded = await loadMessageMedia(row, filesBucket());
  } else if (ref.owner.kind === "payment" && ref.key === "receipt") {
    const r = await db
      .select({ receiptMediaUrl: payment.receiptMediaUrl, contactId: payment.contactId })
      .from(payment)
      .innerJoin(contact, eq(contact.id, payment.contactId))
      .where(and(eq(payment.id, ref.owner.id), eq(contact.companyId, id.me.companyId)))
      .limit(1);
    if (!r[0]) return { ok: false, status: 404, error: NO_FILE };
    loaded = await loadReceipt(db, r[0], filesBucket());
  } else {
    return { ok: false, status: 404, error: NO_FILE };
  }
  if (!loaded.ok) return loaded;
  if (loaded.size !== null && loaded.size > max) {
    if (loaded.body instanceof ReadableStream) await loaded.body.cancel().catch(() => {});
    return { ok: true, mimeType: loaded.mimeType, size: loaded.size, body: null };
  }
  const bytes = new Uint8Array(loaded.body instanceof ArrayBuffer ? loaded.body : await new Response(loaded.body).arrayBuffer());
  return { ok: true, mimeType: loaded.mimeType, size: bytes.byteLength, body: bytes };
}

/** get_document / get_file bound to the person: every read through readEndpoint (module gate, inbox visibility, redaction). */
function documentDeps(db: DB, id: Identity, origin: string): GetDocumentDeps {
  return {
    origin,
    modules: id.modules,
    async read(path, query) {
      const r = await readEndpoint(db, id, path, query ?? {});
      if (r.result.isError) {
        const first = r.result.content[0];
        return { ok: false, status: r.status, message: first?.type === "text" ? first.text : "Read failed.", note: r.note };
      }
      return { ok: true, status: r.status, value: r.body };
    },
    candidates: (term) => documentCandidates({ db, me: id.me, modules: id.modules, memo: id.memo }, term),
    fetchFile: (ref, max) => fetchRecordFile(db, id, ref, max),
    describeFile: (ref) => describeRecordFile(db, id, ref),
  };
}

/** A listed file's type and size without its bytes (get-document.ts fillFileFacts); same lookups as fetchRecordFile. */
async function describeRecordFile(db: DB, id: Identity, ref: FileRef): Promise<{ mimeType: string | null; size: number | null }> {
  if (ref.owner.kind === "member") return { mimeType: "image/jpeg", size: null };
  if (ref.owner.kind === "conversation" && ref.key.startsWith("msg/")) {
    const row = await db.query.message.findFirst({
      where: and(eq(message.id, ref.key.slice(4)), eq(message.conversationId, ref.owner.id)),
      columns: { interactivePayload: true, mediaUrl: true },
    });
    return row ? describeMessageMedia(row, filesBucket()) : { mimeType: null, size: null };
  }
  if (ref.owner.kind === "payment" && ref.key === "receipt") {
    const r = await db
      .select({ receiptMediaUrl: payment.receiptMediaUrl, contactId: payment.contactId })
      .from(payment)
      .innerJoin(contact, eq(contact.id, payment.contactId))
      .where(and(eq(payment.id, ref.owner.id), eq(contact.companyId, id.me.companyId)))
      .limit(1);
    return r[0] ? describeReceipt(db, r[0], filesBucket()) : { mimeType: null, size: null };
  }
  return { mimeType: null, size: null };
}

const docResult = (o: GetDocumentReply): ToolResult => ({ content: [{ type: "text", text: o.text }, ...o.attached], ...(o.isError ? { isError: true } : {}) });

/** ChatGPT's fetch: one conversation or contact as {id, title, text, url, metadata}. */
async function fetchRecord(db: DB, id: Identity, rawId: unknown, origin: string): Promise<ReadOutcome> {
  const f = parseFetchId(rawId);
  if (!f) {
    return { result: text('Unknown id — use an id from search, e.g. "conversation:abc123" or "contact:abc123".', true), status: 400, note: "bad id", target: String(rawId ?? "").slice(0, 200), body: null, removed: [] };
  }
  const r = await readEndpoint(db, id, f.kind === "conversation" ? `/conversations/${f.rowId}` : `/contacts/${f.rowId}`, {});
  if (r.result.isError) return r;
  const doc = f.kind === "conversation" ? conversationDoc(r.body) : contactDoc(r.body);
  const room = MAX_RESULT_CHARS - 2_000;
  const body = {
    id: `${f.kind}:${f.rowId}`,
    title: doc.title,
    text: doc.text.length > room ? doc.text.slice(0, room) + "\n[cut — ask for fewer messages with connect_get]" : doc.text,
    url: recordUrl(origin, f.kind, f.rowId),
    metadata: r.removed.length ? { ...doc.metadata, credentialFieldsRemoved: r.removed } : doc.metadata,
  };
  return { ...r, result: asJson(body) };
}

/**
 * Round 5: the person as the help tools see them — role, modules, their company's
 * role-matrix capabilities (connect.role_permission over lib/permissions.ts
 * DEFAULTS, the same as can()) and company name. A missing table = the defaults.
 */
async function howtoViewer(db: DB, id: Identity): Promise<Viewer> {
  const saved = id.me.role === "SUPER_ADMIN"
    ? []
    : await readSavedAccess<{ capability: string; allowed: boolean }>(db, sql`select capability, allowed from connect.role_permission where company_id = ${id.me.companyId} and role = ${id.me.role === "OWNER" ? "ADMIN" : id.me.role}`);
  return { role: id.me.role, modules: id.modules, caps: capsFor(id.me.role, saved), company: (await companyName(db, id.me.companyId).catch(() => "")) ?? "" };
}

/** Round 5b: the screenshot's bytes, from the Worker's static assets (public/help-shots), base64. Null when not reachable. */
async function shotImage(origin: string, file: string): Promise<string | null> {
  const url = `${origin}/help-shots/${encodeURIComponent(file)}`;
  try {
    const assets = (getCloudflareContext().env as unknown as { ASSETS?: { fetch: (r: Request) => Promise<Response> } }).ASSETS;
    const res = assets ? await assets.fetch(new Request(url)) : await fetch(url);
    if (!res.ok) return null;
    return base64(new Uint8Array(await res.arrayBuffer()));
  } catch {
    return null;
  }
}

/** Round 5b: show_me — the WebP itself (image content, never SVG, never a link to it), the box, the live link. */
async function showMe(id: Identity, viewer: Viewer, args: Record<string, unknown>, origin: string): Promise<{ result: ToolResult; status: number; target: string; note: string }> {
  const hit: ShotHit | null = resolveShot(args, viewer);
  if (!hit) {
    return {
      result: text("No screenshot for that yet (or it is a page you cannot open). Give the steps from how_to with their links instead — each link highlights the button on the live page.", true),
      status: 404,
      target: `show_me ${String(args.guide_id ?? args.path ?? args.label ?? "").slice(0, 80)}`,
      note: "no shot",
    };
  }
  const data = await shotImage(origin, hit.shot.file);
  const meta = { type: "text" as const, text: JSON.stringify(showMeText(hit, origin)) };
  return {
    // The image block rides in content as MCP allows; nothing downstream reads it (show_me is never cached or structured).
    result: { content: data ? [meta, { type: "image", data, mimeType: "image/webp" }] : [meta] },
    status: 200,
    target: `show_me ${hit.page} ${hit.label}`.slice(0, 200),
    note: data ? "" : "image not loaded",
  };
}

async function callTool(db: DB, id: Identity, name: string, args: Record<string, unknown>, origin: string, logs: McpCallRow[]): Promise<ToolResult> {
  const t0 = Date.now();
  let status = 200;
  let note = "";
  let target = "";
  let question: string | null = null;
  let metricIds: string[] | null = null;
  let result: ToolResult;
  try {
    // Per person (email), tool calls only; refused calls are logged as 429 and not counted.
    // The admin leak check reads through readEndpoint, never here, so it is never limited.
    // This request's earlier calls are not in mcp_calls yet (logged after the answer), so add them.
    const c = await countRecentCalls(db, id.me.email);
    const inRequest = logs.filter((l) => l.status !== 429).length;
    const refused = rateLimitMessage({ minute: c.minute + inRequest });
    const def = TOOLS.find((tl) => tl.name === name);
    const cacheKey = CACHED_TOOLS.has(name) ? AnswerCache.key({ memberId: id.me.id, role: id.me.role, modules: id.modules, tool: name, args }) : "";
    const cached = cacheKey ? answerCache.get(cacheKey) : undefined;
    if (refused) {
      result = text(refused, true);
      status = 429;
      note = "rate limited";
    } else if (def?.supervisorOnly && !moodScanAllowed(id.me.role)) {
      // Chat content (owner 2026-11-26): customer_mood_scan's gate, before any read.
      result = text(name === "customer_mood_scan" ? MOOD_SCAN_REFUSAL : chatContentRefusal(name), true);
      status = 403;
      note = "supervisors and admins only";
      target = name;
    } else if (def?.anyModule && !toolAllowed(def, id.modules, id.me.role, null)) {
      // Round 4c P1: hidden from this person's tools/list → "no access" when called directly.
      result = text(`Not available to your role: ${name} needs ${def.anyModule.join(" or ")}, which is not turned on for this account in Houzs Connect.`, true);
      status = 403;
      note = "no permission";
      target = name;
    } else if (name === "attach_file") {
      target = "attach_file";
      const takes = (await usableEntries(catalogDeps(db, id), await readSwitches(db))).some((e) => e.file);
      const f = takes ? checkAiFile(args) : ({ ok: false, error: "No action that takes a file is switched on for you. An admin turns them on in Settings → AI Connector.", status: 403 } as const);
      if (f.ok) {
        const held = await storeAiFile(db, id.me, f);
        if (!held) {
          status = 413;
          note = "too much on hold";
          result = text("You already have 200 MB of files on hold here. They are dropped two days after you gave them; use Houzs Connect itself for this one.", true);
        } else {
          note = `${held.mime}, ${held.size} bytes`;
          result = asJson({ fileId: held.id, name: held.name, mime: held.mime, size: held.size, next: "Nothing has been sent or saved. Call propose_change with this fileId." });
        }
      } else {
        status = f.status;
        note = f.error.slice(0, 120);
        result = text(f.error, true);
      }
    } else if (def?.wrapper || name === "propose_change") {
      // Propose only: nothing is written to Connect here. A named tool turns the request into
      // ONE catalog action (write-actions.ts), then the same propose_change runs.
      const deps = catalogDeps(db, id);
      let o: Awaited<ReturnType<typeof proposeChange>>;
      if (def?.wrapper) {
        const plan = await planWrapper({ me: id.me, modules: id.modules, read: readAs(db, id), exec: connectExec(db, id.me) }, name, args);
        o = plan.ok ? await proposeChange(deps, plan.actionId, undefined, plan.changes, plan.labels, plan.warnings) : { ok: false, text: plan.error, status: plan.status, target: name };
      } else {
        o = await proposeChange(deps, args.action_id, args.target, args.changes);
      }
      status = o.status;
      target = o.target;
      note = o.ok ? `proposed (${o.tier})` : o.text.slice(0, 120);
      result = o.ok
        ? asJson({
            confirmationId: o.confirmationId,
            summary: o.summary,
            tier: o.tier,
            ...(o.structured ?? {}),
            expiresInMinutes: ACTION_TTL_MS / 60_000,
            next:
              o.tier === "high"
                ? "Nothing has been done yet. Show this summary to the person word for word. If they say yes, call confirm_action once: it does NOT run a high-risk action; it waits for the person's own click on Approve inside Houzs Connect (AI actions page). Otherwise call cancel_action."
                : "Nothing has been done yet. Show this summary to the person word for word and ask them to confirm. Only call confirm_action after they explicitly say yes; otherwise call cancel_action.",
          })
        : text(o.text, true);
    } else if (name === WRONG_ANSWER_TOOL.name) {
      // Phase 2: files one hub ticket with Connect's own hub key; writes nothing in Connect but mcp_feedback.
      const m = id.me;
      const o = await reportWrongAnswer(
        {
          reporter: { id: m.id, reporterId: m.email.trim().toLowerCase(), name: m.name, email: m.email, company: await companyName(db, m.companyId), department: m.department?.name ?? null },
          hub: hubConfig(),
          store: pgFeedbackStore(db),
          fetch: (input, init) => fetch(input, init),
          now: new Date(),
          mcpVersion: SERVER_INFO.version,
          newId: () => `mcpf_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`,
          metricDefinition: glossaryDefinition,
          knownMetric: (m) => glossaryDefinition(m) !== null || TOOLS.some((t) => t.name === m),
        },
        args,
      );
      status = o.status;
      note = o.note;
      target = o.target;
      question = o.questionRedacted;
      metricIds = o.metricIds;
      result = o.structured && o.ok ? { content: [{ type: "text", text: JSON.stringify({ message: o.text, ...o.structured }) }] } : text(o.text, !o.ok);
    } else if (name === "list_write_actions") {
      const o = await listWriteActions(catalogDeps(db, id), args.module);
      status = o.status;
      target = o.target;
      result = text(o.text, !o.ok);
    } else if (name === "confirm_action") {
      const o = await confirmChange(catalogDeps(db, id), args.confirmationId);
      status = o.status;
      target = o.target;
      note = o.ok ? (o.status === 202 ? "awaiting in-app approval" : "confirmed") : o.text.slice(0, 120);
      result = o.structured ? { content: [{ type: "text", text: JSON.stringify({ message: o.text, ...o.structured }) }], structuredContent: { message: o.text, ...o.structured }, ...(o.ok ? {} : { isError: true }) } : text(o.text, !o.ok);
      if (o.ok && o.status === 200) answerCache.clearMember(id.me.id); // the person's summaries are stale now
    } else if (name === "cancel_action") {
      const cid = String(args.confirmationId ?? "").trim();
      const ok = CONFIRMATION_ID.test(cid) && (await pgActionStore(db).cancel(cid, id.tokenId, id.me.id));
      status = ok ? 200 : 404;
      target = `cancel:${cid.slice(0, 40)}`;
      result = text(ok ? "Cancelled. Nothing was sent or changed." : "Houzs Connect has no waiting confirmation like that for you on this connection, so there was nothing to cancel (it may already be confirmed, cancelled or expired).", !ok);
    } else if (isHowtoTool(name)) {
      // Round 5: pure help — no Connect data; a question no guide answers is logged (note "no-guide").
      const o = runHowtoTool({ viewer: await howtoViewer(db, id), origin, hasShot }, name, args);
      result = o.result;
      status = o.status;
      note = o.note;
      target = o.target;
    } else if (name === "explain_screen" || name === "where_is") {
      const o = runScreenTool({ viewer: await howtoViewer(db, id), origin, hasShot }, name, args);
      result = o?.result ?? text(`Unknown tool: ${name}`, true);
      status = o?.status ?? 400;
      note = o?.note ?? "";
      target = o?.target ?? name;
    } else if (name === "show_me") {
      const o = await showMe(id, await howtoViewer(db, id), args, origin);
      result = o.result;
      status = o.status;
      note = o.note;
      target = o.target;
    } else if (cached) {
      // Round 4c P4: same person, role, modules and arguments within 60 s — the gates above already ran.
      result = cached;
      note = "cached";
      target = `${name} (cached)`;
    } else if (name === "chat_review" || name === "customer_chat_summary") {
      const r = name === "chat_review" ? await chatReviewTool(db, id, args, origin) : await customerChatSummary(db, id, args, origin);
      result = r.result;
      status = r.status;
      note = r.note;
      target = r.target;
    } else if (name === "data_gaps") {
      target = `data_gaps:${myToday()}`;
      result = asJson(await dataGaps(db, id, origin));
    } else if (name === "daily_brief") {
      target = `daily_brief:${myToday()}`;
      result = asJson(await dailyBrief(db, id, origin));
    } else if (name === "export_excel") {
      const r = await exportExcel(db, id, args);
      result = r.result;
      status = r.status;
      note = r.note;
      target = r.target;
    } else if (name === "whoami") {
      const m = id.me;
      const sw = await readSwitches(db);
      result = text(
        JSON.stringify({
          name: m.name,
          email: m.email,
          company: await companyName(db, m.companyId),
          role: m.role,
          title: m.title,
          department: m.department?.name ?? null,
          modules: id.modules,
          readOnly: !sw.main,
          actions: actionsInWords(sw),
          // Peer review, 24 Dec: while nothing can be changed, say exactly
          // which switch, on which page, and who may turn it on — so the
          // answer is something the person can act on, not "ask an admin".
          ...(howToTurnActionsOn(sw) ? { howToTurnActionsOn: howToTurnActionsOn(sw) } : {}),
        })
      );
    } else if (name === "list_modules") {
      const sw = await readSwitches(db);
      result = text(
        JSON.stringify({
          readOnly: !sw.main,
          actions: actionsInWords(sw),
          ...(howToTurnActionsOn(sw) ? { howToTurnActionsOn: howToTurnActionsOn(sw) } : {}),
          modules: moduleCatalog(id.modules),
          neverAvailable: MCP_BLOCKED_PREFIXES.slice(0, 4),
          tip: "Call list_endpoints (optionally with a module), then connect_get.",
        })
      );
    } else if (name === "list_endpoints") {
      const mod = typeof args.module === "string" ? args.module.trim() : "";
      target = mod;
      const eps = ENDPOINTS.filter((e) => endpointOpenTo(e, id.modules) && (!mod || e.module === mod)).map((e) => ({
        path: e.path,
        module: e.module,
        description: e.description,
        query: e.params ?? {},
      }));
      result = text(JSON.stringify({ endpoints: eps }));
    } else if (name === "connect_get" && args.all_pages === true) {
      const r = await readAllPagesEndpoint(db, id, args.path, args.query);
      result = r.result;
      status = r.status;
      note = r.note;
      target = r.target;
    } else if (name === "connect_get" || QUICK_PATHS[name]) {
      const q = QUICK_PATHS[name] ? QUICK_PATHS[name](args) : { path: args.path, query: args.query };
      const r0 = await readEndpoint(db, id, q.path, q.query);
      const r = LINKED.has(name) && !r0.result.isError ? relink(r0, r0.body, origin) : r0;
      result = r.result;
      status = r.status;
      note = r.note;
      target = r.target;
    } else if (name === "search") {
      const query = typeof args.query === "string" ? args.query : "";
      target = query.slice(0, 200);
      if (!id.modules.includes("inbox") && !id.modules.includes("contacts")) {
        result = text("Not available to your role: neither Service nor Contacts is turned on for this account in Houzs Connect.", true);
        status = 403;
        note = "no permission";
      } else {
        result = asJson({ results: await searchRecords({ db, me: id.me, modules: id.modules, memo: id.memo }, query, origin) });
      }
    } else if (name === "get_document" || name === "get_file") {
      const deps = documentDeps(db, id, origin);
      const o = name === "get_document" ? await runGetDocument(deps, args.number, args.attachments !== false) : await runGetFile(deps, args.id, args.part);
      result = docResult(o);
      status = o.status;
      note = o.note;
      target = o.target;
    } else if (name === "audit_trail") {
      const deps = { ...documentDeps(db, id, origin), trail: (scope: Parameters<typeof readTrail>[1]["scope"], from: Date | null, to: Date | null, limit: number) => readTrail(db, { scope, companyId: id.me.companyId, from, to, limit }) };
      const o = await runAuditTrail(deps, args);
      result = text(o.text, o.isError);
      status = o.status;
      note = o.note;
      target = o.target;
    } else if (name === "fetch") {
      const r = await fetchRecord(db, id, args.id, origin);
      result = r.result;
      status = r.status;
      note = r.note;
      target = r.target;
    } else {
      result = text(`Unknown tool: ${name}`, true);
      status = 400;
    }
    if (STRUCTURED_TOOLS.has(name) && !result.isError && !result.structuredContent) result = structured(name, result, origin);
    if (!result.isError && !FIXED_SHAPE_TOOLS.has(name)) result = quoted(result);
    if (cacheKey && !cached && !result.isError && status === 200) answerCache.set(cacheKey, id.me.id, result);
  } catch (e) {
    // Details stay in the server log; the AI gets generic text only (security review 13).
    console.error("[mcp] tool failed:", name, errorForLog(e));
    result = text("The tool failed. Try again.", true);
    status = 500;
  }
  logs.push({
    tokenId: id.tokenId,
    memberId: id.me.id,
    email: id.me.email,
    companyId: id.me.companyId,
    clientId: id.clientId,
    tool: name,
    target,
    status,
    ok: !result.isError,
    note: noteOrRefusal(note, !result.isError, result.content[0]),
    ms: Date.now() - t0,
    questionRedacted: question,
    question: question === null ? questionOf(name, args) : "",
    metricIds,
    errorClass: errorClassOf(status, !result.isError, note),
    clientVersion: id.clientVersion ?? null,
  });
  return result;
}

/** The hub address and Connect's hub key (the same ones IT Support uses), or null while either is unset. */
function hubConfig(): HubConfig | null {
  try {
    const env = getCloudflareContext().env as unknown as { IT_HUB_URL?: string; IT_HUB_API_KEY?: string };
    const base = (env.IT_HUB_URL ?? "").trim().replace(/\/+$/, "");
    const key = (env.IT_HUB_API_KEY ?? "").trim();
    return base && key ? { base, key } : null;
  } catch {
    return null; // not inside a Worker request (scripts): no hub
  }
}

/** A glossary term's definition as the metric definition of a wrong-answer report (Connect has no metric registry yet). */
function glossaryDefinition(metricId: string): string | null {
  const k = metricId.trim().toLowerCase().replace(/[_.]+/g, " ");
  const t = GLOSSARY.find((g) => g.term.toLowerCase() === k || g.aliases.some((a) => a.toLowerCase() === k));
  return t ? t.definition.slice(0, 500) : null;
}

/**
 * Tools for this person (round 4c P1): only what they can use — modules, the
 * supervisor gate, and the admin's action switches (`sw`; null = actions off).
 * Internal keys are not sent; quick answers carry their outputSchema (P3).
 */
export function toolsFor(modules: Module[], role?: string | null, sw: Switches | null = null) {
  return TOOLS.filter((t) => toolAllowed(t, modules, role, sw)).map((t) => {
    const out: Record<string, unknown> = { ...t };
    for (const k of ["module", "anyModule", "supervisorOnly", "wrapper", "actionTool"]) delete out[k];
    if (STRUCTURED_TOOLS.has(t.name)) out.outputSchema = QUICK_OUTPUT_SCHEMA;
    return out;
  });
}

/** Prompts for this person (round 4c P2): a prompt shows when the tool it relies on does. */
function promptsFor(modules: Module[], role: string | null | undefined) {
  return [DAILY_BRIEF_PROMPT, ...PROMPTS, ...ROLE_PROMPTS, ...HOWTO_PROMPTS].filter((p) => {
    const t = TOOLS.find((x) => x.name === (PROMPT_TOOL[p.name] ?? HOWTO_PROMPT_TOOL[p.name]));
    return !t || toolAllowed(t, modules, role, null);
  });
}

/**
 * One JSON-RPC message. Tool calls append their call-log row to `logs`; the
 * caller writes them (handleMcpPost: one insert, after the answer). Without
 * `logs` (a direct caller), they are written before returning.
 */
export async function handleRpc(db: DB, id: Identity, m: RpcReq, origin = "", logs?: McpCallRow[]): Promise<unknown> {
  const reply = (result: unknown) => ({ jsonrpc: "2.0", id: m.id ?? null, result });
  if (!m || typeof m !== "object") return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } };
  switch (m.method) {
    case "initialize": {
      const asked = String(m.params?.protocolVersion ?? "");
      const protocolVersion = MCP_PROTOCOL_VERSIONS.includes(asked) ? asked : MCP_PROTOCOL_VERSIONS[0];
      return reply({ protocolVersion, capabilities: { tools: { listChanged: false }, prompts: { listChanged: false } }, serverInfo: SERVER_INFO, instructions: instructionsFor(await readSwitches(db)) });
    }
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: toolsFor(id.modules, id.me.role, await readSwitches(db)) });
    case "tools/call": {
      const own = logs ?? [];
      const r = await callTool(db, id, String(m.params?.name ?? ""), (m.params?.arguments as Record<string, unknown> | undefined) ?? {}, origin, own);
      if (!logs) await logCalls(db, own);
      return reply(r);
    }
    case "resources/list":
      return reply({ resources: [] });
    case "prompts/list":
      return reply({ prompts: promptsFor(id.modules, id.me.role) });
    case "prompts/get": {
      const name = String(m.params?.name ?? "");
      const shown = promptsFor(id.modules, id.me.role).find((p) => p.name === name);
      const body = !shown
        ? null
        : name === DAILY_BRIEF_PROMPT.name
          ? DAILY_BRIEF_TEXT
          : (rolePromptText(name) ?? howtoPromptText(name, (m.params?.arguments as Record<string, unknown> | undefined) ?? {}) ?? promptText(name, (m.params?.arguments as Record<string, unknown> | undefined) ?? {}));
      if (body === null) return { jsonrpc: "2.0", id: m.id ?? null, error: { code: -32602, message: `Unknown prompt: ${name.slice(0, 60)}` } };
      return reply({ description: shown?.description ?? "", messages: [{ role: "user", content: { type: "text", text: body } }] });
    }
    default:
      if (m.id === undefined || m.id === null || (m.method ?? "").startsWith("notifications/")) return null;
      return { jsonrpc: "2.0", id: m.id, error: { code: -32601, message: `Method not found: ${m.method ?? ""}` } };
  }
}

export { CORS_HEADERS };

/** Messages in one JSON-RPC batch. */
export const MAX_BATCH = 10;

const json = (body: unknown, status = 200, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...CORS_HEADERS, ...extra } });

const MAX_BODY_BYTES = 8 * 1024 * 1024;

/**
 * The whole POST /api/mcp exchange. `origin` is the public address
 * (core.originFor). `defer` runs bookkeeping after the response (the route
 * passes the Worker's waitUntil); without it the call log is written before
 * returning (scripts, tests).
 */
export async function handleMcpPost(db: DB, req: Request, origin: string, defer?: (p: Promise<unknown>) => void): Promise<Response> {
  const token = (req.headers.get("authorization") ?? "").match(/^Bearer\s+(.+)$/i)?.[1]?.trim() ?? "";
  let unknown = false;
  const id0 = token ? await mcpIdentity(db, token, () => (unknown = true)) : null;
  // Not "invalid_token": the AI app would ask the person to connect again.
  if (unknown) return json({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "Houzs Connect could not check this account right now. Try again in a minute." } }, 503, { "Retry-After": "30" });
  const id = id0 ? { ...id0, clientVersion: clientVersionOf(req.headers.get("user-agent")) } : null;
  if (!id) {
    return json({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "Unauthorized" } }, 401, {
      "WWW-Authenticate": `Bearer realm="houzs-connect", resource_metadata="${origin}/.well-known/oauth-protected-resource/api/mcp"${token ? ', error="invalid_token"' : ""}`,
    });
  }
  // One file of AI_FILE_MAX_BYTES as base64, and room for the message around it: more is refused unread.
  if (Number(req.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) return json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Request too large: send one file of at most 5 MB at a time" } }, 413);
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400);
  }
  const msgs = Array.isArray(body) ? (body as RpcReq[]) : [body as RpcReq];
  if (msgs.length > MAX_BATCH) return json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Too many messages in one batch" } }, 400);
  const out: unknown[] = [];
  const logs: McpCallRow[] = [];
  for (const m of msgs) {
    const r = await handleRpc(db, id, m, origin, logs);
    if (r) out.push(r);
  }
  if (logs.length) {
    const write = logCalls(db, logs);
    if (defer) defer(write);
    else await write;
  }
  if (out.length === 0) return new Response(null, { status: 202, headers: CORS_HEADERS });
  return json(Array.isArray(body) ? out : out[0]);
}
