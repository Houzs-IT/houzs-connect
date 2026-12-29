"use client";

import Link from "next/link";
import { ReadFailed } from "@/components/ReadFailed";
import { useEffect, useMemo, useRef, useState, type ComponentType, type SVGProps } from "react";
import { recentNotices } from "@/app/notify-actions";
import { listTime } from "@/lib/format";
import { fmt } from "@/lib/i18n/dict";
import { FIRST_ROWS, firstRows, groupNotices, waited, type NoticeRow, type RowKind } from "@/lib/notice-groups";
import type { Notice } from "@/lib/notifications";
import { IconAlert, IconAutomation, IconBell, IconBolt, IconClock, IconContacts, IconFlag, IconInbox, IconInternal, IconLogs } from "../icons";
import { useShell } from "./ShellProvider";

const SEEN_KEY = "hc.notices.seen";

function readSeen(): string {
  try {
    return localStorage.getItem(SEEN_KEY) ?? "";
  } catch {
    return "";
  }
}

const RED = { tone: "bg-[var(--color-danger-soft)] text-[var(--color-danger)]", label: "text-[var(--color-danger)]" };
const AMBER = { tone: "bg-[var(--color-warning-soft)] text-[var(--color-warning)]", label: "text-[var(--color-warning)]" };
const PETROL = { tone: "bg-[var(--color-accent-soft)] text-[var(--color-accent)]", label: "text-[var(--color-accent)]" };
const PURPLE = { tone: "bg-[var(--color-pastel-purple)] text-[var(--color-pastel-purple-ink)]", label: "text-[var(--color-pastel-purple-ink)]" };
const LOOK: Record<RowKind, { tone: string; label: string; Icon: ComponentType<SVGProps<SVGSVGElement>> }> = {
  wait: { ...RED, Icon: IconClock },
  failed: { ...RED, Icon: IconAlert },
  // A flow's step failed: the customer's answer may not have been saved in the ERP.
  sync: { ...RED, Icon: IconAutomation },
  alert: { ...RED, Icon: IconBolt },
  reminder: { ...AMBER, Icon: IconFlag },
  request: { ...AMBER, Icon: IconContacts },
  report: { ...RED, Icon: IconFlag },
  customer: { ...PETROL, Icon: IconInbox },
  brief: { ...PETROL, Icon: IconLogs },
  colleague: { ...PURPLE, Icon: IconInternal },
};

function Row({ r, now, onOpen }: { r: NoticeRow; now: number; onOpen: () => void }) {
  const { t } = useShell();
  const { tone, label, Icon } = LOOK[r.kind];
  const w = r.since ? waited(r.since, now) : null;
  return (
    <Link
      href={r.href}
      role="menuitem"
      onClick={onOpen}
      className="flex min-h-[58px] items-center gap-3 border-b border-[var(--color-border-subtle)] px-3.5 py-2 hover:bg-[var(--color-surface-2)]"
    >
      <span className={`grid h-8 w-8 shrink-0 place-items-center rounded-full ${tone}`}>
        <Icon width={16} height={16} aria-hidden />
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-baseline justify-between gap-3">
          <span className="truncate text-[13px] font-semibold text-[var(--color-ink)]">{r.name}</span>
          <span className={`shrink-0 text-[11.5px] tabular-nums ${w ? "font-semibold text-[var(--color-danger)]" : "text-[var(--color-faint)]"}`}>
            {w ? fmt(t.shell.nWaited[w.unit], { n: w.n, m: w.m }) : listTime(r.at)}
          </span>
        </span>
        <span className="mt-0.5 block truncate text-[12px] text-[var(--color-muted)]">
          <span className={`font-medium ${label}`}>{t.shell.nLabels[r.kind]}</span>
          {r.text && ` · ${r.text}`}
        </span>
      </span>
    </Link>
  );
}

/** One group: 6 rows, then "Show all". Closed again each time the bell is opened. */
function Group({ title, count, rows, empty, now, onOpen }: { title: string; count?: string; rows: NoticeRow[]; empty: React.ReactNode; now: number; onOpen: () => void }) {
  const { t } = useShell();
  const [all, setAll] = useState(false);
  return (
    <div role="group" aria-label={title}>
      <div className="sticky top-0 z-10 flex items-center gap-2 border-b border-[var(--color-border-subtle)] bg-[var(--color-surface-2)] px-3.5 py-2 text-[12px] font-semibold text-[var(--color-ink)]">
        {title}
        {count && <span className="rounded-full bg-[var(--color-danger)] px-1.5 text-[11px] leading-[18px] text-white">{count}</span>}
      </div>
      {rows.length === 0 && <div className="border-b border-[var(--color-border-subtle)] px-3.5 py-5 text-center text-[12.5px] text-[var(--color-muted)]">{empty}</div>}
      {(all ? rows : firstRows(rows)).map((r) => (
        <Row key={r.key} r={r} now={now} onOpen={onOpen} />
      ))}
      {rows.length > FIRST_ROWS && (
        <button
          type="button"
          role="menuitem"
          aria-expanded={all}
          onClick={() => setAll((v) => !v)}
          className="block min-h-[44px] w-full border-b border-[var(--color-border-subtle)] px-3.5 text-center text-[12.5px] font-semibold text-[var(--color-accent)] hover:bg-[var(--color-surface-2)]"
        >
          {all ? t.shell.nShowLess : fmt(t.shell.nShowAll, { n: rows.length })}
        </button>
      )}
    </div>
  );
}

/**
 * Top-bar bell in two groups (lib/notice-groups.ts). The number is what is still
 * to do and stays until it is dealt with. With nothing to do, a red dot means an
 * update arrived since the list was last opened in this browser.
 */
export function NotifyBell() {
  const { t } = useShell();
  const [open, setOpen] = useState(false);
  const [failed, setFailed] = useState(false);
  const [items, setItems] = useState<Notice[] | null>(null);
  const [seen, setSeen] = useState("");
  // When the list was read: what "41 min" counts to.
  const [now, setNow] = useState(0);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let alive = true;
    let last = 0;
    const load = async () => {
      // A tab nobody is looking at does not ask; it catches up when shown.
      if (document.visibilityState === "hidden") return;
      last = Date.now();
      const got = await recentNotices().catch(() => null);
      if (!alive) return;
      setFailed(!got || got.unread);
      const list = got?.items;
      if (!list || (got.unread && !list.length)) return; // keep what was there: a failed read is not an empty day
      setItems(list);
      setNow(Date.now());
      setSeen(readSeen());
    };
    void load();
    const timer = setInterval(() => void load(), 60_000);
    const onShow = () => {
      if (Date.now() - last >= 60_000) void load();
    };
    document.addEventListener("visibilitychange", onShow);
    return () => {
      document.removeEventListener("visibilitychange", onShow);
      alive = false;
      clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const { todo, updates } = useMemo(() => groupNotices(items ?? []), [items]);
  const count = todo.length > 99 ? "99+" : String(todo.length);
  const unseen = updates.length > 0 && updates[0].at > seen;

  const toggle = () => {
    setOpen((v) => !v);
    if (updates[0]) {
      try {
        localStorage.setItem(SEEN_KEY, updates[0].at);
      } catch {}
      setSeen(updates[0].at);
    }
  };
  const close = () => setOpen(false);

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        aria-label={todo.length ? fmt(t.shell.nBellToDo, { n: count }) : t.shell.notifications}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={toggle}
        className="relative grid h-[34px] w-[34px] place-items-center rounded-[8px] border border-[var(--color-border)] bg-[var(--color-surface)] text-[var(--color-muted)] transition-colors hover:text-[var(--color-ink)]"
      >
        <IconBell width={16} height={16} />
        {todo.length > 0 ? (
          <span className="absolute -right-1.5 -top-1.5 grid h-[18px] min-w-[18px] place-items-center rounded-full bg-[var(--color-danger)] px-1 text-[11px] font-semibold tabular-nums text-white ring-2 ring-[var(--color-surface)]">
            {count}
          </span>
        ) : (
          unseen && <span className="absolute right-[6px] top-[5px] h-[7px] w-[7px] rounded-full bg-[var(--color-danger)] ring-2 ring-[var(--color-surface)]" />
        )}
      </button>

      {open && (
        <div
          role="menu"
          className="absolute right-0 z-40 mt-1 w-[360px] max-md:-right-[46px] max-md:w-[calc(100vw-24px)] max-md:max-w-[420px] overflow-hidden rounded-[12px] border border-[var(--color-border)] bg-[var(--color-surface)] shadow-[var(--shadow-popover)]"
        >
          <div className="max-h-[min(620px,calc(100dvh-150px))] overflow-y-auto">
            {failed && !!items?.length && <ReadFailed text={t.set.notRead} />}
            {!items ? (
              <div className="px-3.5 py-6 text-center text-[12.5px] text-[var(--color-faint)]">{failed ? t.set.notRead : t.shell.nLoading}</div>
            ) : (
              <>
                <Group
                  title={t.shell.nToDo}
                  count={todo.length ? count : undefined}
                  rows={todo}
                  now={now}
                  onOpen={close}
                  // Part of it could not be read: never say all is done.
                  empty={
                    failed ? (
                      t.set.notRead
                    ) : (
                      <>
                        <b className="block text-[13px] text-[var(--color-ink)]">{t.shell.nAllDone}</b>
                        {t.shell.nAllDoneSub}
                      </>
                    )
                  }
                />
                <Group title={t.shell.nUpdates} rows={updates} now={now} onOpen={close} empty={failed ? t.set.notRead : t.shell.noNotices} />
              </>
            )}
          </div>
          <Link
            href="/settings/notifications"
            onClick={close}
            className="-mt-px block border-t border-[var(--color-border-subtle)] bg-[var(--color-surface-2)] px-3.5 py-2.5 text-[12px] font-semibold text-[var(--color-accent)] hover:underline"
          >
            {t.shell.notifySettings}
          </Link>
        </div>
      )}
    </div>
  );
}
