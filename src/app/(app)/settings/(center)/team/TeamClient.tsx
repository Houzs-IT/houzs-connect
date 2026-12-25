import { DataTable, type DataColumn, type DataRow } from "@/components/DataTable";
import { initials, tint } from "@/lib/format";
import type { Dict } from "@/lib/i18n/dict";
import { fmt } from "@/lib/i18n/dict";
import { restoreAccess, setHouzsLogin, toggleAccess, type Person, type RemovedPerson, type TeamCompany } from "./actions";
import { syncFromErp } from "../sync-actions";
import { OrgEdit } from "./OrgEdit";
import { RemoveAccess } from "./RemoveAccess";
import { SignOutPerson } from "./SignOutPerson";
import { RoleSelect } from "./RoleSelect";
import { TeamPhoto } from "./TeamPhoto";

/** Highest first when sorting by role. */
const ROLE_RANK = ["SUPER_ADMIN", "OWNER", "ADMIN", "MANAGER", "SALES", "AGENT", "DRIVER", "VIEWER"];

// Server-rendered rows. Access ticks are <form action={serverAction}> so they
// post without depending on client hydration; the role pill is a client island,
// and DataTable (client) only orders, searches and filters the rendered rows.
export function TeamClient({
  companies,
  people,
  L,
  roles,
  canSuper,
  canManage,
  requests,
  removed,
  meEmail,
}: {
  companies: TeamCompany[];
  people: Person[];
  /** People taken out of Houzs Connect, to restore. */
  removed: RemovedPerson[];
  meEmail: string;
  L: Dict["set"];
  /** Role code → its name (t.role). */
  roles: Record<string, string>;
  canSuper: boolean;
  /** The viewer may change roles and company access: a Super Admin. */
  canManage: boolean;
  requests: React.ReactNode;
}) {
  // For the department and reporting editor (OrgEdit): names in use, and everyone to report to.
  const departments = [...new Set(people.map((p) => p.department).filter((d): d is string => !!d))].sort();
  const choices = people.map((p) => ({ email: p.email, name: p.name })).sort((a, b) => a.name.localeCompare(b.name));
  const columns: DataColumn[] = [
    { key: "person", label: L.person },
    { key: "role", label: L.role },
    { key: "department", label: L.department },
    { key: "division", label: L.division },
    { key: "reportsTo", label: L.reportsTo },
    ...companies.map((c) => ({ key: `co:${c.id}`, label: c.name, align: "center" as const, className: "max-w-[130px]" })),
    { key: "actions", label: "", sort: false, filter: false, align: "right" as const, className: "w-[150px]" },
  ];
  const rows: DataRow[] = people.map((p) => {
    const c = tint(p.email);
    const access = Object.fromEntries(
      companies.map((co) => {
        const a = p.access[co.id];
        return [`co:${co.id}`, a?.fromErp ? L.accessErp : a ? L.accessYes : L.accessNo];
      })
    );
    const accessRank = Object.fromEntries(
      companies.map((co) => {
        const a = p.access[co.id];
        return [`co:${co.id}`, a?.fromErp ? 0 : a ? 1 : 2];
      })
    );
    return {
      id: p.key,
      search: p.email,
      sort: {
        person: p.name,
        role: ROLE_RANK.indexOf(p.role) === -1 ? 99 : ROLE_RANK.indexOf(p.role),
        department: p.department,
        division: p.division,
        reportsTo: p.reportsTo,
        ...accessRank,
      },
      text: {
        person: p.name,
        role: roles[p.role] ?? p.role,
        department: p.department,
        division: p.division,
        reportsTo: p.reportsTo,
        ...access,
      },
      cells: {
        person: (
          <div className="flex items-center gap-2.5">
            <TeamPhoto email={p.email} name={p.name} photo={p.photo}>
              <span
                className="grid h-8 w-8 shrink-0 place-items-center rounded-full text-[11px] font-bold"
                style={{ background: `color-mix(in srgb, ${c} 14%, white)`, color: c }}
              >
                {initials(p.name)}
              </span>
            </TeamPhoto>
            <span className="min-w-0">
              <span className="block truncate font-semibold text-[var(--color-ink)]">{p.name}</span>
              <span className="block truncate font-code text-[11px] text-[var(--color-faint)]">{p.email}</span>
              {Object.values(p.access).some((a) => a.switchedOff) && (
                <span title={L.switchedOffHint} className="mt-0.5 inline-block rounded-[5px] bg-[var(--color-danger-soft)] px-1.5 text-[10.5px] font-semibold text-[var(--color-danger)]">
                  {L.switchedOff}
                </span>
              )}
            </span>
          </div>
        ),
        role: (
          <span className="flex flex-col items-start gap-0.5">
            <RoleSelect email={p.email} name={p.name} role={p.role} canSuper={canSuper} canManage={canManage} erpRole={p.erpRole} setHere={p.roleSetHere} />
            {p.erpRoleUnknown && <span className="max-w-[180px] whitespace-normal text-[10.5px] leading-snug text-[var(--color-danger)]">{L.erpRoleUnknown}</span>}
          </span>
        ),
        // Houzs ERP people take these from the ERP; anyone else is set here by a Super Admin.
        department: (
          <span className="flex items-center gap-1.5 text-[var(--color-ink)]">
            {p.department ?? "—"}
            {canManage && p.erpRole == null && (
              <OrgEdit
                email={p.email}
                name={p.name}
                department={p.department}
                division={p.division}
                reportsToEmail={p.reportsToEmail}
                departments={departments}
                people={choices}
              />
            )}
          </span>
        ),
        division: <span className="text-[var(--color-ink)]">{p.division ?? "—"}</span>,
        reportsTo: <span className="text-[var(--color-ink)]">{p.reportsTo ?? "—"}</span>,
        ...Object.fromEntries(companies.map((co) => [`co:${co.id}`, accessCell(p, co, L, canManage)])),
        actions:
          p.email.toLowerCase() === meEmail.toLowerCase() || (p.role === "SUPER_ADMIN" && !canSuper) ? null : (
            <span className="inline-flex flex-col items-end gap-0.5">
              {canSuper && <SignOutPerson email={p.email} name={p.name} />}
              <RemoveAccess email={p.email} name={p.name} />
            </span>
          ),
      },
    };
  });

  return (
    <div className="flex flex-col gap-4">
      {requests}

      <form action={syncFromErp} className="flex flex-wrap items-center gap-3 rounded-[12px] border border-[#f0dcb4] bg-[#fdf6ea] px-4 py-3">
        <span className="grid h-8 w-8 place-items-center rounded-full bg-[var(--color-pastel-orange)] text-[14px] font-bold text-[var(--color-pastel-orange-ink)]">⇄</span>
        <span className="min-w-0 flex-1 text-[13px] text-[var(--color-ink)]">{L.syncNote}</span>
        <button
          type="submit"
          className="h-[34px] rounded-[8px] border border-[var(--color-border)] bg-[var(--color-surface)] px-3 text-[13px] font-semibold text-[var(--color-ink)] hover:bg-[var(--color-surface-2)]"
        >
          ↻ {L.syncNow}
        </button>
      </form>

      <DataTable columns={columns} rows={rows} minWidth={960} stateKey="team" searchPlaceholder={L.teamSearch} />

      <p className="text-[12px] leading-relaxed text-[var(--color-faint)]">{L.teamHint}</p>

      {removed.length > 0 && (
        <details className="rounded-[12px] border border-[var(--color-border)] bg-[var(--color-surface)]">
          <summary className="cursor-pointer px-4 py-3 text-[13px] font-semibold text-[var(--color-ink)]">
            {fmt(L.removedTitle, { n: removed.length })}
            <span className="ml-2 font-normal text-[var(--color-faint)]">{L.removedHint}</span>
          </summary>
          <div className="border-t border-[var(--color-border-subtle)]">
            {removed.map((r) => {
              const d = new Date(r.removedAt).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Kuala_Lumpur" }).replace("Sept", "Sep");
              return (
                <div key={r.email} className="flex items-center gap-3 border-b border-[var(--color-border-subtle)] px-4 py-2.5 last:border-b-0">
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[13px] font-semibold text-[var(--color-ink)]">{r.name}</span>
                    <span className="block truncate font-code text-[11px] text-[var(--color-faint)]">{r.address}</span>
                  </span>
                  <span className="hidden text-[12px] text-[var(--color-muted)] sm:block">
                    {r.removedBy ? fmt(L.removedBy, { name: r.removedBy, d }) : fmt(L.removedOn, { d })}
                  </span>
                  {r.canRestore && (
                    <form action={restoreAccess}>
                      <input type="hidden" name="email" value={r.email} />
                      <button
                        type="submit"
                        className="h-[30px] rounded-[8px] border border-[var(--color-border)] px-3 text-[12.5px] font-semibold text-[var(--color-ink)] hover:bg-[var(--color-surface-2)]"
                      >
                        {L.restore}
                      </button>
                    </form>
                  )}
                </div>
              );
            })}
          </div>
        </details>
      )}
    </div>
  );
}

/** One company's access tick: locked when the ERP granted it, a toggle for a Super Admin otherwise. */
function accessCell(p: Person, co: TeamCompany, L: Dict["set"], canManage: boolean) {
  const a = p.access[co.id];
  const on = !!a;
  if (a?.fromErp) {
    return (
      <span className="inline-flex flex-col items-center" title="Granted by the Houzs ERP">
        <span className="grid h-[22px] w-[22px] place-items-center rounded-[6px] border border-[#e8c48e] bg-[#fdf1e0] text-[12px] text-[var(--color-pastel-orange-ink)]">✓</span>
        <span className="mt-0.5 text-[9px] font-semibold tracking-[0.06em] text-[var(--color-pastel-orange-ink)]">{L.erp}</span>
      </span>
    );
  }
  if (!canManage) {
    return (
      <span
        title={a?.loginSystem === "houzs" ? L.houzsLoginOn : undefined}
        aria-label={`${p.name} access to ${co.name}: ${on ? "yes" : "no"}${a?.loginSystem === "houzs" ? `, ${L.houzsLoginOn}` : ""}`}
        className={`inline-grid h-[22px] w-[22px] place-items-center rounded-[6px] border text-[12px] ${
          on ? "border-[var(--color-border-strong)] bg-[var(--color-surface-2)] text-[var(--color-muted)]" : "border-[var(--color-border)] bg-white text-transparent"
        }`}
      >
        ✓
      </span>
    );
  }
  const tick = (
    <form action={toggleAccess} className="inline-flex">
      <input type="hidden" name="email" value={p.email} />
      <input type="hidden" name="name" value={p.name} />
      <input type="hidden" name="role" value={p.role} />
      <input type="hidden" name="companyId" value={co.id} />
      <input type="hidden" name="on" value={on ? "1" : "0"} />
      <button
        type="submit"
        aria-label={`${p.name} access to ${co.name}`}
        className={`grid h-[22px] w-[22px] place-items-center rounded-[6px] border text-[12px] transition-colors ${
          on
            ? "border-[var(--color-accent)] bg-[var(--color-accent)] text-white"
            : "border-[var(--color-border-strong)] bg-white text-transparent hover:border-[var(--color-accent)]"
        }`}
      >
        ✓
      </button>
    </form>
  );
  // A Hookka / Conts row: a Super Admin may let it open with the person's Houzs ERP
  // account (owner decision 2026-12-16). Audited; ends that row's sessions.
  if (!a || co.erp === "houzs") return tick;
  const marked = a.loginSystem === "houzs";
  return (
    <span className="inline-flex flex-col items-center gap-0.5">
      {tick}
      <form action={setHouzsLogin} className="inline-flex">
        <input type="hidden" name="memberId" value={a.memberId} />
        <input type="hidden" name="on" value={marked ? "1" : "0"} />
        <button
          type="submit"
          title={L.houzsLogin}
          aria-label={`${p.name}, ${co.name}: ${L.houzsLogin}`}
          aria-pressed={marked}
          className={`rounded-[5px] border px-1 text-[9px] font-semibold leading-[14px] tracking-[0.04em] ${
            marked
              ? "border-[var(--color-accent)] bg-[var(--color-accent)] text-white"
              : "border-[var(--color-border-strong)] bg-white text-[var(--color-muted)] hover:border-[var(--color-accent)]"
          }`}
        >
          {marked ? L.houzsLoginOn : "Houzs ERP"}
        </button>
      </form>
    </span>
  );
}
