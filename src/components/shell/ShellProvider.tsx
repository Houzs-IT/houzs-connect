"use client";

import { createContext, useCallback, useContext, useEffect, useState } from "react";
import { DENSITY_COOKIE, DICTS, MENU_COOKIE, PANEL_COOKIE, THEME_COOKIE, type Dict, type Lang, type Theme } from "@/lib/i18n/dict";

type Shell = {
  lang: Lang;
  t: Dict;
  menuCollapsed: boolean;
  setMenuCollapsed: (v: boolean) => void;
  /** Touch tablets only: the module menu is open over the page. Not remembered. */
  menuOver: boolean;
  setMenuOver: (v: boolean) => void;
  /** The customer panel beside a conversation is put away. */
  panelCollapsed: boolean;
  setPanelCollapsed: (v: boolean) => void;
  /** The inbox conversation rows are in the dense layout. */
  compact: boolean;
  setCompact: (v: boolean) => void;
  /** Light / dark theme. */
  theme: Theme;
  setTheme: (t: Theme) => void;
  /** The store review account (lib/store-review.ts): no export choices. */
  reviewer: boolean;
};

const Ctx = createContext<Shell | null>(null);

const YEAR = 60 * 60 * 24 * 365;
function writeCookie(name: string, value: string) {
  document.cookie = `${name}=${value}; path=/; max-age=${YEAR}; samesite=lax`;
}

/**
 * Client half of the shell state: the words, the secondary-menu collapse and the
 * other per-browser choices. The choices live in cookies so the server renders
 * the same thing on the next request.
 */
export function ShellProvider({
  lang,
  menuCollapsed: initialCollapsed,
  panelCollapsed: initialPanel = false,
  densityCompact: initialCompact = true,
  theme: initialTheme = "light",
  reviewer = false,
  children,
}: {
  lang: Lang;
  menuCollapsed: boolean;
  panelCollapsed?: boolean;
  densityCompact?: boolean;
  theme?: Theme;
  reviewer?: boolean;
  children: React.ReactNode;
}) {
  const [menuCollapsed, setCollapsed] = useState(initialCollapsed);
  const [menuOver, setMenuOver] = useState(false);
  const [panelCollapsed, setPanel] = useState(initialPanel);
  const [compact, setCompactState] = useState(initialCompact);
  const [theme, setThemeState] = useState<Theme>(initialTheme);

  // Rotated or unfolded past the range while the menu was open over the page: put
  // that away, or the remembered choice is ignored and the menu and its "show
  // menu" button both disappear.
  useEffect(() => {
    if (!menuOver) return;
    const range = window.matchMedia(TOUCH_TABLET);
    const left = () => {
      if (!range.matches) setMenuOver(false);
    };
    range.addEventListener("change", left);
    return () => range.removeEventListener("change", left);
  }, [menuOver]);

  const setMenuCollapsed = useCallback((v: boolean) => {
    writeCookie(MENU_COOKIE, v ? "0" : "1");
    setCollapsed(v);
  }, []);

  const setPanelCollapsed = useCallback((v: boolean) => {
    writeCookie(PANEL_COOKIE, v ? "0" : "1");
    setPanel(v);
  }, []);

  const setCompact = useCallback((v: boolean) => {
    writeCookie(DENSITY_COOKIE, v ? "compact" : "expanded");
    setCompactState(v);
  }, []);

  const setTheme = useCallback((t: Theme) => {
    writeCookie(THEME_COOKIE, t);
    setThemeState(t);
    // Flip the attribute now so the whole app re-themes instantly, no reload —
    // the cookie just makes the next server render match.
    document.documentElement.dataset.theme = t;
  }, []);

  return (
    <Ctx.Provider
      value={{ lang, t: DICTS[lang], menuCollapsed, setMenuCollapsed, menuOver, setMenuOver, panelCollapsed, setPanelCollapsed, compact, setCompact, theme, setTheme, reviewer }}
    >
      {children}
    </Ctx.Provider>
  );
}

/** The same range as the `touch-tablet` variant in globals.css. */
export const TOUCH_TABLET = "(pointer: coarse) and (min-width: 48rem) and (max-width: 63.999rem)";

export function useShell() {
  const v = useContext(Ctx);
  if (!v) throw new Error("useShell must be used inside <ShellProvider>");
  return v;
}
