"use client";

import { useState } from "react";
import { ContactProfileForm } from "@/components/inbox/ContactProfileForm";

/**
 * "Edit" on the Contacts page's detail panel: name, email and phone number, in
 * place. It used to be a link into the customer's conversation, which left a
 * contact with no conversation yet (or a wrong number, so no message ever
 * arrived) with nowhere to be corrected.
 */
export function EditContactButton({
  contactId,
  name,
  email,
  phone,
  label,
  closeLabel,
}: {
  contactId: string;
  name: string;
  email: string;
  phone?: string;
  label: string;
  closeLabel: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="flex h-9 flex-1 items-center justify-center rounded-[8px] border border-[var(--color-border)] text-[13px] font-semibold text-[var(--color-ink)] hover:bg-[var(--color-surface-2)]"
      >
        {open ? closeLabel : label}
      </button>
      {open && (
        <ContactProfileForm
          contactId={contactId}
          name={name}
          email={email}
          phone={phone}
          onSaved={() => setOpen(false)}
          className="absolute left-4 right-4 top-full z-20 -mt-2"
        />
      )}
    </>
  );
}
