// Shared setup for smokes that run the app's own route handlers and server
// actions against a throwaway localhost Postgres. Only the cookie jar,
// redirect() and the Worker bindings are stand-ins. ZZTEST rows only, removed
// by cleanup(). Nothing is sent.

import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { register as registerCjs } from "tsx/cjs/api";

export async function harness({ env = {} } = {}) {
  registerCjs();
  const require = createRequire(import.meta.url);
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set (a throwaway localhost Postgres).");
  const host = new URL(url).hostname;
  if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(host)) throw new Error(`Refusing a non-localhost database (${host}).`);
  process.env.WHATSAPP_MODE = "DEMO";
  process.env.WHATSAPP_WABA_ID = "";
  const SECRET = "zztest-session-secret";
  const bindings = { DATABASE_URL: url, SESSION_SECRET: SECRET, WHATSAPP_MODE: "DEMO", ...env };
  globalThis[Symbol.for("__cloudflare-context__")] = { env: bindings };

  const jar = new Map();
  const reqHeaders = { host: "zz.localhost" };
  const stub = (name, exports) => {
    const path = require.resolve(name);
    require.cache[path] = { id: path, filename: path, loaded: true, exports };
  };
  stub("next/headers", {
    cookies: async () => ({ get: (k) => (jar.has(k) ? { name: k, value: jar.get(k) } : undefined), has: (k) => jar.has(k), set: (k, v) => void jar.set(k, v), delete: (k) => void jar.delete(k) }),
    headers: async () => new Headers(reqHeaders),
  });
  stub("next/navigation", {
    redirect: (to) => { throw Object.assign(new Error("redirect"), { to }); },
    notFound: () => { throw Object.assign(new Error("notFound"), { notFound: true }); },
  });
  stub("next/cache", { revalidatePath: () => {}, unstable_cache: (f) => f, revalidateTag: () => {} });

  const app = (p) => require(resolve(root, p));
  const { scriptDb } = app("scripts/_env.ts");
  const { db: plain, sql: client } = scriptDb();
  const { migrate } = await import("drizzle-orm/postgres-js/migrator");
  await migrate(plain, { migrationsFolder: resolve(root, "src/db/migrations"), migrationsSchema: "connect", migrationsTable: "__drizzle_migrations" });
  const { getDb } = app("src/db/client.ts");
  const db = getDb();
  await app("src/db/ensure-audit-trail.ts").ensureAuditTrail(db);
  await app("src/db/ensure-access.ts").ensureAccessTables(db);
  const auth = app("src/lib/erp-auth.ts");

  const T = `zztest${Date.now().toString(36)}${Math.floor(Math.random() * 1e3)}`;
  const id = (s) => `${T}_${s}`;
  const mail = (s) => `${T}-${s}@example.test`;

  return {
    require,
    root,
    app,
    db,
    client,
    env: bindings,
    jar,
    reqHeaders,
    T,
    id,
    mail,
    async company(key) {
      await client`insert into connect.company (id, name, slug) values (${id(key)}, ${`ZZTEST ${key} ${T}`}, ${id(key)})`;
      return id(key);
    },
    async member(key, companyKey, role) {
      await client`insert into connect.member (id, company_id, name, email, role) values (${id(key)}, ${id(companyKey)}, ${`ZZTEST ${key}`}, ${mail(key)}, ${role})`;
      return id(key);
    },
    async as(key) {
      jar.clear();
      jar.set(auth.SESSION_COOKIE, await auth.signSession(id(key), SECRET));
    },
    async cleanup() {
      const like = `${T}%`;
      for (const q of [
        "delete from connect.payment where contact_id like $1",
        "delete from connect.message where conversation_id like $1",
        "delete from connect.note where conversation_id like $1",
        "delete from connect.conversation where id like $1 or contact_id like $1",
        "delete from connect.drip_enrollment where contact_id like $1",
        "delete from connect.drip_step where id like $1",
        "delete from connect.drip_campaign where id like $1",
        "delete from connect.contact where id like $1 or company_id like $1",
        "delete from connect.module_access where company_id like $1",
        "delete from connect.role_permission where company_id like $1",
        "delete from connect.member where id like $1",
        "delete from connect.channel where id like $1",
        "delete from connect.company where id like $1",
      ]) await client.unsafe(q, [like]).catch(() => {});
      await client.end();
      await db.$client?.end?.().catch?.(() => {});
    },
  };
}

export function counter() {
  let n = 0;
  const failed = [];
  return {
    check(cond, msg) {
      n++;
      if (!cond) failed.push(msg);
    },
    done(name) {
      if (failed.length) {
        for (const m of failed) console.error(`FAILED: ${m}`);
        console.error(`${name}: ${failed.length} of ${n} checks failed`);
        process.exit(1);
      }
      console.log(`${name}: all ${n} checks passed`);
      process.exit(0);
    },
  };
}
