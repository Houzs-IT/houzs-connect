// Deterministic, DB-backed smoke test for the automation trigger seam.
//
// Proves end-to-end that a human-built ACTION_CALLBACK automation actually RUNS
// when the ERP webhook fires it, by importing the REAL dispatch + engine code
// (no reimplementation) and asserting against the live DB rows they write.
//
// Flow exercised:
//   Trigger(ACTION_CALLBACK "SMOKE") -> send_text -> ask_buttons
//     -> criteria_router -> send_text -> end
//
//   1. handleErpWebhook({ automation: "SMOKE", ... })  → run starts, pauses at the
//      buttons node, two outbound messages recorded.
//   2. handleInboundMessage(contactId, { buttonId })   → run resumes through the
//      router to the final send_text and completes; a third outbound is recorded.
//   3. Two more sends to the same customer → the earlier run is SUPERSEDED, only
//      the latest waits; one tap moves exactly one run and sends ONE reply.
//   4. Two different automations waiting on the same customer → a tap answers
//      the most recently asked question only; the other run keeps waiting.
//      A tap that names the message it was on (context.id) answers THAT run.
//   5. A send_form node whose form is still a DRAFT (even with a Meta flow id
//      recorded) sends nothing and continues to the next node.
//   6. A delivery date re-arranged after an unanswered opener: "Confirm Date" on
//      the NEW message confirms the new date (named in the reply and on the run
//      log, even after the contact's date field has moved on); the same tap on
//      the OLD message confirms nothing and is marked as a tap on a replaced one.
//   7. A Service Case leg (service_job on the send) runs the flow's service-line
//      copy, on the copy's own number; a normal send, and a leg while the copy is
//      switched off, keep running the named flow on its number.
//   8. Stage tags: a stage takes its line's other stages (and the old piled-up
//      names) off and records its day; a watch tag sits beside it; the clock
//      moves a confirmed job to Out Today on its day and to Not Completed after;
//      Completed unassigns; a customer's reply clears No Response.
//   9. A typed question takes words only: a voice note, a sticker, a location pin,
//      a reaction or a photo without a caption leaves it open, for a person to
//      read; the words that follow (or a photo's caption) are the answer. The
//      customer is asked to type it, once for each question: not for a reaction, a
//      photo or a document, not while the flow is paused or after anybody wrote,
//      and never on top of the away message.
//
// Usage (needs a Postgres it can create the `connect` schema in — CI uses a plain
// service container, so pass sslmode=disable there):
//   DATABASE_URL='postgres://postgres:postgres@localhost:5432/postgres?sslmode=disable' \
//     node scripts/smoke-trigger.mjs
//
// Schema setup: the script runs the app's own Drizzle migrations
// (src/db/migrations) against the target DB first, so a fresh empty Postgres is
// all CI needs — no manual DDL. Exits non-zero on any failed assertion.

import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { register as registerCjs } from "tsx/cjs/api";
import { register as registerEsm } from "tsx/esm/api";

// The engine/dispatch are TypeScript that also uses `@/…` path aliases and nested
// CJS requires; register both tsx hooks so `import()` of the real .ts resolves.
registerCjs();
registerEsm();

const here = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(here, "..");

function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERT FAILED: ${msg}`);
}

async function main() {
  // Load DATABASE_URL from the environment (or .dev.vars, same as db:migrate/seed).
  const { scriptDb, loadDevVars } = await import("./_env.ts");
  loadDevVars();
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error(
      "DATABASE_URL is not set. Pass it inline, e.g.\n" +
        "  DATABASE_URL='postgres://postgres:postgres@localhost:5432/postgres?sslmode=disable' node scripts/smoke-trigger.mjs"
    );
  }
  // A smoke test writes test rows and runs the real engine: only ever against a
  // throwaway local Postgres, and never with live WhatsApp sending switched on —
  // .dev.vars may carry a production DATABASE_URL (re-review of #277).
  const host = new URL(url).hostname;
  if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(host)) throw new Error(`Refusing a non-localhost database (${host}).`);
  if ((process.env.WHATSAPP_MODE ?? "").trim().toUpperCase() === "LIVE") throw new Error("Refusing WHATSAPP_MODE=LIVE: this smoke never sends real WhatsApp messages.");

  // Seed the Cloudflare context global so the app's getDb() (which normally reads
  // env from the Worker binding) resolves this same DATABASE_URL when the engine
  // runs outside the Worker runtime.
  globalThis[Symbol.for("__cloudflare-context__")] = { env: { DATABASE_URL: url } };

  // Direct client for schema setup + assertions. The engine's own getDb() calls
  // share ONE client of their own for the whole run, keyed on that seeded env
  // (see src/db/client.ts) — not one socket per call.
  const { db, sql } = scriptDb();

  // (0) Ensure the `connect` schema + tables exist (idempotent on an existing DB,
  //     full create on an empty CI Postgres).
  const { migrate } = await import("drizzle-orm/postgres-js/migrator");
  await migrate(db, {
    migrationsFolder: resolve(projectRoot, "src/db/migrations"),
    migrationsSchema: "connect",
    migrationsTable: "__drizzle_migrations",
  });

  const { and, eq, inArray } = await import("drizzle-orm");
  const schema = await import("../src/db/schema.ts");
  const {
    company,
    channel,
    contact,
    conversation,
    message,
    automation,
    automationRun,
    webhookEvent,
    form,
  } = schema;

  const { handleErpWebhook, handleInboundMessage } = await import(
    "../src/lib/automation/dispatch.ts"
  );

  const SLUG = "smoke-trigger-co";
  const CALLBACK_ID = "SMOKE";
  const CALLBACK_ID_B = "SMOKE-B";
  const CALLBACK_ID_C = "SMOKE-C";
  const CALLBACK_ID_D = "SMOKE-D";
  const PHONE = "60111111111";
  const SHARED_FLOW = "Smoke Card";
  const SERVICE_PHONE = "60111111222";

  // (1) Teardown any prior smoke data for a deterministic starting point. The
  //     schema has no FK constraints, so plain deletes in dependency order suffice.
  const prior = await db.query.company.findFirst({ where: eq(company.slug, SLUG) });
  if (prior) {
    const autos = await db
      .select({ id: automation.id })
      .from(automation)
      .where(eq(automation.companyId, prior.id));
    const contacts = await db
      .select({ id: contact.id })
      .from(contact)
      .where(eq(contact.companyId, prior.id));
    const contactIds = contacts.map((c) => c.id);
    const convos = contactIds.length
      ? await db
          .select({ id: conversation.id })
          .from(conversation)
          .where(inArray(conversation.contactId, contactIds))
      : [];
    const convoIds = convos.map((c) => c.id);
    if (convoIds.length) {
      await db.delete(message).where(inArray(message.conversationId, convoIds));
      await db.delete(schema.conversationTag).where(inArray(schema.conversationTag.conversationId, convoIds));
    }
    if (contactIds.length) await db.delete(schema.contactTag).where(inArray(schema.contactTag.contactId, contactIds));
    await db.delete(schema.tag).where(eq(schema.tag.companyId, prior.id));
    if (contactIds.length)
      await db.delete(conversation).where(inArray(conversation.contactId, contactIds));
    if (autos.length)
      await db
        .delete(automationRun)
        .where(inArray(automationRun.automationId, autos.map((a) => a.id)));
    await db.delete(automation).where(eq(automation.companyId, prior.id));
    await db.delete(form).where(eq(form.companyId, prior.id));
    await db.delete(contact).where(eq(contact.companyId, prior.id));
    await db.delete(channel).where(eq(channel.companyId, prior.id));
    await db.delete(company).where(eq(company.id, prior.id));
  }
  await db.delete(webhookEvent).where(inArray(webhookEvent.eventType, [CALLBACK_ID, CALLBACK_ID_B, CALLBACK_ID_C, CALLBACK_ID_D, SHARED_FLOW]));

  // (2) Create the throwaway company + channel + the ACTION_CALLBACK automation.
  const [companyRow] = await db
    .insert(company)
    .values({ name: "Smoke Trigger Co", slug: SLUG })
    .returning();
  const [channelRow] = await db
    .insert(channel)
    .values({
      companyId: companyRow.id,
      displayName: "Smoke WhatsApp",
      phone: "60100000000",
      mode: "DEMO",
      isDefault: true,
    })
    .returning();

  const makeGraph = (callbackId) => ({
    nodes: [
      { id: "n_trigger", type: "trigger", x: 40, y: 200, data: { event: "ACTION_CALLBACK", callbackId } },
      { id: "n_hello", type: "send_text", x: 260, y: 200, data: { message: "Hi {full_name}! Your order {ref_1} is being processed." } },
      {
        id: "n_ask",
        type: "ask_buttons",
        x: 480,
        y: 200,
        data: {
          message: "Confirm delivery for {ref_1}?",
          buttons: [
            { id: "yes", label: "Yes" },
            { id: "no", label: "No" },
          ],
        },
      },
      {
        id: "n_router",
        type: "criteria_router",
        x: 700,
        y: 200,
        data: { rules: [{ branch: "b_match", field: "status", op: "eq", value: callbackId }] },
      },
      { id: "n_final", type: "send_text", x: 920, y: 140, data: { message: "Thank you {full_name}, delivery for {ref_1} is confirmed." } },
      { id: "n_end", type: "end", x: 1140, y: 200, data: {} },
    ],
    edges: [
      { from: "n_trigger", to: "n_hello" },
      { from: "n_hello", to: "n_ask" },
      { from: "n_ask", to: "n_router", branch: "yes" },
      { from: "n_ask", to: "n_router", branch: "default" },
      { from: "n_router", to: "n_final", branch: "b_match" },
      { from: "n_router", to: "n_end", branch: "default" },
      { from: "n_final", to: "n_end" },
    ],
  });
  const graph = makeGraph(CALLBACK_ID);

  const [autoRow] = await db
    .insert(automation)
    .values({
      companyId: companyRow.id,
      channelId: channelRow.id,
      name: "Smoke ACTION_CALLBACK",
      description: "smoke-trigger test automation",
      triggerType: "ACTION_CALLBACK",
      triggerConfig: { event: "ACTION_CALLBACK", callbackId: CALLBACK_ID, keywords: [] },
      status: "PUBLISHED",
      enabled: true,
      graph,
    })
    .returning();

  // (3) Fire the ERP webhook with the matching Action Callback Id.
  const res = await handleErpWebhook({
    companySlug: SLUG,
    phone: PHONE,
    name: "Smoke Tester",
    automation: CALLBACK_ID,
    attributes: { status: CALLBACK_ID, ref_1: "SMK-1" },
  });

  assert(res.ok, `webhook returned ok=false: ${JSON.stringify(res)}`);
  assert(res.runs.length === 1, `expected exactly 1 run to fire, got ${res.runs.length}`);
  const contactId = res.contactId;
  const conversationId = res.conversationId;
  assert(!!conversationId, "webhook did not resolve a conversation");

  // Run should be paused at the buttons node.
  let run = await db.query.automationRun.findFirst({
    where: and(eq(automationRun.automationId, autoRow.id), eq(automationRun.contactId, contactId)),
  });
  assert(run, "no automationRun row was created");
  assert(run.status === "waiting", `expected run status 'waiting', got '${run.status}'`);
  assert(run.cursorNodeId === "n_ask", `expected cursor at n_ask, got '${run.cursorNodeId}'`);

  const outAfterStart = await db
    .select()
    .from(message)
    .where(and(eq(message.conversationId, conversationId), eq(message.direction, "OUT")));
  assert(
    outAfterStart.length >= 2,
    `expected >=2 outbound messages after start (hello + ask), got ${outAfterStart.length}`
  );
  const askMsg = outAfterStart.find((m) => m.type === "INTERACTIVE");
  assert(askMsg, "expected an INTERACTIVE (buttons) outbound message");

  // (4) Simulate the customer tapping "Yes" — resumes the waiting run.
  const inbound = await handleInboundMessage(contactId, { buttonId: "yes" });
  assert(inbound.resumed >= 1, `expected the waiting run to resume, got resumed=${inbound.resumed}`);

  // Run should now be completed, having gone through the router to the final send.
  run = await db.query.automationRun.findFirst({
    where: and(eq(automationRun.automationId, autoRow.id), eq(automationRun.contactId, contactId)),
  });
  assert(run.status === "completed", `expected run status 'completed', got '${run.status}'`);

  const log = Array.isArray(run.log) ? run.log : [];
  const routed = log.find((e) => e && e.type === "criteria_router");
  assert(routed && routed.matched === "b_match", "criteria_router did not match the expected branch");

  const outAfterReply = await db
    .select()
    .from(message)
    .where(and(eq(message.conversationId, conversationId), eq(message.direction, "OUT")));
  assert(
    outAfterReply.length >= 3,
    `expected >=3 outbound messages after reply (hello + ask + final), got ${outAfterReply.length}`
  );

  // (5) ONE live run per automation per customer. Two more sends to the same
  //     phone: the first of them must be SUPERSEDED by the second, and the
  //     customer's one tap must move exactly one run and produce ONE reply —
  //     not one per send (live 2026-10-07: three stale runs, three replies).
  const countOut = async () =>
    (
      await db
        .select()
        .from(message)
        .where(and(eq(message.conversationId, conversationId), eq(message.direction, "OUT")))
    ).length;
  const send = (cb, ref) =>
    handleErpWebhook({
      companySlug: SLUG,
      phone: PHONE,
      name: "Smoke Tester",
      automation: cb,
      attributes: { status: cb, ref_1: ref },
    });
  const res2 = await send(CALLBACK_ID, "SMK-2");
  const res3 = await send(CALLBACK_ID, "SMK-3");
  assert(res2.ok && res2.runs.length === 1, `second send: ${JSON.stringify(res2)}`);
  assert(res3.ok && res3.runs.length === 1, `third send: ${JSON.stringify(res3)}`);
  const runById = async (id) => db.query.automationRun.findFirst({ where: eq(automationRun.id, id) });
  let run2 = await runById(res2.runs[0]);
  let run3 = await runById(res3.runs[0]);
  assert(run2.status === "superseded", `earlier run should be superseded by the next send, got '${run2.status}'`);
  assert(run2.cursorNodeId === null, "a superseded run must not keep a cursor");
  assert(
    (Array.isArray(run2.log) ? run2.log : []).some((e) => e && e.type === "superseded"),
    "superseding must be on the earlier run's log"
  );
  assert(run3.status === "waiting", `latest run should be waiting, got '${run3.status}'`);
  assert((await runById(run.id)).status === "completed", "a finished run is never superseded");
  const outBeforeTap = await countOut();
  const tap2 = await handleInboundMessage(contactId, { buttonId: "yes" });
  assert(tap2.resumed === 1, `one tap must move exactly one run, got resumed=${tap2.resumed}`);
  run2 = await runById(res2.runs[0]);
  run3 = await runById(res3.runs[0]);
  assert(run2.status === "superseded", `superseded run must never resume, got '${run2.status}'`);
  assert(run3.status === "completed", `latest run should complete on the tap, got '${run3.status}'`);
  const outAfterTap = await countOut();
  assert(
    outAfterTap === outBeforeTap + 1,
    `one tap must send ONE reply, got ${outAfterTap - outBeforeTap}`
  );

  // (6) Two DIFFERENT automations waiting on the same customer: the tap answers
  //     the most recently asked question only; the other keeps waiting.
  const [autoB] = await db
    .insert(automation)
    .values({
      companyId: companyRow.id,
      channelId: channelRow.id,
      name: "Smoke ACTION_CALLBACK B",
      description: "smoke-trigger test automation B",
      triggerType: "ACTION_CALLBACK",
      triggerConfig: { event: "ACTION_CALLBACK", callbackId: CALLBACK_ID_B, keywords: [] },
      status: "PUBLISHED",
      enabled: true,
      graph: makeGraph(CALLBACK_ID_B),
    })
    .returning();
  const resA = await send(CALLBACK_ID, "SMK-4");
  const resB = await send(CALLBACK_ID_B, "SMK-5");
  assert(resA.ok && resA.runs.length === 1, `send A: ${JSON.stringify(resA)}`);
  assert(resB.ok && resB.runs.length === 1, `send B: ${JSON.stringify(resB)}`);
  assert(resB.triggered.includes(autoB.name), "send B should fire automation B");
  let runA = await runById(resA.runs[0]);
  let runB = await runById(resB.runs[0]);
  assert(runA.status === "waiting", `run A (other automation) must stay live, got '${runA.status}'`);
  assert(runB.status === "waiting", `run B should be waiting, got '${runB.status}'`);
  const outBeforeTap3 = await countOut();
  const tap3 = await handleInboundMessage(contactId, { buttonId: "yes" });
  assert(tap3.resumed === 1, `a tap answers one question, got resumed=${tap3.resumed}`);
  runA = await runById(resA.runs[0]);
  runB = await runById(resB.runs[0]);
  assert(runB.status === "completed", `the latest question (B) should be answered, got '${runB.status}'`);
  assert(runA.status === "waiting", `the earlier question (A) must still wait, got '${runA.status}'`);
  assert((await countOut()) === outBeforeTap3 + 1, "the tap must send one reply, not one per waiting run");

  // (6b) A customer with two orders taps the button on the OLDER order's message:
  //      WhatsApp says which message was tapped (context.id), so that order's run
  //      moves and the newer one keeps waiting (rnd 2026-12-04 #8).
  const resB2 = await send(CALLBACK_ID_B, "SMK-5B");
  assert(resB2.ok && resB2.runs.length === 1, `send B2: ${JSON.stringify(resB2)}`);
  const askA = (
    await db
      .select()
      .from(message)
      .where(and(eq(message.conversationId, conversationId), eq(message.direction, "OUT"), eq(message.body, "Confirm delivery for SMK-4?")))
  )[0];
  assert(askA, "run A's question is on the thread");
  // DEMO never reaches Meta, so stamp the id Meta would have returned.
  await db.update(message).set({ waMessageId: "wamid.SMOKE-A" }).where(eq(message.id, askA.id));
  const tapA = await handleInboundMessage(contactId, { buttonId: "yes", tappedWaId: "wamid.SMOKE-A" });
  assert(tapA.resumed === 1, `the tap on A's message moves one run, got resumed=${tapA.resumed}`);
  runA = await runById(resA.runs[0]);
  const runB2 = await runById(resB2.runs[0]);
  assert(runA.status === "completed", `the tapped order (A) must be answered, got '${runA.status}'`);
  assert(runB2.status === "waiting", `the other order (B2) must keep waiting, got '${runB2.status}'`);

  // (7) send_form on a DRAFT form that already carries a Meta flow id (what a
  //     refused Publish leaves behind) must send nothing and move on — not send
  //     the draft and wait for a submission that can never come.
  const [draftForm] = await db
    .insert(form)
    .values({ companyId: companyRow.id, name: "Smoke draft form", status: "draft", fields: [], metaFlowId: "123456789" })
    .returning();
  const [autoC] = await db
    .insert(automation)
    .values({
      companyId: companyRow.id,
      channelId: channelRow.id,
      name: "Smoke ACTION_CALLBACK C",
      description: "smoke-trigger test automation C",
      triggerType: "ACTION_CALLBACK",
      triggerConfig: { event: "ACTION_CALLBACK", callbackId: CALLBACK_ID_C, keywords: [] },
      status: "PUBLISHED",
      enabled: true,
      graph: {
        nodes: [
          { id: "c_trigger", type: "trigger", x: 40, y: 200, data: { event: "ACTION_CALLBACK", callbackId: CALLBACK_ID_C } },
          { id: "c_form", type: "send_form", x: 260, y: 200, data: { message: "Please fill in", formId: draftForm.id } },
          { id: "c_ask", type: "ask_buttons", x: 480, y: 200, data: { message: "Fallback question?", buttons: [{ id: "a", label: "A" }] } },
          { id: "c_end", type: "end", x: 700, y: 200, data: {} },
        ],
        edges: [
          { from: "c_trigger", to: "c_form" },
          { from: "c_form", to: "c_ask" },
          { from: "c_ask", to: "c_end", branch: "a" },
        ],
      },
    })
    .returning();
  const outIdsBeforeC = new Set(
    (
      await db
        .select({ id: message.id })
        .from(message)
        .where(and(eq(message.conversationId, conversationId), eq(message.direction, "OUT")))
    ).map((m) => m.id)
  );
  const resC = await send(CALLBACK_ID_C, "SMK-6");
  assert(resC.ok && resC.runs.length === 1 && resC.triggered.includes(autoC.name), `send C: ${JSON.stringify(resC)}`);
  const runC = await runById(resC.runs[0]);
  assert(runC.status === "waiting", `run C should wait at the fallback question, got '${runC.status}'`);
  assert(runC.cursorNodeId === "c_ask", `run C must skip the draft form and wait at c_ask, got '${runC.cursorNodeId}'`);
  const formStep = (Array.isArray(runC.log) ? runC.log : []).find((e) => e && e.node === "c_form");
  assert(formStep && formStep.skipped === "form not published", `draft form must be skipped, got ${JSON.stringify(formStep)}`);
  const outC = (
    await db
      .select()
      .from(message)
      .where(and(eq(message.conversationId, conversationId), eq(message.direction, "OUT")))
  ).filter((m) => !outIdsBeforeC.has(m.id));
  assert(outC.length === 1 && outC[0].body === "Fallback question?", `only the fallback question may go out, got ${outC.map((m) => m.body).join(" | ")}`);

  // (8) A PUBLISHED date form (the amend "New Delivery Date" flow): the customer's
  //     submission must RESUME the run and write amended_delivery_date onto the
  //     contact. This is the amend/reschedule callback path. Regression for the
  //     Nov-2026 outage where setContactAttr's delivery_date_history merge bound
  //     an untyped jsonb-key parameter, so the UPDATE died with "could not
  //     determine data type of parameter" and the run sat waiting forever — the
  //     ERP never saw the new date. amended_delivery_date is the one
  //     CUSTOMER_DATE_KEY, so only this path exercised the broken merge.
  const [dateForm] = await db
    .insert(form)
    .values({
      companyId: companyRow.id,
      name: "Smoke New Delivery Date",
      status: "published",
      fields: [{ key: "amended_delivery_date", label: "Preferred delivery date", type: "date" }],
      metaFlowId: "987654321",
    })
    .returning();
  const [autoD] = await db
    .insert(automation)
    .values({
      companyId: companyRow.id,
      channelId: channelRow.id,
      name: "Smoke ACTION_CALLBACK D",
      description: "smoke-trigger test automation D (published date form)",
      triggerType: "ACTION_CALLBACK",
      triggerConfig: { event: "ACTION_CALLBACK", callbackId: CALLBACK_ID_D, keywords: [] },
      status: "PUBLISHED",
      enabled: true,
      graph: {
        nodes: [
          { id: "d_trigger", type: "trigger", x: 40, y: 200, data: { event: "ACTION_CALLBACK", callbackId: CALLBACK_ID_D } },
          { id: "d_form", type: "send_form", x: 260, y: 200, data: { message: "Please choose your desired delivery date.", formId: dateForm.id } },
          { id: "d_end", type: "end", x: 480, y: 200, data: {} },
        ],
        edges: [
          { from: "d_trigger", to: "d_form" },
          { from: "d_form", to: "d_end" },
        ],
      },
    })
    .returning();
  const resD = await send(CALLBACK_ID_D, "SMK-7");
  assert(resD.ok && resD.runs.length === 1 && resD.triggered.includes(autoD.name), `send D: ${JSON.stringify(resD)}`);
  let runD = await runById(resD.runs[0]);
  assert(runD.status === "waiting", `run D should wait at the published form, got '${runD.status}'`);
  assert(runD.cursorNodeId === "d_form", `run D must pause at d_form, got '${runD.cursorNodeId}'`);

  const SUBMITTED_DATE = "2026-12-01";
  const tapD = await handleInboundMessage(contactId, { flow: { fields: { amended_delivery_date: SUBMITTED_DATE } } });
  assert(tapD.resumed === 1, `the form submission must resume exactly one run, got resumed=${tapD.resumed}`);
  runD = await runById(resD.runs[0]);
  assert(runD.status === "completed", `run D should complete after the submission, got '${runD.status}'`);

  const contactAfterForm = await db.query.contact.findFirst({ where: eq(contact.id, contactId) });
  const attrsAfterForm = contactAfterForm?.attributes ?? {};
  assert(
    attrsAfterForm.amended_delivery_date === SUBMITTED_DATE,
    `the submitted date must land on the contact, got '${attrsAfterForm.amended_delivery_date}'`
  );
  const history = Array.isArray(attrsAfterForm.delivery_date_history) ? attrsAfterForm.delivery_date_history : [];
  const lastEntry = history[history.length - 1];
  assert(
    lastEntry && lastEntry.date === SUBMITTED_DATE && lastEntry.source === "customer",
    `the customer date must be appended to delivery_date_history, got ${JSON.stringify(lastEntry)}`
  );

  // (9) Which date did the customer confirm? An opener goes unanswered, the
  //     delivery is re-arranged and a second opener goes out with the new date
  //     (the first run is superseded). The date each send proposed is pinned on
  //     its own run, so:
  //       - "Confirm Date" on the OLD message confirms nothing, is logged on the
  //         replaced run with the OLD date, and the customer is told ONCE that
  //         the date is now the NEW one (again once, as "already confirmed",
  //         if they tap the old button after confirming the new date);
  //       - "Confirm Date" on the NEW message confirms, and both the log and
  //         the thank-you name the NEW date — even though the contact's
  //         delivery_date_1 was overwritten in between (the ERP contact sync).
  const { proposedDateText } = await import("../src/lib/automation/delivery-history.ts");
  const DELIVERY = "New Delivery Follow-up"; // a DATE_PROPOSAL_AUTOMATIONS name
  assert(proposedDateText(DELIVERY, { delivery_date_1: "2026/11/28", ref_1: "A" }) === "2026/11/28", "one order: its date");
  assert(
    proposedDateText(DELIVERY, { order_total: "2", delivery_date_1: "2026/11/28", ref_1: "A", delivery_date_2: "2026/11/28", ref_2: "B" }) === "2026/11/28",
    "two orders on the same day read as one date"
  );
  assert(
    proposedDateText(DELIVERY, { order_total: "2", delivery_date_1: "2026/11/28", ref_1: "A", delivery_date_2: "2026/11/30", ref_2: "B" }) ===
      "2026/11/28 (A), 2026/11/30 (B)",
    "two orders on different days name each order"
  );
  assert(
    proposedDateText(DELIVERY, { delivery_date_1: "2026/11/28", delivery_date_2: "2026/01/01" }) === "2026/11/28",
    "a leftover delivery_date_2 on a one-order send is not part of it"
  );
  assert(
    proposedDateText("Postpone", { delivery_date_1: "2026/11/28", new_delivery_date: "2026/12/05" }) === "2026/12/05",
    "Postpone proposes its new date"
  );
  assert(proposedDateText("Delivery Reminder", { delivery_date_1: "2026/11/28" }) === undefined, "a reminder proposes nothing");
  assert(proposedDateText(DELIVERY, {}) === undefined, "no date, nothing to name");

  const [autoE] = await db
    .insert(automation)
    .values({
      companyId: companyRow.id,
      channelId: channelRow.id,
      name: DELIVERY,
      description: "smoke-trigger test automation E (date opener)",
      triggerType: "WEBHOOK",
      triggerConfig: { source: "erp", event: "order_ready" },
      status: "PUBLISHED",
      enabled: true,
      graph: {
        nodes: [
          { id: "e_trigger", type: "trigger", x: 40, y: 200, data: {} },
          {
            id: "e_ask",
            type: "send_template",
            x: 260,
            y: 200,
            data: {
              templateName: "smoke_delivery_opener",
              templateLang: "en",
              templateParams: ["{ref_1}", "{delivery_date_1}"],
              message: "Deliver {ref_1} on {delivery_date_1}?",
              buttons: [
                { id: "Confirm Date", label: "Confirm Date" },
                { id: "Amend Date", label: "Amend Date" },
              ],
            },
          },
          { id: "e_router", type: "criteria_router", x: 480, y: 200, data: { rules: [{ branch: "dated", field: "proposed_date", op: "set" }] } },
          { id: "e_thanks_dated", type: "send_text", x: 700, y: 140, data: { message: "Thank you for confirming {proposed_date}." } },
          { id: "e_thanks", type: "send_text", x: 700, y: 260, data: { message: "Thank you for confirming." } },
          { id: "e_end", type: "end", x: 920, y: 200, data: {} },
        ],
        edges: [
          { from: "e_trigger", to: "e_ask" },
          { from: "e_ask", to: "e_router", branch: "Confirm Date" },
          { from: "e_ask", to: "e_end", branch: "Amend Date" },
          { from: "e_router", to: "e_thanks_dated", branch: "dated" },
          { from: "e_router", to: "e_thanks", branch: "default" },
          { from: "e_thanks_dated", to: "e_end" },
          { from: "e_thanks", to: "e_end" },
        ],
      },
    })
    .returning();
  const sendDate = (date) =>
    handleErpWebhook({
      companySlug: SLUG,
      phone: PHONE,
      name: "Smoke Tester",
      automation: DELIVERY,
      attributes: { ref_1: "SMK-8", delivery_date_1: date },
    });
  const OLD_DATE = "2026/11/19";
  const NEW_DATE = "2026/11/28";
  const resOld = await sendDate(OLD_DATE);
  const resNew = await sendDate(NEW_DATE);
  assert(resOld.ok && resOld.runs.length === 1 && resOld.triggered.includes(autoE.name), `old-date send: ${JSON.stringify(resOld)}`);
  assert(resNew.ok && resNew.runs.length === 1, `new-date send: ${JSON.stringify(resNew)}`);
  let runOld = await runById(resOld.runs[0]);
  let runNew = await runById(resNew.runs[0]);
  assert(runOld.status === "superseded", `the old date's run should be superseded, got '${runOld.status}'`);
  assert(runNew.status === "waiting" && runNew.cursorNodeId === "e_ask", `the new date's run should wait at the opener, got '${runNew.status}'`);
  assert(runOld.context?.pinned?.proposed_date === OLD_DATE, `the old run pins the old date, got '${runOld.context?.pinned?.proposed_date}'`);
  assert(runNew.context?.pinned?.proposed_date === NEW_DATE, `the new run pins the new date, got '${runNew.context?.pinned?.proposed_date}'`);
  // DEMO never reaches Meta, so stamp the ids Meta would have returned.
  assert(runOld.context?.askedMessageId && runNew.context?.askedMessageId, "each opener's message is recorded on its run");
  await db.update(message).set({ waMessageId: "wamid.SMOKE-E-OLD" }).where(eq(message.id, runOld.context.askedMessageId));
  await db.update(message).set({ waMessageId: "wamid.SMOKE-E-NEW" }).where(eq(message.id, runNew.context.askedMessageId));

  // The customer scrolls up and taps Confirm on the OLD date's message.
  const outBeforeStale = await countOut();
  // The customer's own "Confirm Date" rows, as the WhatsApp webhook records them.
  const tapRow = async () =>
    (
      await db
        .insert(message)
        .values({ conversationId, direction: "IN", type: "INTERACTIVE", body: "Confirm Date", interactivePayload: { tapped: "Confirm Date" } })
        .returning()
    )[0];
  const rowById = async (id) => (await db.select().from(message).where(eq(message.id, id)))[0];
  const oldTapRow = await tapRow();
  const tapOld = await handleInboundMessage(contactId, { buttonId: "Confirm Date", tappedWaId: "wamid.SMOKE-E-OLD", inboundMessageId: oldTapRow.id });
  const oldBubble = (await rowById(oldTapRow.id)).interactivePayload;
  assert(
    oldBubble.tapped === "Confirm Date" && oldBubble.proposedDate === OLD_DATE && oldBubble.stale === true,
    `the stale tap's own bubble must carry the OLD date and be marked stale, got ${JSON.stringify(oldBubble)}`
  );
  assert(tapOld.resumed === 1 && tapOld.started === 0, `a tap on the replaced message is answered with the reminder, got ${JSON.stringify(tapOld)}`);
  const outOf = async () =>
    db.select().from(message).where(and(eq(message.conversationId, conversationId), eq(message.direction, "OUT")));
  const reminders = (await outOf()).filter((m) => m.body.includes("has since been updated"));
  assert((await countOut()) === outBeforeStale + 1 && reminders.length === 1, "a tap on the replaced message sends exactly one reminder");
  assert(
    reminders[0].body.includes(`Latest Delivery Date: *${NEW_DATE}*`) && !reminders[0].body.includes(OLD_DATE),
    `the reminder must name the NEW date only, got: ${reminders[0].body}`
  );
  await handleInboundMessage(contactId, { buttonId: "Confirm Date", tappedWaId: "wamid.SMOKE-E-OLD" });
  assert((await countOut()) === outBeforeStale + 1, "tapping the old button again must not repeat the reminder");
  runOld = await runById(resOld.runs[0]);
  runNew = await runById(resNew.runs[0]);
  assert(runNew.status === "waiting", `the new date must NOT be confirmed by a tap on the old message, got '${runNew.status}'`);
  assert(runOld.status === "superseded", `the replaced run must stay superseded, got '${runOld.status}'`);
  const staleEntry = (Array.isArray(runOld.log) ? runOld.log : []).find((e) => e && e.type === "stale_tap");
  assert(
    staleEntry && staleEntry.button === "Confirm Date" && staleEntry.proposedDate === OLD_DATE && staleEntry.replied === "pending",
    `the stale tap must be logged on the replaced run with the OLD date, got ${JSON.stringify(staleEntry)}`
  );

  // The ERP's contact sync overwrites the contact's date field before the reply.
  await handleErpWebhook({
    companySlug: SLUG,
    phone: PHONE,
    automation: "__erp_contact_sync__",
    attributes: { delivery_date_1: "2027/01/01" },
  });

  // Now the tap on the NEW date's message.
  const newTapRow = await tapRow();
  const tapNew = await handleInboundMessage(contactId, { buttonId: "Confirm Date", tappedWaId: "wamid.SMOKE-E-NEW", inboundMessageId: newTapRow.id });
  const newBubble = (await rowById(newTapRow.id)).interactivePayload;
  assert(
    newBubble.tapped === "Confirm Date" && newBubble.proposedDate === NEW_DATE && !newBubble.stale,
    `the confirming tap's own bubble must carry the date it confirmed, got ${JSON.stringify(newBubble)}`
  );
  assert(tapNew.resumed === 1, `the tap on the new message confirms, got resumed=${tapNew.resumed}`);
  runNew = await runById(resNew.runs[0]);
  assert(runNew.status === "completed", `the confirmed run should complete, got '${runNew.status}'`);
  const tapEntry = (Array.isArray(runNew.log) ? runNew.log : []).find((e) => e && e.type === "tap");
  assert(
    tapEntry && tapEntry.button === "Confirm Date" && tapEntry.proposedDate === NEW_DATE,
    `the confirmation must be logged with the date on the tapped message, got ${JSON.stringify(tapEntry)}`
  );
  const thanks = (
    await db
      .select()
      .from(message)
      .where(and(eq(message.conversationId, conversationId), eq(message.direction, "OUT"), eq(message.body, `Thank you for confirming ${NEW_DATE}.`)))
  )[0];
  assert(thanks, "the thank-you must name the date that was confirmed, not the contact's current date field");

  // After confirming the new date, Confirm on the OLD message again: told once
  // that it is already confirmed (for the NEW date); Amend there is left to the
  // Delivery Lock flow, so nothing is sent from here.
  const outBeforeLate = await countOut();
  await handleInboundMessage(contactId, { buttonId: "Confirm Date", tappedWaId: "wamid.SMOKE-E-OLD" });
  await handleInboundMessage(contactId, { buttonId: "Confirm Date", tappedWaId: "wamid.SMOKE-E-OLD" });
  const already = (await outOf()).filter((m) => m.body.includes("already been confirmed"));
  assert((await countOut()) === outBeforeLate + 1 && already.length === 1, "a late Confirm on the old message gets one 'already confirmed' reply");
  assert(already[0].body.includes(`*${NEW_DATE}*`), `'already confirmed' must name the confirmed date, got: ${already[0].body}`);
  const lateAmend = await handleInboundMessage(contactId, { buttonId: "Amend Date", tappedWaId: "wamid.SMOKE-E-OLD" });
  assert(lateAmend.resumed === 0 && (await countOut()) === outBeforeLate + 1, "a late Amend on the old message is not answered here");
  assert((await runById(resNew.runs[0])).status === "completed", "none of the late taps may reopen the confirmed run");

  // The thread reads those two log entries back as lines.
  const { getAutomationEvents } = await import("../src/lib/automation/progress.ts");
  const events = await getAutomationEvents(contactId, new Date(0));
  const confirmedLine = events.find((e) => e.kind === "date_tap");
  const staleLine = events.find((e) => e.kind === "stale_tap");
  assert(confirmedLine && confirmedLine.button === "Confirm Date" && confirmedLine.date === NEW_DATE, `thread line for the confirmation: ${JSON.stringify(confirmedLine)}`);
  assert(staleLine && staleLine.button === "Confirm Date" && staleLine.date === OLD_DATE, `thread line for the stale tap: ${JSON.stringify(staleLine)}`);

  // (7) Service-line copy. Two numbers, one flow on each under the names the
  //     dispatcher pairs ("Smoke Card" / "Service Smoke Card").
  const [serviceChannelRow] = await db
    .insert(channel)
    .values({ companyId: companyRow.id, displayName: "Smoke after-sales", phone: "60100000001", mode: "DEMO", isDefault: false })
    .returning();
  const cardGraph = (text) => ({
    nodes: [
      { id: "trigger", type: "trigger", x: 40, y: 200, data: {} },
      { id: "card", type: "send_text", x: 260, y: 200, data: { message: text } },
      { id: "end", type: "end", x: 480, y: 200, data: {} },
    ],
    edges: [
      { from: "trigger", to: "card" },
      { from: "card", to: "end" },
    ],
  });
  const cardFlow = (name, channelId, text) => ({
    companyId: companyRow.id,
    channelId,
    name,
    description: "smoke-trigger service-line test",
    triggerType: "WEBHOOK",
    triggerConfig: { source: "erp", event: "smoke_card" },
    status: "PUBLISHED",
    enabled: true,
    graph: cardGraph(text),
  });
  const [sharedCard] = await db.insert(automation).values(cardFlow(SHARED_FLOW, channelRow.id, "card from the delivery line")).returning();
  const [serviceCard] = await db
    .insert(automation)
    .values(cardFlow(`Service ${SHARED_FLOW}`, serviceChannelRow.id, "card from the after-sales line"))
    .returning();
  const channelOf = async (conversationIdToRead) =>
    (await db.select().from(conversation).where(eq(conversation.id, conversationIdToRead)))[0].channelId;
  const sendCard = (attributes) =>
    handleErpWebhook({ companySlug: SLUG, phone: SERVICE_PHONE, name: "Smoke Service", automation: SHARED_FLOW, attributes });

  const legSend = await sendCard({ service_job: "inspection visit" });
  assert(
    legSend.triggered.length === 1 && legSend.triggered[0] === serviceCard.name,
    `a Service Case leg must run the service-line copy only, got ${JSON.stringify(legSend.triggered)}`
  );
  assert((await channelOf(legSend.conversationId)) === serviceChannelRow.id, "a Service Case leg is sent from the copy's number");

  const orderSend = await sendCard({ service_job: "" });
  assert(
    orderSend.triggered.length === 1 && orderSend.triggered[0] === sharedCard.name,
    `a normal send must keep the named flow, got ${JSON.stringify(orderSend.triggered)}`
  );
  assert((await channelOf(orderSend.conversationId)) === channelRow.id, "a normal send keeps the named flow's number");

  await db.update(automation).set({ enabled: false }).where(eq(automation.id, serviceCard.id));
  const fallbackSend = await sendCard({ service_job: "inspection visit" });
  assert(
    fallbackSend.triggered.length === 1 && fallbackSend.triggered[0] === sharedCard.name,
    `with the copy switched off a leg must still send through the named flow, got ${JSON.stringify(fallbackSend.triggered)}`
  );

  // (8) Stage tags.
  const { applyTag } = await import("../src/lib/automation/stage-apply.ts");
  const { sweepStageClock, businessDay } = await import("../src/lib/automation/stage-sweep.ts");
  const { DELIVERY: STAGE_D, WATCH: STAGE_W } = await import("../src/lib/automation/stages.ts");
  const STAGE_PHONE = "60111111333";
  const stageSend = await handleErpWebhook({ companySlug: SLUG, phone: STAGE_PHONE, name: "Smoke Stage", automation: SHARED_FLOW, attributes: { service_job: "" } });
  const stageContactId = stageSend.contactId;
  const stageConvoId = stageSend.conversationId;
  const stageTarget = { companyId: companyRow.id, contactId: stageContactId, conversationId: stageConvoId };
  const tagNames = async (table, column, id) =>
    (
      await db
        .select({ name: schema.tag.name })
        .from(table)
        .innerJoin(schema.tag, eq(schema.tag.id, table.tagId))
        .where(eq(column, id))
    )
      .map((r) => r.name)
      .sort();
  const contactTags = () => tagNames(schema.contactTag, schema.contactTag.contactId, stageContactId);
  const convoTags = () => tagNames(schema.conversationTag, schema.conversationTag.conversationId, stageConvoId);
  const sameTags = (got, want) => JSON.stringify(got) === JSON.stringify([...want].sort());
  const stageDay = async () => (await db.select().from(contact).where(eq(contact.id, stageContactId)))[0].attributes?.stage_date_delivery;
  const stageToday = businessDay(new Date());
  const stageYesterday = businessDay(new Date(Date.now() - 86_400_000));
  const stageTomorrow = businessDay(new Date(Date.now() + 86_400_000));

  // An old piled-up tag and an ordinary one are on the contact already.
  await applyTag({ ...stageTarget, tag: "scheduling" });
  await applyTag({ ...stageTarget, tag: "vip" });
  await applyTag({ ...stageTarget, tag: STAGE_D.awaiting });
  assert(sameTags(await contactTags(), [STAGE_D.awaiting, "vip"]), `a stage replaces the old name and keeps ordinary tags, got ${JSON.stringify(await contactTags())}`);

  await applyTag({ ...stageTarget, tag: STAGE_D.confirmed, attributes: { proposed_date: stageTomorrow.replaceAll("-", "/") } });
  assert(sameTags(await contactTags(), [STAGE_D.confirmed, "vip"]), `one delivery stage at a time, got ${JSON.stringify(await contactTags())}`);
  assert(sameTags(await convoTags(), [STAGE_D.confirmed, "vip"]), `the conversation holds the same stage, got ${JSON.stringify(await convoTags())}`);
  assert((await stageDay()) === stageTomorrow, `Confirmed records the confirmed day, got ${await stageDay()}`);

  await applyTag({ ...stageTarget, tag: STAGE_W.balanceDue });
  assert(sameTags(await contactTags(), [STAGE_D.confirmed, STAGE_W.balanceDue, "vip"]), "a watch tag sits beside the stage");

  // The clock: nothing before the day, Out Today on it, Not Completed after it.
  await sweepStageClock();
  assert((await contactTags()).includes(STAGE_D.confirmed), "a job for tomorrow is not out today");
  const setDay = (day) =>
    db.update(contact).set({ attributes: { ...stageAttrs, stage_date_delivery: day } }).where(eq(contact.id, stageContactId));
  const stageAttrs = (await db.select().from(contact).where(eq(contact.id, stageContactId)))[0].attributes ?? {};
  await setDay(stageToday);
  const onTheDay = await sweepStageClock();
  assert(onTheDay.outToday >= 1 && (await contactTags()).includes(STAGE_D.outToday) && !(await contactTags()).includes(STAGE_D.confirmed), `on its day a confirmed job is Out Today, got ${JSON.stringify(await contactTags())}`);
  const again = await sweepStageClock();
  assert(again.outToday === 0 && again.notCompleted === 0, "the clock moves a conversation once");
  await setDay(stageYesterday);
  const dayAfter = await sweepStageClock();
  assert(dayAfter.notCompleted >= 1 && sameTags(await contactTags(), [STAGE_D.notCompleted, STAGE_W.balanceDue, "vip"]), `after its day an unfinished job is Not Completed, got ${JSON.stringify(await contactTags())}`);

  // Completed: nobody owns the conversation any more.
  await db.update(conversation).set({ assignedAgentId: "smoke-agent" }).where(eq(conversation.id, stageConvoId));
  await applyTag({ ...stageTarget, tag: STAGE_D.completed });
  const doneConvo = (await db.select().from(conversation).where(eq(conversation.id, stageConvoId)))[0];
  assert(doneConvo.assignedAgentId === null, "a completed delivery is unassigned");
  assert(sameTags(await contactTags(), [STAGE_D.completed, STAGE_W.balanceDue, "vip"]), "Completed replaces Not Completed");

  // A reply clears No Response, and only that.
  await applyTag({ ...stageTarget, tag: STAGE_W.noResponse });
  await handleInboundMessage(stageContactId, { text: "sorry, I was away" });
  assert(sameTags(await contactTags(), [STAGE_D.completed, STAGE_W.balanceDue, "vip"]), `a reply clears No Response only, got ${JSON.stringify(await contactTags())}`);

  // (9) Stage signals: a tag move on an existing conversation, nothing else.
  const signalGraph = {
    nodes: [
      { id: "trigger", type: "trigger", data: {}, x: 0, y: 0 },
      { id: "stage", type: "remove_tag", data: { tag: STAGE_W.balanceDue }, x: 200, y: 0 },
      { id: "done", type: "end", data: {}, x: 400, y: 0 },
    ],
    edges: [{ from: "trigger", to: "stage" }, { from: "stage", to: "done" }],
  };
  await db.insert(automation).values({
    companyId: companyRow.id, channelId: channelRow.id, name: "Balance Paid", triggerType: "WEBHOOK",
    triggerConfig: { source: "erp", event: "balance_paid" }, status: "PUBLISHED", enabled: true, graph: signalGraph,
  });
  const countRows = async (table, column, id) => (await db.select().from(table).where(eq(column, id))).length;
  const contactsBefore = await countRows(contact, contact.companyId, companyRow.id);
  const unknown = await handleErpWebhook({ companySlug: SLUG, phone: "60111111444", name: "Never Messaged", automation: "Balance Paid", attributes: {} });
  assert(unknown.ok && unknown.triggered.length === 0 && unknown.conversationId === null, "a signal for an unknown phone triggers nothing");
  assert((await countRows(contact, contact.companyId, companyRow.id)) === contactsBefore, "a signal never creates a contact");

  const convosBefore = await countRows(conversation, conversation.contactId, stageContactId);
  const runsBefore = await countRows(automationRun, automationRun.contactId, stageContactId);
  const attrsBefore = JSON.stringify((await db.select().from(contact).where(eq(contact.id, stageContactId)))[0].attributes);
  await db.update(conversation).set({ status: "CLOSED" }).where(eq(conversation.id, stageConvoId));
  const paid = await handleErpWebhook({ companySlug: SLUG, phone: STAGE_PHONE, name: "Smoke Stage", automation: "Balance Paid", attributes: { company_code: "X" } });
  assert(paid.ok && paid.triggered[0] === "Balance Paid" && paid.conversationId === stageConvoId, `a signal acts on the existing conversation, got ${JSON.stringify(paid)}`);
  assert(sameTags(await contactTags(), [STAGE_D.completed, "vip"]), `Balance Paid takes the balance tag off, got ${JSON.stringify(await contactTags())}`);
  assert((await countRows(conversation, conversation.contactId, stageContactId)) === convosBefore, "a signal opens no conversation, even when the last one is closed");
  assert((await countRows(automationRun, automationRun.contactId, stageContactId)) === runsBefore, "a signal starts no run");
  assert(JSON.stringify((await db.select().from(contact).where(eq(contact.id, stageContactId)))[0].attributes) === attrsBefore, "a signal leaves the contact's attributes alone");

  // (10) Tags that follow another company (company.tag_owner_company_id): a
  //      follower's tags are written to, and removed from, the OWNER's list; the
  //      follower's own company never gets a tag row. Fresh companies, because
  //      the owner lookup is cached per db client for the whole run.
  const OWNER_SLUG = "smoke-trigger-tag-owner";
  const FOLLOWER_SLUG = "smoke-trigger-tag-follower";
  for (const slug of [OWNER_SLUG, FOLLOWER_SLUG]) {
    const old = await db.query.company.findFirst({ where: eq(company.slug, slug) });
    if (old) {
      await db.delete(schema.tag).where(eq(schema.tag.companyId, old.id));
      await db.delete(company).where(eq(company.id, old.id));
    }
  }
  const [ownerCo] = await db.insert(company).values({ name: "Smoke Tag Owner Co", slug: OWNER_SLUG }).returning();
  const [followerCo] = await db.insert(company).values({ name: "Smoke Tag Follower Co", slug: FOLLOWER_SLUG, tagOwnerCompanyId: ownerCo.id }).returning();
  const [followerContact] = await db.insert(contact).values({ companyId: followerCo.id, phone: "60111111555", name: "Smoke Follower" }).returning();
  const [followerConvo] = await db.insert(conversation).values({ channelId: channelRow.id, contactId: followerContact.id }).returning();
  const followerTarget = { companyId: followerCo.id, contactId: followerContact.id, conversationId: followerConvo.id };
  const tagsOf = async (companyId) => (await db.select({ name: schema.tag.name }).from(schema.tag).where(eq(schema.tag.companyId, companyId))).map((r) => r.name).sort();
  const heldBy = async () =>
    (await db.select({ name: schema.tag.name }).from(schema.contactTag).innerJoin(schema.tag, eq(schema.tag.id, schema.contactTag.tagId)).where(eq(schema.contactTag.contactId, followerContact.id))).map((r) => r.name).sort();

  await applyTag({ ...followerTarget, tag: STAGE_D.awaiting });
  await applyTag({ ...followerTarget, tag: "vip" });
  assert(JSON.stringify(await tagsOf(ownerCo.id)) === JSON.stringify([STAGE_D.awaiting, "vip"].sort()), `a follower's tags are created in the owner's list, got ${JSON.stringify(await tagsOf(ownerCo.id))}`);
  assert((await tagsOf(followerCo.id)).length === 0, "the follower company gets no tag rows of its own");
  assert(JSON.stringify(await heldBy()) === JSON.stringify([STAGE_D.awaiting, "vip"].sort()), "the follower's contact holds the owner's tags");
  await applyTag({ ...followerTarget, tag: STAGE_D.confirmed });
  assert(JSON.stringify(await heldBy()) === JSON.stringify([STAGE_D.confirmed, "vip"].sort()), `a stage tag still takes its line's other stage off across companies, got ${JSON.stringify(await heldBy())}`);
  const { removeTagsByName: removeByName } = await import("../src/lib/automation/stage-apply.ts");
  await removeByName(followerCo.id, followerContact.id, ["vip"]);
  assert(JSON.stringify(await heldBy()) === JSON.stringify([STAGE_D.confirmed]), "remove_tag finds the owner's tag by name");
  // The company that owns its tags is unaffected: the stage section above ran on it.
  assert((await tagsOf(companyRow.id)).includes("vip"), "a company with no owner set keeps its own tags");

  // (11) A typed question takes words and nothing else (2026-12-28). Through the
  //      real webhook, as WhatsApp delivers it: a voice note, a sticker, a location pin,
  //      a reaction or a photo without a caption was saved as the address (empty, or
  //      "[attachment]"), and the address was never asked for again. Now the question
  //      stays open, the message is in the chat, unread, and somebody is given the chat.
  //      The customer is told, once for each question (src/lib/automation/ask-to-type.ts).
  const { POST } = await import("../src/app/api/webhooks/whatsapp/route.ts");
  const { ensureAutoAssignTable } = await import("../src/db/ensure-auto-assign.ts");
  const { ensureAutoReplyTable } = await import("../src/db/ensure-auto-reply.ts");
  const { sendOutbound } = await import("../src/lib/whatsapp/transport.ts");
  const { waitingSince } = await import("../src/lib/waiting.ts");
  // A delivery Meta did not sign is taken only in DEMO with no app secret (lib/whatsapp/signature.ts).
  process.env.WHATSAPP_MODE = "DEMO";
  process.env.WHATSAPP_APP_SECRET = "";
  const META_NUMBER = "smoke-trigger-number";
  const TYPING_PHONE = "60111111666";
  await db.update(channel).set({ phoneNumberId: META_NUMBER }).where(eq(channel.id, channelRow.id));
  await ensureAutoAssignTable(db);
  await db.insert(schema.autoAssign).values({ companyId: companyRow.id, enabled: true });
  const [desk] = await db.insert(schema.member).values({ companyId: companyRow.id, name: "Smoke Desk", email: "smoke-trigger-desk@smoke.test" }).returning();
  await sql`update connect.member set last_seen_at = now() where id = ${desk.id}`;
  await db.insert(automation).values({
    companyId: companyRow.id, channelId: channelRow.id, name: "Smoke Address", triggerType: "WEBHOOK",
    triggerConfig: { source: "erp", event: "smoke_address" }, status: "PUBLISHED", enabled: true,
    graph: {
      nodes: [
        { id: "trigger", type: "trigger", data: {}, x: 0, y: 0 },
        { id: "address", type: "collect_input", data: { message: "What is the full delivery address?", saveTo: "smoke_address" }, x: 200, y: 0 },
        { id: "remark", type: "collect_input", data: { message: "Any remark for the driver?", saveTo: "smoke_remark" }, x: 400, y: 0 },
        { id: "end", type: "end", data: {}, x: 600, y: 0 },
      ],
      edges: [{ from: "trigger", to: "address" }, { from: "address", to: "remark" }, { from: "remark", to: "end" }],
    },
  });
  let typing;
  const ask = async () => {
    typing = await handleErpWebhook({ companySlug: SLUG, phone: TYPING_PHONE, name: "Smoke Typing", automation: "Smoke Address", attributes: {} });
  };
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const weSent = () => sql`
    select m.body, m.conversation_id as chat from connect.message m join connect.conversation c on c.id = m.conversation_id
    where c.contact_id = ${typing.contactId} and m.direction = 'OUT' order by m.created_at`;
  let deliveries = 0;
  // One delivery. It names no media id, so nothing is fetched.
  const deliver = async (what) => {
    const id = `wamid.SMOKE-TYPING-${++deliveries}`;
    const value = { metadata: { phone_number_id: META_NUMBER }, messages: [{ from: TYPING_PHONE, id, ...what }] };
    await POST(new Request("http://localhost/api/webhooks/whatsapp", { method: "POST", body: JSON.stringify({ entry: [{ changes: [{ value }] }] }) }));
    return id;
  };
  // The same, what it left behind and what we said to it.
  const arrives = async (what) => {
    const before = (await weSent()).length;
    const id = await deliver(what);
    const said = (await weSent()).slice(before);
    const [row] = await db.select().from(message).where(eq(message.waMessageId, id));
    assert(said.every((m) => m.chat === row?.conversationId), `what we say to ${what.type} is said in the chat it is in`);
    const [{ attributes }] = await db.select().from(contact).where(eq(contact.id, typing.contactId));
    const { status, cursorNodeId } = await runById(typing.runs[0]);
    return { shown: row?.body, at: status === "waiting" ? cursorNodeId : status, address: attributes?.smoke_address, remark: attributes?.smoke_remark, said: said.map((m) => m.body) };
  };
  const theChat = async () => (await db
    .select({ unread: conversation.unreadCount, owner: conversation.assignedAgentId, waiting: waitingSince(conversation.id) })
    .from(conversation).where(eq(conversation.id, typing.conversationId)))[0];

  // The wording the owner approved.
  const TYPE_IT = "Sorry, we can only read typed answers here. Please type your answer in a single message.";
  const VOICE = { type: "audio", audio: { voice: true } };
  const STICKER = { type: "sticker", sticker: {} };
  const PIN = { type: "location", location: { latitude: 1, longitude: 2 } };
  const VIDEO = { type: "video", video: {} };
  const CARD = { type: "contacts", contacts: [{ name: { formatted_name: "Smoke Friend" } }] };
  const PHOTO = { type: "image", image: {} };
  await ask();
  for (const [what, shown, said] of [
    // Nobody writing in, and what may be a payment slip: nothing is said, and the one message is not used up.
    [{ type: "reaction", reaction: { emoji: "👍" } }, "[reaction] 👍", []],
    [PHOTO, "[attachment]", []],
    [{ type: "document", document: {} }, "[attachment]", []],
    [{ type: "unsupported", unsupported: { type: "revoke" } }, "[The customer deleted a message]", []],
    [{ type: "unsupported", unsupported: { type: "unknown" } }, "[This message cannot be shown here - ask the customer to send it again]", []],
    [VOICE, "[voice message]", [TYPE_IT]],
    // Once for each question, not for each message.
    [STICKER, "[sticker]", []],
    [PIN, "[location]\nhttps://maps.google.com/?q=1,2", []],
  ]) {
    const left = await arrives(what);
    assert(left.at === "address" && left.address === undefined, `${shown} is not an address: the question stays open, got ${JSON.stringify(left)}`);
    assert(left.shown === shown, `and it is in the chat as ${shown}, got ${left.shown}`);
    assert(same(left.said, said), `to ${shown} we say ${JSON.stringify(said)}, got ${JSON.stringify(left.said)}`);
  }
  // A reaction keeps which message it is on; the notice ahead of an album is not a message.
  const reactionId = await deliver({ type: "reaction", reaction: { message_id: "wamid.SMOKE-TARGET", emoji: "👍" } });
  const [reacted] = await db.select().from(message).where(eq(message.waMessageId, reactionId));
  assert(reacted.interactivePayload?.reactsTo === "wamid.SMOKE-TARGET" && reacted.interactivePayload.emoji === "👍", `a reaction names its message, got ${JSON.stringify(reacted.interactivePayload)}`);
  const inChat = deliveries;
  const albumId = await deliver({ type: "unsupported", unsupported: { type: "album" } });
  assert((await db.select().from(message).where(eq(message.waMessageId, albumId))).length === 0, "an album notice is not stored");
  let chat = await theChat();
  assert(chat.unread === inChat && chat.owner === desk.id, `the chat is unread and somebody has it, got ${JSON.stringify(chat)}`);

  const ADDRESS = '12 Smoke Street,\nTaman "Smoke"';
  let left = await arrives({ type: "text", text: { body: ADDRESS } });
  assert(left.address === ADDRESS && left.at === "remark", `the words that follow are the address, got ${JSON.stringify(left)}`);
  left = await arrives(STICKER);
  assert(left.at === "remark" && same(left.said, [TYPE_IT]), `the next question has its own, got ${JSON.stringify(left)}`);
  left = await arrives({ type: "image", image: { caption: "leave it at the gate" } });
  assert(left.remark === "leave it at the gate" && left.at === "completed", `a photo's caption is an answer, got ${JSON.stringify(left)}`);
  left = await arrives(VOICE);
  assert(same(left.said, []), `nothing is asked any more, got ${JSON.stringify(left.said)}`);

  // It is not our answer: the chat is unread, somebody is given it, and the customer still waits for us.
  for (const what of [VOICE, STICKER, PIN, VIDEO, CARD]) {
    await ask();
    await db.update(conversation).set({ unreadCount: 0, assignedAgentId: null }).where(eq(conversation.id, typing.conversationId));
    const { updatedAt: askedAt } = await runById(typing.runs[0]);
    left = await arrives(what);
    assert(left.at === "address" && same(left.said, [TYPE_IT]), `${what.type}: asked to type, and the question stays open, got ${JSON.stringify(left)}`);
    chat = await theChat();
    assert(chat.unread === 1 && chat.owner === desk.id && chat.waiting, `${what.type}: unread, with an owner, waiting for us, got ${JSON.stringify(chat)}`);
    assert(+(await runById(typing.runs[0])).updatedAt === +askedAt, `${what.type}: the run keeps the time its question was asked`);
  }

  // Not while the flow is paused, which does not use it up.
  await ask();
  const setRun = (status) => db.update(automationRun).set({ status }).where(eq(automationRun.id, typing.runs[0]));
  await setRun("paused");
  assert(same((await arrives(VOICE)).said, []), "nothing is said while the flow is paused");
  await setRun("waiting");
  assert(same((await arrives(VOICE)).said, [TYPE_IT]), "and it still can be once the flow goes on");

  // Not when the question is no longer the last thing we said: a colleague's words, or another flow's.
  for (const from of [{ isBot: false, sentByMemberId: desk.id }, { isBot: true }]) {
    await ask();
    await sendOutbound(typing.conversationId, "Smoke: let me look into it.", from);
    left = await arrives(VOICE);
    assert(left.at === "address" && same(left.said, []), `nothing is said after ${from.isBot ? "another flow" : "a colleague"} wrote, got ${JSON.stringify(left)}`);
  }

  // What is said from another number is another chat, and a question with buttons wants no typing.
  await ask();
  const [elsewhere] = await db.insert(conversation).values({ channelId: serviceChannelRow.id, contactId: typing.contactId }).returning();
  await sendOutbound(elsewhere.id, "Smoke: from the other number.", { isBot: false, sentByMemberId: desk.id });
  assert(same((await arrives(VOICE)).said, [TYPE_IT]), "a colleague's words from another number change nothing here");
  const buttons = await handleErpWebhook({ companySlug: SLUG, phone: TYPING_PHONE, name: "Smoke Typing", automation: CALLBACK_ID, attributes: {} });
  assert((await runById(buttons.runs[0])).context.waitingFor === "button", "the last question has buttons");
  assert(same((await arrives(VOICE)).said, []), "and nobody is asked to type an answer to it");

  // Nor to a voice note from before the question (the file is fetched first, and the
  // words behind it can be answered meanwhile), nor when the question never arrived.
  await ask();
  const question = (await runById(typing.runs[0])).context.askedMessageId;
  assert(question, "the run knows which message its question is");
  await sql`update connect.message set created_at = created_at + interval '1 hour' where id = ${question}`;
  assert(same((await arrives(VOICE)).said, []), "a voice note from before the question is no answer to it");
  await sql`update connect.message set created_at = created_at - interval '1 hour', status = 'FAILED' where id = ${question}`;
  assert(same((await arrives(VOICE)).said, []), "a question WhatsApp refused is not on the customer's screen");

  // Somebody pressed Resolve: the voice note opens a new chat, and we say it there.
  await ask();
  await db.update(conversation).set({ status: "CLOSED" }).where(eq(conversation.id, typing.conversationId));
  assert(same((await arrives(VOICE)).said, [TYPE_IT]), "the question is still open after Resolve");

  // One message gets one of ours. The away message is due on every message here: the shop is always closed.
  const AWAY = "Smoke: we are closed.";
  await ensureAutoReplyTable(db);
  await db.insert(schema.autoReply).values({ companyId: companyRow.id, awayEnabled: true, awayText: AWAY, hours: {}, awayRepeatHours: 0 });
  await ask();
  for (const [what, said] of [
    [PHOTO, [AWAY]],
    [VOICE, [TYPE_IT]], // the away message is nobody's answer, so the question is still the last thing we said
    [VOICE, [AWAY]],
  ]) {
    left = await arrives(what);
    assert(left.at === "address" && same(left.said, said), `with the away message on, to ${what.type} we say ${said}, got ${JSON.stringify(left)}`);
  }
  await ask();
  const before = (await weSent()).length;
  await Promise.all([deliver(VOICE), deliver(STICKER)]);
  const toBoth = (await weSent()).slice(before).map((m) => m.body).sort();
  assert(same(toBoth, [TYPE_IT, AWAY].sort()), `of two at the same moment one is asked to type, got ${JSON.stringify(toBoth)}`);

  // Other smokes use this database after this one: no number, colleague or payment is left for them.
  await db.update(channel).set({ phoneNumberId: null }).where(eq(channel.id, channelRow.id));
  await db.delete(schema.payment).where(eq(schema.payment.contactId, typing.contactId));
  await sql`delete from connect.webhook_event where payload::text like ${`%${META_NUMBER}%`}`;
  for (const table of ["auto_assign", "auto_reply", "activity_log", "member"]) await sql`delete from ${sql(`connect.${table}`)} where company_id = ${companyRow.id}`;

  console.log("SMOKE PASS:");
  console.log(`  automation:     ${autoRow.id} (${autoRow.name})`);
  console.log(`  contact:        ${contactId}`);
  console.log(`  conversation:   ${conversationId}`);
  console.log(`  run:            ${run.id} → ${run.status}`);
  console.log(`  outbound msgs:  ${outAfterReply.length}`);
  console.log(`  router matched: ${routed.matched}`);

  await sql.end();
  process.exit(0);
}

main().catch((e) => {
  // Print the full error (with cause, e.g. the underlying ECONNREFUSED) so CI logs
  // are actionable, not just the migrator's wrapped "Failed query" message.
  console.error(e);
  process.exit(1);
});
