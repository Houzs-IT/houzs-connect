// A flow with a "Send template" step nobody chose a template on: it does not go live,
// and one that was live already never sends an empty message. The app's own server
// actions and engine, real Postgres. WhatsApp is in DEMO: nothing is sent.
//   - publishing, switching on and bringing an old version back are refused on the
//     server, in words; a draft is always saved;
//   - the engine sends nothing, ends the run there, and says so in the run's log, in the
//     chat, in the alert and on the waiting lists; the customer still gets a welcome;
//   - a step with a template, or with words of its own, works as it did;
//   - the panel's list: approved templates this company works with, its own fields and
//     mapping, and nothing for somebody without the right.
// What the panel saves is held in scripts/smoke-template-step.mjs.
//
//   DATABASE_URL='postgres://postgres:postgres@localhost:5432/postgres?sslmode=disable' node scripts/smoke-template-publish.mjs

import { eq } from "drizzle-orm";
import { harness, counter } from "./lib/db-harness.mjs";

const h = await harness();
const { check, done } = counter();
const { client, db, id } = h;
const same = (got, want, msg) => check(JSON.stringify(got) === JSON.stringify(want), `${msg}: ${JSON.stringify(got)} (want ${JSON.stringify(want)})`);

const act = h.app("src/app/(app)/automations/actions.ts");
const { resendMessage } = h.app("src/app/(app)/logs/actions.ts");
const { startRun, resumeRun } = h.app("src/lib/automation/engine.ts");
const { handleInboundMessage } = h.app("src/lib/automation/dispatch.ts");
const { getAutomationProgress, getAutomationEvents } = h.app("src/lib/automation/progress.ts");
const { noticesSince } = h.app("src/lib/notifications.ts");
const { setTemplateOwnerOverride } = h.app("src/lib/whatsapp/templateOwnerStore.ts");
const { ensureTemplateBindingTable } = h.app("src/db/ensure-template-binding.ts");
const { waitingSince } = h.app("src/lib/waiting.ts");
const { conversation } = h.app("src/db/schema.ts");
const { demoTemplates } = h.app("src/lib/whatsapp/demo-templates.ts");
const { DICTS } = h.app("src/lib/i18n/dict.ts");
const words = DICTS.en.flow;

// Trigger → Send template → a mark on the contact, so it shows whether the run went on.
const flow = (data, branch) => ({
  layout: "tb",
  nodes: [
    { id: "start", type: "trigger", data: {} },
    { id: "send", type: "send_template", data },
    { id: "after", type: "set_attribute", data: { key: "zz_after", value: "reached" } },
  ],
  edges: [{ from: "start", to: "send" }, { from: "send", to: "after", ...(branch ? { branch } : {}) }],
});
const chosen = { templateName: "balance_due_notice", templateLang: "en", templateParams: ["{full_name}", "{ref_1}", "{email}"], message: "Dear {full_name}, order {ref_1}, {email}." };
const missing = flow({});

try {
  await h.company("a");
  await h.company("b");
  await client`update connect.company set code = 'HOUZS' where id = ${id("a")}`;
  for (const [key, co, role] of [["boss", "a", "ADMIN"], ["agent", "a", "AGENT"], ["foreign", "b", "ADMIN"]]) await h.member(key, co, role);
  // Automations is granted per person (lib/module-access.ts), not by role.
  await client`insert into connect.module_access (company_id, email, module, allowed) values (${id("a")}, ${h.mail("boss")}, 'automations', true)`;
  await client`insert into connect.channel (id, company_id, display_name, phone, is_default) values (${id("ch")}, ${id("a")}, 'ZZTEST', '60000000001', true)`;

  const make = async (key, graph, enabled = false, trigger = "WEBHOOK") => {
    await client`insert into connect.automation (id, company_id, channel_id, name, trigger_type, trigger_config, graph, enabled, status)
      values (${id(key)}, ${id("a")}, ${id("ch")}, ${`ZZTEST ${key}`}, ${trigger}, '{}'::jsonb, ${JSON.stringify(graph)}::text::jsonb, ${enabled}, ${enabled ? "PUBLISHED" : "DRAFT"})`;
    return id(key);
  };
  const row = async (key) => (await client`select enabled, status, version, graph from connect.automation where id = ${id(key)}`)[0];
  const templateOf = async (key) => (await row(key)).graph.nodes.find((n) => n.id === "send").data.templateName ?? null;
  await h.as("boss");

  // ── 1. Going live is refused, in words; a draft is saved ──
  const f1 = await make("f1", flow({}));
  let r = await act.saveAutomationGraph(f1, missing, { publish: true });
  same([r.ok, r.version, r.steps], [false, null, ["send"]], "publishing without a template is refused, and says which step");
  check(r.error === words.noTemplate.replace("{n}", "1"), `in the screen's own words: ${r.error}`);
  same([(await row("f1")).enabled, (await row("f1")).version], [false, 1], "nothing was saved and the flow is not live");

  r = await act.saveAutomationGraph(f1, missing, { publish: false });
  check(r.ok && r.version === 2 && !(await row("f1")).enabled, "saving it as a draft works");
  r = await act.saveAutomationGraph(f1, missing);
  check(r.ok && r.version === 3, "and so does a plain save of a flow that is off");

  r = await act.setAutomationEnabled(f1, true);
  check(!r.ok && r.error === words.noTemplate.replace("{n}", "1") && !(await row("f1")).enabled, "the switch on the list is refused the same way");

  const two = flow({ message: "words, no template" });
  two.nodes.push({ id: "send2", type: "send_template", data: { templateName: " " } });
  r = await act.saveAutomationGraph(f1, two, { publish: true });
  same(r.steps, ["send", "send2"], "every such step is named, words without a template included");

  r = await act.saveAutomationGraph(f1, flow(chosen), { publish: true });
  check(r.ok && (await row("f1")).enabled && (await templateOf("f1")) === "balance_due_notice", "with a template chosen it goes live");

  // ── 2. A flow that is live already ──
  r = await act.saveAutomationGraph(f1, missing, { publish: true });
  check(!r.ok && (await templateOf("f1")) === "balance_due_notice", "a live flow does not lose its template: the version customers get stays");
  r = await act.saveAutomationGraph(f1, missing);
  check(!r.ok && (await row("f1")).enabled, "nor by a save that leaves it live");
  const old = (await act.listAutomationVersions(f1)).find((v) => v.label === "Saved as draft");
  check(!!old, "the draft from before is in its history");
  r = await act.restoreAutomationVersion(f1, old.id);
  check(!r.ok && r.error === words.noTemplateRestore.replace("{n}", "1") && (await templateOf("f1")) === "balance_due_notice", `bringing that version back while it is live is refused: ${r.error}`);
  r = await act.setAutomationEnabled(f1, false);
  check(r.ok && !(await row("f1")).enabled, "switching off is never refused");
  r = await act.restoreAutomationVersion(f1, old.id);
  check(r.ok && (await templateOf("f1")) === null && !(await row("f1")).enabled, "switched off, the old version comes back");
  await make("f2", missing, true);
  r = await act.saveAutomationGraph(id("f2"), missing, { publish: false });
  check(r.ok && !(await row("f2")).enabled, "a live flow without a template can still be saved as a draft, which stops it");
  r = await act.setAutomationEnabled(id("f2"), false);
  check(r.ok, "or switched off");

  // ── 3. Not everybody ──
  await h.as("agent");
  check(!(await act.saveAutomationGraph(f1, flow(chosen), { publish: true })).ok && !(await row("f1")).enabled, "an agent cannot publish");
  same(await act.listStepTemplates(), { ok: false }, "and is given no list");
  await h.as("foreign");
  check(!(await act.setAutomationEnabled(f1, true)).ok, "nor can another company");
  h.jar.clear();
  same(await act.listStepTemplates(), { ok: false }, "signed out: no list");

  // ── 4. The panel's list ──
  await ensureTemplateBindingTable(db);
  await client`insert into connect.contact_field (id, company_id, key, name) values (${id("cf1")}, ${id("a")}, 'ref_1', 'ZZ Order'), (${id("cf2")}, ${id("a")}, 'email', 'ZZ own email'), (${id("cf3")}, ${id("b")}, 'zz_foreign', 'ZZ Foreign')`;
  const bind = (key, co, bindings) => client`insert into connect.template_binding (id, company_id, template_name, language, bindings)
    values (${id(key)}, ${id(co)}, 'balance_due_notice', 'en', ${JSON.stringify(bindings)}::text::jsonb)`;
  await bind("tb1", "a", [{ index: 1, source: "builtin", key: "full_name" }]);
  await bind("tb2", "b", [{ index: 1, source: "literal", value: "FOREIGN" }]);
  await setTemplateOwnerOverride("promo_oct_clearance", "THECONTS");
  await setTemplateOwnerOverride("balance_due_notice", "2990");
  await h.as("boss");
  const list = await act.listStepTemplates();
  check(list.ok && list.connected, "the list is read");
  const names = list.templates.map((t) => t.name);
  const approved = demoTemplates().filter((t) => t.status === "APPROVED").map((t) => t.name);
  same([...names].sort(), approved.filter((x) => x !== "promo_oct_clearance").sort(), "approved ones only, and not the other company's");
  const get = (name) => list.templates.find((t) => t.name === name);
  same([get("balance_due_notice").owner.kind, names.at(-1)], ["other", "balance_due_notice"], "a brand managed together with this one is offered last, and marked");
  same(get("balance_due_notice").bindings.map((b) => [b.index, b.source, b.key]), [[1, "builtin", "full_name"]], "with this company's saved mapping");
  check(get("showroom_promo").headerFileMissing && !get("delivery_date_confirm").headerFileMissing, "a picture template without its file is marked");
  same(get("delivery_date_confirm").quickReplies, ["Confirm Date", "Change Date"], "and the buttons come with it");
  const keys = list.fields.map((f) => f.key);
  check(keys.includes("ref_1") && !keys.includes("zz_foreign"), "this company's contact fields, not another's");
  check(keys.filter((k) => k === "email").length === 1 && list.fields.find((f) => f.key === "email").builtin, "a field named like a built-in one is offered once, as the one that is really filled");

  // ── 5. The engine: a flow that was live without a template ──
  const customer = async (key, extra = {}) => {
    await client`insert into connect.contact (id, company_id, name, phone, email, attributes) values (${id(key)}, ${id("a")}, ${`Zed ${key}`}, ${`6000000${Math.floor(1e5 + Math.random() * 9e5)}`}, ${extra.email ?? null}, ${JSON.stringify({ ref_1: "ZZ-1" })}::text::jsonb)`;
    await client`insert into connect.conversation (id, channel_id, contact_id, status) values (${id(`cv-${key}`)}, ${id("ch")}, ${id(key)}, 'OPEN')`;
    return id(key);
  };
  const outOf = (key) => client`select id, type, status, body, is_bot, wa_message_id, interactive_payload as payload from connect.message where conversation_id = ${id(`cv-${key}`)} and direction = 'OUT' order by created_at`;
  const runOf = async (runId) => (await client`select status, cursor_node_id as cursor, resume_at, log from connect.automation_run where id = ${runId}`)[0];
  const reached = async (key) => (await client`select attributes ->> 'zz_after' as v from connect.contact where id = ${id(key)}`)[0].v === "reached";
  const from = new Date(Date.now() - 60_000);

  for (const [key, data] of [["empty", {}], ["blank", { templateName: "", message: "  ", buttons: [{ id: "Yes", label: "Yes" }] }]]) {
    await make(`live-${key}`, flow(data), true);
    await customer(key);
    const run = await startRun(id(`live-${key}`), id(key));
    const after = await runOf(run.id);
    same([after.status, after.cursor, after.resume_at], ["failed", "send", null], `${key}: the run ends at that step, and waits for nothing`);
    same(after.log.map((e) => [e.node, e.type, e.skipped]), [["send", "send_template", "no template chosen"]], `${key}: the log says why`);
    check(!(await reached(key)), `${key}: the steps after it do not act on a message nobody got`);
    const out = await outOf(key);
    same(out.map((m) => [m.type, m.status, m.is_bot, m.wa_message_id]), [["TEMPLATE", "FAILED", true, null]], `${key}: one message, marked as not delivered`);
    check(out[0].body.trim() && out[0].payload.kind === "send_error" && out[0].payload.reason.includes(`ZZTEST live-${key}`), `${key}: with the reason and the flow's name: ${out[0].payload.reason}`);
  }
  const failed = (await outOf("empty"))[0];
  await client`insert into connect.module_access (company_id, email, module, allowed) values (${id("a")}, ${h.mail("boss")}, 'logs', true)`;
  await h.as("boss");
  r = await resendMessage(failed.id);
  check(!r.ok && r.error === failed.payload.reason && (await outOf("empty")).length === 1, `Send again has nothing to send, and says what to do first: ${r.error}`);
  const boss = { id: id("boss"), companyId: id("a"), role: "ADMIN", departmentId: null, inbox: true, seeAll: true };
  const told = (await noticesSince(boss, from, { approver: true, all: true })).filter((x) => x.kind === "failedSend" && x.href === `/inbox/${id("cv-empty")}`);
  check(told.length === 1 && told[0].body === failed.payload.reason, "staff are alerted, with that reason");
  const card = await getAutomationProgress(id("empty"));
  same([card.status, card.steps.map((s) => [s.id, s.state])], ["failed", [["start", "done"], ["send", "current"]]], "the chat shows where it stopped, and nothing as still to come");
  same((await getAutomationEvents(id("empty"), from)).map((e) => e.kind), ["started", "failed"], "in the conversation as well");

  // ── 6. A customer who writes in ──
  await make("inbound", missing, true, "NEW_INCOMING_MESSAGE");
  await customer("writes");
  await client`insert into connect.message (id, conversation_id, direction, status, body, created_at) values (${id("in1")}, ${id("cv-writes")}, 'IN', 'DELIVERED', 'hello', now() - interval '1 minute')`;
  const took = await handleInboundMessage(id("writes"), { text: "hello" }, id("ch"));
  same([took.started, took.taken], [1, 0], "the flow started but did not take the message: the welcome and an owner are still due");
  const [w] = await db.select({ since: waitingSince(conversation.id) }).from(conversation).where(eq(conversation.id, id("cv-writes")));
  check(!!w.since, "and the customer still counts as waiting for a reply");
  await client`update connect.automation set enabled = false where id = ${id("inbound")}`;

  // ── 7. Everything else as before ──
  await make("good", flow(chosen), true);
  await customer("good", { email: "zed@example.test" });
  let run = await startRun(id("good"), id("good"));
  same([(await runOf(run.id)).status, await reached("good")], ["completed", true], "a chosen template: the run goes on to the end");
  let out = await outOf("good");
  same(out.map((m) => [m.type, m.status, m.body]), [["TEMPLATE", "SENT", "Dear Zed good, order ZZ-1, zed@example.test."]], "the message is sent, its blanks filled from the contact, the email included");
  const { name, lang, params } = out[0].payload.template;
  same([name, lang, params], ["balance_due_notice", "en", ["Zed good", "ZZ-1", "zed@example.test"]], "as that template, its values in order");

  await make("asks", flow({ ...chosen, buttons: [{ id: "Yes, please", label: "Yes, please" }] }, "Yes, please"), true);
  await customer("asks");
  run = await startRun(id("asks"), id("asks"));
  same([(await runOf(run.id)).status, (await runOf(run.id)).cursor, await reached("asks")], ["waiting", "send", false], "a template with buttons waits for the tap");
  check(await resumeRun(run.id, { buttonId: "Yes, please" }), "the tap moves it");
  same([(await runOf(run.id)).status, await reached("asks")], ["completed", true], "along that button's line");

  await make("text", flow({ message: "Hi {full_name}" }), true);
  await customer("text");
  run = await startRun(id("text"), id("text"));
  out = await outOf("text");
  same([(await runOf(run.id)).status, out.map((m) => [m.type, m.status, m.body])], ["completed", [["TEXT", "SENT", "Hi Zed text"]]], "a live step with words and no template still sends those words");
} finally {
  await client`delete from connect.template_owner where template_name in ('promo_oct_clearance', 'balance_due_notice')`.catch(() => {});
  for (const [table, column] of [["automation_run", "automation_id"], ["automation_version", "automation_id"], ["automation", "id"], ["template_binding", "company_id"], ["contact_field", "company_id"]]) {
    await client.unsafe(`delete from connect.${table} where ${column} like $1`, [`${h.T}%`]).catch(() => {});
  }
  await h.cleanup();
}
done("smoke-template-publish");
