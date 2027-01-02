/**
 * A payment's amount as it comes out of the database, as a number.
 * connect.payment.amount is numeric(14,2), which Postgres hands to the Worker as
 * a string ("1234.50"); that reads as 1234.5 here, and a number stays itself.
 * Null, blank or anything that is not a figure is null. For what comes out of
 * raw SQL: a Drizzle select of `payment.amount` is already a number (see the
 * column in db/schema.ts).
 */
export function amountNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string" || !value.trim()) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * An amount of money as staff write it, or why it cannot be read. One reader for
 * every place a payment's amount is typed: "RM 1,200.50", "MYR 500", "RM. 500"
 * and "500" are clear. "1.5k", "-500", "1.200,50" and "12.345" are not, and are
 * refused rather than saved as another figure. So is anything of a billion or more. Blank is null (no amount yet).
 */
export function parseAmount(input: unknown): { ok: true; amount: number | null } | { ok: false; error: string } {
  const t = String(typeof input === "string" || typeof input === "number" ? input : "").normalize("NFKC").trim();
  if (!t) return { ok: true, amount: null };
  const m = /^(?:(?:rm|myr)\.?\s*)?(\d{1,3}(?:,\d{3}){1,2}|\d{1,9})(\.\d{1,2})?$/i.exec(t);
  if (!m) return { ok: false, error: `"${t.slice(0, 40)}" is not a clear amount. Write it in full, for example 1200.50 or RM 1,200.50.` };
  return { ok: true, amount: Number(m[1].replace(/,/g, "") + (m[2] ?? "")) };
}
