import Link from "next/link";

/**
 * A page that does not exist, or that this account cannot open. Both languages:
 * it is also shown to a person the app does not know yet.
 */
export default function NotFound() {
  return (
    <main className="grid min-h-dvh place-items-center bg-[var(--color-canvas)] p-4">
      <div data-testid="page-not-found" className="w-full max-w-[420px] rounded-[12px] border border-[var(--color-border)] bg-[var(--color-surface)] p-5">
        <h1 className="text-[16px] font-semibold text-[var(--color-ink)]">This page is not available · 这个页面打不开</h1>
        <p className="mt-1.5 text-[13px] text-[var(--color-muted)]">It may have been removed, or your account cannot open it. Ask your manager for access.</p>
        <p lang="zh" className="mt-3 text-[13px] text-[var(--color-muted)]">这个页面可能已删除，或您的账号不能打开。请向主管申请权限。</p>
        <Link href="/inbox" className="mt-4 grid h-10 w-full place-items-center rounded-[8px] bg-[var(--color-accent)] text-[13px] font-semibold text-white">
          Back to Service inbox · 回到收件箱
        </Link>
      </div>
    </main>
  );
}
