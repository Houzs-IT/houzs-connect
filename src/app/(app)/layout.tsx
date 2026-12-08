import { getCloudflareContext } from "@opennextjs/cloudflare";
import { redirect } from "next/navigation";
import { and, eq, gt, ne } from "drizzle-orm";
import { Sidebar } from "@/components/Sidebar";
import { MobileTabBar } from "@/components/shell/MobileTabBar";
import { ShellProvider } from "@/components/shell/ShellProvider";
import { CommandPalette } from "@/components/shell/CommandPalette";
import { PresencePing } from "@/components/shell/PresencePing";
import { NotifyPoller } from "@/components/shell/NotifyPoller";
import { UpdateBanner } from "@/components/shell/UpdateBanner";
import { StagingViewAs } from "@/components/shell/StagingViewAs";
import { touchPresence } from "@/lib/presence";
import { getDensityCompact, getLang, getMenuCollapsed, getPanelCollapsed, getTheme } from "@/lib/i18n/server";
import { getDb } from "@/db/client";
import { ensureContactColumns } from "@/db/ensure";
import { ensureChannelColumns } from "@/db/ensure-channel";
import { company, conversation } from "@/db/schema";
import { brandForCompany, themeCss } from "@/lib/company-brand";
import { myModules } from "@/lib/full-access";
import { getCurrentMember } from "@/lib/current-member";
import { getMyPhotoSrc } from "@/lib/member-photo";
import { bypassReadCache } from "@/db/fresh";
import {
  conversationCompanyWhere,
  conversationVisibilityWhere,
  getVisibility,
} from "@/lib/access";
import { can } from "@/lib/permissions";
import { internalUnreadTotal } from "./internal/data";
import { itSupportConnected } from "@/lib/it-support/hub";
import { HighlightFromUrl } from "@/components/shell/HighlightFromUrl";

// This is a live, data-driven console backed by per-request Cloudflare bindings
// (Hyperdrive). Nothing here is static — force dynamic rendering for the whole
// authenticated app so Next never prerenders a page at build (which would call
// getCloudflareContext outside a request and fail).
export const dynamic = "force-dynamic";

export default async function AppLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const me = await getCurrentMember();
  if (!me) redirect("/login");

  const db = getDb();

  // Runs once per isolate, before ANY page under (app) queries a contact.
  // `blocked` / `updated_at` exist in the Drizzle schema, and Drizzle selects
  // the full column list on every read — so between a deploy and the migration
  // landing, /inbox, /logs, /payments and /dashboard all 500 on a missing
  // column. Gating that on someone visiting /contacts first would leave a real
  // window in which the console is simply down for the team.
  await ensureContactColumns(db).catch(() => {});
  // Same window, for the channel's phone number id (ensure-channel.ts): the
  // automations, campaigns and phone-number pages all read channel rows.
  await ensureChannelColumns(db).catch(() => {});
  // Online status (lib/presence.ts): any page render counts as being here.
  await touchPresence(me.id);

  const allMembers = await db.query.member.findMany({
    columns: { id: true, managerId: true },
  });
  const vis = getVisibility(me, allMembers, await can(me, "seeAll"));
  const unread = await db.$count(
    conversation,
    and(
      conversationCompanyWhere(db, me.companyId),
      conversationVisibilityWhere(vis),
      bypassReadCache(),
      gt(conversation.unreadCount, 0),
      ne(conversation.status, "CLOSED")
    )
  );

  // Internal's badge: unread messages in my channels and DMs.
  const internalUnread = await internalUnreadTotal(me.companyId, me.id);

  const live = process.env.WHATSAPP_MODE === "LIVE";
  const staging = getCloudflareContext().env.CONNECT_STAGING === "1";
  // Env only, no hub call: the unread count is fetched by the browser, so a slow
  // or missing hub never holds up a page.
  const itSupport = itSupportConnected();

  // The company being worked in decides the logo and colours (lib/company-brand.ts),
  // so switching company in the top bar switches the theme with it.
  const here = await db.query.company.findFirst({ columns: { name: true }, where: eq(company.id, me.companyId) });
  const brand = brandForCompany(here?.name);
  const theme = themeCss(brand.key);
  // The modules this person opens here: their role, with any Settings → Access ticks (lib/full-access.ts).
  const modules = await myModules();

  // Shell: 64px rail · [module secondary menu] · page column, with the phone
  // tab bar underneath below `md`. Module layouts render their SecondaryMenu
  // as the first child of the row; every page renders its own column
  // (PageChrome), so the two simply sit side by side.
  return (
    <ShellProvider lang={await getLang()} menuCollapsed={await getMenuCollapsed()} panelCollapsed={await getPanelCollapsed()} densityCompact={await getDensityCompact()} theme={await getTheme()}>
      <PresencePing />
      <NotifyPoller />
      <UpdateBanner />
      <CommandPalette />
      {/* AI Connector round 5: ?highlight=<label> outlines that button for a few seconds. */}
      <HighlightFromUrl />
      {/* On :root, so dialogs and menus rendered outside the shell take the colours too. */}
      {theme ? <style>{theme}</style> : null}
      <div data-shell className="flex h-dvh flex-col overflow-hidden">
        {staging ? (
          <div className="flex shrink-0 flex-wrap items-center justify-center gap-x-4 bg-amber-400 px-3 py-0.5 text-center text-xs font-semibold text-amber-950">
            <span>STAGING - test data only, WhatsApp is off</span>
            <StagingViewAs />
          </div>
        ) : null}
        <div className="flex min-h-0 flex-1">
          <Sidebar unread={unread} internalUnread={internalUnread} live={live} itSupport={itSupport} logo={brand.key === "houzs" ? null : brand.mark} modules={modules} me={{ name: me.name, photo: await getMyPhotoSrc() }} />
          <div className="flex min-w-0 flex-1">{children}</div>
        </div>
        <MobileTabBar unread={unread} internalUnread={internalUnread} itSupport={itSupport} modules={modules} />
      </div>
    </ShellProvider>
  );
}
