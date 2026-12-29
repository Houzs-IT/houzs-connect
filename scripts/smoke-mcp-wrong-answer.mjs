// Pure smoke for report_wrong_answer and the call log's new fields (phase 2,
// src/lib/mcp/wrong-answer.ts): the hub call against a FAKE hub (fields,
// headers, idempotency key), the 20-a-day limit, the "IT must set the hub key"
// answer, a hub failure, redaction of the logged question, and that no secret,
// key or reported number reaches the call log. No DB, no network.

import { createHash } from "node:crypto";
import { register as registerCjs } from "tsx/cjs/api";
import { register as registerEsm } from "tsx/esm/api";

registerCjs();
registerEsm();

let n = 0;
function assert(cond, msg) {
  n++;
  if (!cond) throw new Error(`ASSERT FAILED: ${msg}`);
}

// tsx may hand a TypeScript module back as CommonJS (its exports under default).
const load = async (p) => {
  const m = await import(p);
  return m.default && Object.keys(m).length === 1 ? m.default : m;
};
const W = await load("../src/lib/mcp/wrong-answer.ts");

const HUB_KEY = "hub_CONNECT_" + "s3cr3tKEYs3cr3tKEYs3cr3tKEY";
const NOW = new Date("2026-12-16T03:00:00Z"); // 11:00 in Malaysia
const reporter = { id: "mem_zztest_1", reporterId: "zztest.agent@example.test", name: "ZZTEST Agent", email: "zztest.agent@example.test", company: "ZZTEST Sdn Bhd", department: "Service" };

/** A fake hub: records each request and answers with `answer(n)`. */
function fakeHub(answer = () => ({ status: 201, body: { code: "CONNECT-0042", status: "open" } })) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url: String(url), init, body: JSON.parse(String(init.body)) });
    const a = answer(calls.length);
    if (a instanceof Error) throw a;
    return new Response(JSON.stringify(a.body), { status: a.status, headers: { "content-type": "application/json" } });
  };
  return { calls, fetch };
}

/** A fake mcp_feedback table (the real one, with its lock, is tested in smoke-mcp-db). */
function fakeStore(recent = 0) {
  const rows = [];
  return {
    rows,
    async reserve(row, perDay) {
      const same = rows.find((x) => x.idempotencyKey === row.idempotencyKey && ["filed", "sending"].includes(x.status));
      if (same) return same.status === "filed" ? { kind: "duplicate", hubTicketCode: same.hubTicketCode } : { kind: "busy" };
      if (recent + rows.filter((x) => x.staffId === row.staffId && ["filed", "sending"].includes(x.status)).length >= perDay) return { kind: "limit" };
      rows.push({ ...row });
      return { kind: "ok" };
    },
    async finish(id, status, hubTicketCode) {
      Object.assign(rows.find((x) => x.id === id), { status, hubTicketCode });
    },
    // What the database would recognise in the text.
    async findCustomerText(text, sentences) {
      return { names: ["Wong Ah Kow", "Ali", "Siti", "王小姐", "Sales", "Today"].filter((x) => text.toLowerCase().includes(x.toLowerCase())), messages: sentences.filter((x) => ["my sofa is torn and I want a refund", "床坏了要退款"].includes(x)) };
    },
  };
}

let ids = 0;
const deps = (over = {}) => ({
  reporter,
  hub: { base: "https://hub.example.test/", key: HUB_KEY },
  store: fakeStore(),
  fetch: fakeHub().fetch,
  now: NOW,
  mcpVersion: "1.0.0",
  newId: () => `mcpf_test_${++ids}`,
  knownMetric: (id) => ["reply_sla", "inbox_overview"].includes(id),
  metricDefinition: (id) => (id === "reply_sla" ? "Minutes from a customer's message to our first reply; the target is 30." : null),
  ...over,
});
const ARGS = { question: "What is my reply SLA today? Email me at boss@example.test", mcp_value: "12", staff_value: "35", metric_id: "reply_sla", note: "Dashboard, today" };

// ── 1. The hub call: URL, method, headers, body ──
{
  const hub = fakeHub();
  const store = fakeStore();
  const o = await W.reportWrongAnswer(deps({ fetch: hub.fetch, store }), ARGS);
  assert(o.ok && o.status === 200, "a report is filed");
  assert(o.text.includes("CONNECT-0042") && o.structured.ticket === "CONNECT-0042", "the ticket code is returned");
  assert(hub.calls.length === 1, "one hub call");
  const c = hub.calls[0];
  assert(c.url === "https://hub.example.test/api/v1/sys/tickets", "POST /api/v1/sys/tickets on the hub");
  assert(c.init.method === "POST", "method POST");
  const h = c.init.headers;
  assert(h.Authorization === `Bearer ${HUB_KEY}`, "the system's existing hub key as a Bearer");
  assert(h["X-Reporter-Id"] === reporter.reporterId, "X-Reporter-Id is the person from the session");
  assert(h["X-Person-Name"] === "ZZTEST Agent" && h["X-Person-Email"] === reporter.email && h["X-Person-Company"] === "ZZTEST Sdn Bhd", "person name, email and company headers");
  assert(h["Content-Type"] === "application/json", "JSON body");
  const b = c.body;
  assert(b.type === "bug" && b.priority === "medium", "type bug, priority medium (owner defaults)");
  assert(b.source_kind === "mcp_error", "source_kind=mcp_error");
  assert(/^[0-9a-f]{64}$/.test(b.idempotency_key), "idempotency_key is a sha256");
  assert(b.reporter_name === "ZZTEST Agent" && b.title.length <= 200, "reporter_name and a short title");
  for (const k of ["system", "call_id", "mcp_version", "metric_id", "metric_definition", "mcp_value", "staff_value"]) assert(k in b.meta, `meta.${k}`);
  assert(b.meta.system === "CONNECT" && b.meta.mcp_version === "1.0.0" && b.meta.metric_id === "reply_sla", "meta: system, version, metric");
  assert(b.meta.metric_definition.startsWith("Minutes from"), "meta carries the metric definition");
  assert(b.meta.mcp_value === "12" && b.meta.staff_value === "35", "meta carries both numbers");
  assert(!JSON.stringify(b).includes("boss@example.test"), "an email in the question is scrubbed before it leaves");
  assert(store.rows.length === 1 && store.rows[0].status === "filed" && store.rows[0].hubTicketCode === "CONNECT-0042", "an mcp_feedback row links the ticket");
  assert(store.rows[0].kind === "wrong_number" && store.rows[0].staffId === reporter.id, "feedback row: kind and staff from the session");

  // Who reports comes from the session, never the arguments.
  const hub2 = fakeHub();
  await W.reportWrongAnswer(deps({ fetch: hub2.fetch }), { ...ARGS, question: "other", reporter_id: "someone.else@example.test", staff_id: "x" });
  assert(hub2.calls[0].init.headers["X-Reporter-Id"] === reporter.reporterId, "an X-Reporter-Id argument is ignored");

  // A non-ASCII name stays out of the headers (the Workers runtime refuses it) but is in the body.
  const hub3 = fakeHub();
  await W.reportWrongAnswer(deps({ fetch: hub3.fetch, reporter: { ...reporter, name: "王小明" } }), ARGS);
  assert(!("X-Person-Name" in hub3.calls[0].init.headers) && hub3.calls[0].body.reporter_name === "王小明", "a Chinese name goes in reporter_name, not a header");
}

// ── 2. Idempotency: sha256(call_id or question | person | Malaysia day) ──
{
  const sha = (s) => createHash("sha256").update(s).digest("hex");
  const q = "What is my reply SLA today?";
  assert((await W.idempotencyKey(q, "p1", NOW)) === sha(`what is my reply sla today?|p1|2026-12-16`), "the key is sha256(question|person|day)");
  assert((await W.idempotencyKey(q, "p1", new Date("2026-12-16T17:00:00Z"))) === sha(`what is my reply sla today?|p1|2026-12-17`), "the day is Malaysia's (UTC+8)");
  assert((await W.idempotencyKey(q, "p1", NOW)) !== (await W.idempotencyKey(q, "p2", NOW)), "another person, another key");

  const hub = fakeHub();
  const store = fakeStore();
  const d = deps({ fetch: hub.fetch, store });
  await W.reportWrongAnswer(d, { ...ARGS, call_id: "mcpl_abc123def456" });
  assert(hub.calls[0].body.idempotency_key === sha(`mcpl_abc123def456|${reporter.id}|2026-12-16`), "with call_id the key uses the call id");
  const again = await W.reportWrongAnswer(d, { ...ARGS, call_id: "mcpl_abc123def456", question: "asked differently" });
  assert(again.ok && again.structured.duplicate === true && again.text.includes("CONNECT-0042"), "the same report again returns the ticket already filed");
  assert(hub.calls.length === 1 && store.rows.length === 1, "and calls the hub no second time");

  // The hub's own idempotency (200 = the existing ticket) is reported as a duplicate.
  const hub200 = fakeHub(() => ({ status: 200, body: { code: "CONNECT-0042", status: "open" } }));
  const o = await W.reportWrongAnswer(deps({ fetch: hub200.fetch }), ARGS);
  assert(o.ok && o.structured.duplicate === true, "a hub 200 is the existing ticket");
}

// ── 3. At most 20 a person a day ──
{
  const hub = fakeHub();
  const o = await W.reportWrongAnswer(deps({ fetch: hub.fetch, store: fakeStore(20) }), ARGS);
  assert(!o.ok && o.status === 429 && o.text.includes("20"), "the 21st report in 24 hours is refused");
  assert(hub.calls.length === 0, "and never reaches the hub");
  const ok = await W.reportWrongAnswer(deps({ fetch: fakeHub().fetch, store: fakeStore(19) }), ARGS);
  assert(ok.ok, "the 20th is filed");
  assert(W.WRONG_ANSWER.perDay === 20, "the limit is one constant");
}

// ── 4. No hub key: a clear answer and a logged attempt, never silent ──
{
  const hub = fakeHub();
  const store = fakeStore();
  const o = await W.reportWrongAnswer(deps({ hub: null, fetch: hub.fetch, store }), ARGS);
  assert(!o.ok && o.status === 501, "not filed without the hub key");
  assert(o.text.includes("IT must set the hub key"), "the answer says IT must set the hub key");
  assert(store.rows.length === 1 && store.rows[0].status === "hub_not_configured", "the attempt is logged in mcp_feedback");
  assert(hub.calls.length === 0, "nothing is sent");
  assert(W.errorClassOf(o.status, o.ok, o.note) === "not_configured", "error_class not_configured");
}

// ── 5. Hub down or refusing: not filed, logged, retry is safe ──
{
  for (const answer of [() => new Error("connect ECONNREFUSED"), () => ({ status: 500, body: { error: "boom" } }), () => ({ status: 401, body: { error: "Invalid API key" } })]) {
    const store = fakeStore();
    const o = await W.reportWrongAnswer(deps({ fetch: fakeHub(answer).fetch, store }), ARGS);
    assert(!o.ok && o.status === 502 && store.rows[0].status === "hub_failed", "a hub failure is reported and logged");
    assert(!o.text.includes(HUB_KEY), "the hub key is never in the answer");
  }
  const missing = await W.reportWrongAnswer(deps(), { question: "x", mcp_value: "", staff_value: "3" });
  assert(!missing.ok && missing.status === 400, "both numbers are required");
}

// ── 6. Redaction: the logged question keeps what was asked, never secrets or values ──
{
  const raw =
    "Sales for ali@example.test 0123456789 IC 900101-14-5678 card 4111 1111 1111 1111 acct 1234567890123 passport A12345678 " +
    "token sk-live_abcdefghijklmnop Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig RM 12,345.60 total 98765 on 2026-12-16 hub_CONNECT_zzzzzzzzzzzzzzzzzzzz";
  const r = W.redactQuestion(raw);
  for (const leak of ["ali@example.test", "0123456789", "900101", "4111", "1234567890123", "A12345678", "sk-live", "eyJhbGci", "12,345", "98765", "hub_CONNECT"]) {
    assert(!r.includes(leak), `redactQuestion drops ${leak}`);
  }
  assert(r.includes("Sales for") && r.includes("2026"), "what was asked stays, and the year");
  assert(W.redactQuestion("word ".repeat(200)).length === 300, "at most 300 characters");
  assert(W.questionOf("how_to", { question: "How do I close a chat?" }) === "How do I close a chat?", "a how-to question is kept");
  for (const [tool, args] of [["search", { query: "Wong Ah Kow" }], ["explain_error", { text: "pasted" }], ["propose_chat_reply", { text: "Dear Ali" }], ["export_excel", { query: "Ali" }], ["connect_get", { q: "Ali" }]])
    assert(W.questionOf(tool, args) === "", `${tool}: its text is not kept`);
  for (const v of ["RM 1,234,567.89", "12", "35%", "12 min", "-3.5", "0", "none", "没有"]) assert(W.reportedNumber(v) !== null, `${v} is a number`);
  for (const v of ["4111 1111 1111 1111", "0123456789", "012-345 6789", "Unit 12", "12 (Wong Ah Kow)", "he wants his money back", ""]) assert(W.reportedNumber(v) === null, `${v} is not a reported number`);
}

// ── 6b. No customer's name or words reach the row or the ticket ──
{
  for (const question of [
    'Why 12 complaints? Customer wrote "my bed frame broke yesterday"',
    "Why 12 complaints? 顾客说「我的床坏了，要退款」",
    "Why 12 complaints?\nWong: my bed frame broke yesterday\n> my bed frame broke yesterday",
    "Why 12 complaints? my sofa is torn and I want a refund. For Wong Ah Kow, ali and 王小姐",
  ]) {
    const hub = fakeHub();
    const store = fakeStore();
    const o = await W.reportWrongAnswer(deps({ fetch: hub.fetch, store }), { question, mcp_value: "12", staff_value: "9", note: question });
    const all = JSON.stringify([store.rows, hub.calls.map((c) => c.body), o]);
    assert(o.ok && !/bed frame|床坏|torn|Wong|\bali\b|王小姐/i.test(all) && all.includes("Why 12 complaints?"), `customer text is out: ${all.slice(0, 500)}`);
  }
  // Each of these once kept a customer's words or name (review of #327).
  for (const question of [
    'Why 12? "ok" and then "my bed broke"',
    "Why 12? Wong: my bed broke",
    'Why 12? he said "my bed broke',
    "Why 12? 床坏了要退款",
    `Why 12? ${"word ".repeat(56)}Wong Ah Kow`,
    "Why 12? call (012) 345.6789",
    `${"a b c d e f g. ".repeat(20)} my sofa is torn and I want a refund`,
  ]) {
    const q = W.redactQuestion(await W.cleanQuestion(question, fakeStore().findCustomerText));
    assert(!/bed broke|床坏|Wong A|torn|345/.test(q), `out: ${q}`);
  }
  // And these were wrongly taken out.
  for (const question of ["Sales today by channel", "Chats from 2026-12-01 - 2026-12-15", "Chats from 2026-12-01 to 2026-12-15", "Filter: waiting for reply", "opens at 10:30", "the customer's chats aren't counted"]) {
    const q = await W.cleanQuestion(question, fakeStore().findCustomerText);
    assert(q === question, `kept: ${q}`);
  }
  // The answer must not tell whether a customer or a message exists: known and unknown names answer alike.
  for (const v of ["Wong Ah Kow", "Nobody Known"]) {
    const o = await W.reportWrongAnswer(deps({ hub: null }), { question: `chats of ${v}`, mcp_value: "4", staff_value: "6", note: v });
    assert(o.status === 501 && !/customer\]|Wong|Nobody/.test(o.text), `same answer for ${v}`);
    const bad = await W.reportWrongAnswer(deps(), { question: "x", mcp_value: `${v} 12`, staff_value: "6" });
    assert(bad.status === 400, "refused whoever it names");
  }
  // metric_id and call_id: only what the connector itself knows.
  {
    const hub = fakeHub();
    const store = fakeStore();
    const o = await W.reportWrongAnswer(deps({ fetch: hub.fetch, store }), { ...ARGS, metric_id: "Wong_Ah_Kow_0123456789", call_id: "sk-live_abcdefghijklmnop" });
    assert(o.ok && !/Wong_Ah|sk-live/.test(JSON.stringify([o, store.rows, hub.calls.map((c) => c.body)])) && o.metricIds === null, "an unknown metric or call id is dropped");
  }
  // Two different reports whose cleaned text is the same are two reports.
  {
    const hub = fakeHub();
    const store = fakeStore();
    const d = deps({ fetch: hub.fetch, store });
    await W.reportWrongAnswer(d, { question: "chats of Ali", mcp_value: "4", staff_value: "6" });
    await W.reportWrongAnswer(d, { question: "chats of Siti", mcp_value: "4", staff_value: "6" });
    await W.reportWrongAnswer(d, { question: "chats of Siti", mcp_value: "5", staff_value: "6" });
    assert(hub.calls.length === 3, `three reports, three tickets (${hub.calls.length})`);
  }
  // A ticket that exists is told as filed even when noting it here fails.
  {
    const warn = console.warn;
    console.warn = () => {};
    const o = await W.reportWrongAnswer(deps({ store: { ...fakeStore(), finish: async () => { throw new Error("db down"); } } }), ARGS);
    console.warn = warn;
    assert(o.ok && o.text.includes("CONNECT-0042"), "filed, although not noted");
  }
  // 100,000 characters answer at once (it took up to 23 s).
  for (const ch of ["\n", '"', "a", "a:", "1 ", "“ "]) {
    const t0 = Date.now();
    await W.cleanQuestion(W.questionOf("how_to", { question: ch.repeat(100_000) }), fakeStore().findCustomerText);
    assert(Date.now() - t0 < 500, `a long text is quick (${JSON.stringify(ch)}: ${Date.now() - t0} ms)`);
  }
  assert(W.dropFound("quality of Ali's chats", { names: ["Ali"], messages: [] }) === "quality of [customer]'s chats", "a name is a whole word");
  const hub = fakeHub();
  const o = await W.reportWrongAnswer(deps({ fetch: hub.fetch }), { ...ARGS, mcp_value: "he wants his money back" });
  assert(!o.ok && o.status === 400 && hub.calls.length === 0, "a value that is not a number is refused");
}

// ── 7. The call log gets no secret and no reported number ──
{
  const warn = console.warn;
  const said = [];
  console.warn = (...a) => said.push(a.join(" "));
  const o = await W.reportWrongAnswer(deps({ fetch: fakeHub(() => new Error(`refused for ${HUB_KEY}`)).fetch }), { ...ARGS, mcp_value: "77123", staff_value: "88456" });
  console.warn = warn;
  const logged = JSON.stringify({ note: o.note, target: o.target, q: o.questionRedacted, m: o.metricIds });
  for (const leak of [HUB_KEY, "77123", "88456", "boss@example.test"]) assert(!logged.includes(leak), `the call log never holds ${leak.slice(0, 12)}`);
  assert(said.length === 1 && !said.join(" ").includes(HUB_KEY), "the server log line never holds the hub key");
  const ok = await W.reportWrongAnswer(deps(), { ...ARGS, mcp_value: "77123", staff_value: "88456" });
  const logged2 = JSON.stringify({ note: ok.note, target: ok.target, q: ok.questionRedacted, m: ok.metricIds });
  assert(!logged2.includes("77123") && !logged2.includes("88456"), "nor on success");
  assert(ok.metricIds?.[0] === "reply_sla", "metric_ids carries the metric id");
}

// ── 8. error_class and client_version ──
{
  assert(W.errorClassOf(200, true) === null, "an answer has no error_class");
  assert(W.errorClassOf(429, false) === "rate_limited" && W.errorClassOf(403, false) === "forbidden" && W.errorClassOf(500, false) === "tool_error", "error classes");
  assert(W.errorClassOf(200, true, "no-guide") === "no_guide", "a help miss is no_guide");
  const why = (text, note = "", ok = false) => W.noteOrRefusal(note, ok, { type: "text", text });
  assert(why('"start_date" is required.') === '"start_date" is required.', "a refusal without a note keeps its sentence");
  assert(why(JSON.stringify({ refused: "This switch is off." })) === "This switch is off.", "also when it came as data");
  const kept = why('No conversation matches "ZZTEST Ali", 0123456789, ali@example.test, RM 12,345.60.');
  assert(["Ali", "0123456789", "ali@", "12,345"].every((leak) => !kept.includes(leak)), "nothing somebody typed is kept");
  assert(why("Wait.", "rate limited") === "rate limited" && why("Fine.", "", true) === "", "a tool's own note stays; an answer has none");
  assert(W.clientVersionOf("Claude-User/1.0 (+https://claude.ai)\r\n") === "Claude-User/1.0 (+https://claude.ai)", "client_version from the User-Agent");
  assert(W.clientVersionOf("") === null && W.clientVersionOf("x".repeat(200)).length === 80, "client_version empty or capped");
  assert(W.QUESTION_RETENTION_DAYS === 180, "question text kept 180 days");
}

// ── 9. The tool: listed to everyone, read tier, says when to use it; explain_error points to it ──
{
  const srv = await load("../src/lib/mcp/server.ts");
  const listed = srv.toolsFor([], "AGENT", null);
  const t = listed.find((x) => x.name === "report_wrong_answer");
  assert(t, "listed to an agent with no modules and actions switched off");
  assert(/disagrees with the number the AI gave/.test(t.description), "the description says when staff use it");
  assert(t.annotations.destructiveHint === false && t.inputSchema.required.join() === "question,mcp_value,staff_value", "not destructive; question and both numbers required");
  for (const k of ["question", "call_id", "metric_id", "mcp_value", "staff_value", "note"]) assert(k in t.inputSchema.properties, `argument ${k}`);
  const H = await load("../src/lib/mcp/howto.ts");
  const miss = H.runHowtoTool({ viewer: { role: "AGENT", modules: [], company: "" }, origin: "https://x.test" }, "explain_error", { text: "zq qz something nobody wrote" });
  assert(miss.result.content[0].text.includes("report_wrong_answer"), "explain_error's no-match answer offers report_wrong_answer");
}

console.log(`smoke-mcp-wrong-answer: ${n} checks passed`);
