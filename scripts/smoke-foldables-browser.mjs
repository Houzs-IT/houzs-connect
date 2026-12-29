// Behaviour smoke for foldables and tablets: a real browser against `next dev`
// and a throwaway database with invented demo rows.
//   - a module menu opened over the page is put away when the screen rotates past
//     the range, so the menu or its "show menu" button is always there;
//   - in Settings, whose menu never opens over the page, "show menu" brings it
//     back beside the page;
//   - typing into a receipt sends no page request, and the receipt stays on
//     screen when the screen folds;
//   - the Add contact button has a name on a phone;
//   - an open contact fills a phone and an upright tablet, and sits beside the
//     list on a computer;
//   - on a phone an automation opens as a list of its steps, not the builder.
//
// Needs DATABASE_URL on a localhost Postgres (it creates its own database there
// and drops it afterwards), no .dev.vars, and playwright-core, which is not an
// app dependency:
//   npm install --prefix .verify/tools --no-save playwright-core@1.61.1
// CHANNEL=chrome uses the installed Chrome instead of Playwright's own browser.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import postgres from "postgres";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const adminUrl = process.env.DATABASE_URL ?? "";
if (!/^postgres(ql)?:\/\/[^@]*@(localhost|127\.0\.0\.1)(:\d+)?\//.test(adminUrl)) throw new Error("Refusing: DATABASE_URL must be a localhost database.");
if ((process.env.WHATSAPP_MODE ?? "DEMO").trim().toUpperCase() === "LIVE") throw new Error("Refusing WHATSAPP_MODE=LIVE.");
const devVars = path.join(repo, ".dev.vars");
if (fs.existsSync(devVars)) throw new Error("A .dev.vars already exists; this test never overwrites it.");
const { chromium } = createRequire(path.join(repo, ".verify", "tools", "package.json"))("playwright-core");

const dbName = `connect_foldables_${process.pid}`;
const dbUrl = adminUrl.replace(/\/[^/?]*(\?|$)/, `/${dbName}$1`);
const PORT = Number(process.env.FOLD_PORT ?? 5363);
const BASE = `http://localhost:${PORT}`;
const env = { ...process.env, DATABASE_URL: dbUrl, WHATSAPP_MODE: "DEMO", NEXT_TELEMETRY_DISABLED: "1" };
const tsx = (script) => {
  const r = spawnSync(process.execPath, [path.join(repo, "node_modules", "tsx", "dist", "cli.mjs"), script], { cwd: repo, env, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`${script} failed:\n${(r.stderr || r.stdout).slice(-2000)}`);
  return r.stdout;
};

let n = 0;
const failed = [];
/** Waits for `check` to come true; records a failure and carries on. */
async function expect(msg, check, ms = 5000) {
  n++;
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) return failed.push(msg);
    await new Promise((r) => setTimeout(r, 100));
  }
}

const agents = path.join(repo, "AGENTS.md");
const hadAgents = fs.existsSync(agents);
const admin = postgres(adminUrl, { max: 1, onnotice: () => {} });
let dev, browser;
let devLog = "";
try {
  await admin.unsafe(`create database ${dbName}`);
  tsx("scripts/db-migrate.ts");
  const { adminId } = JSON.parse(tsx("scripts/help-shots-demo.ts").trim().split("\n").pop());
  const db = postgres(dbUrl, { max: 1, onnotice: () => {} });
  await db`insert into connect.payment (id, contact_id, amount, method, reference_no, status)
    select 'foldtestpayment', id, 100, 'Bank transfer (demo)', 'DEMO-REF-001', 'PENDING' from connect.contact where phone = '60100000101'`;
  const [customer] = await db`select id, company_id from connect.contact where phone = '60100000101'`;
  await db`insert into connect.automation (id, company_id, channel_id, name, trigger_type, enabled, graph) values ('foldtestflow', ${customer.company_id}, (select id from connect.channel where company_id = ${customer.company_id} limit 1), 'Delivery check (demo)', 'NEW_INCOMING_MESSAGE', false, ${db.json({
    layout: "tb",
    nodes: [
      { id: "t", type: "trigger", x: 0, y: 0, data: {} },
      { id: "a", type: "ask_buttons", x: 0, y: 100, data: { message: "Is this date fine?", buttons: [{ id: "y", label: "Yes (demo)" }, { id: "n", label: "No (demo)" }] } },
      { id: "b", type: "send_text", x: 0, y: 200, data: { message: "See you then (demo)." } },
    ],
    edges: [{ from: "t", to: "a" }, { from: "a", to: "b", branch: "y" }],
  })})`;
  await db.end();

  const secret = crypto.randomBytes(24).toString("hex");
  fs.writeFileSync(devVars, `# smoke-foldables-browser temporary file\nDATABASE_URL="${dbUrl}"\nSESSION_SECRET="${secret}"\nWHATSAPP_MODE="DEMO"\n`);
  dev = spawn(process.execPath, [path.join(repo, "node_modules", "next", "dist", "bin", "next"), "dev", "-p", String(PORT)], { cwd: repo, env, stdio: ["ignore", "pipe", "pipe"] });
  for (const s of [dev.stdout, dev.stderr]) s.on("data", (d) => (devLog = (devLog + d).slice(-4000)));
  await expect("next dev came up", () => fetch(`${BASE}/login`, { redirect: "manual" }).then((r) => r.status < 500, () => false), 240_000);
  if (failed.length) throw new Error(failed[0]);

  const payload = `${adminId}.${Date.now() + 3600_000}`;
  const session = `${payload}.${crypto.createHmac("sha256", secret).update(payload).digest("base64url")}`;
  browser = await chromium.launch(process.env.CHANNEL ? { channel: process.env.CHANNEL } : {});

  /** A signed-in touch screen, on a page React has taken over. */
  async function open([width, height], url, ready, { menuPutAway = false } = {}) {
    const ctx = await browser.newContext({ viewport: { width, height }, hasTouch: true, isMobile: true, locale: "en-GB" });
    await ctx.addCookies([{ name: "hc_session", value: session, domain: "localhost", path: "/" }, ...(menuPutAway ? [{ name: "hc_menu", value: "0", domain: "localhost", path: "/" }] : [])]);
    await ctx.route("**/*", (r) => (new URL(r.request().url()).hostname === "localhost" ? r.continue() : r.abort()));
    const page = await ctx.newPage();
    await page.goto(`${BASE}${url}`, { waitUntil: "load", timeout: 240_000 });
    await page.waitForFunction((sel) => [...document.querySelectorAll(sel)].some((el) => Object.keys(el).some((k) => k.startsWith("__reactProps"))), ready, { timeout: 120_000 });
    await page.waitForLoadState("networkidle", { timeout: 30_000 }).catch(() => {});
    return page;
  }
  const upright = { width: 800, height: 1280 };
  const sideways = { width: 1280, height: 800 };

  // ── The module menu ──
  for (const menuPutAway of [true, false]) {
    const page = await open([800, 1280], "/inbox", ".menu-expand", { menuPutAway });
    const button = page.locator(".menu-expand");
    const menu = page.locator("[data-secondary-menu] nav");
    const who = menuPutAway ? "menu remembered as put away" : "menu remembered as shown";
    await expect(`${who}: upright, the menu starts put away`, async () => (await button.isVisible()) && !(await menu.isVisible()));
    await button.click();
    await expect(`${who}: the button opens it over the page`, () => menu.isVisible());
    await page.setViewportSize(sideways);
    if (menuPutAway) await expect(`${who}: rotated, the "show menu" button is there`, async () => (await button.isVisible()) && !(await menu.isVisible()));
    else await expect(`${who}: rotated, the menu is beside the page`, () => menu.isVisible());
    await page.setViewportSize(upright);
    await expect(`${who}: rotated back, it is put away again`, async () => (await button.isVisible()) && !(await menu.isVisible()));
    await page.context().close();
  }

  // ── Settings: its menu stays beside the page, so "show menu" brings it back ──
  for (const menuPutAway of [false, true]) {
    const page = await open([800, 1280], "/settings/profile", '[data-secondary-menu] button, .menu-expand', { menuPutAway });
    const button = page.locator(".menu-expand");
    const menu = page.locator("[data-secondary-menu] nav");
    const who = menuPutAway ? "Settings, menu remembered as put away" : "Settings, menu put away on the page";
    if (!menuPutAway) {
      await expect(`${who}: upright, the menu is beside the page`, () => menu.isVisible());
      await page.locator("[data-secondary-menu] button:has(svg)").first().click();
    }
    await expect(`${who}: the "show menu" button is there`, async () => (await button.isVisible()) && !(await menu.isVisible()));
    await button.click();
    await expect(`${who}: the button brings the menu back`, () => menu.isVisible());
    await page.context().close();
  }

  // ── Typing into a receipt, then folding ──
  {
    const page = await open([1280, 800], "/payments", 'input[value="DEMO-REF-001"]');
    const field = page.locator('input[value="DEMO-REF-001"]');
    const queue = page.locator('[data-pay-queue]:has(input[name="q"])');
    const requests = [];
    page.on("request", (r) => new URL(r.url()).pathname === "/payments" && requests.push(r.url()));
    await field.click();
    await field.fill("");
    const typed = page.locator("[data-pay-review] input:focus");
    await typed.pressSequentially("DEMO-TYPED-123", { delay: 60 });
    await page.waitForTimeout(1500);
    await expect(`typing sends no page request (${requests.length} sent)`, () => requests.length === 0);
    await expect("typing leaves the address alone", () => new URL(page.url()).search === "");
    const kept = () => page.locator("[data-pay-review] input").evaluateAll((els) => els.some((e) => e.value === "DEMO-TYPED-123" && e.getClientRects().length > 0));
    await expect("what was typed is there", kept);
    await page.setViewportSize(upright);
    await expect("folded, the receipt being typed into is still on screen", async () => (await kept()) && !(await queue.isVisible()));
    await page.locator('[data-pay-review] a[href="/payments"]').click();
    await expect("folded, back goes to the queue", () => queue.isVisible());
    await page.context().close();
  }

  // ── Phone ──
  {
    const page = await open([390, 844], "/contacts", "header button");
    await expect("the Add contact button has a name on a phone", () => page.getByRole("button", { name: "Add contact" }).isVisible());
    await page.context().close();
  }

  // ── An open contact: the whole width below 1024px, where the panel beside the list was never shown ──
  for (const [size, beside] of [[[390, 844], false], [[820, 1180], false], [[1280, 800], true]]) {
    const page = await open(size, `/contacts?id=${customer.id}`, "header button");
    const detail = page.locator('aside:has(a[href*="/inbox"], h2, h3)').last();
    const list = page.locator("main table, table").first();
    await expect(`an open contact shows at ${size[0]}px`, () => detail.isVisible());
    await expect(`at ${size[0]}px the list is ${beside ? "beside it" : "put away"}`, async () => (await list.isVisible()) === beside);
    await expect(`at ${size[0]}px the page is not wider than the screen`, () => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.context().close();
  }

  // ── An automation: its steps to read on a phone, the builder on a computer ──
  {
    const page = await open([390, 844], "/automations", 'a[href="/automations/foldtestflow"]');
    await page.locator('a[href="/automations/foldtestflow"]').filter({ visible: true }).first().click();
    const steps = page.locator('[data-testid="flow-steps"]');
    await expect("on a phone the flow opens as its steps", () => steps.isVisible(), 120_000);
    await expect("three steps, in order, in words", async () => (await steps.locator("li:has(span.rounded-full)").count()) === 3 && /Is this date fine\?[\s\S]*Yes \(demo\): go to step 3[\s\S]*No \(demo\): nothing comes after[\s\S]*See you then \(demo\)\./.test(await steps.innerText()));
    await expect("nothing on it to change or press but the way back", async () => (await steps.locator("button, input, textarea, select").count()) === 0 && (await steps.locator("a").count()) === 1);
    await expect("the builder is not shown", () => page.locator(".react-flow").evaluateAll((els) => els.every((e) => e.getClientRects().length === 0)));
    if (process.env.SHOT_DIR) await page.screenshot({ path: path.join(process.env.SHOT_DIR, "flow-steps-phone.png"), fullPage: true });
    await steps.locator("a").click();
    await expect("back goes to the list", () => new URL(page.url()).pathname === "/automations", 30_000);
    await page.context().close();
    const wide = await open([1280, 800], "/automations/foldtestflow", ".react-flow button, header button");
    await expect("on a computer the builder is shown and the list is not", async () => (await wide.locator(".react-flow").first().isVisible()) && !(await wide.locator('[data-testid="flow-steps"]').isVisible()));
    await wide.context().close();
  }
} catch (e) {
  console.error(devLog);
  throw e;
} finally {
  await browser?.close();
  if (dev) {
    dev.kill("SIGTERM");
    await new Promise((r) => (dev.exitCode === null ? dev.once("exit", r) : r()));
    fs.rmSync(devVars, { force: true });
    if (!hadAgents) fs.rmSync(agents, { force: true });
  }
  await admin.unsafe(`drop database if exists ${dbName} with (force)`);
  await admin.end();
}

if (failed.length) {
  console.error(devLog);
  throw new Error(`smoke-foldables-browser: ${failed.length} of ${n} failed\n- ${failed.join("\n- ")}`);
}
console.log(`smoke-foldables-browser: ${n} assertions passed`);
