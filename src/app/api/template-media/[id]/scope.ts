import { eq } from "drizzle-orm";
import type { DB } from "@/db/client";
import { company, templateMedia } from "@/db/schema";
import { loadTemplateList } from "@/app/(app)/templates/data";
import { templateOwner, visibleOwners } from "@/lib/whatsapp/templateCompany";
import { loadTemplateOwnerOverrides } from "@/lib/whatsapp/templateOwnerStore";

/**
 * May someone of this company see this stored template file? The Templates page's
 * own rule: the company the template was given to, else the brand in its wording.
 * A template whose wording cannot be read right now is not shown.
 */
export async function templateFileVisible(db: DB, companyId: string, fileId: string): Promise<boolean> {
  const co = await db.query.company.findFirst({ columns: { code: true }, where: eq(company.id, companyId) });
  if (!co) return false;
  const visible = visibleOwners(co.code);
  if (!visible) return true; // a company with no brand of its own sees every template on the page too
  const f = await db.query.templateMedia.findFirst({ columns: { templateName: true, language: true }, where: eq(templateMedia.id, fileId) });
  if (!f) return false;
  const given = (await loadTemplateOwnerOverrides()).get(f.templateName);
  if (given) return visible.has(given);
  const { templates } = await loadTemplateList();
  const t = templates.find((x) => x.name === f.templateName && x.language === f.language);
  return !!t && visible.has(templateOwner(t));
}
