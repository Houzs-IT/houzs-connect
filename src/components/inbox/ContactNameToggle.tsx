"use client";

import { useShell } from "@/components/shell/ShellProvider";

/**
 * The customer's name doubles as a show/hide control for the panel beside the
 * thread: clicking it puts the panel away (or brings it back), in step with the
 * header's own PanelToggle and the same cookie. Below `xl` the panel is opened
 * full screen instead (a history entry, so Back returns to the chat) without
 * touching the cookie that only changes the desktop layout.
 */
export const FACTS = "customer";

/**
 * Open the full-screen panel. The hash change is what shows it (CSS :target);
 * restating the address tells Next's router about it, or the next save adds a
 * history entry without the hash and Back no longer closes the panel.
 */
function openFacts() {
  window.location.hash = FACTS;
  window.history.replaceState(null, "", window.location.href);
}

/** Closes the full-screen customer panel of a phone. */
export function FactsClose() {
  const { t } = useShell();
  return (
    <button
      type="button"
      onClick={() => window.history.back()}
      className="flex min-h-11 shrink-0 items-center gap-1 self-start px-3 text-[14px] font-semibold text-[var(--color-accent)] xl:hidden"
    >
      ‹ {t.service.backToChat}
    </button>
  );
}

/** The header's own way in, where the panel is not beside the thread. */
export function FactsButton() {
  const { t } = useShell();
  return (
    <button
      type="button"
      onClick={openFacts}
      aria-label={t.service.showPanel}
      className="grid h-11 w-11 shrink-0 place-items-center rounded-[8px] border border-[var(--color-border)] text-[15px] font-semibold italic text-[var(--color-accent)] xl:hidden"
    >
      i
    </button>
  );
}

export function ContactNameToggle({
  children,
  className,
}: {
  children: React.ReactNode;
  className?: string;
}) {
  const { t, panelCollapsed, setPanelCollapsed } = useShell();
  const label = panelCollapsed ? t.service.showPanel : t.service.hidePanel;
  return (
    <button
      type="button"
      onClick={() => {
        if (window.matchMedia("(min-width: 1280px)").matches) {
          setPanelCollapsed(!panelCollapsed);
        } else {
          openFacts();
        }
      }}
      title={label}
      aria-label={label}
      aria-expanded={!panelCollapsed}
      // Not a popup: this disclosure is open by default, so EscToClose must not
      // treat its aria-expanded as "a menu is open" and swallow Esc-to-close.
      data-esc-passthrough
      className={className}
    >
      {children}
    </button>
  );
}
