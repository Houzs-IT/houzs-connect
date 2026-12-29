"use client";

// The phone's one place for what a desktop keeps in the chat header: Assign,
// Remind me, Resolve, and the overflow menu. The header itself has room for the
// name and one button. Each step calls the same server action its desktop
// button calls, and is offered by the same two rights.

import { useState } from "react";
import { BottomSheet } from "@/components/BottomSheet";
import { IconBell, IconCheck, IconContacts, IconDots, IconSearch } from "@/components/icons";
import { useShell } from "@/components/shell/ShellProvider";
import { useToast } from "@/components/Toast";
import { fmt } from "@/lib/i18n/dict";
import { enrollConversationInDrip, markConversationUnread, pushConversationToQueue, setChatReminder } from "@/app/(app)/inbox/actions";
import { setConversationStatus } from "@/app/actions";
import { useAssign } from "./AssignForm";
import { ExportChoices, fetchExportSizes, setPendingStatus, type ExportSizes } from "./ConversationMenu";
import { remindChoices, remindWhen } from "./HeaderActions";
import { pendingToggle } from "./pending-toggle";
import { useChatAction } from "./useChatAction";

type Named = { id: string; name: string };
type Step = "main" | "assign" | "remind" | "resolve";

const ROW =
  "min-h-12 rounded-[10px] px-3 py-3 text-left text-[14.5px] text-[var(--color-ink)] active:bg-[var(--color-surface-2)]";
const HEAD = "px-3 pb-1 pt-3 text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--color-faint)]";

export function ChatActionsSheet({
  conversationId,
  status,
  agentId,
  departmentId,
  members,
  departments,
  remindAt,
  drips,
  canAssign,
  readOnly,
}: {
  conversationId: string;
  status: string;
  agentId: string | null;
  departmentId: string | null;
  members: Named[];
  departments: Named[];
  remindAt: string | null;
  drips: Named[];
  /** The Roles page's "Assign chats" (lib/inbox-guard.ts). */
  canAssign: boolean;
  /** A viewer: only their own reminder and the export. */
  readOnly: boolean;
}) {
  const { t, reviewer } = useShell();
  const s = t.service;
  const toast = useToast();
  const run = useChatAction();
  const assign = useAssign(members, departments);
  const [step, setStep] = useState<Step | null>(null);
  const [sizes, setSizes] = useState<ExportSizes>(null);
  // One change at a time: a second tap before the answer would send it twice.
  const [busy, setBusy] = useState(false);

  const close = () => setStep(null);
  const open = () => {
    setStep("main");
    setSizes(null);
    if (!reviewer) void fetchExportSizes(conversationId).then(setSizes);
  };
  /** Runs one change and closes the sheet once it is saved; on a failure it stays, so it can be tried again. */
  const act = async (go: () => Promise<boolean>) => {
    if (busy) return;
    setBusy(true);
    try {
      if (await go()) close();
    } finally {
      setBusy(false);
    }
  };
  const id = { conversationId };

  const closed = status === "CLOSED";
  const pending = status === "PENDING";
  const agent = members.find((m) => m.id === agentId)?.name;
  const department = departments.find((d) => d.id === departmentId)?.name;
  const when = remindWhen(remindAt);

  const pick = (field: "assignedAgentId" | "assignedDepartmentId", value: string) =>
    act(() => {
      const fd = new FormData();
      fd.set("conversationId", conversationId);
      fd.set(field, value);
      return assign(fd);
    });
  const remind = (choice: string) =>
    act(async () => {
      const fd = new FormData();
      fd.set("conversationId", conversationId);
      fd.set("choice", choice);
      const r = await setChatReminder({ failed: false, saved: 0 }, fd).catch(() => null);
      if (!r || r.failed) {
        toast(r ? s.remindFailed : s.chatNotSaved, "error");
        return false;
      }
      toast(choice === "clear" ? s.chatReminderCleared : s.chatReminderSet);
      return true;
    });

  return (
    <>
      <button
        type="button"
        aria-label={s.actions}
        aria-haspopup="dialog"
        aria-expanded={step !== null}
        onClick={open}
        className="grid h-11 w-11 shrink-0 place-items-center rounded-[8px] text-[var(--color-muted)] active:bg-[var(--color-surface-2)]"
      >
        <IconDots width={20} height={20} />
      </button>

      {step === "main" && (
        <BottomSheet title={s.actions} onClose={close}>
          <div className="grid auto-cols-fr grid-flow-col gap-2 pb-1">
            {canAssign && (
              <Tile icon={<IconContacts width={20} height={20} />} label={s.assign} sub={agent ?? department ?? s.unassignedOpt} onClick={() => setStep("assign")} />
            )}
            <Tile icon={<IconBell width={20} height={20} />} label={s.remindMe} sub={when ?? undefined} onClick={() => setStep("remind")} />
            {!readOnly && (
              <Tile
                icon={<IconCheck width={20} height={20} />}
                label={closed ? s.reopen : s.resolve}
                strong={!closed}
                disabled={busy}
                onClick={closed ? () => act(() => run(setConversationStatus, { ...id, status: "OPEN" }, s.chatReopened)) : () => setStep("resolve")}
              />
            )}
          </div>

          <div className="flex flex-col pt-1">
            {!readOnly && (
              <>
                <button type="button" disabled={busy} className={ROW} onClick={() => act(() => run(markConversationUnread, id, s.chatUnread))}>
                  {s.markUnread}
                </button>
                <button
                  type="button"
                  disabled={busy}
                  className={ROW}
                  onClick={() => act(() => run((fd) => setPendingStatus(fd, pendingToggle(pending).status), id, pending ? s.chatNotPending : s.chatPending))}
                >
                  {s[pendingToggle(pending).label]}
                </button>
                <button type="button" disabled={busy} className={ROW} onClick={() => act(() => run(pushConversationToQueue, id, s.chatQueued))}>
                  {s.pushQueue}
                </button>
              </>
            )}
            {!reviewer && (
              <>
                <div className={HEAD}>{s.exportChat}</div>
                <ExportChoices conversationId={conversationId} sizes={sizes} onDone={close} itemCls={ROW} />
              </>
            )}
            {!readOnly && drips.length > 0 && (
              <>
                <div className={HEAD}>{t.drip.addToDrip}</div>
                {drips.map((d) => (
                  <button
                    key={d.id}
                    type="button"
                    disabled={busy}
                    className={`${ROW} truncate`}
                    onClick={() => act(() => run(enrollConversationInDrip, { ...id, dripId: d.id }, fmt(s.chatInDrip, { name: d.name }), s.chatNotInDrip))}
                  >
                    {d.name}
                  </button>
                ))}
              </>
            )}
          </div>
        </BottomSheet>
      )}

      {step === "assign" && canAssign && (
        <BottomSheet title={s.assign} onClose={close} onBack={() => setStep("main")}>
          <AssignLists
            members={members}
            departments={departments}
            agentId={agentId}
            departmentId={departmentId}
            busy={busy}
            onPick={pick}
          />
        </BottomSheet>
      )}

      {/* Asked first, as on the desktop header. Reopening is harmless, so it is not. */}
      {step === "resolve" && !readOnly && (
        <BottomSheet title={s.resolveAsk} onClose={close} onBack={() => setStep("main")}>
          <p className="px-1 pb-4 text-[14px] leading-relaxed text-[var(--color-muted)]">{s.resolveAskHint}</p>
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => setStep("main")}
              className="h-12 rounded-[10px] border border-[var(--color-border)] text-[14.5px] font-semibold text-[var(--color-ink)] active:bg-[var(--color-surface-2)] disabled:opacity-50"
            >
              {s.cancel}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => act(() => run(setConversationStatus, { ...id, status: "CLOSED" }, s.chatResolved))}
              className="h-12 rounded-[10px] bg-[var(--color-accent)] text-[14.5px] font-semibold text-white disabled:opacity-50"
            >
              {s.resolve}
            </button>
          </div>
        </BottomSheet>
      )}

      {step === "remind" && (
        <BottomSheet title={when ? s.remindSet.replace("{time}", when) : s.remindMe} onClose={close} onBack={() => setStep("main")}>
          <div className="flex flex-col">
            {remindChoices(s, remindAt).map(([choice, label]) => (
              <button
                key={choice}
                type="button"
                disabled={busy}
                className={choice === "clear" ? ROW.replace("--color-ink", "--color-danger") : ROW}
                onClick={() => remind(choice)}
              >
                {label}
              </button>
            ))}
          </div>
          <form
            className="mt-2 flex items-end gap-2 border-t border-[var(--color-border-subtle)] px-3 pt-3"
            onSubmit={(e) => {
              e.preventDefault();
              void remind(String(new FormData(e.currentTarget).get("choice") ?? ""));
            }}
          >
            <label className="min-w-0 flex-1 text-[12.5px] text-[var(--color-muted)]">
              {s.remindPick}
              {/* 16px: iOS zooms the page into a smaller field. */}
              <input
                type="datetime-local"
                name="choice"
                required
                className="mt-1 h-11 w-full min-w-0 rounded-[8px] border border-[var(--color-border)] bg-[var(--color-surface)] px-2.5 text-[16px] text-[var(--color-ink)]"
              />
            </label>
            <button type="submit" disabled={busy} className="h-11 shrink-0 rounded-[8px] bg-[var(--color-accent)] px-4 text-[14px] font-semibold text-white disabled:opacity-50">
              {s.remindPickSet}
            </button>
          </form>
        </BottomSheet>
      )}
    </>
  );
}

function Tile({
  icon,
  label,
  sub,
  strong = false,
  disabled = false,
  onClick,
}: {
  icon: React.ReactNode;
  label: string;
  sub?: string;
  strong?: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className={`flex min-h-[84px] min-w-0 flex-col items-center justify-center gap-1 rounded-[12px] border px-1.5 text-center disabled:opacity-50 ${
        strong
          ? "border-[var(--color-accent)] bg-[var(--color-accent)] text-white"
          : "border-[var(--color-border)] text-[var(--color-ink)] active:bg-[var(--color-surface-2)]"
      }`}
    >
      {icon}
      <span className="text-[13px] font-semibold leading-tight">{label}</span>
      {sub && <span className="w-full truncate text-[11px] text-[var(--color-muted)]">{sub}</span>}
    </button>
  );
}

/** Person or department, as a plain list: a dropdown inside a sheet closes when the phone's keyboard opens. */
function AssignLists({
  members,
  departments,
  agentId,
  departmentId,
  busy,
  onPick,
}: {
  members: Named[];
  departments: Named[];
  agentId: string | null;
  departmentId: string | null;
  busy: boolean;
  onPick: (field: "assignedAgentId" | "assignedDepartmentId", value: string) => void;
}) {
  const s = useShell().t.service;
  const [who, setWho] = useState<"agent" | "department">("agent");
  const [q, setQ] = useState("");
  const people = who === "agent";
  const list = people ? members : departments;
  const current = (people ? agentId : departmentId) ?? "";
  const term = q.trim().toLowerCase();
  const shown = [{ id: "", name: people ? s.unassignedOpt : s.none }, ...list].filter((x) => !term || (x.id && x.name.toLowerCase().includes(term)));

  return (
    // A fixed height, so the sheet does not jump as the list is searched.
    <div className="flex h-[60dvh] flex-col">
      <div className="grid shrink-0 grid-cols-2 gap-1 rounded-[10px] bg-[var(--color-surface-2)] p-1">
        {(["agent", "department"] as const).map((k) => (
          <button
            key={k}
            type="button"
            aria-pressed={who === k}
            onClick={() => {
              setWho(k);
              setQ("");
            }}
            className={`h-10 rounded-[8px] text-[13.5px] font-semibold ${
              who === k ? "bg-[var(--color-surface)] text-[var(--color-ink)] shadow-[var(--shadow-card)]" : "text-[var(--color-muted)]"
            }`}
          >
            {s[k]}
          </button>
        ))}
      </div>
      {list.length > 8 && (
        <label className="mt-2 flex h-11 shrink-0 items-center gap-2 rounded-[8px] border border-[var(--color-border)] px-2.5">
          <IconSearch width={16} height={16} className="shrink-0 text-[var(--color-faint)]" />
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder={s.findPerson}
            aria-label={s.findPerson}
            className="w-full min-w-0 bg-transparent text-[16px] text-[var(--color-ink)] outline-none"
          />
        </label>
      )}
      <div className="scroll-thin mt-1 min-h-0 flex-1 overflow-y-auto overscroll-contain">
        {shown.map((x) => {
          const on = x.id === current;
          return (
            <button
              key={x.id}
              type="button"
              disabled={busy}
              aria-pressed={on}
              onClick={() => onPick(people ? "assignedAgentId" : "assignedDepartmentId", x.id)}
              className={`${ROW} flex w-full items-center gap-2 ${on ? "font-semibold" : ""}`}
            >
              <span className="min-w-0 flex-1 truncate">{x.name}</span>
              {on && <IconCheck width={18} height={18} className="shrink-0 text-[var(--color-accent)]" />}
            </button>
          );
        })}
        {shown.length === 0 && <p className="p-6 text-center text-[13px] text-[var(--color-faint)]">{s.noOneFound}</p>}
      </div>
    </div>
  );
}
