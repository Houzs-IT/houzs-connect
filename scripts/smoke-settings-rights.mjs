// Settings changes need the settings right on the server, and a WhatsApp number
// id is digits only. The actions and the download behind the Settings pages ask
// for the Settings module themselves (a page layout does not protect them): an
// owner / admin without it is refused, one with it still gets through, and a
// Super Admin always does and can tick it for an owner. Real server actions,
// real Postgres. Nothing reaches Meta.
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

  // An owner or admin without the Settings module: the pages are closed to them,
  // and so is everything behind the pages.
  const set = "src/app/(app)/settings/(center)";
  const profile = h.app(`${set}/numbers/profile-actions.ts`);
  const billing = h.app(`${set}/billing/export/route.ts`);
  const autoReplies = h.app(`${set}/auto-replies/actions.ts`);
  const autoAssign = h.app(`${set}/auto-assign/actions.ts`);
  const integrations = h.app(`${set}/integrations/actions.ts`);
  const sync = h.app(`${set}/sync-actions.ts`);
  const roles = h.app(`${set}/roles/actions.ts`);
  const team = h.app(`${set}/team/actions.ts`);
  const photos = h.app(`${set}/team/photo-actions.ts`);
  const staging = h.app(`${set}/team/staging-login-actions.ts`);
  const access = h.app(`${set}/access/actions.ts`);
  h.env.CONNECT_STAGING = "1";

  await h.member("owner", "a", "OWNER");
  await h.member("bare", "a", "ADMIN");
  await client`insert into connect.role_permission (company_id, role, capability, allowed) values (${id("a")}, 'ADMIN', 'manageSys', true)`;
  const PHONE = String(Date.now()).slice(-13);
  await client`insert into connect.channel (id, company_id, display_name, phone, phone_number_id) values (${id("ch")}, ${id("a")}, 'ZZTEST number', ${"+" + PHONE}, ${PHONE})`;

  // Meta, answering every question with an empty success.
  globalThis.fetch = async () => {
    calls++;
    return new Response(JSON.stringify({ success: true, currency: "MYR", data: [] }), { headers: { "content-type": "application/json" } });
  };
  const csv = () => billing.GET(new Request("http://zz.localhost/settings/billing/export"));
  const blank = { about: "x", address: "", description: "", email: "", websites: [], vertical: "" };
  const replies = { welcomeEnabled: false, welcomeText: "", welcomeAfterHours: 24, awayEnabled: false, awayText: "", hours: {}, awayRepeatHours: 12 };

  for (const who of ["owner", "bare"]) {
    await h.as(who);
    const before = calls;
    for (const [what, fn] of [
      ["release", () => numbers.releaseFromCloudApi(PHONE)],
      ["send a code", () => numbers.sendVerificationCode(PHONE, "SMS")],
      ["verify", () => numbers.confirmVerificationCode(PHONE, "123456")],
      ["register", () => numbers.registerForCloudApi(PHONE, "123456")],
      ["read the profile", () => profile.loadBusinessProfile(PHONE)],
      ["change the profile", () => profile.saveBusinessProfile(PHONE, blank)],
      ["change the photo", () => { const f = new FormData(); f.set("phoneId", PHONE); return profile.uploadBusinessPhoto(f); }],
      ["change the display name", () => profile.submitDisplayName(PHONE, "ZZTEST name")],
    ]) {
      const no = await fn();
      check(!no.ok && /owner or admin/.test(no.error), `${who} without Settings cannot ${what} (${no.error})`);
    }
    check((await numbers.fetchNumbers()).permitted === false, `${who}: nor list the numbers`);
    check((await csv()).status === 403, `${who}: nor download the billing`);
    check((await autoReplies.saveAutoReplies(replies)).ok === false, `${who}: nor change the automatic replies`);
    check((await autoAssign.saveAutoAssign(true, null)).ok === false, `${who}: nor auto-assignment`);
    check((await integrations.testReceiptAi()) === null, `${who}: nor test the receipt AI`);
    check((await sync.syncFromErp()).kind === "notAllowed", `${who}: nor sync from the ERP`);
    check((await team.fetchTeam()).permitted === false, `${who}: nor read the Team list`);
    check((await team.removeAccess(mail("manager"))).ok === false, `${who}: nor remove a person`);
    check((await photos.removePhotoFor(mail("manager"))).error === "forbidden", `${who}: nor change their photo`);
    check((await staging.createStagingLogin({ email: mail("new"), name: "ZZ", role: "AGENT" })).ok === false, `${who}: nor make a sign-in`);
    check(calls === before, `${who}: and nothing was asked of Meta`);
  }
  await h.as("bare");
  check((await roles.setPermission("AGENT", "reports", true)).ok === false, "nor change roles, even with Manage system");
  check((await client`select active from connect.member where id = ${id("manager")}`)[0].active === true, "the person is still there");

  // With the Settings module, the same people get through.
  await h.as("admin");
  check((await numbers.releaseFromCloudApi(PHONE)).ok === true, "an admin with Settings still releases their company's number");
  check((await numbers.fetchNumbers()).permitted === true, "and lists the numbers");
  const got = await csv();
  check(got.status === 200 && /^Month,Company/.test((await got.text()).replace(/^\uFEFF/, "")), `and downloads the billing (${got.status})`);
  check((await autoReplies.saveAutoReplies(replies)).ok === true, "and saves the automatic replies");
  check((await autoAssign.saveAutoAssign(false, null)).ok === true, "and auto-assignment");
  check((await team.fetchTeam()).permitted === true, "and reads the Team list");
  check((await roles.setPermission("AGENT", "reports", true)).ok === true, "and, with Manage system, changes roles");

  // An owner is never stuck: a Super Admin has every module with nothing saved,
  // and ticks Settings for them on Settings → Access.
  await h.as("boss");
  check((await csv()).status === 200, "a Super Admin downloads the billing with no tick saved");
  const tick = new FormData();
  tick.set("email", mail("owner"));
  tick.set("module", "settings");
  tick.set("on", "0");
  check((await access.toggleModule(tick)).ok === true, "and gives an owner the Settings module");
  await h.as("owner");
  check((await csv()).status === 200 && (await team.fetchTeam()).permitted === true, "who then has it");
} finally {
  for (const t of ["auto_reply", "auto_assign"]) await client.unsafe(`delete from connect.${t} where company_id like $1`, [h.T + "%"]).catch(() => {});
  await client`delete from connect.form where id like ${h.T + "%"}`.catch(() => {});
  await h.cleanup();
}
done("smoke-settings-rights");
