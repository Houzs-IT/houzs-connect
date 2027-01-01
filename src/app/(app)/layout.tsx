import { getCloudflareContext } from "@opennextjs/cloudflare";
import { isReviewEmail } from "@/lib/store-review";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { eq } from "drizzle-orm";
import { Sidebar } from "@/components/Sidebar";
import { MobileTabBar } from "@/components/shell/MobileTabBar";
import { ShellProvider } from "@/components/shell/ShellProvider";
import { CommandPalette } from "@/components/shell/CommandPalette";
import { PresencePing } from "@/components/shell/PresencePing";
import { PageTimer } from "@/components/shell/PageTimer";
import { NotifyPoller } from "@/components/shell/NotifyPoller";
import { ToastProvider } from "@/components/Toast";
import { UpdateBanner } from "@/components/shell/UpdateBanner";
import { DraftOwner } from "@/components/shell/DraftOwner";
import { AccessAnswerBanner } from "@/components/shell/AccessAnswerBanner";
import { requestAnswer } from "@/lib/access-requests";
import { ACCESS_ANSWER_COOKIE } from "@/lib/i18n/dict";
import { touchPresence } from "@/lib/presence";
import { getDensityCompact, getLang, getMenuCollapsed, getPanelCollapsed, getTheme } from "@/lib/i18n/server";
import { getDb } from "@/db/client";
import { ensureContactColumns } from "@/db/ensure";
import { ensureChannelColumns } from "@/db/ensure-channel";
import { company } from "@/db/schema";
import { brandForCompany, themeCss } from "@/lib/company-brand";
import { myModules, shownModules } from "@/lib/full-access";
import { DemoLabel } from "@/components/shell/DemoLabel";
import { LoginAsBar } from "@/components/shell/LoginAsBar";
import { DemoNotice } from "@/components/shell/DemoNotice";
import { getCurrentMember, sessionUnread } from "@/lib/current-member";
import { getMyPhotoSrc } from "@/lib/member-photo";
import { myUnreadChats } from "@/lib/chat-recipients";
import { noticeRights } from "@/lib/notice-rights";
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
  // app/error.tsx says "try again": nobody is asked for a password because a check could not be read.
  if (!me && sessionUnread()) throw new Error("the session could not be checked just now");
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
  // Online status (lib/presence.ts): any page render counts as being here. Not when a Super
  // Admin is logged in as them: new chats go to people who are online.
  if (!me.loginAs) await touchPresence(me.id);

  // The modules this person opens here: their role, with any Settings → Access ticks (lib/full-access.ts).
  const modules = await myModules();
  // Inbox's badge: unread chats that are mine (lib/chat-recipients.ts).
  const { viewer, approver } = await noticeRights(me, modules);
  const unread = await myUnreadChats(db, viewer, approver);

  // Internal's badge: unread messages in my channels and DMs.
  const internalUnread = await internalUnreadTotal(me.companyId, me.id);

  const live = process.env.WHATSAPP_MODE === "LIVE";
  const staging = getCloudflareContext().env.CONNECT_STAGING === "1";
  // Env only, no hub call: the unread count is fetched by the browser, so a slow
  // or missing hub never holds up a page.
  // The store review account: a demo label, more screens to look at, IT Support as a stand-in (lib/store-review.ts).
  const reviewer = isReviewEmail(me.email);
  const itSupport = itSupportConnected() || reviewer;
  const menu = reviewer ? await shownModules() : modules;

  // The company being worked in decides the logo and colours (lib/company-brand.ts),
  // so switching company in the top bar switches the theme with it.
  const here = await db.query.company.findFirst({ columns: { name: true }, where: eq(company.id, me.companyId) });
  const brand = brandForCompany(here?.name);
  const theme = themeCss(brand.key);

  // A new answer to their access request, flagged at sign-in (login/actions.ts).
  const answer = (await cookies()).has(ACCESS_ANSWER_COOKIE) ? await requestAnswer(db, me.email).catch(() => null) : null;

  // Shell: 64px rail · [module secondary menu] · page column, with the phone
  // tab bar underneath below `md`. Module layouts render their SecondaryMenu
  // as the first child of the row; every page renders its own column
  // (PageChrome), so the two simply sit side by side.
  return (
    <ShellProvider lang={await getLang()} menuCollapsed={await getMenuCollapsed()} panelCollapsed={await getPanelCollapsed()} densityCompact={await getDensityCompact()} theme={await getTheme()} reviewer={reviewer}>
      <DraftOwner who={me.email} />
      <PresencePing />
      <PageTimer />
      <NotifyPoller />
      <CommandPalette />
      {/* AI Connector round 5: ?highlight=<label> outlines that button for a few seconds. */}
      <HighlightFromUrl />
      {/* On :root, so dialogs and menus rendered outside the shell take the colours too. */}
      {theme ? <style>{theme}</style> : null}
      <ToastProvider>
      {reviewer ? <DemoNotice /> : null}
      <div data-shell className="flex h-dvh flex-col overflow-hidden">
        {staging ? (
          <div className="shrink-0 bg-amber-400 px-3 py-0.5 text-center text-xs font-semibold text-amber-950">
            STAGING - test data only, WhatsApp is off
          </div>
        ) : null}
        {answer && answer.status !== "waiting" ? <AccessAnswerBanner status={answer.status} reason={answer.reason} /> : null}
        {reviewer ? <DemoLabel /> : null}
        {me.loginAs ? <LoginAsBar name={me.name} until={me.loginAs.endsAtMs} /> : null}
        {/* In the column, not floating: it stays while it must, so it may cover nothing. */}
        <UpdateBanner />
        <div className="flex min-h-0 flex-1">
          <Sidebar unread={unread} internalUnread={internalUnread} live={live} itSupport={itSupport} logo={brand.key === "houzs" ? null : brand.mark} modules={menu} me={{ name: me.name, photo: await getMyPhotoSrc() }} />
          <div className="flex min-w-0 flex-1">{children}</div>
        </div>
        <MobileTabBar unread={unread} internalUnread={internalUnread} itSupport={itSupport} modules={menu} />
      </div>
      </ToastProvider>
    </ShellProvider>
  );
}
