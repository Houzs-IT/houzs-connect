"use client";

import { IconTile } from "@/components/LaunchSheet";
import type { Dict } from "@/lib/i18n/dict";

export type ResetLink = { name: string; href: string };

/** Connect stores no password: this sends people to their ERP's own reset page. */
export function ForgotPassword({ L, resetLinks, onBack }: { L: Dict["login"]; resetLinks: ResetLink[]; onBack: () => void }) {
  return (
    <div className="mt-5 flex flex-col">
      <IconTile icon="user" />
      <h2 className="text-[22px] font-bold leading-tight text-[var(--color-ink)]">{L.forgot}</h2>
      <p className="mt-2 text-[14px] leading-normal text-[var(--color-muted)]">{L.forgotBody}</p>
      <ul className="mt-4 flex flex-col gap-2">
        {resetLinks.map((r) => (
          <li key={r.name}>
            <a
              href={r.href}
              target="_blank"
              rel="noreferrer"
              className="flex min-h-[52px] items-center justify-between gap-3 rounded-[16px] border border-[var(--color-border-strong)] bg-white px-4 text-[15px] font-semibold text-[var(--color-accent)] hover:bg-[var(--color-surface-2)]"
            >
              {r.name}
              <span aria-hidden>→</span>
            </a>
          </li>
        ))}
      </ul>
      <p className="mt-3 text-[13px] leading-normal text-[var(--color-muted)]">{L.forgotAsk}</p>
      <button type="button" onClick={onBack} className="mt-5 min-h-[52px] w-full rounded-[16px] bg-[var(--color-accent)] text-[16px] font-semibold text-white shadow-[var(--shadow-primary)] hover:bg-[var(--color-accent-hi)]">
        {L.gotIt}
      </button>
    </div>
  );
}
