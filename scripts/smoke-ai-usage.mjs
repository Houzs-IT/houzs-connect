// Every call to Claude leaves one row in connect.ai_usage: what it used, for
// which company, a failure and a retry too. The app's own calls against a
// loopback Claude and a real Postgres. Nothing leaves this machine.
//
//   DATABASE_URL='postgres://postgres:postgres@localhost:5432/postgres?sslmode=disable' node scripts/smoke-ai-usage.mjs

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { harness, counter } from "./lib/db-harness.mjs";

const h = await harness();
const { check, done } = counter();
const { client, id } = h;

// --- no call without a record (source) ---------------------------------------
const files = execFileSync("git", ["ls-files", "-co", "--exclude-standard", "src", "cron-worker"], { cwd: h.root, encoding: "utf8" })
  .split("\n").filter((f) => /\.(ts|tsx|js|mjs)$/.test(f));
/** What calls Claude without recordedFetch(). `text` is one file's source. */
function unrecorded(text) {
  const code = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const bad = [];
  const made = code.match(/new Anthropic\([^;]*;/g) ?? [];
  for (const c of made) if (!/\bfetch: recordedFetch\(/.test(c)) bad.push(c);
  if (/\.messages\.(create|parse|stream)\(|\.messages\.batches|\.beta\.messages/.test(code) && made.length === 0) bad.push("calls a client made elsewhere");
  // By hand: only the connection test's post(), to the free token count, or to /messages with no key.
  if (/api\.anthropic\.com/.test(code)) {
    if (!/await rawFetch\(\)\(`\$\{API\}\$\{path\}`/.test(code) || (code.match(/api\.anthropic\.com|\$\{API\}/g) ?? []).length !== 2) bad.push("sends to Claude's address by hand");
    for (const c of code.match(/await post\([^;]*;/g) ?? []) if (!/"\/messages\/count_tokens"/.test(c) && !/"\/messages", null,/.test(c)) bad.push(c);
  }
  return bad;
}
const callers = [];
const missing = [];
for (const f of files) {
  const text = readFileSync(resolve(h.root, f), "utf8");
  if (/new Anthropic\(/.test(text)) callers.push(f);
  for (const b of unrecorded(text)) missing.push(`FAILED: ${f}: a call to Claude that is not recorded (src/lib/ai-usage.ts): ${b.slice(0, 120)}`);
}
if (missing.length) {
  console.error(missing.join("\n"));
  process.exit(1);
}
check(callers.sort().join() === "src/lib/ai.ts,src/lib/receipt-vision.ts", `the files that call Claude, so a new one is looked at here (got ${callers})`);
check(unrecorded("const c = new Anthropic({ apiKey: k });").length === 1, "a client with the plain fetch is caught");
check(unrecorded('await fetch("https://api.anthropic.com/v1/messages", {});').length === 1, "a call by hand is caught");

// --- what was used -------------------------------------------------------------
let mode = "ok";
let sent = 0;
const SECRET_TEXT = "ZZTEST words of a customer";
const claude = createServer((r, res) => {
  r.resume();
  r.on("end", () => {
    sent++;
    const json = (status, body) => { res.writeHead(status, { "content-type": "application/json", "retry-after-ms": "1" }); res.end(JSON.stringify(body)); };
    if (mode === "busy" && sent === 1) return json(529, { type: "error", error: { type: "overloaded_error", message: SECRET_TEXT } });
    if (mode === "refused") return json(400, { type: "error", error: { type: "invalid_request_error", message: SECRET_TEXT } });
    if (mode === "cut") return r.socket.destroy();
    const text = mode === "reply" ? SECRET_TEXT : JSON.stringify({ is_receipt: false, method: "None", ok: true });
    json(200, {
      id: "msg_1", type: "message", role: "assistant", model: mode === "reply" ? "claude-haiku-5-5" : "claude-sonnet-5-5", stop_reason: "end_turn", stop_sequence: null,
      content: [{ type: "text", text }],
      usage: { input_tokens: 11, output_tokens: 7, cache_read_input_tokens: 5, cache_creation_input_tokens: 9, cache_creation: { ephemeral_5m_input_tokens: 6, ephemeral_1h_input_tokens: 3 } },
    });
  });
});
await new Promise((ok) => claude.listen(0, "127.0.0.1", ok));
process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${claude.address().port}`;
process.env.ANTHROPIC_API_KEY = "zztest-not-a-key";
process.env.RECEIPT_AI = "on";

// The probe's own pings go to Claude's real address: answered here instead.
const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => String(input).startsWith("https:") ? Promise.resolve(new Response("{}", { status: 200 })) : realFetch(input, init);

const { generateAgentReply } = h.app("src/lib/ai.ts");
const { readReceipt, probeReceiptAi } = h.app("src/lib/receipt-vision.ts");
const { usedIn, recordedFetch } = h.app("src/lib/ai-usage.ts");
const { ensureAiUsage, AI_USAGE_DDL } = h.app("src/db/ensure-ai-usage.ts");

// Rows are written beside the answer: the jobs handed to waitUntil say when they are in.
let jobs = [];
globalThis[Symbol.for("__cloudflare-context__")] = { env: h.env, ctx: { waitUntil: (p) => void jobs.push(p) } };
let seen = 0;
const rows = async () => {
  await Promise.all(jobs);
  jobs = [];
  const all = await client`select * from connect.ai_usage where id > ${seen} order by id`;
  seen = Number(all.at(-1)?.id ?? seen);
  return all;
};
const numbers = (r) => [r.input_tokens, r.output_tokens, r.cache_read_tokens, r.cache_write_5m_tokens, r.cache_write_1h_tokens].join();
const image = new Uint8Array([1, 2, 3]).buffer;

try {
  const flat = (s) => s.replace(/\s+/g, " ");
  const file = flat(readFileSync(resolve(h.root, "src/db/migrations/0049_ai_usage.sql"), "utf8"));
  check(AI_USAGE_DDL.every((s) => file.includes(flat(s))), "the runtime table is the migration's, word for word");
  await ensureAiUsage(h.db);
  const [t] = await client`select relrowsecurity as rls from pg_class where oid = 'connect.ai_usage'::regclass`;
  check(t.rls === true, "row level security is on");
  seen = Number((await client`select coalesce(max(id), 0) as n from connect.ai_usage`)[0].n);
  await h.company("a");
  await h.company("b");
  await client`insert into connect.contact (id, company_id, name, phone) values (${id("one")}, ${id("b")}, 'ZZTEST', '60000000001')`;

  const ask = () => generateAgentReply({ companyId: id("a"), contactName: "ZZTEST", history: [{ direction: "IN", body: "when?", isBot: false }] });
  mode = "reply";
  check((await ask()) === SECRET_TEXT, "the reply still arrives whole");
  let r = await rows();
  check(r.length === 1 && r[0].feature === "agent_reply" && r[0].company_id === id("a") && r[0].model === "claude-haiku-5-5" && r[0].ok && r[0].http_status === 200 && r[0].error === null, "a chat reply is one row for its company");
  check(numbers(r[0]) === "11,7,5,6,3", `with Claude's own numbers, the two cache writes apart (got ${numbers(r[0])})`);

  mode = "refused";
  await ask();
  r = await rows();
  check(r.length === 1 && !r[0].ok && r[0].http_status === 400 && r[0].error === "invalid_request_error" && numbers(r[0]) === "0,0,0,0,0", "a refused call is a failed row with the error's type");
  check(!JSON.stringify(r).includes("words of a customer"), "and never the error's text");

  mode = "cut";
  await ask();
  r = await rows();
  check(r.length === 1 && !r[0].ok && r[0].http_status === null && !!r[0].error, "a call that never got an answer is a failed row");

  mode = "busy";
  sent = 0;
  const read = await readReceipt(image, "image/png", { contactId: id("one") });
  check(read.status === "read", `the receipt is read on the second try (got ${JSON.stringify(read)})`);
  r = (await rows()).sort((x, y) => Number(x.ok) - Number(y.ok));
  check(r.length === 2 && r[0].error === "overloaded_error" && r[0].http_status === 529 && r[1].ok && numbers(r[1]) === "11,7,5,6,3", "each try is a row of its own");
  check(r.every((x) => x.feature === "receipt_read" && x.company_id === id("b")), "a contact's receipt is for the contact's company");

  mode = "ok";
  await probeReceiptAi(id("a"));
  r = await rows();
  check(r.length === 1 && r[0].feature === "connection_test" && r[0].company_id === id("a"), "the connection test records the one call that is billed");

  // --- it never gets in the way ---
  const use = { feature: "agent_reply", model: "m", whose: { companyId: null } };
  await client`alter table connect.ai_usage rename to ai_usage_zz`;
  try {
    const error = console.error;
    const logged = [];
    console.error = (...a) => void logged.push(a.join(" "));
    mode = "reply";
    check((await ask()) === SECRET_TEXT, "a row that cannot be written does not touch the reply");
    await Promise.all(jobs);
    jobs = [];
    console.error = error;
    check(logged.some((l) => l.startsWith("AI_USAGE_NOT_RECORDED")), "and says so in the log");
  } finally {
    await client`alter table connect.ai_usage_zz rename to ai_usage`;
  }
  let release;
  const slow = new Response(new ReadableStream({ start: (c) => { release = () => c.close(); } }));
  const early = await Promise.race([recordedFetch(use, async () => slow)("http://x").then(() => "answered"), new Promise((ok) => setTimeout(() => ok("held"), 500))]);
  check(early === "answered", "the answer is handed over before the row is written");
  release();
  await rows();
  await client`delete from connect.ai_usage where model = 'm'`;

  const old = usedIn({ usage: { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 4 } }, "m");
  check(old.write5m === 4 && old.write1h === 0, "a cache write without the split counts as 5 minutes");
} finally {
  claude.closeAllConnections?.();
  claude.close();
  await Promise.all(jobs);
  await client`delete from connect.ai_usage where company_id like ${h.T + "%"}`.catch(() => {});
  await h.cleanup();
}
done("smoke-ai-usage");
