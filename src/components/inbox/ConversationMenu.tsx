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
import { ActionConfirm } from "@/components/ActionConfirm";
import { formatBytes } from "@/lib/whatsapp/media-limits";

type ExportInfo = { messages: number; files: number; unknown: number; overCap: number; bytes: number };

async function markPending(fd: FormData) {
  fd.set("status", "PENDING");
  await setConversationStatus(fd);
}

export function ConversationMenu({
  conversationId,
  drips = [],
  canAssign = true,
}: {
  conversationId: string;
  /** The Roles page's "Assign chats": without it there is no Unassign (lib/inbox-guard.ts). */
  canAssign?: boolean;
  /** Live drips the agent can enrol this contact into (inbox menu). */
  drips?: { id: string; name: string }[];
}) {
  const { t, lang } = useShell();
  const s = t.service;
  const [open, setOpen] = useState(false);
  const [pngBusy, setPngBusy] = useState(false);
  // Export chat asks first, with the zip's size, so the person can follow the download
  // against it (the zip streams, so the browser itself is never told a total).
  const [ask, setAsk] = useState<{ href: string; withMedia: boolean; info: ExportInfo | null | "failed" } | null>(null);

  async function askExport(href: string, withMedia: boolean) {
    setOpen(false);
    setAsk({ href, withMedia, info: null });
    const sep = href.includes("?") ? "&" : "?";
    const info: ExportInfo | "failed" = await fetch(`${href}${sep}info=1`)
      .then((r) => (r.ok ? r.json() : "failed"))
      .catch(() => "failed");
    // Only if the dialog is still this one: it may have been closed, or another opened.
    setAsk((a) => (a && a.href === href ? { ...a, info } : a));
  }

  function startDownload(href: string) {
    const a = document.createElement("a");
    a.href = href;
    a.download = "";
    document.body.append(a);
    a.click();
    a.remove();
    setAsk(null);
  }

  const items: { label: string; run: (fd: FormData) => Promise<void> }[] = [
    { label: s.markUnread, run: markConversationUnread },
    { label: s.markPending, run: markPending },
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
        onClick={() => setOpen((o) => !o)}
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
                bubbles, each message dated to the second with its sender. A click asks
                first with the zip's size, then the browser downloads the file;
                inbox/[id]/export decides who may. */}
            <div className="border-t border-[var(--color-border)] pt-1">
              <div className="px-3 py-1 text-[10.5px] font-semibold uppercase tracking-[0.06em] text-[var(--color-faint)]">
                {s.exportChat}
              </div>
              {[
                { label: s.exportNoMedia, href: `/inbox/${conversationId}/export` },
                { label: s.exportWithMedia, href: `/inbox/${conversationId}/export?media=1` },
              ].map((x) => (
                <button
                  key={x.href}
                  type="button"
                  onClick={() => askExport(x.href, x.href.includes("media=1"))}
                  className="block w-full px-3 py-2 text-left text-[13px] text-[var(--color-ink)] transition-colors hover:bg-[var(--color-surface-2)]"
                >
                  {x.label}
                </button>
              ))}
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
                className="block w-full px-3 py-2 text-left text-[13px] text-[var(--color-ink)] transition-colors hover:bg-[var(--color-surface-2)] disabled:text-[var(--color-muted)]"
              >
                {pngBusy ? s.exportPngBusy : s.exportPng}
              </button>
            </div>
            {drips.length > 0 && (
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
      <ActionConfirm
        open={ask !== null}
        title={`${s.exportAskTitle} · ${ask?.withMedia ? s.exportWithMedia : s.exportNoMedia}`}
        confirmLabel={s.exportAskGo}
        cancelLabel={s.cancel}
        onCancel={() => setAsk(null)}
        onConfirm={() => ask && startDownload(ask.href)}
      >
        {ask?.info === null ? (
          <p>{s.exportAskChecking}</p>
        ) : ask?.info === "failed" ? (
          <p>{s.exportAskFailed}</p>
        ) : ask?.info ? (
          <div className="space-y-2">
            <p className="text-[20px] font-semibold text-[var(--color-ink)]">
              {s.exportAskSize.replace("{size}", formatBytes(ask.info.bytes))}
            </p>
            <p>
              {(ask.withMedia ? s.exportAskWhatMedia : s.exportAskWhat)
                .replace("{n}", String(ask.info.messages))
                .replace("{f}", String(ask.info.files))}
            </p>
            {ask.info.unknown > 0 && <p>{s.exportAskUnknown.replace("{u}", String(ask.info.unknown))}</p>}
            {ask.info.overCap > 0 && <p>{s.exportAskOverCap.replace("{c}", String(ask.info.overCap))}</p>}
            <p>{s.exportAskHow}</p>
          </div>
        ) : null}
      </ActionConfirm>
    </div>
  );
}
