// One row of the audit trail in words a person reads: what happened, to which record, and each field before and after. Pure.
import { fmt, type Dict } from "@/lib/i18n/dict";

type Obj = Record<string, unknown>;
export type TrailWords = Dict["trail"];
/** Ids the page can name: staff, departments, companies, WhatsApp numbers. */
export type Names = ReadonlyMap<string, string>;

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;
/** One of the database's own ids: no spaces, long, mixed. Says nothing to a person beyond "which one". */
// A template name such as hc_order_reminder_1 is words, not an id.
const ID = /^(?![a-z]+(_[a-z0-9]+)+$)(?=[^ ]*\d)[A-Za-z0-9_-]{16,}$/;
const CODE = /^([A-Z]+(_[A-Z]+)*|(pending|approved|rejected)(_[a-z]+)+)$/;

export const when = (v: string | Date, locale: string) =>
  new Date(v).toLocaleString(locale, { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false, timeZone: "Asia/Kuala_Lumpur" });

const spaced = (k: string) => {
  const w = k.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/_/g, " ").toLowerCase().trim();
  return w ? w[0].toUpperCase() + w.slice(1) : k;
};

export const fieldWords = (w: TrailWords, key: string) => w.fields[key] ?? spaced(key);
export const actionWords = (w: TrailWords, action: string) => w.actions[action] ?? spaced(action).toLowerCase();
export const tableWords = (w: TrailWords, table: string) => w.tables[table] ?? spaced(table).toLowerCase();

const shortId = (w: TrailWords, id: string) => fmt(w.idEnd, { id: id.slice(-6) });

export function valueWords(w: TrailWords, v: unknown, names: Names, locale: string, depth = 0): string {
  if (v === null || v === undefined || v === "") return w.empty;
  if (typeof v === "boolean") return v ? w.yes : w.no;
  if (typeof v === "number") return String(v);
  if (typeof v === "string") {
    const known = names.get(v);
    if (known) return known;
    if (ISO.test(v) && !Number.isNaN(Date.parse(v))) return when(v, locale);
    if (ID.test(v)) return shortId(w, v);
    if (CODE.test(v)) return spaced(v);
    return v;
  }
  if (depth > 0) return w.changedOnly;
  const parts = Array.isArray(v)
    ? v.map((x) => valueWords(w, x, names, locale, depth + (typeof x === "object" ? 1 : 0)))
    : Object.entries(v as Obj).filter(([, x]) => x !== null && x !== "").map(([k, x]) => `${fieldWords(w, k)}: ${valueWords(w, x, names, locale, depth + 1)}`);
  return parts.length ? parts.join(", ") : w.empty;
}

const cut = (s: string) => (s.length > 160 ? `${s.slice(0, 157)}…` : s);
export const shown = (w: TrailWords, v: unknown, names: Names, locale: string) => cut(valueWords(w, v, names, locale));

/** The record a row is about: its own name when it has one, else the parts of its id a person can read. */
export function recordWords(w: TrailWords, recordId: string | null, row: Obj | null, names: Names): string {
  for (const k of ["name", "title", "email", "order_ref", "reference_no", "phone"]) {
    const v = row?.[k];
    if (typeof v === "string" && v.trim()) return cut(v.trim());
  }
  if (!recordId) return "";
  const parts = recordId.split(":").map((p) => names.get(p) ?? (ID.test(p) || /^m-/.test(p) ? null : CODE.test(p) || /^[a-z]+(_[a-z]+)+$/.test(p) ? spaced(p) : p));
  const readable = parts.filter((p): p is string => !!p);
  return readable.length ? readable.join(" · ") : shortId(w, recordId);
}
