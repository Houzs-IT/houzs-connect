// Who may change a WhatsApp template (security audit 2026-12-15, CN-05). Not in
// templates/actions.ts on purpose: everything exported from a "use server"
// module is a public POST endpoint.
//
// Every company's templates live on ONE shared WhatsApp Business Account and
// Meta deletes and edits them by name. Before this, anyone with the Settings
// module (every role but DRIVER by default) could delete or rewrite any
// company's templates, change the file a media template is sent with, or
// re-pin a template to their own company. Now a change needs:
//   - the Roles page's "Manage settings" (owners / admins by default), and
//   - the template to belong to the person's company: its owner (the manual
//     override, else the brand in its wording, lib/whatsapp/templateCompany.ts)
//     must be one of the brands their company manages (visibleOwners: Houzs and
//     2990's Home together, Hookka and The Conts each alone).
// A brand-free ("shared") template is sent by every company, so changing it is
// a Super Admin's call, as is anything for a company not classified by brand.
// A Super Admin may change any template. Pure, pinned by
// scripts/smoke-template-scope.mjs.

import { SHARED_OWNER, visibleOwners, type TemplateOwner } from "./templateCompany";

export const NO_MANAGE_SETTINGS =
  'Your role may not change templates (Settings → Roles & permissions: "Manage settings").';
export const NOT_YOUR_TEMPLATE = "That template belongs to another company. Ask a Super Admin.";
export const SHARED_TEMPLATE = "That template is shared by every company. Only a Super Admin can change it.";

/** Why `me` (of company `myCode`) may not change a template owned by `owner`, or null. */
export function templateWriteRefusal(me: { role: string }, myCode: string | null | undefined, owner: TemplateOwner): string | null {
  if (me.role === "SUPER_ADMIN") return null;
  if (owner === SHARED_OWNER) return SHARED_TEMPLATE;
  const mine = visibleOwners(myCode);
  return mine && mine.has(owner) ? null : NOT_YOUR_TEMPLATE;
}

/**
 * Why `me` may not move a template from `current` to `next` (the owner it
 * would then have), or null: the template must be theirs now, and stay theirs
 * or become shared. Nobody but a Super Admin hands a template to another
 * company or claims one.
 */
export function ownerChangeRefusal(
  me: { role: string },
  myCode: string | null | undefined,
  current: TemplateOwner,
  next: TemplateOwner
): string | null {
  if (me.role === "SUPER_ADMIN") return null;
  const now = templateWriteRefusal(me, myCode, current);
  if (now) return now;
  if (next === SHARED_OWNER) return null;
  return templateWriteRefusal(me, myCode, next);
}

// ── Every language variant, and the id an edit posts to (independent review of #277) ──

type Variant = { id: string; name: string; language: string; header?: string | null; body?: string | null; footer?: string | null };
type OwnerOf = (t: Variant) => TemplateOwner;

export const NAME_TAKEN = "That template name is already used by another company. Choose another name.";
export const TEMPLATE_GONE = "That template is not on the WhatsApp account.";
export const LIST_INCOMPLETE = "Connect could not read the whole template list from Meta, so it cannot tell who owns this name. Try again, or ask a Super Admin.";

/** The owner of each language variant of `name`: the manual override (by name) for all, else each one's own wording. */
export function variantOwners(templates: Variant[], name: string, override: TemplateOwner | undefined, ownerOf: OwnerOf): TemplateOwner[] {
  return templates.filter((t) => t.name === name).map((t) => override ?? ownerOf(t));
}

/** Why `me` may not change the template `name` whose variants have these owners, or null. Every variant must be theirs. */
export function variantsWriteRefusal(me: { role: string }, myCode: string | null | undefined, owners: TemplateOwner[]): string | null {
  if (me.role === "SUPER_ADMIN") return null;
  if (!owners.length) return TEMPLATE_GONE;
  for (const o of owners) {
    const r = templateWriteRefusal(me, myCode, o);
    if (r) return r;
  }
  return null;
}

/** Why `me` may not create a template under a name that already has these owners (none = a free name), or null. */
export function nameTakenRefusal(me: { role: string }, myCode: string | null | undefined, owners: TemplateOwner[]): string | null {
  if (me.role === "SUPER_ADMIN" || !owners.length) return null;
  return variantsWriteRefusal(me, myCode, owners) ? NAME_TAKEN : null;
}

/**
 * The template an edit really changes. Meta's update posts to the template's
 * id, so the name and language come from the id on the server, never from the
 * browser (which could pair its own template's name with another company's id).
 */
export function templateById<T extends Variant>(templates: T[], id: string): T | null {
  return (id && templates.find((t) => t.id === id)) || null;
}
