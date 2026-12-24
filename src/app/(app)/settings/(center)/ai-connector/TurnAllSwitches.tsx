"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, useTransition } from "react";

const STALE = "The switches changed since you opened this. Check the list again.";

export type SwitchState = { key: string; name: string; enabled: boolean };

const btn =
  "h-[32px] shrink-0 rounded-[8px] border border-[var(--color-border)] bg-[var(--color-surface)] px-3 text-[12.5px] font-semibold text-[var(--color-ink)] disabled:opacity-50";

/**
 * "Turn all on" / "Turn all off": a confirm dialog listing exactly the switches
 * it changes, then ONE request (POST /api/ai-connector/admin/actions/all) with
 * those keys as `expected`. The server writes all or none, and answers 409 when
 * the switches it would change are not exactly the ones listed: the page then
 * reloads and the dialog opens again with the fresh list.
 */
export function TurnAllSwitches({ company, switches, busy, onWorking }: { company: { id: string; name: string }; switches: SwitchState[]; busy: boolean; onWorking: (working: boolean) => void }) {
  const router = useRouter();
  const dialog = useRef<HTMLDialogElement>(null);
  const reopen = useRef(false);
  const [turningOn, setTurningOn] = useState(true);
  const [working, setWorking] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, startRefresh] = useTransition();

  const toChange = switches.filter((x) => x.enabled !== turningOn);
  const allOn = switches.every((x) => x.enabled);
  const allOff = switches.every((x) => !x.enabled);
  const nameOf = (key: string) => switches.find((x) => x.key === key)?.name ?? key;

  // While Turn all runs (and the page reloads after it), every switch and both buttons are disabled.
  const running = working || refreshing;
  useEffect(() => onWorking(running), [running, onWorking]);

  // After a 409 the page reloads; once that reload has finished (whether or not the list
  // changed) the dialog opens again over the fresh list, once.
  useEffect(() => {
    if (running || !reopen.current) return;
    reopen.current = false;
    dialog.current?.showModal();
  }, [running]);

  const ask = (on: boolean) => {
    setTurningOn(on);
    setError(null);
    dialog.current?.showModal();
  };

  const confirm = async () => {
    const expected = toChange.map((x) => x.key);
    dialog.current?.close();
    setWorking(true);
    setNotice(null);
    setError(null);
    try {
      const res = await fetch("/api/ai-connector/admin/actions/all", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: turningOn, expected, companyId: company.id }),
      });
      const body = (await res.json().catch(() => ({}))) as { changed?: string[]; error?: string };
      if (res.status === 409) {
        reopen.current = true; // reopened by the effect above once the reload has finished
        setError(STALE);
      } else if (!res.ok) {
        setError(body.error ?? "Something went wrong.");
      } else {
        const changed = body.changed ?? [];
        setNotice(changed.length ? `Turned ${turningOn ? "on" : "off"}: ${changed.map(nameOf).join(", ")}.` : `Nothing changed: every switch was already ${turningOn ? "on" : "off"}.`);
      }
      startRefresh(() => router.refresh());
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setWorking(false);
    }
  };

  return (
    <div className="flex max-w-full flex-col items-end gap-1">
      <div className="flex flex-wrap justify-end gap-2">
        <button type="button" className={btn} disabled={busy || running || allOn} onClick={() => ask(true)}>
          Turn all on
        </button>
        <button type="button" className={btn} disabled={busy || running || allOff} onClick={() => ask(false)}>
          Turn all off
        </button>
      </div>
      {notice && (
        <p role="status" className="text-right text-[12px] text-[var(--color-muted)]">
          {notice}
        </p>
      )}
      {error && (
        <p role="alert" className="text-right text-[12px] text-[var(--color-danger)]">
          {error}
        </p>
      )}
      <dialog
        ref={dialog}
        aria-label={turningOn ? "Turn all AI actions on" : "Turn all AI actions off"}
        className="m-auto w-[480px] max-w-[calc(100vw-32px)] rounded-[12px] border border-[var(--color-border)] bg-[var(--color-surface)] p-0 text-[var(--color-ink)] backdrop:bg-black/40"
      >
        <div className="border-b border-[var(--color-border-subtle)] px-5 py-3 text-[15px] font-semibold">{turningOn ? "Turn all AI actions on?" : "Turn all AI actions off?"}</div>
        <div className="max-h-[60dvh] overflow-auto px-5 py-4 text-[13px] leading-6 text-[var(--color-muted)]">
          {error === STALE && <p className="mb-3 text-[var(--color-danger)]">{STALE}</p>}
          <p className="mb-2">
            For <b className="text-[var(--color-ink)]">{company.name}</b> only. Other companies keep their own switches.
          </p>
          <p>{turningOn ? "This turns on:" : "This turns off:"}</p>
          <ul className="mt-1 list-disc pl-5 text-[var(--color-ink)]">
            {toChange.map((x) => (
              <li key={x.key}>{x.name}</li>
            ))}
          </ul>
          {turningOn ? (
            <p className="mt-3">High-risk actions still need Approve on this page. Every action still uses the person&apos;s own permissions and needs their yes. There is no daily limit on actions.</p>
          ) : (
            <p className="mt-3">The AI can then only look things up.</p>
          )}
        </div>
        <div className="flex justify-end gap-2 px-5 pb-4">
          <button type="button" className={btn} autoFocus onClick={() => dialog.current?.close()}>
            Cancel
          </button>
          <button
            type="button"
            className="h-[32px] shrink-0 rounded-[8px] bg-[var(--color-brand)] px-3 text-[12.5px] font-semibold text-white disabled:opacity-50"
            disabled={!toChange.length}
            onClick={confirm}
          >
            {turningOn ? "Turn all on" : "Turn all off"}
          </button>
        </div>
      </dialog>
    </div>
  );
}
