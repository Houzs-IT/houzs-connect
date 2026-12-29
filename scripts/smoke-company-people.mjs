// A follow-up series stays inside the contact's own company, and the Team list
// and staff photos show the people of the companies the reader works for. The
// first Super Admin is not named from the app. Real handlers, real Postgres.
//
//   DATABASE_URL='postgres://postgres:postgres@localhost:5432/postgres?sslmode=disable' node scripts/smoke-company-people.mjs

import { harness, counter } from "./lib/db-harness.mjs";

const h = await harness();
const { check, done } = counter();
const { client, id, mail } = h;

const { enrollContactInDrip, advanceDueDripEnrollments } = h.app("src/lib/drip.ts");
const { fetchTeam, setRoleForm } = h.app("src/app/(app)/settings/(center)/team/actions.ts");
const photo = h.app("src/app/api/member-photo/[id]/route.ts");

try {
  await h.company("a");
  await h.company("b");
  await h.member("admin", "a", "ADMIN");
  await client`insert into connect.module_access (company_id, email, module, allowed) values (${id("a")}, ${mail("admin")}, 'settings', true)`;
  await h.member("mate", "a", "AGENT");
  await h.member("stranger", "b", "AGENT");
  await h.member("boss", "b", "SUPER_ADMIN");
  await h.app("src/db/ensure-drip.ts").ensureDripTables(h.db);
  await client`insert into connect.channel (id, company_id, display_name, phone) values (${id("ch")}, ${id("a")}, 'ZZTEST', '60000000001')`;
  await client`insert into connect.contact (id, company_id, name, phone) values (${id("mine")}, ${id("a")}, 'ZZTEST', '60000000002'), (${id("other")}, ${id("b")}, 'ZZTEST', '60000000003')`;
  await client`insert into connect.drip_campaign (id, company_id, name, status, channel_id) values (${id("drip")}, ${id("a")}, 'ZZTEST', 'live', ${id("ch")})`;
  await client`insert into connect.drip_step (id, drip_id, position, after_amount, after_unit, template_name) values (${id("step")}, ${id("drip")}, 0, 1, 'minutes', 'zz_hello')`;

  // ── follow-up series ──
  check((await enrollContactInDrip(h.db, id("drip"), id("other"))) === "not_found", "another company's contact cannot be put on a series");
  check((await enrollContactInDrip(h.db, id("drip"), id("mine"))) === "enrolled", "its own contact still can");
  // One that is already on it from before is not sent.
  await client`insert into connect.drip_enrollment (id, drip_id, contact_id, current_step, status, next_run_at) values (${id("old")}, ${id("drip")}, ${id("other")}, 0, 'active', now() - interval '1 minute')`;
  await advanceDueDripEnrollments();
  const [{ n }] = await client`select count(*)::int as n from connect.conversation where contact_id = ${id("other")}`;
  check(n === 0, "and nothing goes to it");

  // ── the Team list and photos ──
  await h.as("admin");
  let team = await fetchTeam();
  const seen = (t) => t.people.map((p) => p.email);
  check(seen(team).includes(mail("mate")) && !seen(team).includes(mail("stranger")), "an admin sees the people of their own companies only");
  check(team.companies.some((c) => c.id === id("a")) && !team.companies.some((c) => c.id === id("b")), "and only those companies");
  const get = (who) => photo.GET(new Request("http://zz.localhost/x"), { params: Promise.resolve({ id: id(who) }) });
  await h.app("src/db/ensure-member-photo.ts").ensureMemberPhotoTable(h.db);
  await client`insert into connect.member_photo (email, data) values (${mail("stranger")}, 'AAAA'), (${mail("mate")}, 'AAAA')`;
  check((await get("stranger")).status === 404, "nor another company's photos");
  check((await get("mate")).status === 200, "a colleague's photo still shows");
  await h.as("boss");
  team = await fetchTeam();
  check(seen(team).includes(mail("mate")) && seen(team).includes(mail("stranger")), "a Super Admin sees everyone");
  check((await get("mate")).status === 200, "and every photo");

  // ── nobody names themself Super Admin ──
  await client`update connect.member set role = 'ADMIN' where role::text = 'SUPER_ADMIN' and id like 'zztest%'`;
  await h.as("admin");
  const form = new FormData();
  form.set("email", mail("admin"));
  form.set("role", "SUPER_ADMIN");
  form.set("was", "ADMIN");
  await setRoleForm(form);
  const [{ role }] = await client`select role::text as role from connect.member where id = ${id("admin")}`;
  check(role === "ADMIN", "an admin cannot make themself Super Admin, even when there is none yet");
} finally {
  await client`delete from connect.member_photo where email like ${h.T + "%"}`.catch(() => {});
  await h.cleanup();
}
done("smoke-company-people");
