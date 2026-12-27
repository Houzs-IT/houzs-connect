"use client";

import { useEffect, useState } from "react";
import { ActionConfirm } from "@/components/ActionConfirm";
import { useShell } from "@/components/shell/ShellProvider";
import { fmt } from "@/lib/i18n/dict";
import { SetCard } from "../ui";

const URL_PATH = "/api/it-support/account-removal";

/** Profile > Request account removal: sends a request to IT, changes nothing itself. */
export function AccountRemoval() {
  const { t } = useShell();
  const L = t.set;
  const [sentAt, setSentAt] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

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
      if (res.ok && body.sentAt) setSentAt(body.sentAt);
      else setFailed(true);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
      setOpen(false);
    }
  }

  return (
    <>
      <SetCard
        title={L.removalTitle}
        sub={sentAt ? fmt(L.removalSent, { date: new Date(sentAt).toLocaleDateString("en-GB") }) : L.removalSub}
        right={
          sentAt ? undefined : (
            <button type="button" onClick={() => setOpen(true)} className="h-[34px] rounded-[8px] bg-[var(--color-danger-soft)] px-3.5 text-[13px] font-semibold text-[var(--color-danger)]">
              {L.removalAsk}
            </button>
          )
        }
      >
        {failed ? <p role="alert" className="border-t border-[var(--color-border-subtle)] px-4 py-3 text-[13px] text-[var(--color-danger)]">{L.removalFailed}</p> : null}
      </SetCard>
      <ActionConfirm open={open} title={L.removalTitle} confirmLabel={L.removalSend} busy={busy} onCancel={() => setOpen(false)} onConfirm={() => void send()}>
        <div className="space-y-2">
          <p>{L.removalWho}</p>
          <p>{L.removalSignIn}</p>
          <p>{L.removalKeep}</p>
          <p>{L.removalJob}</p>
        </div>
      </ActionConfirm>
    </>
  );
}
