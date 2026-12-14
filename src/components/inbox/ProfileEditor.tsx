"use client";

import { useState } from "react";
import { setContactStarred, updateContactProfile } from "@/app/(app)/contacts/actions";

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
  const [error, setError] = useState("");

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
        onClick={() => {
          setError("");
          setOpen((o) => !o);
        }}
        className={`rounded px-1.5 py-0.5 text-[11px] font-medium text-[var(--color-faint)] transition-[colors,opacity] ${open ? "" : "opacity-0 focus:opacity-100 group-hover/head:opacity-100"} hover:bg-[var(--color-surface-2)] hover:text-[var(--color-ink)]`}
      >
        {open ? "Close" : "Edit"}
      </button>

      {open && (
        <form
          action={async (fd) => {
            setBusy(true);
            setError("");
            const res = await updateContactProfile(fd);
            setBusy(false);
            if ("error" in res) setError(res.error);
            else setOpen(false);
          }}
          className="absolute left-0 right-0 top-full z-20 mx-4 mt-1 space-y-2 rounded-xl border border-[var(--color-border)] bg-[var(--color-surface)] p-3 text-left shadow-card"
        >
          <input type="hidden" name="contactId" value={contactId} />
          <div>
            <label className="text-[10.5px] uppercase tracking-wide text-[var(--color-faint)]">
              Name
            </label>
            <input
              name="name"
              defaultValue={name}
              placeholder="e.g. Wong — Dunlopillo, Penang"
              className="mt-0.5 w-full rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-2)] px-2 py-1.5 text-[12.5px] text-[var(--color-ink)] outline-none focus:border-[var(--color-accent)]"
            />
          </div>
          <div>
            <label className="text-[10.5px] uppercase tracking-wide text-[var(--color-faint)]">
              Email
            </label>
            <input
              name="email"
              type="email"
              defaultValue={email}
              placeholder="name@example.com"
              className="mt-0.5 w-full rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-2)] px-2 py-1.5 text-[12.5px] text-[var(--color-ink)] outline-none focus:border-[var(--color-accent)]"
            />
          </div>
          {phone !== undefined && (
            <div>
              <label className="text-[10.5px] uppercase tracking-wide text-[var(--color-faint)]">
                Phone
              </label>
              <input
                name="phone"
                type="tel"
                inputMode="tel"
                required
                defaultValue={`+${phone}`}
                placeholder="+60 12-345 6789"
                className="mt-0.5 w-full rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-2)] px-2 py-1.5 text-[12.5px] tabular-nums text-[var(--color-ink)] outline-none focus:border-[var(--color-accent)]"
              />
              <p className="mt-1 text-[10.5px] leading-snug text-[var(--color-faint)]">
                Start with the country code (+60 Malaysia, +65 Singapore, +62 Indonesia). Messages to this customer go to this number.
              </p>
            </div>
          )}
          {error && (
            <p role="alert" className="text-[11.5px] leading-snug text-[var(--color-danger)]">
              {error}
            </p>
          )}
          <button
            type="submit"
            disabled={busy}
            className="w-full rounded-lg bg-[var(--color-accent)] px-3 py-1.5 text-[12px] font-medium text-white disabled:opacity-60"
          >
            {busy ? "Saving…" : "Save"}
          </button>
        </form>
      )}
    </div>
  );
}
