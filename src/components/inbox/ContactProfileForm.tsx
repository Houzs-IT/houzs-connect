"use client";

import { useState } from "react";
import { updateContactProfile } from "@/app/(app)/contacts/actions";

const LABEL = "text-[10.5px] uppercase tracking-wide text-[var(--color-faint)]";
const INPUT =
  "mt-0.5 w-full rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-2)] px-2 py-1.5 text-[12.5px] text-[var(--color-ink)] outline-none focus:border-[var(--color-accent)]";

/**
 * The name / email / phone form behind "Edit", shared by the inbox profile
 * panel (ProfileEditor) and the Contacts page (EditContactButton) so the two
 * cannot drift: one set of fields, one action, one place a refused phone
 * number says why.
 */
export function ContactProfileForm({
  contactId,
  name,
  email,
  phone,
  onSaved,
  className = "",
}: {
  contactId: string;
  name: string;
  email: string;
  /** The number as stored (digits, country code first). Omit for a contact
   *  known only by a WhatsApp username: there is no number to correct. */
  phone?: string;
  onSaved: () => void;
  className?: string;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  return (
    <form
      action={async (fd) => {
        setBusy(true);
        setError("");
        const res = await updateContactProfile(fd);
        setBusy(false);
        if ("error" in res) setError(res.error);
        else onSaved();
      }}
      className={`space-y-2 rounded-xl border border-[var(--color-border)] bg-[var(--color-surface)] p-3 text-left shadow-card ${className}`}
    >
      <input type="hidden" name="contactId" value={contactId} />
      <div>
        <label className={LABEL}>Name</label>
        <input name="name" defaultValue={name} placeholder="e.g. Wong — Dunlopillo, Penang" className={INPUT} />
      </div>
      <div>
        <label className={LABEL}>Email</label>
        <input name="email" type="email" defaultValue={email} placeholder="name@example.com" className={INPUT} />
      </div>
      {phone !== undefined && (
        <div>
          <label className={LABEL}>Phone</label>
          <input
            name="phone"
            type="tel"
            inputMode="tel"
            required
            defaultValue={`+${phone}`}
            placeholder="+60 12-345 6789"
            className={`${INPUT} tabular-nums`}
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
  );
}
