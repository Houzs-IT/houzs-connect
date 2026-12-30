"use client";

import { useState } from "react";
import { RowMenu } from "@/components/RowMenu";
import { useShell } from "@/components/shell/ShellProvider";
import { fmt } from "@/lib/i18n/dict";
import { LogInAs } from "./LogInAs";
import { RemoveAccess } from "./RemoveAccess";
import { SignOutPerson } from "./SignOutPerson";

/** What can be done with one person on the Team page. The dialogs live outside the menu, which closes when one opens. */
export function PersonMenu({ email, name, canLogInAs, canSignOut }: { email: string; name: string; canLogInAs: boolean; canSignOut: boolean }) {
  const L = useShell().t.set;
  const [open, setOpen] = useState<"as" | "out" | "remove" | null>(null);
  const done = () => setOpen(null);
  const items: { key: "as" | "out" | "remove"; label: string; danger?: boolean }[] = [
    ...(canLogInAs ? [{ key: "as" as const, label: L.logInAs }] : []),
    ...(canSignOut ? [{ key: "out" as const, label: L.signOutAll }] : []),
    { key: "remove", label: L.removeAccess, danger: true },
  ];
  return (
    <>
      <RowMenu
        label={fmt(L.personActions, { name })}
        width={200}
        triggerClassName="grid h-8 w-8 place-items-center rounded-[6px] text-[var(--color-muted)] hover:bg-[var(--color-surface-dim)] max-sm:h-11 max-sm:w-11"
      >
        {(close) =>
          items.map((i) => (
            <button
              key={i.key}
              type="button"
              role="menuitem"
              onClick={() => {
                close();
                setOpen(i.key);
              }}
              className={`w-full px-3 py-2 text-left text-[13px] max-sm:min-h-11 ${i.danger ? "text-[var(--color-danger)] hover:bg-[var(--color-danger-soft)]" : "text-[var(--color-ink)] hover:bg-[var(--color-surface-2)]"}`}
            >
              {i.label}
            </button>
          ))
        }
      </RowMenu>
      {open === "as" && <LogInAs email={email} name={name} onClose={done} />}
      {open === "out" && <SignOutPerson email={email} name={name} onClose={done} />}
      {open === "remove" && <RemoveAccess email={email} name={name} onClose={done} />}
    </>
  );
}
