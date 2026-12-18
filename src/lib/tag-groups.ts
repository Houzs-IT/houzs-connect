// Groups the Service inbox's tag list by the prefix before " · "
// ("Delivery · Awaiting Confirm" -> group "Delivery", label "Awaiting Confirm").
// A tag with no prefix goes under "Other". No imports: pinned by
// scripts/smoke-tag-groups.mjs without a DB.

export interface TagLike {
  id: string;
  name: string;
  color: string | null;
  companyId: string;
}

export interface TagGroup<T extends TagLike = TagLike> {
  /** Stable key (the prefix, or "Other"). */
  key: string;
  title: string;
  items: { tag: T; label: string }[];
}

const SEP = " · ";
const FIRST = ["Delivery", "Service", "Payment"];

export function splitTagName(name: string): { prefix: string | null; rest: string } {
  const i = name.indexOf(SEP);
  const prefix = i > 0 ? name.slice(0, i).trim() : "";
  const rest = i > 0 ? name.slice(i + SEP.length).trim() : name.trim();
  return prefix && rest ? { prefix, rest } : { prefix: null, rest: name.trim() };
}

/**
 * `suffixOf(companyId)` is only used when the visible tags belong to more than
 * one company (an inbox mixing companies that do not share a list); a shared
 * list is one company's rows, so nothing is suffixed.
 */
export function groupTags<T extends TagLike>(tags: T[], suffixOf: (companyId: string) => string): TagGroup<T>[] {
  const mixed = new Set(tags.map((t) => t.companyId)).size > 1;
  const byKey = new Map<string, TagGroup<T>>();
  for (const tag of tags) {
    const { prefix, rest } = splitTagName(tag.name);
    const key = prefix ?? "Other";
    let g = byKey.get(key);
    if (!g) byKey.set(key, (g = { key, title: key, items: [] }));
    const suffix = mixed ? suffixOf(tag.companyId) : "";
    g.items.push({ tag, label: suffix ? `${rest} · ${suffix}` : rest });
  }
  const rank = (k: string) => (FIRST.includes(k) ? FIRST.indexOf(k) : k === "Other" ? 1000 : 100);
  return [...byKey.values()]
    .sort((a, b) => rank(a.key) - rank(b.key) || a.title.localeCompare(b.title))
    .map((g) => ({ ...g, items: g.items.sort((a, b) => a.label.localeCompare(b.label)) }));
}
