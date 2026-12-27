// The API binding for the write catalog (owner 2026-12-13): catalog id -> the
// app's OWN server action or route handler, called in-process exactly as the
// browser would call it, as the person who confirmed the proposal.
//
// Connect's writes are Next.js server actions with no HTTP route, so each one
// is bound here by name. An adapter only turns the proposal's checked changes
// (write-catalog.ts validateChanges) into the action's own arguments (a
// FormData for a form action, positional arguments otherwise) and calls it.
// It never touches the database and never repeats or skips a check: the
// action's own getCurrentMember() / can() / company rule run unchanged,
// because runBinding() runs the call inside runAsMember (lib/acting-member.ts),
// so getCurrentMember() answers the confirming person (via "ai_connector").
//
// The modules are imported lazily, inside the adapter, so the connector's
// request path loads no server-action module until a person confirms an
// action (scripts/smoke-mcp.mjs walks the static imports; the ratchet in
// scripts/smoke-mcp-write-catalog.mjs pins that every offered entry has
// exactly one binding here and nothing else does).

import { runAsMember } from "@/lib/acting-member";
import { and, eq } from "drizzle-orm";
import { getDb } from "@/db/client";
import { bypassReadCache } from "@/db/fresh";
import { contact } from "@/db/schema";
import { auditActorOf, setAuditActor } from "@/db/audit-actor";
import type { Changes } from "./write-catalog";

type Adapter = (c: Changes) => Promise<unknown>;

const s = (v: unknown): string => (v === undefined || v === null ? "" : String(v));
/** A field that was not given stays undefined (the record keeps its value); a blank one is "" (it is cleared). */
const given = (v: unknown): string | undefined => (v === undefined ? undefined : s(v));
const b = (v: unknown): boolean => v === true;
const list = (v: unknown): string[] => (Array.isArray(v) ? v.map((x) => String(x)) : []);
/** A form action's FormData: booleans as "1" / "0" (the actions test === "1"), missing keys left out. */
function form(o: Record<string, unknown>): FormData {
  const f = new FormData();
  for (const [k, v] of Object.entries(o)) {
    if (v === undefined) continue;
    f.set(k, typeof v === "boolean" ? (v ? "1" : "0") : v === null ? "" : String(v));
  }
  return f;
}

// One lazy import per module (the path is the module the catalog names).
const root = () => import("@/app/actions");
const inbox = () => import("@/app/(app)/inbox/actions");
const start = () => import("@/app/(app)/inbox/conversation-actions");
const media = () => import("@/app/(app)/inbox/media-actions");
const contacts = () => import("@/app/(app)/contacts/actions");
const tags = () => import("@/app/(app)/contacts/tag-actions");
const autos = () => import("@/app/(app)/automations/actions");
const camps = () => import("@/app/(app)/campaigns/actions");
const drips = () => import("@/app/(app)/drip-campaigns/actions");
const forms = () => import("@/app/(app)/forms/actions");
const internal = () => import("@/app/(app)/internal/actions");
const logs = () => import("@/app/(app)/logs/actions");
const pay = () => import("@/app/(app)/payments/actions");
const access = () => import("@/app/(app)/settings/(center)/access/actions");
const roles = () => import("@/app/(app)/settings/(center)/roles/actions");
const team = () => import("@/app/(app)/settings/(center)/team/actions");
const settings = () => import("@/app/(app)/settings/(center)/actions");
const autoAssign = () => import("@/app/(app)/settings/(center)/auto-assign/actions");
const autoReply = () => import("@/app/(app)/settings/(center)/auto-replies/actions");
const numbers = () => import("@/app/(app)/settings/(center)/numbers/actions");
const waProfile = () => import("@/app/(app)/settings/(center)/numbers/profile-actions");
const templates = () => import("@/app/(app)/templates/actions");
const notify = () => import("@/app/notify-actions");
const teamPhoto = () => import("@/app/(app)/settings/(center)/team/photo-actions");
const myPhoto = () => import("@/app/(app)/settings/(center)/profile/actions");

/** Quick-reply texts, given as words or as { text }. */
const buttonTexts = (v: unknown): string[] => (Array.isArray(v) ? v.map((x) => s(x && typeof x === "object" ? (x as { text?: unknown }).text : x)) : []);
/** A new template with the lists the composer always posts, and its buttons in the action's own form. */
function newTemplate(v: unknown, button: (text: string) => unknown): Record<string, unknown> {
  const o = (v ?? {}) as Record<string, unknown>;
  return { ...o, examples: list(o.examples), bindings: Array.isArray(o.bindings) ? o.bindings : [], buttons: buttonTexts(o.buttons).map(button) };
}

/** The attached file as the browser would post it, for the person now acting (their company only). */
async function fileOf(c: Changes): Promise<File> {
  const me = await (await import("@/lib/current-member")).getCurrentMember();
  const f = me ? await (await import("./ai-files")).aiFileContent(getDb(), me.companyId, c.fileId) : null;
  if (!f) throw new Error("the attached file is gone");
  return new File([f.bytes], f.name, { type: f.mime });
}
/** form() plus the file under the action's own field name. */
async function fileForm(field: string, c: Changes, o: Record<string, unknown>): Promise<FormData> {
  const f = form(o);
  f.set(field, await fileOf(c));
  return f;
}

/** A route handler called in-process with a Request built from the changes (no files). */
const INTERNAL_ORIGIN = "https://connect.internal";
function post(path: string, body?: FormData): Request {
  return new Request(INTERNAL_ORIGIN + path, { method: "POST", ...(body ? { body } : {}) });
}

/** The inbox buttons get true/false back for their message; here nothing is passed on, so whether it was done is still proved from what was written. */
async function done(p: Promise<boolean>): Promise<void> {
  await p;
}

export const BINDINGS: Record<string, Adapter> = {
  // ── removals (owner 2026-12-23): each has a removal card and the person's own
  // Approve inside Houzs Connect; the action itself is the app's own, unchanged.
  remove_chat_member: async (c) => (await inbox()).removeChatMember(form({ conversationId: c.conversationId, memberId: c.memberId })),
  // A useActionState action: previous state first, and a refusal comes back as { failed: true }.
  set_chat_reminder: async (c) => {
    const r = await (await inbox()).setChatReminder({ failed: false, saved: 0 }, form({ conversationId: c.conversationId, choice: c.choice }));
    return r.failed ? { ok: false, error: "the reminder could not be saved: check the time, and that you can open this chat" } : { ok: true };
  },
  delete_contact: async (c) => (await contacts()).deleteContact(form({ id: c.contactId })),
  merge_contacts: async (c) => (await contacts()).mergeContacts(form({ keepId: c.keepId, mergeId: c.mergeId })),
  delete_tag_everywhere: async (c) => (await tags()).deleteTagEverywhere(s(c.tagId)),
  delete_automation: async (c) => (await autos()).deleteAutomation(s(c.automationId)),
  delete_campaign: async (c) => (await camps()).deleteCampaign(form({ id: c.campaignId })),
  delete_drip: async (c) => (await drips()).deleteDrip(s(c.dripId)),
  delete_form: async (c) => (await forms()).deleteForm(s(c.formId)),
  delete_channel: async (c) => (await internal()).deleteChannel(s(c.id)),
  cancel_join_request: async (c) => (await internal()).cancelJoinRequest(s(c.id)),
  leave_channel: async (c) => (await internal()).leaveChannel(s(c.id)),
  remove_channel_member: async (c) => (await internal()).removeChannelMember(s(c.id), s(c.memberId)),
  remove_member_access: async (c) => (await team()).removeAccess(s(c.email)),
  remove_member_photo: async (c) => (await teamPhoto()).removePhotoFor(s(c.email)),
  remove_my_photo: async () => (await myPhoto()).removeMyPhoto(),
  delete_quick_reply: async (c) => (await settings()).deleteQuickReply(form({ id: c.id })),
  delete_contact_field: async (c) => (await settings()).deleteContactField(form({ id: c.id })),
  delete_tag: async (c) => (await settings()).deleteTag(form({ id: c.id })),
  remove_template: async (c) => (await templates()).removeTemplate(form({ name: c.name })),

  // Service inbox
  send_message: async (c) => (await root()).sendMessage(form({ conversationId: c.conversationId, body: c.body, kind: c.kind ?? "reply", replyTo: c.replyTo })),
  send_template_message: async (c) => (await root()).sendTemplateMessage(form({ conversationId: c.conversationId, templateName: c.templateName, language: c.language, preview: c.preview, params: c.params })),
  // assignConversation tells "unassign" (an empty value) from "leave alone" (no key): null / "" is sent as "".
  assign_conversation: async (c) =>
    done((await root()).assignConversation(
      form({
        conversationId: c.conversationId,
        ...("assignedAgentId" in c ? { assignedAgentId: c.assignedAgentId ?? "" } : {}),
        ...("assignedDepartmentId" in c ? { assignedDepartmentId: c.assignedDepartmentId ?? "" } : {}),
      })
    )),
  set_conversation_status: async (c) => done((await root()).setConversationStatus(form({ conversationId: c.conversationId, status: c.status }))),
  // Add only: "remove" is never sent (owner rule: no delete through the AI connector).
  // remove is sent as "1" ONLY when the proposal asked for a removal; otherwise
  // the key is left out and the action takes its add branch.
  toggle_conversation_tag: async (c) => (await root()).toggleConversationTag(form({ conversationId: c.conversationId, tagId: c.tagId, ...(c.remove === true ? { remove: "1" } : {}) })),
  set_payment_status: async (c) => (await root()).setPaymentStatus(form({ paymentId: c.paymentId, status: c.status })),
  mark_conversation_unread: async (c) => done((await inbox()).markConversationUnread(form({ conversationId: c.conversationId }))),
  push_conversation_to_queue: async (c) => done((await inbox()).pushConversationToQueue(form({ conversationId: c.conversationId }))),
  enroll_conversation_in_drip: async (c) => done((await inbox()).enrollConversationInDrip(form({ conversationId: c.conversationId, dripId: c.dripId }))),
  set_contact_marketing_opt_in: async (c) => (await inbox()).setContactMarketingOptIn(form({ conversationId: c.conversationId, optIn: b(c.optIn) })),
  add_chat_member: async (c) => (await inbox()).addChatMember(form({ conversationId: c.conversationId, memberId: c.memberId })),
  unassign_conversation: async (c) => done((await inbox()).unassignConversation(form({ conversationId: c.conversationId }))),
  set_automation_run_paused: async (c) => (await inbox()).setAutomationRunPaused(form({ conversationId: c.conversationId, runId: c.runId, pause: b(c.pause) })),
  start_conversation: async (c) => (await start()).startConversation(form({ contactId: c.contactId, templateName: c.templateName, language: c.language, preview: c.preview, params: c.params })),
  send_attachment: async (c) => (await media()).sendAttachment(await fileForm("file", c, { conversationId: c.conversationId, caption: c.caption })),
  post_internal_attachment: async (c) => (await internal()).postAttachmentMessage(await fileForm("files", c, { channelId: c.channelId, body: c.body, parentId: c.parentId, conversationId: c.conversationId })),
  upload_member_photo: async (c) => (await teamPhoto()).uploadPhotoFor(await fileForm("photo", c, { email: c.email })),
  upload_my_photo: async (c) => (await myPhoto()).uploadMyPhoto(await fileForm("photo", c, {})),
  send_contact_card: async (c) => (await media()).sendContactCard(form({ conversationId: c.conversationId, contactId: c.contactId })),

  // Contacts
  set_contact_columns: async (c) => (await contacts()).setContactCols(list(c.cols)),
  add_contact: async (c) => (await contacts()).addContact({}, form({ phone: c.phone, name: c.name, email: c.email })),
  set_contact_blocked: async (c) => (await contacts()).setContactBlocked(form({ contactId: c.contactId, blocked: b(c.blocked) })),
  set_contact_remarks: async (c) => (await contacts()).setContactRemarks(form({ contactId: c.contactId, remarks: c.remarks })),
  // The app's form always posts both boxes, and its action clears a blank one. A
  // proposal carries only what it changes, so what it leaves out is posted as it
  // is on file; otherwise a new phone number would silently wipe the name.
  update_contact_profile: async (c) => {
    const me = await (await import("@/lib/current-member")).getCurrentMember();
    const now = me ? await getDb().query.contact.findFirst({ where: and(eq(contact.id, s(c.contactId)), eq(contact.companyId, me.companyId), bypassReadCache()), columns: { name: true, email: true } }) : null;
    return (await contacts()).updateContactProfile(form({ contactId: c.contactId, name: "name" in c ? c.name : now?.name, email: "email" in c ? c.email : now?.email, phone: c.phone }));
  },
  set_contact_starred: async (c) => (await contacts()).setContactStarred(form({ contactId: c.contactId, starred: b(c.starred) })),
  import_contacts_chunk: async (c) => (await contacts()).importContactsChunk({ rows: (c.rows ?? []) as never, tagName: s(c.tagName), final: c.final !== false }),
  bulk_tag_contacts: async (c) => (await contacts()).bulkTagContacts(list(c.ids), s(c.tagId)),
  bulk_block_contacts: async (c) => (await contacts()).bulkBlockContacts(list(c.ids), b(c.blocked)),
  create_tag: async (c) => (await tags()).createTag(s(c.name), s(c.color)),
  update_tag: async (c) => (await tags()).updateTag(s(c.id), s(c.name), s(c.color)),
  set_contact_tag: async (c) => (await tags()).setContactTag(s(c.contactId), s(c.tagId), b(c.on)),

  // Automations
  save_automation_graph: async (c) => (await autos()).saveAutomationGraph(s(c.automationId), c.graph as never, (c.opts ?? {}) as never),
  create_automation: async (c) => (await autos()).createAutomation(form({ name: c.name, triggerType: c.triggerType, callbackId: c.callbackId, description: c.description })),
  rename_automation: async (c) => (await autos()).renameAutomation(s(c.automationId), s(c.name), s(c.description)),
  duplicate_automation: async (c) => (await autos()).duplicateAutomation(s(c.automationId)),
  set_automation_enabled: async (c) => (await autos()).setAutomationEnabled(s(c.automationId), b(c.enabled)),
  restore_automation_version: async (c) => (await autos()).restoreAutomationVersion(s(c.automationId), s(c.versionId)),
  test_run_automation: async (c) => (await autos()).testRunAutomation(s(c.automationId)),

  // Campaigns and broadcasts. The app's own typed "SEND" box is the person's
  // explicit go-ahead; through the connector that is the person's own click on
  // Approve inside Houzs Connect (high tier, lib/ai-drafts.ts), so the binding passes it.
  save_campaign: async (c) => (await camps()).saveCampaign(c as never),
  duplicate_campaign: async (c) => (await camps()).duplicateCampaign(form({ id: c.id })),
  approve_campaign: async (c) => (await camps()).approveCampaign(form({ id: c.id })),
  unschedule_campaign: async (c) => (await camps()).unscheduleCampaign(form({ id: c.id })),
  send_campaign_test: async (c) => (await camps()).sendTestMessage({ spec: c.spec as never, channelId: s(c.channelId), phone: s(c.phone) }),
  prepare_campaign_send: async (c) => (await camps()).prepareSend(c as never),
  send_campaign_now: async (c) => (await camps()).sendCampaignNow({ campaignId: s(c.campaignId), confirm: "SEND" }),
  send_broadcast: async (c) =>
    (await camps()).sendBroadcast({ contactIds: list(c.contactIds), templateName: s(c.templateName), templateLang: s(c.templateLang), templateBody: s(c.templateBody), bindings: (c.bindings ?? []) as never, confirm: "SEND" }),

  // Drip campaigns
  create_drip: async (c) => (await drips()).createDrip(form({ name: c.name })),
  save_drip: async (c) => (await drips()).saveDrip(s(c.dripId), s(c.name), (c.steps ?? []) as never),
  set_drip_status: async (c) => (await drips()).setDripStatus(s(c.dripId), b(c.live)),

  // Forms
  create_form: async (c) => (await forms()).createForm(form({ name: c.name, fields: c.fields })),
  update_form: async (c) => (await forms()).updateForm(s(c.formId), s(c.name), (c.fields ?? []) as never),
  set_form_status: async (c) => (await forms()).setFormStatus(s(c.formId), b(c.published)),
  duplicate_form: async (c) => (await forms()).duplicateForm(s(c.formId)),

  // Internal chat
  post_internal_message: async (c) =>
    (await internal()).postMessage({ channelId: s(c.channelId), body: s(c.body), parentId: c.parentId ? s(c.parentId) : null, alsoInChannel: b(c.alsoInChannel), conversationId: c.conversationId ? s(c.conversationId) : null }),
  create_channel: async (c) => (await internal()).createChannel(s(c.name), s(c.topic), (c.access ?? "open") as never, list(c.memberIds)),
  update_channel: async (c) => (await internal()).updateChannel(s(c.id), s(c.name), s(c.topic), (c.access ?? undefined) as never),
  set_channel_permissions: async (c) => {
    const p: Record<string, unknown> = {};
    for (const k of ["edit", "post", "add", "approval"]) if (c[k] !== undefined && c[k] !== null) p[k] = c[k];
    return (await internal()).setChannelPermissions(s(c.id), p as never);
  },
  set_channel_muted: async (c) => (await internal()).setChannelMuted(s(c.id), b(c.muted)),
  join_channel: async (c) => (await internal()).joinChannel(s(c.id)),
  decide_join_request: async (c) => (await internal()).decideJoinRequest(s(c.id), s(c.memberId), b(c.approve)),
  add_channel_members: async (c) => (await internal()).addChannelMembers(s(c.id), list(c.memberIds)),
  set_channel_role: async (c) => (await internal()).setChannelRole(s(c.id), s(c.memberId), (c.role === "admin" ? "admin" : "member") as "admin" | "member"),
  open_dm: async (c) => (await internal()).openDm(s(c.otherId)),
  mark_channel_read: async (c) => (await internal()).markChannelRead(s(c.channelId)),

  // System Logs
  resend_message: async (c) => (await logs()).resendMessage(s(c.messageId)),

  // Payments
  update_payment_fields: async (c) => (await pay()).updatePaymentFields(s(c.paymentId), { amount: given(c.amount), referenceNo: given(c.referenceNo), method: given(c.method), orderRef: given(c.orderRef) }),
  review_payment: async (c) => (await pay()).reviewPayment(s(c.paymentId), s(c.status) as "VERIFIED" | "REJECTED" | "PENDING"),
  record_payment: async (c) =>
    (await pay()).recordPayment({ contactId: s(c.contactId), amount: s(c.amount), method: s(c.method), referenceNo: s(c.referenceNo), orderRef: s(c.orderRef), confirmed: b(c.confirmed) }),

  // Settings: people and permissions
  // Settings → Access sends the module's CURRENT state and the handler flips
  // it (access/actions.ts toggleModule: `const want = !on`). The connector's
  // `on` is the state the person ASKED FOR — what the card says — so it is
  // inverted here; sending it straight through did the opposite of the card
  // (found by running it, 24 Dec, smoke-mcp-db.mjs).
  //
  // The ROOT CAUSE is the handler's convention, not this line: a server action
  // that takes "what it is now" and flips it only works for the one caller that
  // knows the current state. This inversion is a bridge over that, and it is
  // only right while the convention holds. If you make toggleModule take the
  // state the caller WANTS — the right fix, and the one a reviewer reaches for
  // — DELETE the `!` here in the same commit. Leave it in and the card's "off"
  // turns the module ON: the failure goes in the direction that grants access.
  // scripts/smoke-mcp-db.mjs drives both directions against real rows.
  toggle_module_access: async (c) => (await access()).toggleModule(form({ email: c.email, module: c.module, on: !b(c.on) })),
  reset_module_access: async (c) => (await access()).resetAccess(form({ email: c.email })),
  set_role_permission: async (c) => (await roles()).setPermission(s(c.role), s(c.capability), b(c.allowed)),
  set_member_role: async (c) => (await team()).setRoleForm(form({ email: c.email, role: c.role })),
  restore_member_access: async (c) => (await team()).restoreAccess(form({ email: c.email })),
  set_member_org: async (c) => (await team()).setOrg({ email: s(c.email), department: s(c.department), division: s(c.division), reportsTo: s(c.reportsTo) }),

  // Settings: inbox setup
  add_quick_reply: async (c) => (await settings()).addQuickReply(form({ shortcut: c.shortcut, body: c.body })),
  add_contact_field: async (c) => (await settings()).addContactField(form({ name: c.name, key: c.key, type: c.type })),
  add_tag: async (c) => (await settings()).addTag(form({ name: c.name, color: c.color })),
  save_auto_assign: async (c) => (await autoAssign()).saveAutoAssign(b(c.enabled), c.departmentId ? s(c.departmentId) : null),
  save_auto_replies: async (c) => (await autoReply()).saveAutoReplies(c.settings as never),

  // Settings: WhatsApp numbers and templates
  add_phone_number: async (c) => (await numbers()).addPhoneNumber({ cc: s(c.cc), phoneNumber: s(c.phoneNumber), verifiedName: s(c.verifiedName) }),
  release_number_cloud_api: async (c) => (await numbers()).releaseFromCloudApi(s(c.phoneId)),
  assign_number_to_company: async (c) => (await numbers()).assignNumberToCompany(s(c.phoneId), c.target as never),
  // The page posts every box. A box the change does not name is posted as Meta
  // holds it now, or the save would blank it.
  save_business_profile: async (c) => {
    const { loadBusinessProfile } = await waProfile();
    const now = await loadBusinessProfile(s(c.phoneId));
    if (!now.ok || !now.profile) return { ok: false, error: now.error ?? "Meta did not return the current profile" };
    const { about, address, description, email, websites, vertical } = { ...now.profile, ...c } as typeof now.profile;
    return (await waProfile()).saveBusinessProfile(s(c.phoneId), { about, address, description, email, websites, vertical });
  },
  submit_display_name: async (c) => (await waProfile()).submitDisplayName(s(c.phoneId), s(c.name)),
  submit_template: async (c) => (await templates()).submitTemplate(newTemplate(c.draft, (text) => ({ type: "QUICK_REPLY", text })) as never),
  // The mapping is saved before Meta answers and stays when Meta refuses: say so.
  submit_template_with_binding: async (c) => {
    const t = newTemplate(c.payload, (text) => text);
    const r = await (await templates()).submitTemplateWithBinding(t as never);
    return r.ok || !(t.bindings as unknown[]).length ? r : { ...r, error: `${r.error ?? "refused"} (which field fills each {{n}} may be saved already, ready for a new try)` };
  },
  save_template_binding: async (c) => (await templates()).saveBindingAction(s(c.templateName), s(c.language), (c.bindings ?? []) as never),
  set_template_owner: async (c) => (await templates()).setTemplateOwnerAction(s(c.templateName), c.owner ? s(c.owner) : null),
  // An edit replaces every part and the mapping, so what the change does not name is sent as it is now.
  edit_template: async (c) => {
    const me = await (await import("@/lib/current-member")).getCurrentMember();
    const lib = await import("@/lib/whatsapp/templates");
    const cfg = lib.templateConfig();
    if (!me || !cfg) return { ok: false, error: "WhatsApp is not connected yet" };
    const all = await lib.listTemplates(cfg);
    if (!all.ok) return { ok: false, error: all.error };
    const t = all.templates.find((x) => x.id === c.templateId);
    if (!t) return { ok: false, error: "that template is not at Meta any more" };
    const map = await import("@/lib/whatsapp/templateBindings");
    const bindings = c.bindings ?? (await map.loadTemplateBindings(me.companyId)).get(map.bindingKey(t.name, t.language))?.bindings ?? [];
    return (await templates()).editTemplateAction({
      templateId: t.id,
      templateName: t.name,
      language: t.language,
      status: t.status,
      header: "header" in c ? s(c.header) : t.header,
      body: "body" in c ? s(c.body) : t.body,
      footer: "footer" in c ? s(c.footer) : t.footer,
      buttons: "buttons" in c ? buttonTexts(c.buttons) : t.buttons,
      examples: c.examples === undefined ? (t.examples ?? []) : list(c.examples),
      bindings: bindings as never,
    });
  },
  // An empty answer is the action's refusal (no access), not an empty set.
  submit_starter_templates: async () => {
    const r = await (await templates()).submitStarterSet();
    return r.length ? r : { ok: false, error: "your account may not submit templates" };
  },
  sync_templates: async () => (await templates()).syncTemplates(),

  // The person's own settings
  set_notify_pref: async (c) => (await notify()).setNotifyPref(s(c.kind), (c.channel === "email" ? "email" : "browser") as "browser" | "email", b(c.on)),

  // IT Support routes: the route handler itself, with a Request built from the changes.
  it_support_create_ticket: async (c) => {
    const { title, description, type, priority, occurred_at, page_url, module } = c;
    return (await import("@/app/api/it-support/tickets/route")).POST(post("/api/it-support/tickets", form({ title, description, type, priority, occurred_at, page_url, module })));
  },
  it_support_reply_ticket: async (c) =>
    (await import("@/app/api/it-support/tickets/[code]/replies/route")).POST(post(`/api/it-support/tickets/${encodeURIComponent(s(c.code))}/replies`, form({ body: c.body })), { params: Promise.resolve({ code: s(c.code) }) }),
  it_support_confirm_fixed: async (c) =>
    (await import("@/app/api/it-support/tickets/[code]/confirm/route")).POST(post(`/api/it-support/tickets/${encodeURIComponent(s(c.code))}/confirm`), { params: Promise.resolve({ code: s(c.code) }) }),
};

/** The redirect a server action threw (Next's redirect()), or null. */
export function redirectTarget(e: unknown): string | null {
  const d = e && typeof e === "object" ? (e as { digest?: unknown }).digest : null;
  if (typeof d !== "string" || !d.startsWith("NEXT_REDIRECT")) return null;
  return d.split(";")[2] ?? "";
}

export type BindingOutcome =
  | { kind: "returned"; value: unknown }
  | { kind: "response"; status: number; body: unknown }
  | { kind: "redirect"; to: string }
  | { kind: "threw"; message: string };

/**
 * Run ONE binding as the person. Returns what the action did: its return
 * value, a route's response, the redirect it ended with, or the error it threw.
 */
export async function runBinding(id: string, changes: Changes, as: { memberId: string; confirmationId: string }): Promise<BindingOutcome> {
  const adapter = BINDINGS[id];
  if (!adapter) return { kind: "threw", message: `No binding for ${id}.` };
  // The action stamps "this person, via ai_connector" on the request's client
  // (current-member actingAs). Put back whoever was acting before, so a later
  // write in the same request (the approver's own audit rows, a second action)
  // records its real via, not the connector.
  const db = getDb();
  const prev = auditActorOf(db);
  try {
    const value = await runAsMember({ memberId: as.memberId, via: "ai_connector", confirmationId: as.confirmationId, actionId: id }, () => adapter(changes));
    if (value instanceof Response) {
      const text = await value.text().catch(() => "");
      let body: unknown = text;
      try {
        body = text ? JSON.parse(text) : null;
      } catch {
        // a non-JSON answer stays text
      }
      return { kind: "response", status: value.status, body };
    }
    return { kind: "returned", value };
  } catch (e) {
    const to = redirectTarget(e);
    if (to !== null) return { kind: "redirect", to };
    return { kind: "threw", message: e instanceof Error ? e.message : String(e) };
  } finally {
    setAuditActor(db, prev);
  }
}
