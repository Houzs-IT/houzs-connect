// Sign-in tries are limited: per sign-in at the two-step code, and per network
// address across accounts. The app's own login action, real Postgres; the other
// ERP is a stand-in.
//
//   DATABASE_URL='postgres://postgres:postgres@localhost:5432/postgres?sslmode=disable' node scripts/smoke-signin-tries.mjs

import { harness, counter } from "./lib/db-harness.mjs";

const h = await harness({ env: { HOOKKA_LOGIN_URL: "https://hookka.example.test", HOOKKA_LOGIN_KEY: "zz" } });
const { check, done } = counter();
const { client } = h;
// A fresh address each run: the count looks back 15 minutes.
const ip = `zz-${h.T}`;
h.reqHeaders["cf-connecting-ip"] = ip;
h.reqHeaders.host = "hookka.localhost";
// The Houzs ERP is asked first who has an account there: nobody here has.
const { STAFF_TABLES_DDL } = h.app("src/lib/staging-logins.ts");
const [{ had }] = await client`select to_regclass('public.users') is not null as had`;
for (const ddl of STAFF_TABLES_DDL) await client.unsafe(ddl);

let asked = 0;
globalThis.fetch = async () => {
  asked++;
  return Response.json({ error: "That code is not right." }, { status: 401 });
};
const { login } = h.app("src/app/login/actions.ts");
const form = (o) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(o)) f.set(k, v);
  return f;
};
const code = (challenge) => login({}, form({ system: "hookka", challenge, code: "000000" }));

try {
  // ── the code step for a Hookka account ──
  const challenge = `${h.T}-challenge`;
  for (let i = 0; i < 5; i++) await code(challenge);
  check(asked === 5, "five codes are checked for one sign-in");
  const sixth = await code(challenge);
  check(asked === 5 && /Too many wrong codes/.test(sixth.error ?? ""), "the sixth is not, and it says to start again");
  await code(`${h.T}-another`);
  check(asked === 6, "a new sign-in starts again");

  // ── one address, many accounts ──
  for (let i = 0; i < 50; i++) {
    await client`insert into connect.audit_trail (table_name, action, record_id, actor_kind, detail)
      values ('auth', 'sign_in_failed', ${h.mail(`x${i}`)}, 'system', ${JSON.stringify({ ip })}::jsonb)`;
  }
  asked = 0;
  let r = await login({}, form({ email: h.mail("new"), password: "x" }));
  check(asked === 0 && /Too many attempts/.test(r.error ?? ""), "fifty failures from one address stop it before any password is checked");
  r = await code(`${h.T}-third`);
  check(asked === 0 && /Too many attempts/.test(r.error ?? ""), "at the code step too");
  h.reqHeaders["cf-connecting-ip"] = `${ip}-other`;
  await login({}, form({ email: h.mail("new"), password: "x" }));
  check(asked === 1, "another address is not affected");
} finally {
  await client`delete from connect.houzs_code_attempt where key like ${"x:hookka:%"}`.catch(() => {});
  // Left behind, the tables would end the sessions of every later test that shares this database.
  if (!had) await client`drop table if exists public.users, public.roles cascade`.catch(() => {});
  await h.cleanup();
}
done("smoke-signin-tries");
