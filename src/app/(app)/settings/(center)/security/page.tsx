import { PageChrome } from "@/components/PageChrome";
import { getCurrentMember } from "@/lib/current-member";
import { fmt } from "@/lib/i18n/dict";
import { getDict } from "@/lib/i18n/server";
import { myErp } from "@/lib/my-erp";
import { logout } from "@/app/login/actions";
import { SetCard, SettingsHead } from "../ui";
import { SignOutAll } from "./SignOutAll";

/** Sign-in is the person's own ERP account; nothing here stores a password. */
export default async function SecurityPage() {
  const t = await getDict();
  const L = t.set;
  const me = await getCurrentMember();
  if (!me) return null;
  const erp = await myErp(me);
  return (
    <PageChrome section="settings" crumbs={[L.security]}>
      <div className="flex max-w-[880px] flex-col gap-4 p-4 md:p-6">
        <SettingsHead title={L.security} sub={L.securitySub} />
        <SetCard icon="⚿" tone="pink" title={L.pwTitle} sub={fmt(L.fromMyErp, { erp: erp.name })}>
          <p className="border-t border-[var(--color-border-subtle)] px-4 py-3.5 text-[13px] leading-relaxed text-[var(--color-muted)]">{fmt(L.pwBody, { erp: erp.name })}</p>
        </SetCard>
        <SetCard
          icon="◉"
          tone="blue"
          title={L.sessionTitle}
          sub={L.sessionBody}
          right={
            <form action={logout}>
              <button className="h-[34px] rounded-[8px] bg-[var(--color-danger-soft)] px-3.5 text-[13px] font-semibold text-[var(--color-danger)]">
                {L.signOut}
              </button>
            </form>
          }
        />
        {/* Logged in as somebody else (lib/login-as.ts): only they sign their own devices out here. */}
        {me.loginAs ? null : <SetCard icon="⚿" tone="orange" title={L.signOutAll} sub={L.signOutAllSelfSub} right={<SignOutAll />} />}
      </div>
    </PageChrome>
  );
}
