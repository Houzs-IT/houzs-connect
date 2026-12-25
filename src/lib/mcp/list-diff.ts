import { say } from "./words";

type Obj = Record<string, unknown>;
const s = (v: unknown): string => (v === undefined || v === null ? "" : String(v));
// The database hands keys back in its own order: that is not a change.
const sorted = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(sorted) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted((v as Obj)[k])])) : v;

const POSITION = new Set(["x", "y"]);

/** What was added, removed and changed between two lists, one line each (where a step sits on the canvas is not a change). */
export function listDiff(word: string, was: Obj[], will: Obj[], key: (x: Obj) => string): string[] {
  // Two with one key are two lines, never one hiding the other.
  const byKey = (list: Obj[]) => {
    const m = new Map<string, Obj>();
    for (const x of list) {
      if (!x || typeof x !== "object") continue;
      const k = key(x) || "(no id)";
      let at = k;
      for (let i = 2; m.has(at); i++) at = `${k} (${i})`;
      m.set(at, x);
    }
    return m;
  };
  const a = byKey(was);
  const b = byKey(will);
  const content = (x: Obj) => sorted(Object.fromEntries(Object.entries(x).filter(([k]) => !POSITION.has(k) && k !== "id" && k !== "from" && k !== "to" && k !== "branch"))) as Obj;
  const same = (x: Obj) => JSON.stringify(content(x));
  // A person reads these on a card: the screens' words, never the stored JSON.
  const shown = (x: Obj) => {
    const { data, ...rest } = content(x);
    delete rest.type;
    return say({ ...rest, ...(data as Obj | undefined) });
  };
  const label = (k: string, x: Obj) => `${word} ${k}${x.type ? ` (${say(s(x.type), "type")})` : ""}`;
  const out: string[] = [];
  for (const [k, x] of a) if (!b.has(k)) out.push(`${label(k, x)}: taken out`);
  for (const [k, x] of b) {
    const y = a.get(k);
    if (!y) out.push(`${label(k, x)}: added ${shown(x)}`);
    else if (same(y) !== same(x)) out.push(`${label(k, x)}: ${shown(y)} → ${shown(x)}`);
  }
  return out.length ? out : [`${word}s: no change`];
}
