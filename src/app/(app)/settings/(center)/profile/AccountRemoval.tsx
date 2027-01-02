"use client";

import { useEffect, useState } from "react";
import { dangerButton, Glyph, LaunchSheet, mainButton, quietButton } from "@/components/LaunchSheet";
import { useShell } from "@/components/shell/ShellProvider";
import { fmt } from "@/lib/i18n/dict";

const URL_PATH = "/api/it-support/account-removal";

/** Profile > Request account removal: sends a request to IT, changes nothing itself. */
export function AccountRemoval() {
  const { t } = useShell();
  const L = t.set;
  const [sentAt, setSentAt] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [justSent, setJustSent] = useState(false);

  useEffect(() => {
    // A failed read leaves the button: the server checks again before filing.
    fetch(URL_PATH)
      .then((res) => res.json() as Promise<{ sentAt?: string | null }>)
      .then((body) => setSentAt(body.sentAt ?? null))
      .catch(() => undefined);
  }, []);

  async function send() {
    setBusy(true);
    setFailed(false);
    try {
      const res = await fetch(URL_PATH, { method: "POST" });
      const body = (await res.json()) as { sentAt?: string };
      if (res.ok && body.sentAt) {
        setSentAt(body.sentAt);
        setJustSent(true);
      } else setFailed(true);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
      setOpen(false);
    }
  }

  const date = sentAt ? new Date(sentAt).toLocaleDateString("en-GB") : "";
  const close = () => {
    setOpen(false);
    setJustSent(false);
  };

  return (
    <>
      <RemovalRow title={L.removalTitle} sub={sentAt ? fmt(L.removalSent, { date }) : L.removalSub} sent={!!sentAt} failed={failed ? L.removalFailed : null} onAsk={() => setOpen(true)} />
      {open && !sentAt && (
        <LaunchSheet label={L.removalTitle} title={L.removalTitle} line={L.removalWho} icon="trash" danger onClose={close}>
          <div className="mt-4 space-y-2 rounded-[16px] bg-[var(--color-surface-2)] p-4 text-[14px] leading-normal text-[var(--color-muted)]">
            <p>{L.removalRemoves}</p>
            <p>{L.removalKeep}</p>
          </div>
          <button type="button" disabled={busy} onClick={() => void send()} className={`${dangerButton} mt-6`}>
            {busy ? `${L.removalSend}…` : L.removalSend}
          </button>
          <button type="button" disabled={busy} autoFocus onClick={close} className={`${quietButton} mt-2`}>
            {L.removalStay}
          </button>
        </LaunchSheet>
      )}
      {justSent && sentAt && (
        <LaunchSheet label={L.removalSentTitle} title={L.removalSentTitle} line={fmt(L.removalSent, { date })} icon="check" onClose={close}>
          <button type="button" autoFocus onClick={close} className={`${mainButton} mt-6`}>
            {L.removalDone}
          </button>
        </LaunchSheet>
      )}
    </>
  );
}

/** A quiet row: a rare action, so it does not shout. Once asked, it says so with a tick. */
export function RemovalRow({ title, sub, sent, failed, onAsk }: { title: string; sub: string; sent: boolean; failed: string | null; onAsk: () => void }) {
  const inner = (
    <>
      <span className={`grid h-10 w-10 shrink-0 place-items-center rounded-[12px] ${sent ? "bg-[var(--color-accent-soft)] text-[var(--color-accent-ink)]" : "bg-[var(--color-surface-2)] text-[var(--color-muted)]"}`}>
        <Glyph icon={sent ? "check" : "trash"} size={20} />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-[14px] font-semibold text-[var(--color-ink)]">{title}</span>
        <span className="block text-[13px] leading-snug text-[var(--color-muted)]">{sub}</span>
      </span>
    </>
  );
  const row = "flex min-h-[64px] w-full items-center gap-3 px-4 py-3 text-left";
  return (
    <section className="overflow-hidden rounded-[12px] border border-[var(--color-border)] bg-[var(--color-surface)]">
      {sent ? (
        <div role="status" className={row}>
          {inner}
        </div>
      ) : (
        <button type="button" aria-haspopup="dialog" onClick={onAsk} className={`${row} hover:bg-[var(--color-surface-2)]`}>
          {inner}
          <span aria-hidden className="text-[20px] text-[var(--color-muted)]">
            ›
          </span>
        </button>
      )}
      {failed && (
        <p role="alert" className="border-t border-[var(--color-border-subtle)] px-4 py-3 text-[13px] text-[var(--color-danger)]">
          {failed}
        </p>
      )}
    </section>
  );
}
