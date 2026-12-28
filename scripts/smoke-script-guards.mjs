// Re-review of #277: the database smokes refuse anything but a throwaway local
// Postgres, and refuse live WhatsApp sending, before they touch anything.
// Runs each guarded script with a URL that cannot be a real database
// (db.invalid, RFC 6761) or a local port nothing listens on. Every variable
// that matters is passed, so a .dev.vars (read only for unset ones) cannot
// change the outcome. No database or network is used.

import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

let n = 0;
function assert(cond, msg) {
  n++;
  if (!cond) throw new Error(`ASSERT FAILED: ${msg}`);
}

const root = fileURLToPath(new URL("..", import.meta.url));
const run = (script, env) => {
  const r = spawnSync(process.execPath, [fileURLToPath(new URL(`./${script}`, import.meta.url))], {
    cwd: root, // tsx reads the @/ path aliases from tsconfig.json here
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
    encoding: "utf8",
    timeout: 60_000,
  });
  return { code: r.status, out: `${r.stdout}\n${r.stderr}` };
};

{
  for (const script of ["smoke-trigger.mjs", "smoke-inbound-flows.mjs", "smoke-status-order.mjs", "smoke-houzs-login.mjs", "smoke-member-login.mjs"]) {
    const remote = run(script, { DATABASE_URL: "postgres://zztest:zztest@db.invalid:5432/postgres?sslmode=disable" });
    assert(remote.code !== 0 && /Refusing a non-localhost database \(db\.invalid\)/.test(remote.out), `${script} refuses a non-localhost DATABASE_URL (${remote.out.slice(0, 200)})`);
  }
  // The two that run the engine, and so would send.
  for (const script of ["smoke-trigger.mjs", "smoke-inbound-flows.mjs"]) {
    const live = run(script, { DATABASE_URL: "postgres://zztest:zztest@127.0.0.1:1/postgres?sslmode=disable", WHATSAPP_MODE: "LIVE" });
    assert(live.code !== 0 && /Refusing WHATSAPP_MODE=LIVE/.test(live.out), `${script} refuses WHATSAPP_MODE=LIVE (${live.out.slice(0, 200)})`);
    const liveLower = run(script, { DATABASE_URL: "postgres://zztest:zztest@127.0.0.1:1/postgres?sslmode=disable", WHATSAPP_MODE: " live " });
    assert(liveLower.code !== 0 && /Refusing WHATSAPP_MODE=LIVE/.test(liveLower.out), `${script}: in any case or spacing`);
  }
}

console.log(`smoke-script-guards: ok (${n} assertions)`);
