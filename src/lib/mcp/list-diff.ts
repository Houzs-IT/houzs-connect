type Obj = Record<string, unknown>;
const s = (v: unknown): string => (v === undefined || v === null ? "" : String(v));
// The database hands keys back in its own order: that is not a change.
const sorted = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(sorted) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted((v as Obj)[k])])) : v;

const POSITION = new Set(["x", "y"]);

/** What was added, removed and changed between two lists, one line each (where a step sits on the canvas is not a change). */
export function listDiff(word: string, was: Obj[], will: Obj[], key: (x: Obj) => string): string[] {
  const a = new Map(was.map((x) => [key(x), x]));
  const b = new Map(will.map((x) => [key(x), x]));
  const say = (x: Obj) => JSON.stringify(sorted(Object.fromEntries(Object.entries(x).filter(([k]) => !POSITION.has(k) && k !== "id" && k !== "from" && k !== "to" && k !== "branch"))));
  const label = (k: string, x: Obj) => `${word} ${k}${x.type ? ` (${s(x.type)})` : ""}`;
  const out: string[] = [];
  for (const [k, x] of a) if (!b.has(k)) out.push(`${label(k, x)}: taken out`);
  for (const [k, x] of b) {
    const y = a.get(k);
    if (!y) out.push(`${label(k, x)}: added ${say(x)}`);
    else if (say(y) !== say(x)) out.push(`${label(k, x)}: ${say(y)} → ${say(x)}`);
  }
  return out.length ? out : [`${word}s: no change`];
}
