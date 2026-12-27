"use client";

import Link from "next/link";
import { useEffect, useState, useSyncExternalStore } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import { IconPanelClose } from "../icons";
import { TOUCH_TABLET, useShell } from "./ShellProvider";

export type MenuItem = {
  /** A path, or a `?query` that filters the current page in place
   *  (`"?"` = no filter). */
  href: string;
  label: string;
  count?: number | string;
  /** Colour dot before the label (status, tag, source). */
  dot?: string;
  /** Extra prefixes that should also light this item. */
  match?: string[];
  /** Light only on an exact path match (e.g. `/settings` vs `/settings/team`). */
  exact?: boolean;
  /** Settings-style item: a glyph in a pastel tile, and a second line. */
  icon?: string;
  tone?: string;
  sub?: string;
};

/** A collapsible sub-group inside a group (e.g. the Service inbox's tags by prefix). */
export type MenuFolder = { key: string; title: string; items: MenuItem[] };

export type MenuGroup = {
  title?: string;
  items: MenuItem[];
  /** Collapsible sub-groups shown after `items`. Open/closed is remembered per
   *  browser under `folderStore`; closed unless one of its items is the active filter. */
  folders?: MenuFolder[];
  folderStore?: string;
  /** A small control beside the heading (e.g. Contacts' "Manage" for tags). */
  action?: React.ReactNode;
};

function MenuLink({ item, path, search }: { item: MenuItem; path: string; search: string }) {
  const on = hrefActive(item, path, search);
  return (
    <Link
      href={item.href.startsWith("?") ? path + (item.href === "?" ? "" : item.href) : item.href}
      aria-current={on ? "page" : undefined}
      // Another site opens outside: a new tab, or the phone's browser from the installed app.
      {...(item.href.startsWith("https://") ? { target: "_blank", rel: "noopener noreferrer" } : {})}
      className={`flex items-center gap-2 rounded-[6px] px-2 ${item.sub ? "gap-2.5 rounded-[8px] py-2" : "py-1.5"} text-[12.5px] transition-colors ${
        on
          ? "bg-[var(--color-accent-soft)] font-semibold text-[var(--color-accent-ink)]"
          : "font-medium text-[var(--color-ink)] hover:bg-[var(--color-surface-dim)]"
      }`}
    >
      {item.dot && <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: item.dot }} />}
      {item.icon && (
        <span
          className="grid h-7 w-7 shrink-0 place-items-center rounded-full text-[11px] font-bold"
          style={{
            background: `var(--color-pastel-${item.tone ?? "blue"})`,
            color: `var(--color-pastel-${item.tone ?? "blue"}-ink)`,
          }}
        >
          {item.icon}
        </span>
      )}
      {item.sub ? (
        <span className="min-w-0 flex-1 leading-tight">
          <span className="block truncate text-[13px]">{item.label}</span>
          <span className="block truncate text-[11px] font-normal text-[var(--color-faint)]">{item.sub}</span>
        </span>
      ) : (
        <span className="min-w-0 flex-1 truncate" title={item.label}>{item.label}</span>
      )}
      {item.count != null && <span className="text-[11px] tabular-nums text-[var(--color-faint)]">{item.count}</span>}
    </Link>
  );
}

const FOLDER_EVENT = "connect-folders";
const subscribeFolders = (cb: () => void) => {
  window.addEventListener(FOLDER_EVENT, cb);
  window.addEventListener("storage", cb);
  return () => {
    window.removeEventListener(FOLDER_EVENT, cb);
    window.removeEventListener("storage", cb);
  };
};

function Folders({ folders, store, path, search }: { folders: MenuFolder[]; store: string; path: string; search: string }) {
  // Personal preference only, per browser. The server render (and the first
  // client render) has nothing saved: every folder closed except the one
  // holding the active filter.
  const raw = useSyncExternalStore(
    subscribeFolders,
    () => {
      try {
        return localStorage.getItem(store) ?? "";
      } catch {
        return "";
      }
    },
    () => ""
  );
  const saved: Record<string, boolean> = (() => {
    try {
      return raw ? (JSON.parse(raw) as Record<string, boolean>) : {};
    } catch {
      return {};
    }
  })();
  // The folder holding the chosen tag is shown, until the person closes it
  // while that tag is still chosen.
  const [dismissed, setDismissed] = useState("");
  const activeKey = folders.find((f) => f.items.some((i) => hrefActive(i, path, search)))?.key;
  const toggle = (key: string, open: boolean) => {
    if (open && key === activeKey) setDismissed(`${key}|${search}`);
    const next = { ...saved, [key]: !open };
    try {
      localStorage.setItem(store, JSON.stringify(next));
      window.dispatchEvent(new Event(FOLDER_EVENT));
    } catch {
      /* private mode: the choice just is not remembered */
    }
  };
  return (
    <>
      {folders.map((f) => {
        const open = saved[f.key] === true || (f.key === activeKey && dismissed !== `${f.key}|${search}`);
        return (
          <div key={f.key} className="flex flex-col gap-px">
            <button
              type="button"
              onClick={() => toggle(f.key, open)}
              aria-expanded={open}
              className="flex items-center gap-1.5 rounded-[6px] px-2 py-1.5 text-left text-[12px] font-semibold text-[var(--color-muted)] transition-colors hover:bg-[var(--color-surface-dim)]"
            >
              <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden className={`shrink-0 transition-transform ${open ? "rotate-90" : ""}`}>
                <path d="M3 1.5 7 5 3 8.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
              <span className="min-w-0 flex-1 truncate">{f.title}</span>
              <span className="text-[11px] font-normal tabular-nums text-[var(--color-faint)]">{f.items.length}</span>
            </button>
            {open && (
              <div className="flex flex-col gap-px pl-3">
                {f.items.map((item) => (
                  <MenuLink key={item.href} item={item} path={path} search={search} />
                ))}
              </div>
            )}
          </div>
        );
      })}
    </>
  );
}

function hrefActive(item: MenuItem, path: string, search: string) {
  if (item.href.startsWith("?")) return search === item.href.slice(1);
  const [p, q] = item.href.split("?");
  if (q) return path === p && search === q; // a filter link: path AND query
  if (item.exact) return path === p;
  return [p, ...(item.match ?? [])].some(
    (m) => path === m || path.startsWith(m + "/")
  );
}

/**
 * The 208px module menu between the rail and the page (desktop only).
 * Each module's layout fills it with its own sub-pages or filters. Collapsing
 * it is remembered per browser; while collapsed, the Topbar shows the
 * "show menu" button — found through the `data-secondary-menu` marker below,
 * so pages without a menu never show a dead button.
 */
export function SecondaryMenu({
  title,
  groups,
  footer,
  wide = false,
  phoneList = false,
}: {
  title: string;
  groups: MenuGroup[];
  footer?: React.ReactNode;
  /** 232px instead of 208px — for menus whose items carry a second line. */
  wide?: boolean;
  /** Phones only, full width, in the page itself: the list of this module's pages. */
  phoneList?: boolean;
}) {
  const { t, menuCollapsed, setMenuCollapsed, menuOver, setMenuOver } = useShell();
  const path = usePathname();
  const search = useSearchParams().toString();
  // On a touch tablet the 208px menu is put away and opened over the page. The
  // wide (Settings) menu is that module's navigation and stays where it is.
  const overlay = !wide && !phoneList;
  // Choosing an entry or leaving the module puts it away again.
  useEffect(() => () => setMenuOver(false), [path, search, setMenuOver]);

  const lists = groups.map((g, gi) => (
    <div key={g.title ?? gi} className="flex flex-col gap-px">
      {(g.title || g.action) && (
        <div className="flex items-center justify-between gap-2 px-2 pb-1 text-[10px] font-semibold uppercase tracking-[0.16em] text-[var(--color-faint)]">
          <span>{g.title}</span>
          {g.action}
        </div>
      )}
      {g.items.map((item) => (
        <MenuLink key={item.href} item={item} path={path} search={search} />
      ))}
      {g.folders && g.folderStore && <Folders folders={g.folders} store={g.folderStore} path={path} search={search} />}
    </div>
  ));

  if (phoneList) {
    return (
      <nav aria-label={title} className="flex flex-col gap-4 px-2 py-3 md:hidden">
        {lists}
      </nav>
    );
  }

  const kind = overlay ? "overlay" : "";
  if (menuCollapsed && !(overlay && menuOver)) return <span data-secondary-menu={kind} hidden />;

  const touch = !overlay
    ? ""
    : menuOver
      ? "touch-tablet:fixed touch-tablet:inset-y-0 touch-tablet:left-16 touch-tablet:z-40 touch-tablet:flex touch-tablet:shadow-[var(--shadow-popover)]"
      : "touch-tablet:hidden";
  return (
    <>
    {overlay && menuOver && (
      <div className="fixed inset-y-0 left-16 right-0 z-[39] hidden bg-[rgba(11,16,32,0.3)] touch-tablet:block" onClick={() => setMenuOver(false)} />
    )}
    <div
      data-secondary-menu={kind}
      className={`hidden ${wide ? "w-[232px]" : "w-[208px]"} shrink-0 flex-col border-r border-[var(--color-border)] bg-[var(--color-surface-2)] ${menuCollapsed ? "" : "md:flex"} ${touch}`}
    >
      <div className="flex h-14 shrink-0 items-center justify-between border-b border-[var(--color-border)] pl-4 pr-3">
        <div className="truncate text-[15px] font-semibold tracking-[-0.01em] text-[var(--color-ink)]">
          {title}
        </div>
        <button
          type="button"
          onClick={() => (overlay && window.matchMedia(TOUCH_TABLET).matches ? setMenuOver(false) : setMenuCollapsed(true))}
          title={t.shell.collapse}
          aria-label={t.shell.collapse}
          className="grid h-7 w-7 place-items-center rounded-[6px] touch-tablet:h-11 touch-tablet:w-11 text-[var(--color-faint)] transition-colors hover:bg-[var(--color-surface-dim)] hover:text-[var(--color-ink)]"
        >
          <IconPanelClose width={16} height={16} />
        </button>
      </div>

      <nav className="scroll-thin flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-2 py-3">
        {lists}
      </nav>

      {footer && (
        <div className="border-t border-[var(--color-border)] px-4 py-3">{footer}</div>
      )}
    </div>
    </>
  );
}

/** Same footprint as SecondaryMenu while its data loads, so nothing shifts. */
export function SecondaryMenuSkeleton({ title }: { title: string }) {
  const { menuCollapsed } = useShell();
  if (menuCollapsed) return <span data-secondary-menu hidden />;
  return (
    <div
      data-secondary-menu
      className="hidden w-[208px] shrink-0 flex-col border-r border-[var(--color-border)] bg-[var(--color-surface-2)] md:flex touch-tablet:hidden"
    >
      <div className="flex h-14 shrink-0 items-center border-b border-[var(--color-border)] pl-4 text-[15px] font-semibold tracking-[-0.01em] text-[var(--color-ink)]">
        {title}
      </div>
      <div className="skeleton-stagger flex flex-col gap-2 px-4 py-4">
        {Array.from({ length: 7 }, (_, i) => (
          <div key={i} className="skeleton h-[14px] w-3/4" style={{ "--i": i } as React.CSSProperties} />
        ))}
      </div>
    </div>
  );
}
