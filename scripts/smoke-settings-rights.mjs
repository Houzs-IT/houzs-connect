// Settings changes need the settings right on the server, and a WhatsApp number
// id is digits only. Real server actions, real Postgres. Nothing reaches Meta.
//
//   DATABASE_URL='postgres://postgres:postgres@localhost:5432/postgres?sslmode=disable' node scripts/smoke-settings-rights.mjs

import { harness, counter } from "./lib/db-harness.mjs";

const h = await harness();
const { check, done } = counter();
const { client, id, mail } = h;

const forms = h.app("src/app/(app)/forms/actions.ts");
const templates = h.app("src/app/(app)/templates/actions.ts");
const numbers = h.app("src/app/(app)/settings/(center)/numbers/actions.ts");

let calls = 0;
globalThis.fetch = async () => {
  calls++;
  throw new Error("no network in this test");
};
process.env.WHATSAPP_WABA_ID = "1234567890";
process.env.WHATSAPP_TOKEN = "zztest-not-a-token";

try {
  await h.company("a");
  await h.member("manager", "a", "MANAGER");
  await h.member("admin", "a", "ADMIN");
  await h.member("boss", "a", "SUPER_ADMIN");
  await client`insert into connect.module_access (company_id, email, module, allowed) values (${id("a")}, ${mail("manager")}, 'settings', true), (${id("a")}, ${mail("admin")}, 'settings', true)`;
  await client`insert into connect.form (id, company_id, name, fields) values (${id("form")}, ${id("a")}, 'ZZTEST form', '[]'::jsonb)`;
  const row = async () => (await client`select name, status from connect.form where id = ${id("form")}`)[0];

  await h.as("manager");
  let r = await forms.updateForm(id("form"), "changed", []);
  check(!r.ok && /Manage settings/.test(r.error), "without Manage settings a form cannot be changed, and it says why");
  await forms.setFormStatus(id("form"), true);
  await forms.deleteForm(id("form"));
  const kept = await row();
  check(kept?.name === "ZZTEST form" && kept.status === "draft", "nor published nor deleted");
  r = await templates.saveBindingAction("zz_template", "en", []);
  check(!r.ok, "nor a template's fields saved");
  await h.as("admin");
  check((await forms.updateForm(id("form"), "changed", [])).ok === true && (await row()).name === "changed", "an admin still can");

  await h.as("boss");
  for (const bad of ["me/assigned_users", "1234567890?x=1", "../1", ""]) {
    r = await numbers.releaseFromCloudApi(bad);
    check(!r.ok && /not a WhatsApp number id/.test(r.error), `a number id that is not digits is refused (${bad || "empty"})`);
  }
  r = await numbers.assignNumberToCompany("me?fields=id", { kind: "company", companyId: id("a") });
  check(!r.ok && /not a WhatsApp number id/.test(r.error), "also when assigning");
  check(calls === 0, "and nothing is asked of Meta for it");
} finally {
  await client`delete from connect.form where id like ${h.T + "%"}`.catch(() => {});
  await h.cleanup();
}
done("smoke-settings-rights");
