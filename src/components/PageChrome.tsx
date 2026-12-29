import { getDb } from "@/db/client";
import { getCurrentMember } from "@/lib/current-member";
import { companyChoices, isSuperAdmin } from "@/lib/companies";
import { getDict } from "@/lib/i18n/server";
import { getMyPhotoSrc } from "@/lib/member-photo";
import type { Dict } from "@/lib/i18n/dict";
import type { NavKey } from "./shell/nav";
import { Topbar, type Crumb } from "./Topbar";
import { SettingsBack } from "./shell/SettingsBack";
import { isReviewEmail } from "@/lib/store-review";

/**
 * Server wrapper: one page column — Topbar (breadcrumbs + current member) over
 * a scrollable content area. The first crumb is the module's name (translated
 * from `section`), then `page` (a translated page name), then any `crumbs`
 * the page supplies itself, already in the viewer's language.
 */
export async function PageChrome({
  section,
  page,
  crumbs = [],
  actions,
  center,
  children,
}: {
  section: NavKey;
  page?: keyof Dict["page"];
  crumbs?: Crumb[];
  actions?: React.ReactNode;
  center?: React.ReactNode;
  children: React.ReactNode;
}) {
  const me = await getCurrentMember();
  if (!me) return null; // the (app) layout redirects unauthenticated users to /login
  const t = await getDict();
  return (
    <div className="flex min-w-0 flex-1 flex-col">
      <Topbar
        crumbs={[t.nav[section], ...(page ? [t.page[page]] : []), ...crumbs]}
        mobileTitle={section === "settings" ? undefined : t.nav[section]}
        actions={actions}
        center={center}
        current={{ ...me, photo: await getMyPhotoSrc() }}
        companies={await companyChoices(getDb(), me)}
        canCreateCompany={isSuperAdmin(me.role) || isReviewEmail(me.email)}
      />
      <main className="scroll-thin min-h-0 flex-1 overflow-y-auto">
        {section === "settings" && <SettingsBack />}
        {center && <div className="overflow-x-auto px-4 pt-3 md:hidden">{center}</div>}
        {children}
      </main>
    </div>
  );
}
