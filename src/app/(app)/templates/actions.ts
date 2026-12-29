"use server";

import { revalidatePath } from "next/cache";
import { getDb } from "@/db/client";
import { getStaffMember as getCurrentMember } from "@/lib/current-member"; // not the store review account
import { myModules } from "@/lib/full-access";
import { headerFileProblem, isHeaderMediaFormat, type HeaderMediaFormat } from "@/lib/template-media-limits";
import { saveTemplateMedia } from "@/lib/whatsapp/templateMedia";
import {
  createTemplate,
  deleteTemplate,
  listTemplates,
  normaliseTemplateName,
  templateConfig,
  templateRequest,
  UNEDITABLE_PARTS,
  updateTemplate,
  type RemoteTemplate,
  type TemplateCategory,
  type TemplateDraft,
  type TemplateStatus,
} from "@/lib/whatsapp/templates";
import { bindingKey, loadTemplateBindings, saveTemplateBinding } from "@/lib/whatsapp/templateBindings";
import { setTemplateOwnerOverride, asTemplateOwner, loadTemplateOwnerOverrides } from "@/lib/whatsapp/templateOwnerStore";
import { templateOwner, type TemplateOwner } from "@/lib/whatsapp/templateCompany";
import {
  NO_MANAGE_SETTINGS,
  nameTakenRefusal,
  ownerChangeRefusal,
  LIST_INCOMPLETE,
  TEMPLATE_GONE,
  templateById,
  variantOwners,
  variantsWriteRefusal,
} from "@/lib/whatsapp/template-scope";
import { can } from "@/lib/permissions";
import { uploadForHandle } from "@/lib/whatsapp/profile";
import { asBindings, type VarBinding } from "@/lib/automation/vars";
import { brandForSlug } from "@/lib/brand";
import { company } from "@/db/schema";
import { eq } from "drizzle-orm";
import { starterSetForSlug } from "./starterTemplates";
import { recordAuditEvent } from "@/lib/audit-trail";
import { demoNotice, reviewer } from "@/lib/review-writes";
import { DEMO_NOTHING_SENT } from "@/lib/review-screens";

/** Audit trail: templates live at Meta, not in a Connect table, so each change is recorded here. */
async function auditTemplate(action: "create" | "update" | "delete", name: string, before: unknown, after: unknown, outcome: string) {
  await recordAuditEvent(getDb(), { table: "template", recordId: normaliseTemplateName(name) || name, action, before, after, detail: { outcome } });
}

/** What Meta holds for a template now (best-effort; null when it cannot be read). */
async function templateNow(cfg: NonNullable<ReturnType<typeof templateConfig>>, name: string, language?: string) {
  try {
    const res = await listTemplates(cfg);
    if (!res.ok) return null;
    const t = res.templates.filter((x) => x.name === name && (!language || x.language === language));
    return t.length ? t.map((x) => ({ language: x.language, category: x.category, status: x.status, header: x.header, body: x.body, footer: x.footer, buttons: x.buttons })) : null;
  } catch {
    return null;
  }
}

/** Auth gate. Templates steer what every customer receives (and submit /
 *  delete reach Meta), so a caller needs the SAME bar as the Templates pages:
 *  signed in AND the company's Settings module (settings/templates/layout.tsx
 *  requireModule("settings")). Before the 2026-11-28 audit fix this only
 *  checked the sign-in, so any member — a driver included — could submit or
 *  delete templates at Meta by calling the action directly. */
async function requireMember() {
  const me = await getCurrentMember();
  if (!me) return null;
  if (!(await myModules()).includes("settings")) return null;
  return me;
}

/** Why nobody is let through. The store review account is told nothing was sent: templates live at Meta. */
async function noAccess(): Promise<string> {
  return (await reviewer()) ? DEMO_NOTHING_SENT : "Not signed in, or Templates is not open to you (it needs the Settings module).";
}

type Member = NonNullable<Awaited<ReturnType<typeof requireMember>>>;

/** A write that reaches Meta's shared account or a store every company reads: also "Manage settings" (CN-05). */
async function requireManager(): Promise<{ me: Member } | { error: string }> {
  const me = await requireMember();
  if (!me) return { error: await noAccess() };
  if (!(await can(me, "settings"))) return { error: NO_MANAGE_SETTINGS };
  return { me };
}

/** Every language variant's owner now (manual override, else its wording), the list, and the person's company code. */
async function ownersAndCode(
  me: Member,
  name: string
): Promise<{ owners: TemplateOwner[]; detected: TemplateOwner[]; templates: RemoteTemplate[]; myCode: string | null } | { error: string }> {
  const cfg = templateConfig();
  if (!cfg) return { error: "WhatsApp is not connected yet. Ask IT to finish setting it up." };
  const [list, overrides, co] = await Promise.all([
    listTemplates(cfg),
    loadTemplateOwnerOverrides(),
    getDb().query.company.findFirst({ columns: { code: true }, where: eq(company.id, me.companyId) }),
  ]);
  if (!list.ok) return { error: list.error };
  // Ownership is decided on the whole list only (re-review of #277).
  if (!list.complete) return { error: LIST_INCOMPLETE };
  return {
    owners: variantOwners(list.templates, name, overrides.get(name), templateOwner),
    detected: variantOwners(list.templates, name, undefined, templateOwner),
    templates: list.templates,
    myCode: co?.code ?? null,
  };
}

/**
 * The gate for changing an EXISTING template (security audit 2026-12-15, CN-05):
 * "Manage settings", and EVERY language variant of the name belongs to the
 * person's company (lib/whatsapp/template-scope.ts). Returns the member, or the refusal.
 */
async function templateGate(name: string): Promise<{ me: Member } | { error: string }> {
  const m = await requireManager();
  if ("error" in m) return m;
  if (m.me.role === "SUPER_ADMIN") return m;
  const o = await ownersAndCode(m.me, name);
  if ("error" in o) return o;
  const refused = variantsWriteRefusal(m.me, o.myCode, o.owners);
  return refused ? { error: refused } : m;
}

/**
 * A name another company uses is theirs: a new language under it would be a
 * variant they own and the person could not change. Null when the name is free
 * or already the person's company's.
 */
async function nameGate(me: Member, rawName: string): Promise<string | null> {
  if (me.role === "SUPER_ADMIN") return null;
  const o = await ownersAndCode(me, normaliseTemplateName(rawName));
  if ("error" in o) return o.error;
  return nameTakenRefusal(me, o.myCode, o.owners);
}

/** A fallback name for a header file the browser handed over unnamed. */
function defaultHeaderName(format: HeaderMediaFormat): string {
  return format === "IMAGE" ? "header.jpg" : format === "VIDEO" ? "header.mp4" : "header.pdf";
}

export interface TemplateListResult {
  configured: boolean;
  templates: RemoteTemplate[];
  error?: string;
}

/** Pull the live template list off the WABA (Seampify's "Synchronize"). */
export async function fetchTemplates(): Promise<TemplateListResult> {
  if (!(await requireMember())) return { configured: false, templates: [] };
  const cfg = templateConfig();
  if (!cfg) return { configured: false, templates: [] };
  const res = await listTemplates(cfg);
  if (!res.ok) return { configured: true, templates: [], error: res.error };
  return { configured: true, templates: res.templates };
}

export interface SubmitResult {
  ok: boolean;
  error?: string;
  id?: string;
  status?: string;
}

/** Submit one template to Meta for review. */
export async function submitTemplate(draft: TemplateDraft): Promise<SubmitResult> {
  const gate = await requireManager();
  if ("error" in gate) return { ok: false, error: gate.error };
  const cfg = templateConfig();
  if (!cfg) {
    return {
      ok: false,
      error: "WhatsApp is not connected yet. Ask IT to finish setting it up.",
    };
  }
  const taken = await nameGate(gate.me, draft.name);
  if (taken) return { ok: false, error: taken };
  const res = await createTemplate(cfg, draft);
  await auditTemplate("create", draft.name, null, { language: draft.language, category: draft.category, header: draft.header, body: draft.body, footer: draft.footer, buttons: draft.buttons, kind: draft.kind }, res.ok ? `submitted (${res.status})` : `refused: ${res.error}`);
  revalidatePath("/settings/templates");
  return res.ok ? { ok: true, id: res.id, status: res.status } : { ok: false, error: res.error };
}

/** What the composer posts: the template, plus what fills each of its {{n}}. */
export interface ComposerPayload {
  name: string;
  language: string;
  category: TemplateCategory;
  header?: string;
  body: string;
  footer?: string;
  examples: string[];
  buttons: string[];
  bindings: VarBinding[];
  /** Standard or call permission request; carousels go through submitCarouselTemplate. */
  kind?: "standard" | "call_permission" | "carousel";
  /** Carousel cards without their images (for Copy as cURL). */
  cards?: { body: string; buttons: string[] }[];
  /** An image / PDF / video header; the file itself goes through submitMediaHeaderTemplate. */
  headerFormat?: "IMAGE" | "DOCUMENT" | "VIDEO";
}

/** The draft a standard / call-permission composer payload describes. */
function draftOf(payload: ComposerPayload): TemplateDraft {
  return {
    name: payload.name,
    language: payload.language,
    category: payload.category,
    header: payload.header?.trim() || undefined,
    body: payload.body,
    footer: payload.footer?.trim() || undefined,
    examples: payload.examples,
    buttons: payload.buttons.slice(0, 3).map((text) => ({ type: "QUICK_REPLY" as const, text })),
    kind: payload.kind === "call_permission" ? "call_permission" : "standard",
  };
}

/** Save the payload's {{n}} mapping under the name Meta will store. */
async function saveComposerBinding(companyId: string, payload: ComposerPayload) {
  const bindings = asBindings(payload.bindings);
  const key = normaliseTemplateName(payload.name);
  if (bindings.length > 0 && key) await saveTemplateBinding(companyId, key, payload.language, bindings);
}

/**
 * Submit a template AND save its variable mapping in one action.
 *
 * The two belong together: a template submitted without a mapping is a template
 * whose automated sends would arrive with "-" in every slot, and the moment to
 * capture the mapping is while the person who wrote the copy is still looking
 * at it. The mapping is saved even when Meta rejects the submission, so a
 * resubmit under the same name does not have to be re-mapped.
 */
export async function submitTemplateWithBinding(
  payload: ComposerPayload
): Promise<SubmitResult> {
  const gate = await requireManager();
  if ("error" in gate) return { ok: false, error: gate.error };
  const { me } = gate;
  const taken = await nameGate(me, payload.name);
  if (taken) return { ok: false, error: taken };

  // Keyed by the name Meta will actually store (createTemplate normalises it too).
  await saveComposerBinding(me.companyId, payload);
  return await submitTemplate(draftOf(payload));
}

/**
 * Submit a template whose header is an image or a PDF. `payload` is the
 * ComposerPayload as JSON (with headerFormat); the file arrives as `header`.
 *
 * The file goes to Meta twice over its life: here, as the sample Meta reviews
 * (a Resumable Upload handle), and on every send, where Meta wants it again.
 * So once Meta accepts the template, Connect keeps the file for the sends.
 */
export async function submitMediaHeaderTemplate(fd: FormData): Promise<SubmitResult> {
  const gate = await requireManager();
  if ("error" in gate) return { ok: false, error: gate.error };
  const { me } = gate;
  const cfg = templateConfig();
  if (!cfg) return { ok: false, error: "WhatsApp is not connected yet. Ask IT to finish setting it up." };
  let payload: ComposerPayload;
  try {
    payload = JSON.parse(String(fd.get("payload") ?? "{}")) as ComposerPayload;
  } catch {
    return { ok: false, error: "The template could not be read." };
  }
  const taken = await nameGate(me, payload.name);
  if (taken) return { ok: false, error: taken };
  const format = payload.headerFormat;
  if (!isHeaderMediaFormat(format)) return { ok: false, error: "The header type is missing." };
  const file = fd.get("header");
  if (!(file instanceof File)) return { ok: false, error: "Choose the header file." };
  const problem = headerFileProblem(format, file);
  if (problem) return { ok: false, error: problem };

  const bytes = await file.arrayBuffer();
  const fileName = file.name || defaultHeaderName(format);
  const up = await uploadForHandle(cfg, bytes, file.type, fileName);
  if (!up.ok) return { ok: false, error: `Header file: ${up.error}` };

  await saveComposerBinding(me.companyId, payload);
  const res = await submitTemplate({ ...draftOf(payload), header: undefined, kind: "standard", headerMedia: { format, handle: up.data } });
  if (!res.ok) return res;
  try {
    await saveTemplateMedia(getDb(), {
      name: normaliseTemplateName(payload.name),
      language: payload.language,
      format,
      mimeType: file.type,
      fileName,
      bytes,
      by: me.id,
    });
  } catch (e) {
    console.warn("[templates] header file not kept:", e);
    return {
      ok: false,
      error: "Meta accepted the template, but Connect could not keep its header file. Add the file again from the template's panel on the Templates page before sending it.",
    };
  }
  return res;
}

/**
 * Give an existing image / PDF header template the file Connect attaches when
 * sending it: one made outside Connect, or one whose file should change. Meta
 * is not asked to review anything; this only changes what each send carries.
 */
export async function setTemplateHeaderFile(fd: FormData): Promise<{ ok: boolean; error?: string }> {
  if (!(await requireMember())) return { ok: false, error: await noAccess() };
  const name = String(fd.get("name") ?? "").trim();
  const language = String(fd.get("language") ?? "").trim();
  const format = String(fd.get("format") ?? "");
  const file = fd.get("file");
  if (!name || !language || !isHeaderMediaFormat(format)) return { ok: false, error: "The template could not be read." };
  // Every send of this template, by any company, carries this file (CN-05).
  const gate = await templateGate(name);
  if ("error" in gate) return { ok: false, error: gate.error };
  const { me } = gate;
  if (!(file instanceof File)) return { ok: false, error: "Choose the header file." };
  const problem = headerFileProblem(format, file);
  if (problem) return { ok: false, error: problem };
  try {
    await saveTemplateMedia(getDb(), {
      name,
      language,
      format,
      mimeType: file.type,
      fileName: file.name || defaultHeaderName(format),
      bytes: await file.arrayBuffer(),
      by: me.id,
    });
  } catch (e) {
    console.warn("[templates] header file not saved:", e);
    return { ok: false, error: "The file could not be saved. Try again." };
  }
  revalidatePath("/settings/templates");
  return { ok: true };
}

/**
 * The submit request as a cURL command, for the editor's "Copy as cURL". The
 * access token is never included — the command reads it from $WHATSAPP_TOKEN.
 */
export async function templateCurl(payload: ComposerPayload): Promise<{ ok: boolean; curl?: string; error?: string }> {
  if (!(await requireMember())) return { ok: false, error: await noAccess() };
  const req = templateRequest(templateConfig()?.wabaId ?? "<WABA_ID>", {
    name: payload.name,
    language: payload.language,
    category: payload.category,
    header: payload.header?.trim() || undefined,
    body: payload.body,
    footer: payload.footer?.trim() || undefined,
    examples: payload.examples,
    buttons: payload.buttons.slice(0, 3).map((text) => ({ type: "QUICK_REPLY" as const, text })),
    kind: payload.kind ?? "standard",
    // A card's image handle only exists after the upload; the command shows where it goes.
    cards: payload.cards?.map((c) => ({ ...c, imageHandle: "<IMAGE_HANDLE>" })),
    // Same for a header file.
    headerMedia: payload.headerFormat ? { format: payload.headerFormat, handle: "<HEADER_HANDLE>" } : undefined,
  });
  if (!req.ok) return { ok: false, error: req.error };
  // Close the shell's single quote, emit an escaped quote, reopen: ' -> '\''
  const json = JSON.stringify(req.body, null, 2).replace(/'/g, `'\\''`);
  const bs = "\\";
  return {
    ok: true,
    curl: [
      `curl -X POST '${req.url}' ${bs}`,
      `  -H "Authorization: Bearer $WHATSAPP_TOKEN" ${bs}`,
      `  -H 'Content-Type: application/json' ${bs}`,
      `  -d '${json}'`,
    ].join("\n"),
  };
}

/** Save (or replace) the {{n}} → field mapping for one existing template. */
export async function saveBindingAction(
  templateName: string,
  language: string,
  bindings: VarBinding[]
): Promise<{ ok: boolean; error?: string }> {
  const gate = await requireManager();
  if ("error" in gate) return { ok: false, error: gate.error };
  const { me } = gate;
  if (!templateName || !language) return { ok: false, error: "Missing template name or language." };
  await saveTemplateBinding(me.companyId, templateName, language, asBindings(bindings));
  revalidatePath("/settings/templates");
  return { ok: true };
}

/**
 * Pin which company a template belongs to (or reset to the wording-based guess
 * when `owner` is null/empty). This drives the Templates page's per-company
 * scoping, so a Houzs template that reads as "shared" can be put back where it
 * belongs. Global — the override is by template name, not per company.
 */
export async function setTemplateOwnerAction(
  templateName: string,
  owner: string | null
): Promise<{ ok: boolean; error?: string }> {
  if (!(await requireMember())) return { ok: false, error: await noAccess() };
  const name = templateName.trim();
  if (!name) return { ok: false, error: "Missing template name." };
  // "" / null → clear the override; otherwise it must be a company we know.
  const value = owner ? asTemplateOwner(owner) : null;
  if (owner && !value) return { ok: false, error: "Unknown company." };
  // The owner decides who may change and delete it (CN-05): only a template that
  // is yours now, and only to keep it yours or make it shared.
  const gate = await requireManager();
  if ("error" in gate) return { ok: false, error: gate.error };
  const { me } = gate;
  if (me.role !== "SUPER_ADMIN") {
    const o = await ownersAndCode(me, name);
    if ("error" in o) return { ok: false, error: o.error };
    // Every variant must be yours now, and each must stay yours or become shared.
    const now = variantsWriteRefusal(me, o.myCode, o.owners);
    if (now) return { ok: false, error: now };
    for (const next of value ? [value] : o.detected) {
      const refused = ownerChangeRefusal(me, o.myCode, o.owners[0], next);
      if (refused) return { ok: false, error: refused };
    }
  }
  await setTemplateOwnerOverride(name, value, me.id);
  revalidatePath("/settings/templates");
  return { ok: true };
}

/** What an edit sends to Meta. Name and language are fixed — Meta identifies the
 *  template by them and its update endpoint does not accept a change to either. */
export interface EditPayload {
  templateId: string;
  status: TemplateStatus;
  header?: string;
  body: string;
  footer?: string;
  examples: string[];
  buttons: string[];
  /** Carried so the mapping can be re-saved alongside the new copy. */
  templateName: string;
  language: string;
  bindings: VarBinding[];
}

/**
 * Edit an approved / rejected / paused template.
 *
 * Meta re-reviews after an edit, so an approved template goes back to PENDING
 * briefly and returns to APPROVED unless the new copy fails review.
 */
export async function editTemplateAction(
  payload: EditPayload
): Promise<{ ok: boolean; error?: string }> {
  const cfg = templateConfig();
  if (!cfg) {
    return {
      ok: false,
      error: "WhatsApp is not connected yet. Ask IT to finish setting it up.",
    };
  }
  if (!(await requireMember())) return { ok: false, error: await noAccess() };
  // Meta updates by id: the name and language come from the id, never from the
  // browser's payload (review of #277: a name of your own with another company's id).
  const list = await listTemplates(cfg);
  if (!list.ok) return { ok: false, error: list.error };
  const target = templateById(list.templates, payload.templateId);
  if (!target) return { ok: false, error: TEMPLATE_GONE };
  // The edit screen says so too (editBlock); the action is reachable without it.
  if (target.uneditable) return { ok: false, error: UNEDITABLE_PARTS };
  const gate = await templateGate(target.name);
  if ("error" in gate) return { ok: false, error: gate.error };
  const { me } = gate;

  const before = await templateNow(cfg, target.name, target.language);
  const res = await updateTemplate(cfg, target.id, target.status, {
    name: target.name,
    language: target.language,
    category: "UTILITY", // unused by updateTemplate — category is never sent on an edit
    header: payload.header?.trim() || undefined,
    body: payload.body,
    footer: payload.footer?.trim() || undefined,
    examples: payload.examples,
    buttons: payload.buttons.slice(0, 3).map((text) => ({ type: "QUICK_REPLY" as const, text })),
  });
  await auditTemplate(
    "update",
    target.name,
    before,
    { language: target.language, header: payload.header, body: payload.body, footer: payload.footer, buttons: payload.buttons },
    res.ok ? "saved at Meta" : `refused: ${res.error}`
  );
  if (!res.ok) return { ok: false, error: res.error };

  // The copy changed, so the mapping may have too (a new {{5}}, a reordered
  // body). Save it in the same breath rather than leaving the two out of step.
  await saveTemplateBinding(
    me.companyId,
    target.name,
    target.language,
    asBindings(payload.bindings)
  );
  revalidatePath("/settings/templates");
  return { ok: true };
}

export async function removeTemplate(formData: FormData): Promise<{ ok: boolean; error?: string }> {
  if (!(await requireMember())) return { ok: false, error: await noAccess() };
  const cfg = templateConfig();
  if (!cfg) return { ok: false, error: "WhatsApp is not connected yet." };
  const name = String(formData.get("name") ?? "").trim();
  if (!name) return { ok: false, error: "Which template?" };
  // Meta deletes by name, every language, for every company (CN-05).
  const gate = await templateGate(name);
  if ("error" in gate) return { ok: false, error: gate.error };
  const before = await templateNow(cfg, name);
  const res = await deleteTemplate(cfg, name);
  await auditTemplate("delete", name, before, null, res.ok ? "deleted at Meta" : `refused: ${res.error}`);
  revalidatePath("/settings/templates");
  // Said out loud: Meta's refusal used to read as a delete that worked.
  return res.ok ? { ok: true } : { ok: false, error: res.error };
}

export interface StarterResult {
  name: string;
  ok: boolean;
  status?: string;
  error?: string;
}

/** Submit every starter template that is not already on the WABA. */
export async function submitStarterSet(): Promise<StarterResult[]> {
  if (await reviewer()) await demoNotice();
  const gate = await requireManager();
  if ("error" in gate) return [];
  const { me } = gate;
  // The set is chosen by the signed-in company's slug: The Conts gets its own
  // guest-messaging subset; every other company keeps the Houzs delivery set,
  // worded for its brand (Houzs by default).
  const co = await getDb().query.company.findFirst({
    columns: { slug: true },
    where: eq(company.id, me.companyId),
  });
  const templates = starterSetForSlug(co?.slug, brandForSlug(co?.slug));

  // Persist each draft's {{n}} -> field mapping first, independent of the Meta
  // submit — like submitTemplateWithBinding, the mapping is saved even when the
  // submit is skipped or Meta rejects, so a later resubmit needs no re-mapping
  // and the manual/campaign send path resolves the body straight away. Only the
  // company-scoped sets carry bindings; the Houzs set has none here.
  const mapped = await loadTemplateBindings(me.companyId);
  for (const t of templates) {
    // A mapping someone already set (or changed by hand) is kept.
    if (t.bindings?.length && !mapped.get(bindingKey(normaliseTemplateName(t.name), t.language))?.bindings.length) {
      await saveTemplateBinding(me.companyId, normaliseTemplateName(t.name), t.language, t.bindings);
    }
  }

  const cfg = templateConfig();
  if (!cfg) {
    return templates.map((t) => ({
      name: t.name,
      ok: false,
      error: "WhatsApp is not connected yet. Ask IT to finish setting it up.",
    }));
  }

  // Skip anything already there — resubmitting an existing name is a 400 from
  // Meta, and a partial run must be safe to repeat.
  const existing = await listTemplates(cfg);
  const have = new Set(existing.ok ? existing.templates.map((t) => t.name) : []);

  const out: StarterResult[] = [];
  for (const t of templates) {
    if (have.has(t.name)) {
      out.push({ name: t.name, ok: true, status: "ALREADY_EXISTS" });
      continue;
    }
    const res = await createTemplate(cfg, t);
    await auditTemplate("create", t.name, null, { language: t.language, category: t.category, body: t.body, starterSet: true }, res.ok ? `submitted (${res.status})` : `refused: ${res.error}`);
    out.push(
      res.ok
        ? { name: t.name, ok: true, status: res.status }
        : { name: t.name, ok: false, error: res.error }
    );
  }
  revalidatePath("/settings/templates");
  return out;
}

/**
 * Seampify's "Synchronize with Facebook".
 *
 * This page already reads templates live from the Graph API on every render, so
 * there is no local copy to reconcile — what a sync button does here is discard
 * the rendered page and ask Meta again. That matters while templates sit in
 * PENDING: approval lands on Meta's side with no notification to us, and the
 * only way to learn about it is to look again.
 */
export async function syncTemplates(): Promise<void> {
  if (await reviewer()) await demoNotice();
  revalidatePath("/settings/templates");
}

/**
 * Submit a carousel template: upload each card's image to Meta for a sample
 * handle, then create the template. `payload` is the ComposerPayload as JSON
 * plus `cards` ({ body, buttons }[]); the images arrive as image0, image1, …
 */
export async function submitCarouselTemplate(fd: FormData): Promise<SubmitResult> {
  const gate = await requireManager();
  if ("error" in gate) return { ok: false, error: gate.error };
  const { me } = gate;
  const cfg = templateConfig();
  if (!cfg) return { ok: false, error: "WhatsApp is not connected yet. Ask IT to finish setting it up." };
  let payload: ComposerPayload;
  try {
    payload = JSON.parse(String(fd.get("payload") ?? "{}")) as ComposerPayload;
  } catch {
    return { ok: false, error: "The template could not be read." };
  }
  const taken = await nameGate(me, payload.name);
  if (taken) return { ok: false, error: taken };
  const cards = payload.cards ?? [];
  const withImages = [];
  for (let i = 0; i < cards.length; i++) {
    const file = fd.get(`image${i}`);
    if (!(file instanceof File) || file.size === 0) return { ok: false, error: `Card ${i + 1} has no image.` };
    if (!/^image\/(jpeg|png)$/.test(file.type)) return { ok: false, error: `Card ${i + 1}: Meta takes JPEG or PNG images only.` };
    if (file.size > 5 * 1024 * 1024) return { ok: false, error: `Card ${i + 1}: the image is over 5 MB.` };
    const up = await uploadForHandle(cfg, await file.arrayBuffer(), file.type, file.name || `card-${i + 1}`);
    if (!up.ok) return { ok: false, error: `Card ${i + 1}: ${up.error}` };
    withImages.push({ imageHandle: up.data, body: cards[i].body, buttons: cards[i].buttons.filter((b) => b.trim()) });
  }
  await saveComposerBinding(me.companyId, payload);
  return await submitTemplate({
    name: payload.name,
    language: payload.language,
    category: payload.category,
    body: payload.body,
    examples: payload.examples,
    kind: "carousel",
    cards: withImages,
  });
}
