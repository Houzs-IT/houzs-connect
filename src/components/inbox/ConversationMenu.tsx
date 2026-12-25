"use client";

// The overflow menu Seampify puts on every conversation.
//
// These are deliberately not selects: they are one-shot decisions an agent
// makes and walks away from, and burying them in a dropdown meant "give this
// back to the queue" read as an edit to a field rather than as handing the
// conversation off. Resolve / Reopen live on the thread header.

import { useState } from "react";
import { IconDots } from "@/components/icons";
import { setConversationStatus } from "@/app/actions";
import {
  enrollConversationInDrip,
  markConversationUnread,
  pushConversationToQueue,
  unassignConversation,
} from "@/app/(app)/inbox/actions";
import { useShell } from "@/components/shell/ShellProvider";
import { exportChatPng } from "@/components/inbox/export-png";
import { formatBytes } from "@/lib/whatsapp/media-limits";
import { pendingToggle } from "./pending-toggle";

async function setPendingStatus(fd: FormData, status: "PENDING" | "OPEN") {
  fd.set("status", status);
  await setConversationStatus(fd);
}

export function ConversationMenu({
  conversationId,
  pending,
  drips = [],
  canAssign = true,
  readOnly = false,
}: {
  conversationId: string;
  /** A Pending chat offers "Remove from pending" (back to Open) in place of "Mark as pending". */
  pending: boolean;
  /** The Roles page's "Assign chats": without it there is no Unassign (lib/inbox-guard.ts). */
  canAssign?: boolean;
  /** A viewer: only the export is offered (lib/inbox-guard.ts). */
  readOnly?: boolean;
  /** Live drips the agent can enrol this contact into (inbox menu). */
  drips?: { id: string; name: string }[];
}) {
  const { t, lang } = useShell();
  const s = t.service;
  const [open, setOpen] = useState(false);
  const [pngBusy, setPngBusy] = useState(false);
  // About how big each export is, shown beside its choice. Asked for each time the menu
  // opens; the choices work before it comes.
  const [sizes, setSizes] = useState<{ text: number; pictures: number } | null>(null);

  function toggle() {
    const next = !open;
    setOpen(next);
    if (next) {
      setSizes(null);
      fetch(`/inbox/${conversationId}/export?info=1`)
        .then((r) => (r.ok ? r.json() : null))
        .then(setSizes)
        .catch(() => {});
    }
  }

  const items: { label: string; run: (fd: FormData) => Promise<void> }[] = readOnly ? [] : [
    { label: s.markUnread, run: markConversationUnread },
    { label: s[pendingToggle(pending).label], run: (fd) => setPendingStatus(fd, pendingToggle(pending).status) },
    { label: s.pushQueue, run: pushConversationToQueue },
    ...(canAssign ? [{ label: s.unassign, run: unassignConversation }] : []),
  ];

  return (
    <div className="relative">
      <button
        type="button"
        aria-label={s.actions}
        title={s.actions}
        aria-expanded={open}
        onClick={toggle}
        className="grid h-7 w-7 place-items-center rounded-[6px] text-[var(--color-muted)] transition-colors hover:bg-[var(--color-surface-2)] hover:text-[var(--color-ink)]"
      >
        <IconDots width={15} height={15} />
      </button>

      {open && (
        <>
          {/* Click-anywhere-to-close, the same backdrop the composer's panels use. */}
          <div className="fixed inset-0 z-10" onClick={() => setOpen(false)} />
          <div className="absolute right-0 top-8 z-20 w-48 overflow-hidden rounded-[12px] border border-[var(--color-border)] bg-[var(--color-surface)] py-1 shadow-[var(--shadow-popover)]">
            {items.map((it) => (
              <form
                key={it.label}
                action={async (fd) => {
                  await it.run(fd);
                  setOpen(false);
                }}
              >
                <input type="hidden" name="conversationId" value={conversationId} />
                <button
                  type="submit"
                  className="w-full px-3 py-2 text-left text-[13px] text-[var(--color-ink)] transition-colors hover:bg-[var(--color-surface-2)]"
                >
                  {it.label}
                </button>
              </form>
            ))}
            {/* WhatsApp's own Export chat (HC-0303): a .zip with the chat as text and as
                bubbles, each message dated to the second with its sender. Plain links:
                the browser downloads the file; inbox/[id]/export decides who may. */}
            <div className="border-t border-[var(--color-border)] pt-1">
              <div className="px-3 py-1 text-[10.5px] font-semibold uppercase tracking-[0.06em] text-[var(--color-faint)]">
                {s.exportChat}
              </div>
              <a
                href={`/inbox/${conversationId}/export`}
                download
                onClick={() => setOpen(false)}
                className="flex w-full items-baseline justify-between gap-2 px-3 py-2 text-left text-[13px] text-[var(--color-ink)] transition-colors hover:bg-[var(--color-surface-2)]"
              >
                <span>{s.exportText}</span>
                {sizes && (
                  <span className="shrink-0 text-[11.5px] tabular-nums text-[var(--color-faint)]">~{formatBytes(sizes.text)}</span>
                )}
              </a>
              <button
                type="button"
                disabled={pngBusy}
                onClick={async () => {
                  setPngBusy(true);
                  try {
                    await exportChatPng(conversationId, lang);
                    setOpen(false);
                  } catch {
                    alert(s.exportPngFailed);
                  } finally {
                    setPngBusy(false);
                  }
                }}
                className="flex w-full items-baseline justify-between gap-2 px-3 py-2 text-left text-[13px] text-[var(--color-ink)] transition-colors hover:bg-[var(--color-surface-2)] disabled:text-[var(--color-muted)]"
              >
                <span>{pngBusy ? s.exportPngBusy : s.exportPng}</span>
                {!pngBusy && sizes && (
                  <span className="shrink-0 text-[11.5px] tabular-nums text-[var(--color-faint)]">~{formatBytes(sizes.pictures)}</span>
                )}
              </button>
            </div>
            {!readOnly && drips.length > 0 && (
              <div className="border-t border-[var(--color-border)] pt-1">
                <div className="px-3 py-1 text-[10.5px] font-semibold uppercase tracking-[0.06em] text-[var(--color-faint)]">
                  {t.drip.addToDrip}
                </div>
                {drips.map((d) => (
                  <form
                    key={d.id}
                    action={async (fd) => {
                      await enrollConversationInDrip(fd);
                      setOpen(false);
                    }}
                  >
                    <input type="hidden" name="conversationId" value={conversationId} />
                    <input type="hidden" name="dripId" value={d.id} />
                    <button
                      type="submit"
                      className="w-full truncate px-3 py-2 text-left text-[13px] text-[var(--color-ink)] transition-colors hover:bg-[var(--color-surface-2)]"
                    >
                      {d.name}
                    </button>
                  </form>
                ))}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
