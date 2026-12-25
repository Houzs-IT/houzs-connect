"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useShell } from "./ShellProvider";

/** Phones have no menu beside a settings page: this leads back to the list of them. */
export function SettingsBack() {
  const { t } = useShell();
  if (usePathname() === "/settings") return null;
  return (
    <Link href="/settings" className="flex h-11 items-center gap-1.5 px-4 text-[13px] font-semibold text-[var(--color-accent)] md:hidden">
      ‹ {t.nav.settings}
    </Link>
  );
}
