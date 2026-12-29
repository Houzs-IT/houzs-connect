import { eq } from "drizzle-orm";
import { getDb } from "@/db/client";
import { company } from "@/db/schema";
import { isReviewCompany } from "@/lib/store-review";
import type { TemplateChoice } from "@/lib/automation/template-step";
import { isHeaderMediaFormat } from "@/lib/template-media-limits";
import { headerKey, storedHeaders } from "@/lib/whatsapp/templateMedia";
import { bindingKey } from "@/lib/whatsapp/templateBindings";
import { SHARED_OWNER, templateOwner, visibleOwners } from "@/lib/whatsapp/templateCompany";
import { loadTemplateOwnerOverrides } from "@/lib/whatsapp/templateOwnerStore";
import { loadBindings, loadFields, loadTemplateList } from "../templates/data";
import type { FieldOption } from "../templates/types";

/**
 * What the "Send template" step's panel offers. `ok: false` = WhatsApp or the
 * database did not answer, which is not the same as having no template.
 */
export type TemplateStepOptions =
  | { ok: true; connected: boolean; templates: TemplateChoice[]; fields: FieldOption[] }
  | { ok: false };

const ORDER: Record<TemplateChoice["owner"]["kind"], number> = { mine: 0, shared: 1, other: 2 };

/**
 * The approved templates this company works with, by the Templates page's own rule:
 * every company's templates sit on one WhatsApp account, so a list without it offers
 * another company's wording. Its own first, then the shared ones, then the brand it is
 * managed together with.
 */
export async function loadTemplateStepOptions(companyId: string): Promise<TemplateStepOptions> {
  const db = getDb();
  const [list, saved, fields, companies, overrides, headers] = await Promise.all([
    loadTemplateList(),
    loadBindings(companyId),
    loadFields(companyId),
    // The demo company is told no other company's name (lib/store-review.ts).
    isReviewCompany(db, companyId).then((demo) =>
      db.query.company.findMany({ columns: { id: true, code: true, name: true }, where: demo ? eq(company.id, companyId) : undefined })
    ),
    loadTemplateOwnerOverrides(),
    storedHeaders(db),
  ]);
  // Without the saved mapping a template would open with its blanks empty, as if nobody had mapped it.
  if (list.error || saved.error) {
    console.warn("[automations] template list for a flow step:", list.error ?? saved.error);
    return { ok: false };
  }

  const myCode = companies.find((c) => c.id === companyId)?.code ?? null;
  const visible = visibleOwners(myCode);
  const templates = list.templates
    .filter((x) => x.status === "APPROVED")
    .map((x) => ({ x, owner: overrides.get(x.name) ?? templateOwner(x) }))
    .filter(({ owner }) => !visible || visible.has(owner))
    .map(
      ({ x, owner }): TemplateChoice => ({
        name: x.name,
        language: x.language,
        category: x.category,
        header: x.header,
        headerFormat: x.headerFormat,
        headerFileMissing: isHeaderMediaFormat(x.headerFormat) && !headers.has(headerKey(x.name, x.language)),
        body: x.body,
        footer: x.footer,
        buttons: x.buttons,
        quickReplies: x.quickReplies ?? x.buttons,
        owner:
          owner === SHARED_OWNER
            ? { kind: "shared", label: null }
            : { kind: owner === myCode ? "mine" : "other", label: companies.find((c) => c.code === owner)?.name ?? owner },
        unsendable: !!x.unsendable,
        bindings: saved.map.get(bindingKey(x.name, x.language))?.bindings ?? [],
      })
    )
    .sort((a, b) => ORDER[a.owner.kind] - ORDER[b.owner.kind] || a.name.localeCompare(b.name) || a.language.localeCompare(b.language));

  // A company field named like a built-in never fills anything: the built-in wins (vars.ts).
  const builtIn = new Set(fields.filter((f) => f.builtin).map((f) => f.key));
  return { ok: true, connected: list.configured, templates, fields: fields.filter((f) => f.builtin || !builtIn.has(f.key)) };
}
