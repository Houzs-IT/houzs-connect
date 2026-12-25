// Browser headers for the whole app, and a log row for every export.
//
//   DATABASE_URL='postgres://postgres:postgres@localhost:5432/postgres?sslmode=disable' node scripts/smoke-browser-headers.mjs

import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { harness, counter } from "./lib/db-harness.mjs";

const h = await harness();
const { check, done } = counter();
const { client, id } = h;

try {
  // ── headers ──
  const nextRequire = createRequire(createRequire(resolve(h.root, "package.json")).resolve("next/package.json"));
  const { pathToRegexp } = nextRequire("next/dist/compiled/path-to-regexp");
  const config = h.app("next.config.ts").default;
  const rules = config.headers ? await config.headers() : [];
  const headersFor = (path) =>
    Object.fromEntries(rules.filter((r) => pathToRegexp(r.source).test(path)).flatMap((r) => r.headers.map((x) => [x.key.toLowerCase(), x.value])));

  const page = headersFor("/inbox/abc");
  const policy = page["content-security-policy"] ?? "";
  check(/frame-ancestors 'self' /.test(policy) && !/\*(?!\.)/.test(policy), "a page may be shown inside only the group's own pages");
  check(policy.includes("https://*.houzscentury.com") && policy.includes("https://*.theconts.com") && !page["x-frame-options"], "the ERPs may still show it");
  check(headersFor("/")["x-content-type-options"] === "nosniff" && !!headersFor("/")["strict-transport-security"], "nosniff and https only");

  // A route that writes its own policy must not have the page's put over it.
  const own = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name === "route.ts" && /sandboxHeaders|mediaHeaders|Content-Security-Policy/.test(readFileSync(p, "utf8"))) own.push(p);
    }
  };
  walk(resolve(h.root, "src/app"));
  own.push(resolve(h.root, "src/app/api/mcp/oauth/authorize/route.ts"));
  const url = (f) => f.slice(resolve(h.root, "src/app").length).replace(/\/\([^)]+\)/g, "").replace(/\/route\.ts$/, "").replace(/\[[^\]]+\]/g, "x1");
  const clobbered = own.map(url).filter((u) => headersFor(u)["content-security-policy"] || headersFor(u)["referrer-policy"]);
  check(own.length >= 8 && clobbered.length === 0, `file and consent routes keep their own headers ${clobbered.join(" ")}`);

  // ── exports ──
  await h.company("a");
  await h.member("boss", "a", "SUPER_ADMIN");
  await h.as("boss");
  const rows = async (kind) => (await client`select detail from connect.audit_trail where table_name = 'export' and record_id = ${kind} and company_id = ${id("a")}`).map((r) => r.detail);
  const { GET } = h.app("src/app/(app)/payments/export/route.ts");
  const res = await GET();
  check(res.status === 200 && (await rows("payments")).length === 1, "a payments download leaves a log row");
  const { recordContactsExport } = h.app("src/app/(app)/contacts/actions.ts");
  if (recordContactsExport) await recordContactsExport(3);
  check((await rows("contacts"))[0]?.rows === 3, "so does a contacts download");
  const routes = ["campaigns/[id]/export", "dashboard/export", "payments/export", "inbox/[id]/export", "settings/(center)/billing/export"];
  check(routes.every((r) => /recordExport\(/.test(readFileSync(resolve(h.root, "src/app/(app)", r, "route.ts"), "utf8"))), "every download route records one");
} finally {
  await client`delete from connect.audit_trail where company_id like ${h.T + "%"}`.catch(() => {});
  await h.cleanup();
}
done("smoke-browser-headers");
