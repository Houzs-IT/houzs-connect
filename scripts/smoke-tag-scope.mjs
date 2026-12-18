// Pure smoke (no DB, no network) for "tags follow another company"
// (company.tag_owner_company_id, src/lib/tag-scope.ts).
//   - the helper: owner or itself, one query, cached per request, safe when the
//     column is not there yet;
//   - source pins: no tag read or write is scoped by the viewer's/contact's own
//     company any more, and the inbox toggle guard compares against the owner.

import fs from "node:fs";
import path from "node:path";
import { register as registerCjs } from "tsx/cjs/api";
import { register as registerEsm } from "tsx/esm/api";

registerCjs();
registerEsm();

let n = 0;
function assert(cond, msg) {
  n++;
  if (!cond) throw new Error(`ASSERT FAILED: ${msg}`);
}

const { tagCompanyId, tagCompanyIds } = await import("../src/lib/tag-scope.ts");

// A fake db: execute() returns the company rows asked for and counts calls.
function fakeDb(owners, { fail = false } = {}) {
  const db = { calls: 0 };
  db.execute = async (q) => {
    db.calls++;
    if (fail) throw new Error('column "tag_owner_company_id" does not exist');
    const text = JSON.stringify(q);
    return Object.keys(owners)
      .filter((id) => text.includes(`"${id}"`) || text.includes(id))
      .map((id) => ({ id, owner: owners[id] }));
  };
  return db;
}

// ── the helper ──
const db = fakeDb({ "co-2990": "co-hc", "co-hc": null, "co-hookka": null });
assert((await tagCompanyId(db, "co-2990")) === "co-hc", "a company that follows another resolves to its owner");
assert((await tagCompanyId(db, "co-hc")) === "co-hc", "the owner resolves to itself");
assert((await tagCompanyId(db, "co-hookka")) === "co-hookka", "a company with no owner resolves to itself");
assert((await tagCompanyId(db, "co-unknown")) === "co-unknown", "an unknown company resolves to itself");
const before = db.calls;
await tagCompanyId(db, "co-2990");
await tagCompanyId(db, "co-2990");
assert(db.calls === before, "a resolved company is cached for the request");

const db2 = fakeDb({ a: "z", b: null, c: "z" });
const m = await tagCompanyIds(db2, ["a", "b", "c", "a"]);
assert(m.get("a") === "z" && m.get("b") === "b" && m.get("c") === "z", "the batch variant resolves each company");
assert(db2.calls === 1, "the batch variant is one query");
await tagCompanyIds(db2, ["a", "b"]);
assert(db2.calls === 1, "the batch variant reuses the cache");

const origWarn = console.warn;
console.warn = () => {};
const broken = fakeDb({}, { fail: true });
assert((await tagCompanyId(broken, "co-2990")) === "co-2990", "without the column every company keeps its own tags (old behaviour)");
console.warn = origWarn;

// ── source pins ──
const root = new URL("../src/", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const files = [];
(function walk(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p);
    else if (/\.(ts|tsx)$/.test(e.name)) files.push(p);
  }
})(root);
// A tag read/write scoped by the viewer's or contact's own company is the bug.
const bad = /\b(?:tag|tagTable)\.companyId,\s*(?:me|c|convo\.contact)\.companyId|\b(?:tag|tagTable)\.companyId,\s*companyId\b/;
for (const f of files) {
  const src = fs.readFileSync(f, "utf8");
  assert(!bad.test(src), `${path.relative(root, f)} scopes tags by the viewer's own company; use tagCompanyId()`);
}

const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const actions = read("src/app/actions.ts");
assert(
  /tagRow\.companyId !== \(await tagCompanyId\(db, contactRow\.companyId\)\)/.test(actions),
  "the inbox toggle guard compares the tag with the contact's tag owner, not the contact's company"
);
const apply = read("src/lib/automation/stage-apply.ts");
assert(/eq\(tagTable\.companyId, tagCo\)/.test(apply) && /companyId: await tagCompanyId\(db, companyId\)/.test(apply), "stage-apply writes and reads the owner's tags");
const sweep = read("src/lib/automation/stage-sweep.ts");
assert(/companyId: contactTable\.companyId/.test(sweep), "the stage clock acts for the contact's company, not the tag's");
const settings = read("src/app/(app)/settings/(center)/actions.ts");
assert(/values\(\{ companyId: tagCo, name, color \}\)/.test(settings), "adding a tag from a follower writes the owner's list");
assert(/eq\(tag\.companyId, await tagCompanyId\(c\.db, c\.companyId\)\)/.test(settings), "deleting a tag still has the company predicate, on the owner's id");
const tagActions = read("src/app/(app)/contacts/tag-actions.ts");
assert(/companyId: tagCo,/.test(tagActions) && /eq\(tag\.companyId, tagCo\)\)\);/.test(tagActions), "create/rename keep the company predicate on the owner's id");
assert(read("src/db/migrations/0038_company_tag_owner.sql").includes("-- REVERSAL:"), "the migration documents its reversal");

console.log(`smoke-tag-scope: ${n} assertions passed`);
