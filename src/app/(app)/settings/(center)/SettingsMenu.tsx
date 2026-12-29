import { count, eq } from "drizzle-orm";
import { isReviewEmail, reviewOnly } from "@/lib/store-review";
import { channelCount, companyCount } from "@/lib/settings-counts";
import { getDb } from "@/db/client";
import { autoAssign, autoReply, company, contactField, department, member, quickReply, tag } from "@/db/schema";
import { SecondaryMenu } from "@/components/shell/SecondaryMenu";
import { getCurrentMember } from "@/lib/current-member";
import { shownModules } from "@/lib/full-access";
import { can, isAdminRole } from "@/lib/permissions";
import { fmt } from "@/lib/i18n/dict";
import { getDict } from "@/lib/i18n/server";
import { myErp } from "@/lib/my-erp";
import { PRIVACY_URL } from "@/lib/privacy-url";
import { tagCompanyId } from "@/lib/tag-scope";

/** Settings in three groups, each item with its icon and a one-line summary. */
export async function SettingsMenu({ phoneList = false }: { phoneList?: boolean }) {
  const t = await getDict();
  const L = t.set;
  const me = await getCurrentMember();
  if (!me) return null;
  const companySettings = (await shownModules()).includes("settings");
  // Roles, Team and Access are for owners, admins and Super Admins (lib/full-access.ts requireAdmin).
  const admin = isAdminRole(me.role) || isReviewEmail(me.email);
  const approver = isReviewEmail(me.email) || (await can(me, "approveDept")) || (await can(me, "approveFinal"));
  const db = getDb();
  const erp = await myErp(me);
  const n = (q: Promise<{ n: number }[]>) => q.then((r) => r[0]?.n ?? 0).catch(() => "?" as const); // not read: never shown as 0
  const [co, people, companies, depts, ar, aa, qr, tags, fields, numbers] = await Promise.all([
    db.query.company.findFirst({ columns: { name: true }, where: eq(company.id, me.companyId) }),
    n(db.select({ n: count() }).from(member).where(eq(member.companyId, me.companyId))),
    n(companyCount(db, reviewOnly(me))),
    n(db.select({ n: count() }).from(department).where(eq(department.companyId, me.companyId))),
    db.query.autoReply.findFirst({ columns: { welcomeEnabled: true }, where: eq(autoReply.companyId, me.companyId) }).catch(() => null),
    db.query.autoAssign.findFirst({ columns: { enabled: true }, where: eq(autoAssign.companyId, me.companyId) }).catch(() => null),
    n(db.select({ n: count() }).from(quickReply).where(eq(quickReply.companyId, me.companyId))),
    n(tagCompanyId(db, me.companyId).then((tagCo) => db.select({ n: count() }).from(tag).where(eq(tag.companyId, tagCo)))),
    n(db.select({ n: count() }).from(contactField).where(eq(contactField.companyId, me.companyId))),
    // The Channels page lists every number on the WhatsApp account, whichever
    // company it is assigned to, so the count does too.
    n(channelCount(db, reviewOnly(me))),
  ]);

  return (
    <SecondaryMenu
      phoneList={phoneList}
      wide
      title={t.nav.settings}
      groups={[
        {
          title: L.personal,
          items: [
            { href: "/settings/profile", label: L.profile, sub: me.name, icon: "☺", tone: "blue" },
            { href: "/settings/security", label: L.security, sub: fmt(L.fromMyErp, { erp: erp.name }), icon: "⚿", tone: "pink" },
            { href: "/settings/notifications", label: L.notifications, sub: L.nBrowser, icon: "♪", tone: "orange" },
            // AI Connector (lib/mcp): everyone's own status; the admin's approvals and log.
            { href: "/settings/ai-connector", label: "AI Connector", sub: "Claude · ChatGPT", icon: "✦", tone: "purple" },
            ...(approver ? [{ href: "/settings/requests", label: L.reqPage, sub: L.reqPageSub, icon: "+", tone: "orange" }] : []),
            { href: PRIVACY_URL, label: t.login.privacy, sub: L.privacySub, icon: "§", tone: "cyan" },
          ],
        },
        // Without the company's settings (Settings → Access), only their own.
        ...(companySettings
          ? [
            {
              title: L.business,
              items: [
                { href: "/settings", label: L.general, sub: co?.name ?? "", icon: "▤", tone: "blue", exact: true },
                ...(admin
                  ? [
                      { href: "/settings/roles", label: L.roles, sub: fmt(L.nRoles, { n: 7 }), icon: "⛨", tone: "purple" },
                      { href: "/settings/team", label: L.team, sub: fmt(L.nPeople, { p: people, c: companies }), icon: "⊖", tone: "purple" },
                      { href: "/settings/access", label: L.access, sub: L.accessMenuSub, icon: "⚿", tone: "green" },
                      { href: "/settings/reports", label: t.safety.pageTitle, icon: "⚑", tone: "pink" },
                    ]
                  : []),
                { href: "/settings/departments", label: L.departments, sub: fmt(L.nDepts, { n: depts }), icon: "▤", tone: "cyan" },
                { href: "/settings/auto-replies", label: L.autoReplies, sub: ar === null ? "?" : ar?.welcomeEnabled ? L.welcomeOn : L.welcomeOff, icon: "↺", tone: "cyan" },
                { href: "/settings/auto-assign", label: L.autoAssign, sub: aa === null ? "?" : aa?.enabled ? L.autoAssignOn : L.autoAssignOff, icon: "⇥", tone: "cyan" },
                { href: "/settings/library", label: L.library, sub: `${qr} · ${tags} · ${fields}`, icon: "#", tone: "orange" },
                { href: "/settings/developers", label: L.developers, sub: "API", icon: "‹›", tone: "blue" },
              ],
            },
            {
              title: t.nav.templates,
              items: [
                { href: "/settings/templates", label: t.tf.templates, icon: "▤", tone: "purple" },
                { href: "/settings/forms", label: t.tf.forms, icon: "❏", tone: "cyan" },
              ],
            },
            {
              title: L.more,
              items: [
                { href: "/settings/numbers", label: L.channels, sub: numbers === 1 ? L.nNumber1 : fmt(L.nNumbers, { n: numbers }), icon: "☏", tone: "green" },
                { href: "/settings/billing", label: L.billing, sub: L.spend, icon: "RM", tone: "green" },
                { href: "/settings/files", label: L.files, sub: `${L.fPhotos} · ${L.fDocs}`, icon: "▣", tone: "orange" },
                { href: "/settings/integrations", label: L.integrations, sub: "ERP · WhatsApp", icon: "⇄", tone: "pink" },
              ],
            },
            ]
          : []),
      ]}
      footer={
        <div className="leading-tight">
          <div className="text-[11px] text-[var(--color-faint)]">{L.settingsFor}</div>
          <div className="truncate text-[12.5px] font-semibold text-[var(--color-ink)]">{co?.name ?? ""}</div>
        </div>
      }
    />
  );
}
