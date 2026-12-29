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
import { fmt } from "@/lib/i18n/dict";
import { useToast } from "@/components/Toast";
import { pendingToggle } from "./pending-toggle";
import { useChatAction } from "./useChatAction";

export async function setPendingStatus(fd: FormData, status: "PENDING" | "OPEN") {
  fd.set("status", status);
  return setConversationStatus(fd);
}

/** About how big each export is, asked for each time the menu opens; the choices work before it comes. */
export type ExportSizes = { text: number; pictures: number } | null;
export function fetchExportSizes(conversationId: string): Promise<ExportSizes> {
  return fetch(`/inbox/${conversationId}/export?info=1`)
    .then((r) => (r.ok ? (r.json() as Promise<ExportSizes>) : null))
    .catch(() => null);
}

/** WhatsApp's own Export chat (HC-0303): a .zip with the chat as text and as
 *  bubbles, each message dated to the second with its sender. Plain links:
 *  the browser downloads the file; inbox/[id]/export decides who may. */
export function ExportChoices({
  conversationId,
  sizes,
  onDone,
  itemCls,
}: {
  conversationId: string;
  sizes: ExportSizes;
  onDone: () => void;
  itemCls: string;
}) {
  const { t, lang, reviewer } = useShell();
  const s = t.service;
  const toast = useToast();
  const [pngBusy, setPngBusy] = useState(false);
  const cls = `flex w-full items-baseline justify-between gap-2 disabled:text-[var(--color-muted)] ${itemCls}`;
  const size = (n: number) => (
    <span className="shrink-0 text-[11.5px] tabular-nums text-[var(--color-faint)]">~{formatBytes(n)}</span>
  );
  if (reviewer) return null; // the server refuses it too (inbox/[id]/export)
  return (
    <>
      <a href={`/inbox/${conversationId}/export`} download onClick={onDone} className={cls}>
        <span>{s.exportText}</span>
        {sizes && size(sizes.text)}
      </a>
      <button
        type="button"
        disabled={pngBusy}
        onClick={async () => {
          setPngBusy(true);
          try {
            await exportChatPng(conversationId, lang);
            onDone();
          } catch {
            toast(s.exportPngFailed, "error");
          } finally {
            setPngBusy(false);
          }
        }}
        className={cls}
      >
        <span>{pngBusy ? s.exportPngBusy : s.exportPng}</span>
        {!pngBusy && sizes && size(sizes.pictures)}
      </button>
    </>
  );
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
  const { t, reviewer } = useShell();
  const s = t.service;
  const run = useChatAction();
  const [open, setOpen] = useState(false);
  const [sizes, setSizes] = useState<ExportSizes>(null);

  function toggle() {
    const next = !open;
    setOpen(next);
    if (next) {
      setSizes(null);
      if (!reviewer) void fetchExportSizes(conversationId).then(setSizes);
    }
  }

  const items: { label: string; done: string; run: (fd: FormData) => Promise<boolean> }[] = readOnly ? [] : [
    { label: s.markUnread, done: s.chatUnread, run: markConversationUnread },
    { label: s[pendingToggle(pending).label], done: pending ? s.chatNotPending : s.chatPending, run: (fd) => setPendingStatus(fd, pendingToggle(pending).status) },
    { label: s.pushQueue, done: s.chatQueued, run: pushConversationToQueue },
    ...(canAssign ? [{ label: s.unassign, done: s.chatUnassigned, run: unassignConversation }] : []),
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
                  if (await run(it.run, fd, it.done)) setOpen(false);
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
            {!reviewer && (
              <div className="border-t border-[var(--color-border)] pt-1">
                <div className="px-3 py-1 text-[10.5px] font-semibold uppercase tracking-[0.06em] text-[var(--color-faint)]">
                  {s.exportChat}
                </div>
                <ExportChoices
                  conversationId={conversationId}
                  sizes={sizes}
                  onDone={() => setOpen(false)}
                  itemCls="px-3 py-2 text-left text-[13px] text-[var(--color-ink)] transition-colors hover:bg-[var(--color-surface-2)]"
                />
              </div>
            )}
            {!readOnly && drips.length > 0 && (
              <div className="border-t border-[var(--color-border)] pt-1">
                <div className="px-3 py-1 text-[10.5px] font-semibold uppercase tracking-[0.06em] text-[var(--color-faint)]">
                  {t.drip.addToDrip}
                </div>
                {drips.map((d) => (
                  <form
                    key={d.id}
                    action={async (fd) => {
                      if (await run(enrollConversationInDrip, fd, fmt(s.chatInDrip, { name: d.name }), s.chatNotInDrip)) setOpen(false);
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
