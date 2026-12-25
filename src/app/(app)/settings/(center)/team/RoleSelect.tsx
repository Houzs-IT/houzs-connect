"use client";

import { useShell } from "@/components/shell/ShellProvider";
import { SearchableSelect } from "@/components/SearchableSelect";
import { fmt } from "@/lib/i18n/dict";
import { SaidForm } from "@/components/SaidForm";
import { setRoleForm } from "./actions";

export const ROLE_OPTIONS = ["ADMIN", "MANAGER", "AGENT", "SALES", "VIEWER", "DRIVER"] as const;

const PILL: Record<string, string> = {
  SUPER_ADMIN: "bg-[#0b1020] text-[#d8a85a]",
  OWNER: "bg-[#0b1020] text-[#d8a85a]",
  ADMIN: "bg-[var(--color-pastel-purple)] text-[var(--color-pastel-purple-ink)]",
  MANAGER: "bg-[var(--color-pastel-blue)] text-[var(--color-pastel-blue-ink)]",
  AGENT: "bg-[var(--color-pastel-green)] text-[var(--color-pastel-green-ink)]",
  SALES: "bg-[var(--color-pastel-orange)] text-[var(--color-pastel-orange-ink)]",
  VIEWER: "bg-[var(--color-surface-2)] text-[var(--color-muted)]",
  DRIVER: "bg-[var(--color-pastel-cyan)] text-[var(--color-pastel-cyan-ink)]",
};

/**
 * The role as a coloured pill. For a Super Admin it is a list: choosing another
 * one saves straight away and holds through ERP syncs and sign-ins, and a role
 * set here can go back to the ERP's ("Use ERP role"). Anyone else reads it.
 */
export function RoleSelect({
  email,
  name,
  role,
  canManage,
  erpRole = null,
  setHere = false,
}: {
  email: string;
  name: string;
  role: string;
  /** The viewer may change roles: a Super Admin. */
  canManage: boolean;
  /** The role the ERP maps this person to, when they are in the ERP. */
  erpRole?: string | null;
  /** The current role was picked here rather than taken from the ERP. */
  setHere?: boolean;
}) {
  const { t } = useShell();
  const L = t.set;
  const shape = `rounded-full px-3 text-[11px] font-semibold uppercase tracking-[0.04em] ${PILL[role] ?? PILL.VIEWER}`;
  const erpSays = setHere && erpRole && erpRole !== role && (
    <span className="pl-3 text-[10px] text-[var(--color-faint)]">{fmt(L.roleErpWas, { r: t.role[erpRole] ?? erpRole })}</span>
  );
  if (!canManage) {
    return (
      <span className="flex flex-col items-start gap-0.5">
        <span className={`flex h-[28px] items-center ${shape}`}>{t.role[role] ?? role.replace("_", " ")}</span>
        {erpSays}
      </span>
    );
  }
  return (
    <SaidForm action={setRoleForm} className="flex flex-col items-start gap-0.5">
      <input type="hidden" name="email" value={email} />
      <input type="hidden" name="was" value={role} />
      {/* Keyed by the saved role: after the form action React resets the form, which
          put the select back on the role it first rendered with until a reload. */}
      <SearchableSelect
        key={role}
        name="role"
        defaultValue={role}
        submitOnChange
        aria-label={`${L.role}: ${name}`}
        className={`h-[28px] w-[128px] cursor-pointer appearance-none border-0 bg-[length:10px] bg-[right_10px_center] bg-no-repeat outline-none focus:shadow-[0_0_0_3px_var(--color-accent-ring)] ${shape}`}
        options={[
          { value: "SUPER_ADMIN", label: t.role.SUPER_ADMIN ?? "SUPER ADMIN" },
          ...(role === "OWNER" ? [{ value: "OWNER", label: t.role.OWNER ?? "OWNER" }] : []),
          ...ROLE_OPTIONS.map((r) => ({ value: r, label: t.role[r] ?? r })),
          ...(setHere && erpRole ? [{ value: "ERP", label: fmt(L.useErpRole, { r: t.role[erpRole] ?? erpRole }) }] : []),
        ]}
      />
      {erpSays}
    </SaidForm>
  );
}
