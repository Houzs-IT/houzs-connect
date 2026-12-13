// The write catalog ratchet (owner 2026-12-13). Every write the app has must
// have exactly one entry in src/lib/mcp/write-catalog.ts, or CI fails:
//   - every export of every "use server" module under src/app, and
//   - every POST / PUT / PATCH / DELETE handler of every route.ts.
// Also: every offered (normal / high) entry has exactly one binding in
// write-registry.ts and no excluded entry has one; the bindings call the very
// export the entry names; docs/mcp-write-catalog.csv matches the catalog
// (regenerate with `node scripts/smoke-mcp-write-catalog.mjs --write`).
// No DB, no network.

import { readFileSync, readdirSync, statSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { register as registerCjs } from "tsx/cjs/api";
import { register as registerEsm } from "tsx/esm/api";

registerCjs();
registerEsm();

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const appDir = resolve(root, "src/app");
let n = 0;
function assert(cond, msg) {
  n++;
  if (!cond) throw new Error(`ASSERT FAILED: ${msg}`);
}

function files(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...files(p));
    else if (/\.(ts|tsx)$/.test(name)) out.push(p);
  }
  return out;
}
const rel = (p) => relative(appDir, p).split(sep).join("/");

// ── what the code has ──
const found = new Map(); // key -> description
for (const f of files(appDir)) {
  const src = readFileSync(f, "utf8");
  if (/^\s*["']use server["']/.test(src)) {
    const names = [...src.matchAll(/^export\s+(?:async\s+)?(?:function\s*\*?\s*|const\s+|let\s+)(\w+)/gm)].map((m) => m[1]);
    for (const m of src.matchAll(/^export\s*\{([^}]*)\}/gm)) for (const part of m[1].split(",")) if (part.trim() && !/^type\s/.test(part.trim())) names.push(part.trim().split(/\s+as\s+/).pop());
    for (const fn of names) found.set(`action:${rel(f)}#${fn}`, "server action");
  }
  if (/[\\/]route\.ts$/.test(f)) {
    const path = "/" + rel(dirname(f)).replace(/\([^)]*\)\//g, "");
    for (const m of src.matchAll(/^export\s+(?:async\s+)?(?:function|const)\s+(POST|PUT|PATCH|DELETE)\b/gm)) found.set(`${m[1]} ${path}`, "route");
    for (const m of src.matchAll(/^export\s*\{([^}]*)\}/gm)) for (const part of m[1].split(",")) {
      const name = part.trim().split(/\s+as\s+/).pop();
      if (/^(POST|PUT|PATCH|DELETE)$/.test(name)) found.set(`${name} ${path}`, "route");
    }
  }
}

// ── what the catalog lists ──
// tsx may hand a TypeScript module back as CommonJS (its exports under default).
const load = async (p) => {
  const m = await import(p);
  return m.default && Object.keys(m).length === 1 ? m.default : m;
};
const cat = await load("../src/lib/mcp/write-catalog.ts");
const { WRITE_CATALOG } = cat;
const keyOf = (e) => (e.kind === "route" ? `${e.method} ${e.path}` : e.path);
const listed = new Map();
for (const e of WRITE_CATALOG) {
  assert(!listed.has(keyOf(e)), `one entry per write: ${keyOf(e)} is listed twice`);
  listed.set(keyOf(e), e);
}
const ids = new Set();
for (const e of WRITE_CATALOG) {
  assert(!ids.has(e.id), `action ids are unique: ${e.id}`);
  ids.add(e.id);
  assert(/^[a-z][a-z0-9_]*$/.test(e.id), `snake_case id: ${e.id}`);
  assert(["normal", "high", "excluded"].includes(e.tier), `tier: ${e.id}`);
  assert(e.summary && e.permission, `summary and permission: ${e.id}`);
  if (e.tier === "excluded") assert(!!e.reason, `an excluded entry says why: ${e.id}`);
  else assert(!e.reason, `only excluded entries carry a reason: ${e.id}`);
  for (const [k, v] of Object.entries(e.body)) assert(/^(id|ids|text|str|email|num|bool|obj|arr|enum:[A-Za-z0-9_|]+)!?$/.test(v), `body shape ${e.id}.${k}: ${v}`);
  if (e.target) assert(e.target in e.body, `the target key is in the body: ${e.id}`);
}

const missing = [...found.keys()].filter((k) => !listed.has(k));
assert(missing.length === 0, `every write has a catalog entry — add these to src/lib/mcp/write-catalog.ts:\n  ${missing.join("\n  ")}`);
const stale = [...listed.keys()].filter((k) => !found.has(k));
assert(stale.length === 0, `every catalog entry is a real write — remove or fix:\n  ${stale.join("\n  ")}`);

// ── the bindings ──
const regSrc = readFileSync(resolve(root, "src/lib/mcp/write-registry.ts"), "utf8");
const bindingIds = [...regSrc.matchAll(/^\s{2}(\w+): async \(/gm)].map((m) => m[1]);
const bound = new Set(bindingIds);
assert(bound.size === bindingIds.length, "one binding per id");
for (const e of WRITE_CATALOG) {
  if (e.tier === "excluded") assert(!bound.has(e.id), `an excluded entry has no binding: ${e.id}`);
  else assert(bound.has(e.id), `an offered entry has a binding in write-registry.ts: ${e.id}`);
}
for (const b of bound) assert(ids.has(b), `a binding names a catalog entry: ${b}`);
// The binding calls the very export the entry names (its module loader and function name).
const loaders = Object.fromEntries([...regSrc.matchAll(/^const (\w+) = \(\) => import\("@\/app\/([^"]+)"\);/gm)].map((m) => [m[1], m[2]]));
for (const e of WRITE_CATALOG.filter((x) => x.tier !== "excluded")) {
  const line = regSrc.split("\n").find((l) => l.startsWith(`  ${e.id}: async (`));
  const block = regSrc.slice(regSrc.indexOf(`  ${e.id}: async (`)).split("\n  },\n")[0].split(/\n  \w+: async \(/)[0];
  if (e.kind === "server_action") {
    const [file, fn] = e.path.slice("action:".length).split("#");
    const m = (line + block).match(/\(await (\w+)\(\)\)\.(\w+)\(/);
    assert(m, `binding shape: ${e.id}`);
    assert(loaders[m[1]] && `${loaders[m[1]]}.ts` === file, `${e.id} loads ${file} (got ${loaders[m[1]]})`);
    assert(m[2] === fn, `${e.id} calls ${fn} (got ${m[2]})`);
  } else {
    const routeFile = `@/app${e.path.replace(/^\/api/, "/api")}/route`;
    assert(block.includes(`import("${routeFile}")`) && block.includes(`.${e.method}(`), `${e.id} calls ${e.method} of ${routeFile}`);
  }
}
// The registry is the ONLY bridge to the server actions: no other connector module imports one
// (statically or with import()), and the registry imports nothing but server actions and route handlers.
const isServerModule = (spec) => {
  if (!spec.startsWith("@/app/")) return false;
  const base = resolve(root, "src", spec.slice(2));
  const f = [base + ".ts", base + ".tsx", resolve(base, "index.ts")].find((c) => existsSync(c));
  return !!f && /^\s*["']use server["']/.test(readFileSync(f, "utf8"));
};
for (const f of files(resolve(root, "src/lib/mcp"))) {
  const src = readFileSync(f, "utf8");
  const specs = [...src.matchAll(/(?:from\s+|import\(\s*)["']([^"']+)["']/g)].map((m) => m[1]);
  if (f.endsWith("write-registry.ts")) {
    for (const sp of specs.filter((x) => x.startsWith("@/app/"))) assert(isServerModule(sp) || /\/route$/.test(sp), `write-registry.ts imports only server actions and route handlers: ${sp}`);
    assert(!/^import\s+(?!type\b)[^;]*from\s+["']@\/app\//m.test(src), "write-registry.ts loads the app modules lazily (import()), never statically");
    continue;
  }
  const bad = specs.filter(isServerModule);
  assert(bad.length === 0, `${relative(root, f)} imports no server action (only write-registry.ts does): ${bad.join(", ")}`);
}

// Only the registry runs an action as a member (lib/acting-member.ts runAsMember).
const callers = files(resolve(root, "src")).filter((f) => /\brunAsMember\(/.test(readFileSync(f, "utf8"))).map((f) => relative(root, f).split(sep).join("/"));
assert(callers.sort().join() === ["src/lib/acting-member.ts", "src/lib/mcp/write-registry.ts"].join(), `only write-registry.ts calls runAsMember (${callers.join(", ")})`);

// ── counts and the CSV inventory ──
const c = cat.catalogCounts();
assert(c.total === found.size && c.serverActions + c.routes === c.total, "counts add up");
assert(c.normal + c.high + c.excluded === c.total, "tiers add up");
const esc = (v) => {
  const s = v === undefined || v === null ? "" : typeof v === "string" ? v : Array.isArray(v) ? v.join(" ") : JSON.stringify(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const cols = ["id", "kind", "method", "path", "module", "tier", "effect", "summary", "permission", "body", "target", "read", "open_world", "reason"];
const csv =
  [cols.join(",")]
    .concat(
      WRITE_CATALOG.map((e) =>
        [e.id, e.kind, e.method, e.path, e.module, e.tier, e.effect, e.summary, e.permission, Object.entries(e.body).map(([k, v]) => `${k}:${v}`).join(" "), e.target, e.read, e.openWorld ? "yes" : "", e.reason]
          .map(esc)
          .join(",")
      )
    )
    .join("\n") + "\n";
const csvPath = resolve(root, "docs/mcp-write-catalog.csv");
if (process.argv.includes("--write")) writeFileSync(csvPath, csv);
assert(existsSync(csvPath) && readFileSync(csvPath, "utf8") === csv, "docs/mcp-write-catalog.csv matches the catalog (run: node scripts/smoke-mcp-write-catalog.mjs --write)");

const per = Object.entries(c.perModule)
  .sort()
  .map(([m, v]) => `${m} ${v.normal}/${v.high}/${v.excluded}`)
  .join(", ");
// Owner rule + security review round 2: nothing that reaches a customer, and
// nothing high risk, is completed from the chat. Every offered entry that sends
// is either an AI reply draft (approved on the chat by its agent or a
// supervisor) or high tier (approved by its proposer on /ai-actions); the confirm
// path sends both there (catalog-actions confirmChange).
const rules = await load("../src/lib/ai-draft-rules.ts");
for (const e of cat.WRITE_CATALOG) {
  if (e.tier === "excluded" || e.effect !== "send") continue;
  assert(rules.needsInAppApproval(e.id, {}) || e.tier === "high", `a send to a contact needs in-app approval: ${e.id}`);
}
for (const id of rules.DRAFTED_ACTIONS) assert(cat.catalogEntry(id) && cat.catalogEntry(id).effect === "send", `an AI reply draft is a catalog send: ${id}`);
// Review round 2 MED: publishing automations, auto-replies, templates and opt-ins are high (approved in the app).
for (const id of ["save_automation_graph", "save_auto_replies", "submit_template", "edit_template", "set_contact_marketing_opt_in", "start_conversation"]) {
  assert(cat.catalogEntry(id)?.tier === "high", `${id} is high tier (in-app approval)`);
}
const caSrc = readFileSync(resolve(root, "src/lib/mcp/catalog-actions.ts"), "utf8");
assert(/needsInAppApproval\(e\.id, changes\) \|\| e\.tier === "high"/.test(caSrc), "confirm_action routes every in-app-approval entry away from the run");

console.log(`smoke-mcp-write-catalog: ok (${n} assertions) — ${c.total} writes: ${c.serverActions} server actions + ${c.routes} routes; normal ${c.normal}, high ${c.high}, excluded ${c.excluded}; bound ${bound.size}`);
console.log(`  per module (normal/high/excluded): ${per}`);
