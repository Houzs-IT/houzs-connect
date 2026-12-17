"use client";

// The thread header's two buttons. They used to be the "Assigned agent" and
// "Status" dropdowns halfway down the right panel; handing a conversation on
// and finishing it are the two things an agent does to almost every thread, so
// they sit next to the customer's name now.

import { useActionState, useEffect, useRef, useState } from "react";
import { assignConversation, setConversationStatus } from "@/app/actions";
import { setChatReminder } from "@/app/(app)/inbox/actions";
import { useShell } from "@/components/shell/ShellProvider";
import { SearchableSelect } from "@/components/SearchableSelect";

type Named = { id: string; name: string };

const selectCls =
  "h-[34px] w-full rounded-[8px] border border-[var(--color-border)] bg-[var(--color-surface)] px-2.5 text-[12.5px] text-[var(--color-ink)] outline-none focus:border-[var(--color-accent)] focus:shadow-[0_0_0_3px_var(--color-accent-ring)]";

export const secondaryBtn =
  "flex h-[34px] items-center whitespace-nowrap rounded-[8px] border border-[var(--color-border)] bg-[var(--color-surface)] px-3.5 text-[13px] font-semibold text-[var(--color-ink)] transition-colors hover:border-[var(--color-border-strong)] hover:bg-[var(--color-surface-2)]";
export const primaryBtn =
  "flex h-[34px] items-center whitespace-nowrap rounded-[8px] bg-[var(--color-accent)] px-3.5 text-[13px] font-semibold text-white shadow-[var(--shadow-primary)] transition-colors hover:bg-[var(--color-accent-hi)]";

/** A header popover: closes on a click outside or Escape. */
function usePopover() {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);
  return { open, setOpen, ref };
}

export function AssignButton({
  conversationId,
  agentId,
  departmentId,
  members,
  departments,
}: {
  conversationId: string;
  agentId: string | null;
  departmentId: string | null;
  members: Named[];
  departments: Named[];
}) {
  const { t } = useShell();
  const s = t.service;
  const { open, setOpen, ref } = usePopover();

  return (
    <div ref={ref} className="relative">
      <button type="button" aria-expanded={open} onClick={() => setOpen((o) => !o)} className={secondaryBtn}>
        {s.assign}
      </button>
      {open && (
        <div className="absolute right-0 z-30 mt-1 flex w-64 flex-col gap-3 rounded-[12px] border border-[var(--color-border)] bg-[var(--color-surface)] p-3 shadow-[var(--shadow-popover)]">
          <form action={assignConversation} className="flex flex-col gap-1.5">
            <input type="hidden" name="conversationId" value={conversationId} />
            <label className="text-[12px] font-semibold text-[var(--color-ink)]">{s.agent}</label>
            <SearchableSelect
              name="assignedAgentId"
              defaultValue={agentId ?? ""}
              submitOnChange
              aria-label={s.agent}
              className={selectCls}
              options={[
                { value: "", label: s.unassignedOpt },
                ...members.map((m) => ({ value: m.id, label: m.name })),
              ]}
            />
          </form>
          <form action={assignConversation} className="flex flex-col gap-1.5">
            <input type="hidden" name="conversationId" value={conversationId} />
            <label className="text-[12px] font-semibold text-[var(--color-ink)]">{s.department}</label>
            <SearchableSelect
              name="assignedDepartmentId"
              defaultValue={departmentId ?? ""}
              submitOnChange
              aria-label={s.department}
              className={selectCls}
              options={[
                { value: "", label: s.none },
                ...departments.map((d) => ({ value: d.id, label: d.name })),
              ]}
            />
          </form>
        </div>
      )}
    </div>
  );
}

/** Resolve closes the conversation; on a closed one the same spot reopens it. */
export function ResolveButton({ conversationId, closed }: { conversationId: string; closed: boolean }) {
  const { t } = useShell();
  return (
    <form action={setConversationStatus}>
      <input type="hidden" name="conversationId" value={conversationId} />
      <input type="hidden" name="status" value={closed ? "OPEN" : "CLOSED"} />
      <button type="submit" className={closed ? secondaryBtn : primaryBtn}>
        {closed ? t.service.reopen : t.service.resolve}
      </button>
    </form>
  );
}

/** "Remind me": the signed-in member's own reminder on this chat (src/lib/chat-reminder.ts). */
export function RemindButton({ conversationId, remindAt }: { conversationId: string; remindAt: string | null }) {
  const { t } = useShell();
  const s = t.service;
  const { open, setOpen, ref } = usePopover();
  const [reminder, reminderAction] = useActionState(setChatReminder, { failed: false, saved: 0 });
  useEffect(() => {
    if (reminder.saved) setOpen(false);
  }, [reminder.saved, setOpen]);
  const choices: [string, string][] = [
    ["1h", s.remindIn1h],
    ["tomorrow", s.remindTomorrow],
    ["3d", s.remindIn3d],
    ...(remindAt ? [["clear", s.remindClear] as [string, string]] : []),
  ];
  const when = remindAt
    ? new Date(remindAt).toLocaleString("en-MY", { timeZone: "Asia/Kuala_Lumpur", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })
    : null;

  return (
    <div ref={ref} className="relative">
      <button type="button" aria-expanded={open} aria-haspopup="menu" onClick={() => setOpen((o) => !o)} className={secondaryBtn}>
        {when ? s.remindSet.replace("{time}", when) : s.remindMe}
      </button>
      {open && (
        <div role="menu" className="absolute right-0 z-30 mt-1 flex w-56 flex-col rounded-[12px] border border-[var(--color-border)] bg-[var(--color-surface)] p-1 shadow-[var(--shadow-popover)]">
          {choices.map(([choice, label]) => (
            <form key={choice} action={reminderAction}>
              <input type="hidden" name="conversationId" value={conversationId} />
              <input type="hidden" name="choice" value={choice} />
              <button
                type="submit"
                role="menuitem"
                className={`w-full rounded-[8px] px-2.5 py-2 text-left text-[13px] hover:bg-[var(--color-surface-2)] ${choice === "clear" ? "text-[var(--color-muted)]" : "text-[var(--color-ink)]"}`}
              >
                {label}
              </button>
            </form>
          ))}
          <form action={reminderAction} className="mt-1 flex flex-col gap-1 border-t border-[var(--color-border)] px-1.5 pt-2 pb-1">
            <input type="hidden" name="conversationId" value={conversationId} />
            <label className="text-[12px] text-[var(--color-muted)]">
              {s.remindPick}
              <input
                type="datetime-local"
                name="choice"
                required
                className={`${selectCls} mt-1`}
              />
            </label>
            <button type="submit" className={secondaryBtn}>
              {s.remindPickSet}
            </button>
            {reminder.failed && (
              <p role="alert" className="text-[12px] text-[var(--color-danger)]">{s.remindFailed}</p>
            )}
          </form>
        </div>
      )}
    </div>
  );
}
