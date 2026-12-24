"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import type { AdminOverview } from "@/lib/mcp/admin";
import type { SwitchRow } from "@/lib/mcp/switch-rows";
import { setMcpActionSwitch } from "./actions";
import { Section } from "./connector-section";
import { TurnAllSwitches } from "./TurnAllSwitches";

// role="switch" so screen readers say on / off; the 40 px tall button keeps the tap target big enough on a phone.
function Switch({ label, checked, disabled, onChange }: { label: string; checked: boolean; disabled: boolean; onChange: (checked: boolean) => void }) {
  return (
    <button type="button" role="switch" aria-checked={checked} aria-label={label} disabled={disabled} onClick={() => onChange(!checked)} className="inline-flex h-10 shrink-0 items-center disabled:opacity-50">
      <span className={`relative h-6 w-11 rounded-full transition-colors ${checked ? "bg-[var(--color-brand)]" : "bg-[var(--color-border-strong)]"}`}>
        <span className={`absolute top-0.5 h-5 w-5 rounded-full bg-white shadow transition-all ${checked ? "left-[22px]" : "left-0.5"}`} />
      </span>
    </button>
  );
}

function ModuleRow({ row, mainOn, busy, onSet }: { row: SwitchRow; mainOn: boolean; busy: boolean; onSet: (key: string, enabled: boolean) => void }) {
  return (
    <li className="flex items-start justify-between gap-3 px-4 py-3 sm:px-5" data-testid="ai-switch-row">
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2 text-[13.5px] font-semibold text-[var(--color-ink)]">
          {row.name}
          {row.isHighRisk && <span className="rounded-full bg-[var(--color-danger-soft)] px-2 py-0.5 text-[11px] font-semibold text-[var(--color-danger)]">High risk</span>}
        </div>
        <p className="text-[12.5px] text-[var(--color-muted)]">{row.changes}</p>
        <p className="text-[12px] text-[var(--color-faint)]">Needs permission: {row.needs}</p>
        {!mainOn && <p className="text-[12px] text-[var(--color-faint)]">Works only while Allow AI actions is on.</p>}
      </div>
      <Switch label={row.name} checked={row.enabled} disabled={busy} onChange={(on) => onSet(row.key, on)} />
    </li>
  );
}

/** Card 1 "Allow AI actions" (the main switch, Turn all on / off) and card 2 "AI write actions" (one row per module, then high-risk). */
export function AiActionSwitches({ a }: { a: AdminOverview["actions"] }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  // Turn all on / off running: no single switch meanwhile (and no Turn all while a single change runs).
  const [bulk, setBulk] = useState(false);
  const busy = pending || bulk;
  const set = (key: string, enabled: boolean) =>
    start(async () => {
      const r = await setMcpActionSwitch(key, enabled, a.company.id);
      setMsg({ ok: r.ok, text: r.ok ? (r.message ?? "Done.") : (r.error ?? "Something went wrong.") });
      router.refresh();
    });
  const mainOn = a.switches.main;
  const all = [{ key: a.mainKey, name: "Allow AI actions", enabled: mainOn }, ...a.list.map((x) => ({ key: x.key, name: x.name, enabled: x.enabled }))];

  return (
    <>
      <Section
        testId="ai-section-main"
        title="Allow AI actions"
        sub={`The main switch. While it is off, the AI can only look things up. Off by default. Each change is shown to the person first (before and after) and needs their yes; one confirmation does one change, valid ${a.ttlMinutes} minutes, and used once. There is no daily limit on how many actions a person may confirm. Every action is in the lookups list and in the Audit trail as AI Connector.`}
        right={
          <div className="flex flex-wrap items-start justify-end gap-3">
            <Switch label="Allow AI actions" checked={mainOn} disabled={busy} onChange={(on) => set(a.mainKey, on)} />
            <TurnAllSwitches company={a.company} switches={all} busy={pending} onWorking={setBulk} />
          </div>
        }
      >
        <p data-testid="ai-switch-company" className="px-4 pt-3 text-[13px] text-[var(--color-ink)] sm:px-5">
          These switches are for <b>{a.company.name}</b> only. Every other company has its own and is not changed from here.
        </p>
        <p className="px-4 py-2.5 text-[12px] text-[var(--color-faint)] sm:px-5">Confirmed in the last 24 h: {a.confirmedToday}.</p>
        {msg && (
          <div role="status" className={`mx-4 mb-3 rounded-[10px] px-3 py-2 text-[13px] sm:mx-5 ${msg.ok ? "bg-[var(--color-pastel-green)] text-[var(--color-pastel-green-ink)]" : "bg-[var(--color-danger-soft)] text-[var(--color-danger)]"}`}>
            {msg.text}
          </div>
        )}
      </Section>
      <Section testId="ai-section-modules" title="AI write actions" sub="One switch per module. Each action still needs the person's own permission, like the same button in Houzs Connect.">
        <ul className="divide-y divide-[var(--color-border-subtle)]">
          {a.list.map((row) => (
            <ModuleRow key={row.key} row={row} mainOn={mainOn} busy={busy} onSet={set} />
          ))}
        </ul>
        <p className="border-t border-[var(--color-border-subtle)] px-4 py-3 text-[12px] text-[var(--color-faint)] sm:px-5">
          Messages to customers always wait for the chat&apos;s agent or a supervisor to approve them in the chat. Never possible through the AI: sign-in, passwords and PINs, new API keys, file uploads, webhooks and the connector&apos;s own settings.
        </p>
      </Section>
    </>
  );
}
