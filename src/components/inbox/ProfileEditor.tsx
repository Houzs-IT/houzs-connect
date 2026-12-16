"use client";

import { useState } from "react";
import { setContactStarred } from "@/app/(app)/contacts/actions";
import { ContactProfileForm } from "./ContactProfileForm";

/**
 * Edit the customer's name, email and phone number, and star them — Seampify's "Edit" and the
 * favourite on the profile panel.
 *
 * Naming matters more here than it looks: a WhatsApp contact often arrives with
 * no name at all (the webhook carries a profile name only when the customer has
 * set one, and a username account carries none), so the inbox falls back to the
 * raw identifier. Being able to type "Wong — Dunlopillo, Penang" is what turns
 * the rail from a list of numbers into a list of people.
 */
export function ProfileEditor({
  contactId,
  name,
  email,
  phone,
  starred,
}: {
  contactId: string;
  name: string;
  email: string;
  /** The number as stored (digits, country code first). Omit for a contact
   *  known only by a WhatsApp username: there is no number to correct. */
  phone?: string;
  starred: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  return (
    <div className="flex items-center justify-center gap-1">
      <form
        action={async (fd) => {
          setBusy(true);
          await setContactStarred(fd);
          setBusy(false);
        }}
      >
        <input type="hidden" name="contactId" value={contactId} />
        <input type="hidden" name="starred" value={starred ? "0" : "1"} />
        <button
          type="submit"
          disabled={busy}
          aria-pressed={starred}
          title={starred ? "Starred — click to unstar" : "Star this customer"}
          className={`rounded px-1 text-[13px] leading-none transition-colors disabled:opacity-50 ${
            starred
              ? "text-[var(--color-warning)]"
              : "text-[var(--color-faint)] hover:text-[var(--color-ink)]"
          }`}
        >
          {starred ? "★" : "☆"}
        </button>
      </form>

      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className={`rounded px-1.5 py-0.5 text-[11px] font-medium text-[var(--color-faint)] transition-[colors,opacity] ${open ? "" : "opacity-0 focus:opacity-100 group-hover/head:opacity-100"} hover:bg-[var(--color-surface-2)] hover:text-[var(--color-ink)]`}
      >
        {open ? "Close" : "Edit"}
      </button>

      {open && (
        <ContactProfileForm
          contactId={contactId}
          name={name}
          email={email}
          phone={phone}
          onSaved={() => setOpen(false)}
          className="absolute left-0 right-0 top-full z-20 mx-4 mt-1"
        />
      )}
    </div>
  );
}
