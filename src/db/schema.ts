// Houzs Connect - Drizzle schema (Postgres).
//
// Deployed the "Houzs way": Cloudflare Worker + Hyperdrive -> the COMPANY Supabase
// project, same account as the ERP. To avoid colliding with the ERP's `public`
// tables (Contact/Message/Payment etc. would clash) every Connect table lives in a
// dedicated `connect` schema (pgSchema below). The ERP owns `public`; Connect owns
// `connect`; one database, one Hyperdrive, zero collisions.
//
// Columns are snake_case (ERP convention). App code keeps camelCase TS keys.
// IDs are cuid2 (app-generated at insert; see $defaultFn) to match the app's
// existing id shape.

import { createId } from "@paralleldrive/cuid2";
import { relations } from "drizzle-orm";
import {
  boolean,
  doublePrecision,
  integer,
  jsonb,
  pgSchema,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  index,
} from "drizzle-orm/pg-core";

export const connect = pgSchema("connect");

// ─────────────────────────── Enums ───────────────────────────

export const roleEnum = connect.enum("Role", [
  // Added by migration 0013: every permission, plus final approval of access
  // requests and control of roles, billing and channels.
  "SUPER_ADMIN",
  "OWNER",
  "ADMIN",
  "MANAGER",
  "AGENT",
  "SALES",
  "DRIVER",
  "VIEWER",
]);

export const fieldTypeEnum = connect.enum("FieldType", [
  "TEXT",
  "NUMBER",
  "DATE",
  "BOOLEAN",
  "SELECT",
]);

export const conversationStatusEnum = connect.enum("ConversationStatus", [
  "OPEN",
  "CLOSED",
  "QUEUE",
  "PENDING",
]);

export const directionEnum = connect.enum("Direction", ["IN", "OUT"]);

export const messageTypeEnum = connect.enum("MessageType", [
  "TEXT",
  "INTERACTIVE",
  "TEMPLATE",
  "IMAGE",
  "DOCUMENT",
  "AUDIO",
  "VIDEO",
]);

export const messageStatusEnum = connect.enum("MessageStatus", [
  "QUEUED",
  "SENT",
  "DELIVERED",
  "READ",
  "FAILED",
]);

export const automationStatusEnum = connect.enum("AutomationStatus", [
  "DRAFT",
  "PUBLISHED",
]);

export const paymentStatusEnum = connect.enum("PaymentStatus", [
  "PENDING",
  "VERIFIED",
  "REJECTED",
]);

const id = () =>
  text("id")
    .primaryKey()
    .$defaultFn(() => createId());

// ─────────────────────────── Org & people ───────────────────────────

export const company = connect.table(
  "company",
  {
    id: id(),
    name: text("name").notNull(),
    slug: text("slug").notNull().unique(),
    // ERP org sync (one-way ERP -> Connect). The ERP `companies` master is the
    // source of truth; these mirror companies.id / companies.code / is_active so
    // 2990 shows up and multi-tenant scoping resolves. Nullable so pre-sync
    // seeded rows stay valid; a (non-partial) unique index keeps erp_company_id
    // 1:1. It must be NON-partial: Postgres won't match a bare ON CONFLICT
    // target to a partial index (42P10), and the sync upserts on erp_company_id.
    // NULLs are distinct in a unique index, so seeded rows (null) still coexist.
    erpCompanyId: integer("erp_company_id"),
    code: text("code"),
    active: boolean("active").notNull().default(true),
    // Tags follow another company: when set, this company reads and writes THAT
    // company's tag list instead of its own (src/lib/tag-scope.ts). Null = owns
    // its own tags. Migration 0038.
    tagOwnerCompanyId: text("tag_owner_company_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    erpCompanyIdx: uniqueIndex("company_erp_company_id_key").on(t.erpCompanyId),
  })
);

export const member = connect.table(
  "member",
  {
    id: id(),
    companyId: text("company_id").notNull(),
    name: text("name").notNull(),
    // Email is NO LONGER globally unique: the ERP org sync fans one ERP user out
    // to one member row per granted company, so the same email legitimately
    // appears once per company. Uniqueness is (company_id, email) and identity is
    // (company_id, erp_user_id) — both non-partial unique indexes below.
    email: text("email").notNull(),
    phone: text("phone"),
    title: text("title"),
    role: roleEnum("role").notNull().default("AGENT"),
    status: text("status").notNull().default("active"),
    concurrencyLimit: integer("concurrency_limit").notNull().default(0),
    managerId: text("manager_id"),
    departmentId: text("department_id"),
    // NOTE: connect.member also has `last_seen_at` (migration 0010). It is left
    // out of this definition on purpose and read/written by lib/presence.ts —
    // see the note there.
    // ERP org sync: the ERP users.id this member mirrors, and a soft-delete flag
    // (members are never hard-deleted — they may own conversation assignments —
    // so a user removed from the ERP is marked active=false instead).
    erpUserId: integer("erp_user_id"),
    active: boolean("active").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    companyIdx: index("member_company_idx").on(t.companyId),
    managerIdx: index("member_manager_idx").on(t.managerId),
    // Replaces the dropped global email-unique: a person is unique WITHIN a
    // company by email (but recurs across companies via the fan-out). This is
    // also the login upsert's conflict target — see app/login/actions.ts — so it
    // must be NON-partial (a bare ON CONFLICT target won't match a partial index,
    // 42P10). NULLs are distinct in a unique index anyway, so this keeps the same
    // "multiple null rows per company allowed" behavior.
    companyEmailUnique: uniqueIndex("member_company_email_unique").on(t.companyId, t.email),
    erpUserIdx: uniqueIndex("member_company_erp_user_key").on(t.companyId, t.erpUserId),
  })
);

/**
 * A staff profile photo (migration 0015). Keyed by the person's lower-cased
 * email, not a member id: the org sync gives one person a member row per
 * company, and the photo is theirs in all of them. `data` is a base64 JPEG the
 * browser has already cropped to 256×256 (src/lib/member-photo.ts). Its own
 * table rather than a `member` column, so a deploy that lands before the
 * migration cannot break the member reads that sign-in depends on.
 */
export const memberPhoto = connect.table("member_photo", {
  email: text("email").primaryKey(),
  data: text("data").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  updatedBy: text("updated_by"),
});

/**
 * Per-person UI preferences that should follow the person across devices —
 * keyed by lower-cased email, like member_photo, so one person's choice holds in
 * every company they belong to. Today: the contacts table's optional columns
 * (comma-joined keys). Self-applied at runtime (db/ensure-member-pref.ts); a
 * deploy before its migration must not break the contacts page.
 */
export const memberPref = connect.table("member_pref", {
  email: text("email").primaryKey(),
  /** Comma-joined optional contact-column keys (see ContactsView). */
  contactsCols: text("contacts_cols"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const department = connect.table(
  "department",
  {
    id: id(),
    companyId: text("company_id").notNull(),
    name: text("name").notNull(),
  },
  (t) => ({ companyIdx: index("department_company_idx").on(t.companyId) })
);

export const team = connect.table(
  "team",
  {
    id: id(),
    companyId: text("company_id").notNull(),
    name: text("name").notNull(),
  },
  (t) => ({ companyIdx: index("team_company_idx").on(t.companyId) })
);

export const teamMember = connect.table(
  "team_member",
  {
    teamId: text("team_id").notNull(),
    memberId: text("member_id").notNull(),
  },
  (t) => ({ pk: primaryKey({ columns: [t.teamId, t.memberId] }) })
);

// ─────────────────────────── Channels ───────────────────────────

export const channel = connect.table(
  "channel",
  {
    id: id(),
    companyId: text("company_id").notNull(),
    displayName: text("display_name").notNull(),
    phone: text("phone").notNull(),
    // The Meta phone number id this channel receives on and sends from. This is
    // what lets one WhatsApp Business Account carry several companies' numbers:
    // the webhook reads value.metadata.phone_number_id and files the message
    // under the channel (and so the company) holding that id, and every reply on
    // the channel's conversations goes out from it. NULL on a channel that has no
    // number yet — src/lib/whatsapp/channels.ts covers the one legacy case.
    // Unique so two companies can never claim the same number; NULLs are distinct
    // in a Postgres unique index, so any number of unassigned channels coexist.
    phoneNumberId: text("phone_number_id"),
    provider: text("provider").notNull().default("whatsapp"),
    mode: text("mode").notNull().default("DEMO"),
    isDefault: boolean("is_default").notNull().default(false),
  },
  (t) => ({
    companyIdx: index("channel_company_idx").on(t.companyId),
    phoneNumberIdKey: uniqueIndex("channel_phone_number_id_key").on(t.phoneNumberId),
  })
);

// ─────────────────────────── Contacts / CRM ───────────────────────────

export const contact = connect.table(
  "contact",
  {
    id: id(),
    companyId: text("company_id").notNull(),
    name: text("name"),
    phone: text("phone").notNull(),
    email: text("email"),
    source: text("source"),
    sourceId: text("source_id"),
    sourceUrl: text("source_url"),
    // Dynamic custom attributes keyed by contact_field.key (Seampify's 63 fields).
    attributes: jsonb("attributes"),
    marketingOptIn: boolean("marketing_opt_in").notNull().default(true),
    /** Blocked contacts are excluded from broadcasts and flagged in the inbox. */
    blocked: boolean("blocked").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => ({
    companyPhone: uniqueIndex("contact_company_phone_key").on(t.companyId, t.phone),
    companyIdx: index("contact_company_idx").on(t.companyId),
  })
);

export const contactField = connect.table(
  "contact_field",
  {
    id: id(),
    companyId: text("company_id").notNull(),
    key: text("key").notNull(),
    name: text("name").notNull(),
    type: fieldTypeEnum("type").notNull().default("TEXT"),
    options: jsonb("options"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    companyKey: uniqueIndex("contact_field_company_key_key").on(t.companyId, t.key),
    companyIdx: index("contact_field_company_idx").on(t.companyId),
  })
);

// ─────────────────────────── Conversations / inbox ───────────────────────────

export const conversation = connect.table(
  "conversation",
  {
    id: id(),
    channelId: text("channel_id").notNull(),
    contactId: text("contact_id").notNull(),
    status: conversationStatusEnum("status").notNull().default("OPEN"),
    assignedAgentId: text("assigned_agent_id"),
    assignedDepartmentId: text("assigned_department_id"),
    lastMessageAt: timestamp("last_message_at", { withTimezone: true }),
    windowExpiresAt: timestamp("window_expires_at", { withTimezone: true }),
    unreadCount: integer("unread_count").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    channelIdx: index("conversation_channel_idx").on(t.channelId),
    contactIdx: index("conversation_contact_idx").on(t.contactId),
    statusIdx: index("conversation_status_idx").on(t.status),
  })
);

export const message = connect.table(
  "message",
  {
    id: id(),
    conversationId: text("conversation_id").notNull(),
    direction: directionEnum("direction").notNull(),
    type: messageTypeEnum("type").notNull().default("TEXT"),
    body: text("body"),
    mediaUrl: text("media_url"),
    status: messageStatusEnum("status").notNull().default("SENT"),
    sentByMemberId: text("sent_by_member_id"),
    isBot: boolean("is_bot").notNull().default(false),
    waMessageId: text("wa_message_id"),
    interactivePayload: jsonb("interactive_payload"),
    // NOTE: connect.message also has `campaign_id` (migration 0011), left out
    // of this definition on purpose — see src/lib/campaign-messages.ts.
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    conversationIdx: index("message_conversation_idx").on(t.conversationId),
    // The inbox list reads each conversation's latest message; this makes that
    // one index entry instead of every message of the conversation, sorted.
    conversationCreatedIdx: index("message_conversation_created_idx").on(t.conversationId, t.createdAt.desc()),
    // The inbox search matches message text with ILIKE '%term%'; without this
    // every search reads every message body (0036).
    bodyTrgmIdx: index("message_body_trgm_idx").using("gin", t.body.op("gin_trgm_ops")),
    // Every delivery-status webhook, the duplicate check on each inbound message
    // and a button tap (which message was tapped) look a message up by this id.
    waMessageIdx: index("message_wa_message_id_idx").on(t.waMessageId),
  })
);

/**
 * The colleagues watching a conversation — Seampify's "Add Chat Members".
 *
 * NOT the same thing as `conversation.assigned_agent_id`. Assignment is
 * single-valued and says who OWNS the reply; this table is the set of people
 * pulled in to watch and help (the warehouse lead on a damaged-delivery thread,
 * the manager on an escalation). One column cannot express both, which is why
 * this is a row per person rather than another id on `conversation`.
 *
 * `added_by_member_id` is nullable so a row can survive an importer or a future
 * automation adding a watcher with no human actor; every path in the app today
 * writes the acting member.
 */
export const conversationMember = connect.table(
  "conversation_member",
  {
    id: id(),
    conversationId: text("conversation_id").notNull(),
    memberId: text("member_id").notNull(),
    /** Who pulled this person in. Null only for non-human additions. */
    addedByMemberId: text("added_by_member_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    // NON-partial, and the ON CONFLICT target addChatMember inserts against:
    // adding someone twice (two agents, one slow panel) must be a no-op, and a
    // bare ON CONFLICT will not match a partial index (42P10).
    //
    // It also serves every read in the app, which is always "the watchers of
    // conversation X" — conversation_id leads the index, so no separate
    // conversation index is needed.
    conversationMemberKey: uniqueIndex("conversation_member_conversation_member_key").on(
      t.conversationId,
      t.memberId
    ),
    // The reverse direction ("what am I watching") is the one lookup the unique
    // index above cannot answer.
    memberIdx: index("conversation_member_member_idx").on(t.memberId),
  })
);

export const note = connect.table(
  "note",
  {
    id: id(),
    conversationId: text("conversation_id").notNull(),
    memberId: text("member_id").notNull(),
    body: text("body").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({ conversationIdx: index("note_conversation_idx").on(t.conversationId) })
);

// ─────────────────────────── Tags ───────────────────────────

export const tag = connect.table(
  "tag",
  {
    id: id(),
    companyId: text("company_id").notNull(),
    name: text("name").notNull(),
    color: text("color").notNull().default("#16695f"),
  },
  (t) => ({ companyName: uniqueIndex("tag_company_name_key").on(t.companyId, t.name) })
);

export const conversationTag = connect.table(
  "conversation_tag",
  {
    conversationId: text("conversation_id").notNull(),
    tagId: text("tag_id").notNull(),
  },
  (t) => ({ pk: primaryKey({ columns: [t.conversationId, t.tagId] }) })
);

export const contactTag = connect.table(
  "contact_tag",
  {
    contactId: text("contact_id").notNull(),
    tagId: text("tag_id").notNull(),
  },
  (t) => ({ pk: primaryKey({ columns: [t.contactId, t.tagId] }) })
);

// ─────────────────────────── Automations ───────────────────────────

export const automation = connect.table(
  "automation",
  {
    id: id(),
    companyId: text("company_id").notNull(),
    channelId: text("channel_id").notNull(),
    name: text("name").notNull(),
    description: text("description"),
    triggerType: text("trigger_type").notNull(),
    triggerConfig: jsonb("trigger_config"),
    status: automationStatusEnum("status").notNull().default("DRAFT"),
    enabled: boolean("enabled").notNull().default(false),
    graph: jsonb("graph"),
    version: integer("version").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => ({ companyIdx: index("automation_company_idx").on(t.companyId) })
);

export const automationRun = connect.table(
  "automation_run",
  {
    id: id(),
    automationId: text("automation_id").notNull(),
    contactId: text("contact_id"),
    status: text("status").notNull().default("running"),
    cursorNodeId: text("cursor_node_id"),
    context: jsonb("context"),
    log: jsonb("log"),
    // When a run paused on a Delay node is due to resume. Null for every other
    // wait (button/text/form) and for running/finished runs. The scheduler sweeps
    // `status='waiting' AND resume_at <= now()` and continues from the delay node.
    resumeAt: timestamp("resume_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => ({
    automationIdx: index("automation_run_automation_idx").on(t.automationId),
    contactIdx: index("automation_run_contact_idx").on(t.contactId),
    resumeIdx: index("automation_run_resume_idx").on(t.resumeAt),
  })
);

export const automationVersion = connect.table(
  "automation_version",
  {
    id: id(),
    automationId: text("automation_id").notNull(),
    version: integer("version").notNull(),
    label: text("label"),
    status: text("status"),
    triggerType: text("trigger_type"),
    triggerConfig: jsonb("trigger_config"),
    graph: jsonb("graph"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({ automationIdx: index("automation_version_automation_idx").on(t.automationId) })
);

// ─────────────────────────── Payments (receipt OCR) ───────────────────────────

export const payment = connect.table(
  "payment",
  {
    id: id(),
    contactId: text("contact_id").notNull(),
    conversationId: text("conversation_id"),
    // Ringgit. `double precision` in the database today, to become numeric(14,2).
    // Kept as doublePrecision here on purpose: Drizzle turns the string a numeric
    // column comes back as ("1234.50") into a number, so every select of this
    // column reads the same under either type. Only raw SQL and sql`` aggregates
    // get the driver's own value: cast those or use amountNumber (lib/amount.ts).
    // Pinned by scripts/smoke-payment-amount.mjs.
    amount: doublePrecision("amount"),
    currency: text("currency").notNull().default("MYR"),
    method: text("method"),
    referenceNo: text("reference_no"),
    orderRef: text("order_ref"),
    receiptMediaUrl: text("receipt_media_url"),
    ocrRawText: text("ocr_raw_text"),
    status: paymentStatusEnum("status").notNull().default("PENDING"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({ contactIdx: index("payment_contact_idx").on(t.contactId) })
);

// ─────────────────────────── Campaigns ───────────────────────────

export const campaign = connect.table(
  "campaign",
  {
    id: id(),
    companyId: text("company_id").notNull(),
    channelId: text("channel_id").notNull(),
    name: text("name").notNull(),
    templateName: text("template_name"),
    audience: jsonb("audience"),
    scheduleAt: timestamp("schedule_at", { withTimezone: true }),
    status: text("status").notNull().default("draft"),
    stats: jsonb("stats"),
    requiresApproval: boolean("requires_approval").notNull().default(false),
    approvedByMemberId: text("approved_by_member_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({ companyIdx: index("campaign_company_idx").on(t.companyId) })
);

// ─────────────────────────── Drip campaigns ───────────────────────────
// Seampify's Drip Campaign: a named, ordered sequence of template messages, each
// sent a configured delay after the previous. A contact is enrolled by the
// automation add_to_drip node or from the inbox; the cron scheduler
// (src/lib/drip.ts advanceDueDripEnrollments) sends each due step and advances.

export const dripCampaign = connect.table(
  "drip_campaign",
  {
    id: id(),
    companyId: text("company_id").notNull(),
    // The number steps send from (getOrCreateConversation). Like campaign.channelId.
    channelId: text("channel_id").notNull(),
    name: text("name").notNull(),
    // draft = editable, not enrolling; live = contacts may be enrolled.
    status: text("status").notNull().default("draft"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({ companyIdx: index("drip_campaign_company_idx").on(t.companyId) })
);

export const dripStep = connect.table(
  "drip_step",
  {
    id: id(),
    dripId: text("drip_id").notNull(),
    position: integer("position").notNull().default(0),
    // The wait BEFORE this step, measured from the previous step (minutes/hours/days).
    afterUnit: text("after_unit").notNull().default("days"),
    afterAmount: integer("after_amount").notNull().default(0),
    // An approved template, as campaigns use — the only thing Meta delivers to a
    // contact outside the 24h window. templateBody is the approved body at author
    // time, kept so a send resolves {{n}} without a Meta round trip.
    templateName: text("template_name"),
    templateLang: text("template_lang"),
    templateBody: text("template_body"),
    removeAfterReplied: boolean("remove_after_replied").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({ dripIdx: index("drip_step_drip_idx").on(t.dripId) })
);

export const dripEnrollment = connect.table(
  "drip_enrollment",
  {
    id: id(),
    dripId: text("drip_id").notNull(),
    contactId: text("contact_id").notNull(),
    // Index of the NEXT step to send (0-based).
    currentStep: integer("current_step").notNull().default(0),
    // active = running; completed = all steps sent; removed = replied-out / un-enrolled.
    status: text("status").notNull().default("active"),
    // When the current step is due. The scheduler's sweep key.
    nextRunAt: timestamp("next_run_at", { withTimezone: true }),
    enrolledAt: timestamp("enrolled_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    dripIdx: index("drip_enrollment_drip_idx").on(t.dripId),
    dueIdx: index("drip_enrollment_due_idx").on(t.status, t.nextRunAt),
    contactIdx: index("drip_enrollment_contact_idx").on(t.contactId),
  })
);

// ─────────────────────────── Internal chat ───────────────────────────
// Staff-to-staff channels and direct messages (migration 0012, also
// self-applied by db/ensure-internal.ts).

export const internalChannel = connect.table(
  "internal_channel",
  {
    id: id(),
    companyId: text("company_id").notNull(),
    /** "channel" (members, see access) or "dm" (exactly two members). */
    kind: text("kind").notNull().default("channel"),
    /** "open": anyone in the company joins; "approval": a request an admin approves. Null = not settled yet. */
    access: text("access"),
    /** Membership rule the channel was settled under (2 = department channels hold the department only). */
    settled: integer("settled").notNull().default(0),
    /** The channel's photo: a small JPEG data URL. */
    icon: text("icon"),
    /** Who may edit name / photo / description, post, add people: "all" or "admins". */
    permEdit: text("perm_edit").notNull().default("admins"),
    permPost: text("perm_post").notNull().default("all"),
    permAdd: text("perm_add").notNull().default("admins"),
    name: text("name").notNull(),
    topic: text("topic"),
    departmentId: text("department_id"),
    /** For a DM: the two member ids, sorted and joined — one DM per pair. */
    dmKey: text("dm_key"),
    createdByMemberId: text("created_by_member_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({ companyIdx: index("internal_channel_company_idx").on(t.companyId) })
);

export const internalChannelMember = connect.table("internal_channel_member", {
  channelId: text("channel_id").notNull(),
  memberId: text("member_id").notNull(),
  lastReadAt: timestamp("last_read_at", { withTimezone: true }),
  joinedAt: timestamp("joined_at", { withTimezone: true }).notNull().defaultNow(),
  /** "member", or "pending" while a request to join waits. */
  state: text("state").notNull().default("member"),
  /** "admin" manages the channel's members and settings; "member" does not. */
  role: text("role").notNull().default("member"),
  requestedAt: timestamp("requested_at", { withTimezone: true }),
  /** No unread count or notifications for this member. */
  muted: boolean("muted").notNull().default(false),
});

export const internalMessage = connect.table(
  "internal_message",
  {
    id: id(),
    channelId: text("channel_id").notNull(),
    authorMemberId: text("author_member_id"),
    body: text("body").notNull().default(""),
    /** Set on a thread reply: the message it answers. */
    parentId: text("parent_id"),
    /** A thread reply that was also posted to the channel. */
    alsoInChannel: boolean("also_in_channel").notNull().default(false),
    /** A customer conversation shown as a card under the message. */
    conversationId: text("conversation_id"),
    /** A recorded system action, e.g. { text: "ERP delivery date changed to 30/09" }. */
    systemAction: jsonb("system_action"),
    /** Member ids mentioned, plus "channel" for @channel. */
    mentions: jsonb("mentions"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    editedAt: timestamp("edited_at", { withTimezone: true }),
  },
  (t) => ({
    channelIdx: index("internal_message_channel_idx").on(t.channelId, t.createdAt),
    parentIdx: index("internal_message_parent_idx").on(t.parentId),
  })
);

// ─────────────────────── Template variable bindings ───────────────────────

/**
 * What each {{n}} of an approved WhatsApp template is filled from.
 *
 * The template itself is a Meta asset — it has no row in this database — so the
 * mapping is keyed by the (company, name, language) triple Meta identifies a
 * template by. Name AND language: `delivery_completed_thanks` in en_GB and in
 * en are two different templates as far as Meta is concerned, and they can be
 * mapped differently.
 *
 * `bindings` is an array of { index, source, key?, value? } — see VarBinding in
 * lib/automation/vars.ts. Without this row the send path has no way to know that
 * "{{2}}" means the contact's `ref_1`, and every variable goes out as "-".
 */
export const templateBinding = connect.table(
  "template_binding",
  {
    id: id(),
    companyId: text("company_id").notNull(),
    templateName: text("template_name").notNull(),
    language: text("language").notNull(),
    bindings: jsonb("bindings").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => ({
    // Non-partial, and the ON CONFLICT target the save action upserts on
    // (a bare ON CONFLICT will not match a partial index — 42P10).
    companyTemplateKey: uniqueIndex("template_binding_company_template_key").on(
      t.companyId,
      t.templateName,
      t.language
    ),
    companyIdx: index("template_binding_company_idx").on(t.companyId),
  })
);

/**
 * A manual override of which company a WhatsApp template belongs to, for the
 * Templates page's company scoping and filter. `templateOwner()` guesses the
 * brand from a template's wording, but a Houzs template that never names
 * "Houzs" falls through to SHARED; this row pins the right owner. Global — a
 * template is one shared-WABA asset — and keyed by template NAME across its
 * language variants. `owner` is a company code (HOUZS, 2990, HOOKKA, THECONTS)
 * or SHARED. Self-applied by db/ensure-template-owner.ts.
 */
export const templateOwnerOverride = connect.table("template_owner", {
  templateName: text("template_name").primaryKey(),
  owner: text("owner").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
  updatedBy: text("updated_by"),
});

/**
 * A template's header file (image / PDF), kept so every send can attach it:
 * Meta refuses a send of a media-header template that carries no header.
 * Keyed by the template itself (WABA + name + language), not by company — a
 * template is a WABA asset. `uploads` caches the media id per sending number.
 * Migration 0016; self-applied by db/ensure-template-media.ts.
 */
export const templateMedia = connect.table(
  "template_media",
  {
    id: id(),
    wabaId: text("waba_id").notNull(),
    templateName: text("template_name").notNull(),
    language: text("language").notNull(),
    /** IMAGE or DOCUMENT. */
    format: text("format").notNull(),
    mimeType: text("mime_type").notNull(),
    fileName: text("file_name").notNull(),
    /** The file, base64. At most 5 MB before encoding (template-media-limits.ts). */
    data: text("data").notNull(),
    uploads: jsonb("uploads").notNull().default({}),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    updatedBy: text("updated_by"),
  },
  (t) => ({
    templateKey: uniqueIndex("template_media_template_key").on(t.wabaId, t.templateName, t.language),
  })
);

// ─────────────────────────── Quick replies ───────────────────────────

export const quickReply = connect.table(
  "quick_reply",
  {
    id: id(),
    companyId: text("company_id").notNull(),
    shortcut: text("shortcut").notNull(),
    body: text("body").notNull(),
  },
  (t) => ({ companyShortcut: uniqueIndex("quick_reply_company_shortcut_key").on(t.companyId, t.shortcut) })
);

// ─────────────────────────── Driver events ───────────────────────────

export const driverEvent = connect.table(
  "driver_event",
  {
    id: id(),
    driverId: text("driver_id").notNull(),
    contactId: text("contact_id").notNull(),
    orderRef: text("order_ref"),
    eventType: text("event_type").notNull(),
    payload: jsonb("payload"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({ contactIdx: index("driver_event_contact_idx").on(t.contactId) })
);

// ─────────────────────────── WhatsApp Forms (Meta Flows) ───────────────────────────

export const form = connect.table(
  "form",
  {
    id: id(),
    companyId: text("company_id").notNull(),
    name: text("name").notNull(),
    status: text("status").notNull().default("draft"),
    fields: jsonb("fields"),
    // The published Meta WhatsApp Flow id this form maps to; null until published.
    metaFlowId: text("meta_flow_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({ companyIdx: index("form_company_idx").on(t.companyId) })
);

export const formResponse = connect.table(
  "form_response",
  {
    id: id(),
    formId: text("form_id").notNull(),
    contactId: text("contact_id"),
    answers: jsonb("answers"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({ formIdx: index("form_response_form_idx").on(t.formId) })
);

// ─────────────────────────── Inbound webhooks (ERP / driver app) ───────────────────────────

// ─────────────────────────── Auto replies ───────────────────────────

/**
 * A company's automatic replies: a welcome for a customer who writes in fresh,
 * and an away message outside business hours. WhatsApp's own greeting and away
 * messages belong to the Business APP; a number on the Cloud API has neither,
 * so they are ours to send. One row per company (see src/lib/auto-reply/).
 */
export const autoReply = connect.table(
  "auto_reply",
  {
    id: id(),
    companyId: text("company_id").notNull(),
    welcomeEnabled: boolean("welcome_enabled").notNull().default(false),
    welcomeText: text("welcome_text").notNull().default(""),
    /** A customer is greeted when neither side has written for this many hours. */
    welcomeAfterHours: integer("welcome_after_hours").notNull().default(24),
    awayEnabled: boolean("away_enabled").notNull().default(false),
    awayText: text("away_text").notNull().default(""),
    /** { mon: { open: "09:00", close: "18:00" } | null, … } in `timezone`. */
    hours: jsonb("hours"),
    timezone: text("timezone").notNull().default("Asia/Kuala_Lumpur"),
    /** The away message is not repeated to one customer, on one number, within this many hours. */
    awayRepeatHours: integer("away_repeat_hours").notNull().default(12),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    updatedBy: text("updated_by"),
  },
  // NON-partial: the settings save upserts on company_id (42P10 otherwise).
  (t) => ({ companyKey: uniqueIndex("auto_reply_company_key").on(t.companyId) })
);

/**
 * Per-company auto-assignment switch. One row per company; OFF (or no row) means
 * nothing is auto-assigned, so the feature is inert until someone enables it.
 * Ensured at runtime (db/ensure-auto-assign.ts) like auto_reply — a standalone
 * table rather than a `company` column, so a deploy before its migration cannot
 * break the reads sign-in depends on. Optionally scoped to one department
 * (department_id): when set, only that department's members are candidates, so a
 * company can route to just its support team instead of everyone. Who of them is
 * chosen: src/lib/assignment/choose.ts.
 */
export const autoAssign = connect.table(
  "auto_assign",
  {
    id: id(),
    companyId: text("company_id").notNull(),
    enabled: boolean("enabled").notNull().default(false),
    // null = every active member is a candidate; set = only this department's members.
    departmentId: text("department_id"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    updatedBy: text("updated_by"),
  },
  // NON-partial: a settings save upserts on company_id (42P10 otherwise).
  (t) => ({ companyKey: uniqueIndex("auto_assign_company_key").on(t.companyId) })
);

export const webhookEvent = connect.table(
  "webhook_event",
  {
    id: id(),
    source: text("source").notNull(),
    eventType: text("event_type"),
    payload: jsonb("payload").notNull(),
    processed: boolean("processed").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    sourceIdx: index("webhook_event_source_idx").on(t.source),
    // "This source, in the last N days": the not-delivered notification and the
    // webhook signature health check.
    sourceCreatedIdx: index("webhook_event_source_created_idx").on(t.source, t.createdAt),
  })
);

/**
 * Who did what on a shared inbox — an accountability trail distinct from the
 * message history: assignments, tag changes, status changes, watchers added,
 * contacts merged / blocked. Written best-effort by lib/activity.ts (a logging
 * failure must never break the action it records). A standalone table, like
 * member_photo: a deploy that lands before its migration (0027) must not break
 * the reads sign-in depends on, and the reader guards for its absence.
 */
export const activityLog = connect.table(
  "activity_log",
  {
    id: id(),
    companyId: text("company_id").notNull(),
    /** The member who did it; null for automation / system actions. */
    actorMemberId: text("actor_member_id"),
    /** "conversation" | "contact". */
    entityType: text("entity_type").notNull(),
    entityId: text("entity_id").notNull(),
    /** e.g. assigned, unassigned, queued, status, tag_added, tag_removed,
     *  watcher_added, watcher_removed, merged, blocked, unblocked. */
    action: text("action").notNull(),
    /** Human-facing specifics: { to, tag, status, into, … }. */
    detail: jsonb("detail"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    // The company feed, newest first.
    companyIdx: index("activity_log_company_idx").on(t.companyId, t.createdAt),
    // One entity's own history.
    entityIdx: index("activity_log_entity_idx").on(t.entityType, t.entityId),
  })
);

// ─────────────────────────── Relations (for db.query nested reads) ───────────────────────────

export const companyRelations = relations(company, ({ many }) => ({
  members: many(member),
  departments: many(department),
  teams: many(team),
  channels: many(channel),
  contacts: many(contact),
  contactFields: many(contactField),
  tags: many(tag),
  automations: many(automation),
  campaigns: many(campaign),
  quickReplies: many(quickReply),
  templateBindings: many(templateBinding),
  forms: many(form),
}));

export const memberRelations = relations(member, ({ one, many }) => ({
  company: one(company, { fields: [member.companyId], references: [company.id] }),
  manager: one(member, {
    fields: [member.managerId],
    references: [member.id],
    relationName: "OrgChart",
  }),
  reports: many(member, { relationName: "OrgChart" }),
  department: one(department, {
    fields: [member.departmentId],
    references: [department.id],
  }),
  teamLinks: many(teamMember),
  assignedConversations: many(conversation, { relationName: "AssignedAgent" }),
  sentMessages: many(message, { relationName: "SentByMember" }),
  notes: many(note),
  driverEvents: many(driverEvent),
}));

export const departmentRelations = relations(department, ({ one, many }) => ({
  company: one(company, { fields: [department.companyId], references: [company.id] }),
  members: many(member),
  conversations: many(conversation, { relationName: "AssignedDepartment" }),
}));

export const teamRelations = relations(team, ({ one, many }) => ({
  company: one(company, { fields: [team.companyId], references: [company.id] }),
  members: many(teamMember),
}));

export const teamMemberRelations = relations(teamMember, ({ one }) => ({
  team: one(team, { fields: [teamMember.teamId], references: [team.id] }),
  member: one(member, { fields: [teamMember.memberId], references: [member.id] }),
}));

export const channelRelations = relations(channel, ({ one, many }) => ({
  company: one(company, { fields: [channel.companyId], references: [company.id] }),
  conversations: many(conversation),
  automations: many(automation),
  campaigns: many(campaign),
}));

export const contactRelations = relations(contact, ({ one, many }) => ({
  company: one(company, { fields: [contact.companyId], references: [company.id] }),
  conversations: many(conversation),
  payments: many(payment),
  tagLinks: many(contactTag),
  driverEvents: many(driverEvent),
}));

export const contactFieldRelations = relations(contactField, ({ one }) => ({
  company: one(company, { fields: [contactField.companyId], references: [company.id] }),
}));

export const conversationRelations = relations(conversation, ({ one, many }) => ({
  channel: one(channel, { fields: [conversation.channelId], references: [channel.id] }),
  contact: one(contact, { fields: [conversation.contactId], references: [contact.id] }),
  assignedAgent: one(member, {
    fields: [conversation.assignedAgentId],
    references: [member.id],
    relationName: "AssignedAgent",
  }),
  assignedDepartment: one(department, {
    fields: [conversation.assignedDepartmentId],
    references: [department.id],
    relationName: "AssignedDepartment",
  }),
  messages: many(message),
  notes: many(note),
  tagLinks: many(conversationTag),
  memberLinks: many(conversationMember),
  payments: many(payment),
}));

/**
 * Only the `conversation` side is reachable from a `many` — the two links to
 * `member` are declared with relation names so that if anyone later adds a
 * `many(conversationMember)` to memberRelations they can say which of the two
 * they mean, instead of hitting Drizzle's "multiple relations" error.
 */
export const conversationMemberRelations = relations(conversationMember, ({ one }) => ({
  conversation: one(conversation, {
    fields: [conversationMember.conversationId],
    references: [conversation.id],
  }),
  member: one(member, {
    fields: [conversationMember.memberId],
    references: [member.id],
    relationName: "ChatMember",
  }),
  addedBy: one(member, {
    fields: [conversationMember.addedByMemberId],
    references: [member.id],
    relationName: "ChatMemberAddedBy",
  }),
}));

export const messageRelations = relations(message, ({ one }) => ({
  conversation: one(conversation, {
    fields: [message.conversationId],
    references: [conversation.id],
  }),
  sentByMember: one(member, {
    fields: [message.sentByMemberId],
    references: [member.id],
    relationName: "SentByMember",
  }),
}));

export const noteRelations = relations(note, ({ one }) => ({
  conversation: one(conversation, {
    fields: [note.conversationId],
    references: [conversation.id],
  }),
  member: one(member, { fields: [note.memberId], references: [member.id] }),
}));

export const tagRelations = relations(tag, ({ one, many }) => ({
  company: one(company, { fields: [tag.companyId], references: [company.id] }),
  conversationLinks: many(conversationTag),
  contactLinks: many(contactTag),
}));

export const conversationTagRelations = relations(conversationTag, ({ one }) => ({
  conversation: one(conversation, {
    fields: [conversationTag.conversationId],
    references: [conversation.id],
  }),
  tag: one(tag, { fields: [conversationTag.tagId], references: [tag.id] }),
}));

export const contactTagRelations = relations(contactTag, ({ one }) => ({
  contact: one(contact, { fields: [contactTag.contactId], references: [contact.id] }),
  tag: one(tag, { fields: [contactTag.tagId], references: [tag.id] }),
}));

export const automationRelations = relations(automation, ({ one, many }) => ({
  company: one(company, { fields: [automation.companyId], references: [company.id] }),
  channel: one(channel, { fields: [automation.channelId], references: [channel.id] }),
  runs: many(automationRun),
  versions: many(automationVersion),
}));

export const automationRunRelations = relations(automationRun, ({ one }) => ({
  automation: one(automation, {
    fields: [automationRun.automationId],
    references: [automation.id],
  }),
}));

export const automationVersionRelations = relations(automationVersion, ({ one }) => ({
  automation: one(automation, {
    fields: [automationVersion.automationId],
    references: [automation.id],
  }),
}));

export const paymentRelations = relations(payment, ({ one }) => ({
  contact: one(contact, { fields: [payment.contactId], references: [contact.id] }),
  conversation: one(conversation, {
    fields: [payment.conversationId],
    references: [conversation.id],
  }),
}));

export const campaignRelations = relations(campaign, ({ one }) => ({
  company: one(company, { fields: [campaign.companyId], references: [company.id] }),
  channel: one(channel, { fields: [campaign.channelId], references: [channel.id] }),
}));

export const quickReplyRelations = relations(quickReply, ({ one }) => ({
  company: one(company, { fields: [quickReply.companyId], references: [company.id] }),
}));

export const templateBindingRelations = relations(templateBinding, ({ one }) => ({
  company: one(company, { fields: [templateBinding.companyId], references: [company.id] }),
}));

export const driverEventRelations = relations(driverEvent, ({ one }) => ({
  driver: one(member, { fields: [driverEvent.driverId], references: [member.id] }),
  contact: one(contact, { fields: [driverEvent.contactId], references: [contact.id] }),
}));

export const formRelations = relations(form, ({ one, many }) => ({
  company: one(company, { fields: [form.companyId], references: [company.id] }),
  responses: many(formResponse),
}));

export const formResponseRelations = relations(formResponse, ({ one }) => ({
  form: one(form, { fields: [formResponse.formId], references: [form.id] }),
}));

/**
 * "Remind me" on a chat (migration 0034): one open reminder per member per
 * conversation (partial unique index chat_reminder_open_key, cleared_at null);
 * due ones are followUp notifications (src/lib/notifications.ts).
 */
export const chatReminder = connect.table("chat_reminder", {
  id: id(),
  conversationId: text("conversation_id")
    .notNull()
    .references(() => conversation.id, { onDelete: "cascade" }),
  memberId: text("member_id")
    .notNull()
    .references(() => member.id, { onDelete: "cascade" }),
  remindAt: timestamp("remind_at", { withTimezone: true }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  clearedAt: timestamp("cleared_at", { withTimezone: true }),
});
