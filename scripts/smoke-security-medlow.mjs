// Pure smoke for the medium / low findings of the 2026-12-15 Connect security
// audit (CN-07 media rest, CN-09 to CN-12, CN-14, CN-15, CN-17, CN-18, CN-20 to
// CN-27). No DB, no network: the rules are imported and run where they are pure,
// and the call sites are read where the rule is "this route / action calls that
// guard". Every check is tagged with its finding, and a failure lists the IDs,
// so running this on the commit before the fix shows which findings were open.
// The database halves (CN-08, CN-13, CN-15 counter, CN-16) are in
// scripts/smoke-security-medlow-db.mjs.

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { register as registerCjs } from "tsx/cjs/api";
import { register as registerEsm } from "tsx/esm/api";

registerCjs();
registerEsm();

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const src = (p) => {
  try {
    return readFileSync(resolve(root, p), "utf8");
  } catch {
    return "";
  }
};
const load = async (p) => {
  try {
    const m = await import(p);
    return Object.keys(m).length === 1 && m.default ? m.default : m;
  } catch {
    return {};
  }
};

let n = 0;
const failed = new Map();
function check(id, cond, msg) {
  n++;
  if (!cond) failed.set(id, [...(failed.get(id) ?? []), msg]);
}
const call = async (fn, ...args) => {
  try {
    return typeof fn === "function" ? await fn(...args) : undefined;
  } catch {
    return undefined;
  }
};

const A = "src/app/(app)/";

// ── CN-07 (rest): chat media and receipts follow the inbox's visibility ──
{
  const inboxMedia = src(A + "inbox/[id]/media/[messageId]/route.ts");
  const files = src(A + "settings/(center)/files/[id]/route.ts");
  const receipt = src(A + "payments/[id]/receipt/route.ts");
  check("CN-07", /authorizeConversationRead\(getDb\(\), me, id\)/.test(inboxMedia), "inbox media: the conversation must be visible to the person");
  check("CN-07", /authorizeConversationRead\(getDb\(\), me, row\.conversationId\)/.test(files), "Settings → Files: the conversation must be visible");
  check("CN-07", receipt.includes('includes("payments")') && receipt.includes('can(me, "payments")') && receipt.includes("authorizeConversationRead("), "receipt: Payments module + capability, or the chat visible");
  const writes = src("src/lib/inbox-writes.ts");
  check("CN-07", /export async function authorizeConversationRead[\s\S]*conversationVisibleTo\(db, me, convo\)/.test(writes), "the read check is the rail's visibility");
}

// ── CN-09: startConversation does not take over a chat the rail hides ──
{
  const s = src(A + "inbox/conversation-actions.ts");
  check("CN-09", /authorizeInboxWrite\(db, me, open\.id, "reply"\)/.test(s), "reusing an open chat runs the inbox's reply rule");
  check("CN-09", /!open \|\| \(await can\(me, "assign"\)\)/.test(s), "self-assigning an existing chat needs Assign chats");
}

// ── CN-10: VIEWER is read-only; resend follows the reply rule and opt-out ──
{
  const G = await load("../src/lib/inbox-guard.ts");
  const caps = { reply: false, assign: false };
  check("CN-10", (await call(G.inboxWriteRefusal, "other", true, caps, "VIEWER")) === G.VIEWER_READ_ONLY, "a viewer may not close / tag / note a chat");
  check("CN-10", (await call(G.inboxWriteRefusal, "other", true, caps, "AGENT")) === null, "other roles keep visibility-only writes");
  check("CN-10", (await call(G.inboxWriteRefusal, "other", true, { reply: true, assign: false }, "VIEWER")) === null, "a company that ticked Reply for viewers gets them back");
  const C = await load("../src/lib/contact-edit-guard.ts");
  check("CN-10", (await call(C.readOnlyRefusal, "VIEWER", false)) === C.VIEWER_READ_ONLY_CONTACTS, "a viewer may not change contacts");
  check("CN-10", (await call(C.readOnlyRefusal, "VIEWER", true)) === null && (await call(C.readOnlyRefusal, "AGENT", false)) === null, "Manage settings, or another role, may");
  const ca = src(A + "contacts/actions.ts");
  for (const fn of ["addContact", "setContactBlocked", "mergeContacts", "importContactsChunk", "bulkTagContacts", "bulkBlockContacts"]) {
    const body = ca.slice(ca.indexOf(`export async function ${fn}(`), ca.indexOf(`export async function ${fn}(`) + 900);
    check("CN-10", body.includes("viewerRefusal(c)"), `${fn} refuses a viewer`);
  }
  check("CN-10", /readOnlyRefusal\(c\.me\.role, facts\.manageSettings\)/.test(ca), "profile / remarks / star refuse a viewer");
  const logs = src(A + "logs/actions.ts");
  check("CN-10", /authorizeInboxWrite\(db, me, row\.conversationId, "reply"\)/.test(logs), "resend needs the chat visible + Reply to customers");
  check("CN-10", /marketingOptIn && \(await sentByCampaign\(/.test(logs), "a campaign message is not resent to an opted-out customer");
}

// ── CN-11: contacts and chats only for people who may see them ──
{
  const gs = src(A + "search-actions.ts");
  check("CN-11", /contactsModule \? searchContacts\(/.test(gs), "the top-bar search lists contacts only with the Contacts module");
  const ma = src(A + "inbox/media-actions.ts");
  const list = ma.slice(ma.indexOf("export async function listInboxContacts"), ma.indexOf("export async function listInboxContacts") + 700);
  check("CN-11", list.includes('includes("contacts")'), "the contact-card picker needs the Contacts module");
  check("CN-11", /row\.id !== auth\.convo\.contactId && !\(await myModules\(\)\)\.includes\("contacts"\)/.test(ma), "sending another customer's card needs the Contacts module");
  const ia = src(A + "internal/actions.ts");
  check("CN-11", (ia.match(/authorizeConversationRead\(getDb\(\), me, c\[0\]\.id\)/g) ?? []).length === 2, "linking a chat into a post needs it visible (text and files)");
  check("CN-11", /authorizeConversationRead\(db, me, x\.id\)/.test(ia), "the link search lists visible chats only");
}

// ── CN-12: Team directory and photos scoped to the admin's company ──
{
  const T = await load("../src/lib/team-scope.ts");
  const rows = [{ companyId: "A", email: "a" }, { companyId: "B", email: "b" }];
  check("CN-12", (await call(T.teamRowsInView, { role: "ADMIN", companyId: "A" }, rows))?.length === 1, "an admin sees their company's rows only");
  check("CN-12", (await call(T.teamRowsInView, { role: "SUPER_ADMIN", companyId: "A" }, rows))?.length === 2, "a Super Admin sees everyone");
  check("CN-12", (await call(T.photoRefusal, { role: "ADMIN", companyId: "A" }, [{ companyId: "B", role: "AGENT" }])) != null, "an admin may not change another company's person's photo");
  check("CN-12", (await call(T.photoRefusal, { role: "ADMIN", companyId: "A" }, [{ companyId: "A", role: "SUPER_ADMIN" }])) != null, "nor a Super Admin's");
  check("CN-12", (await call(T.photoRefusal, { role: "ADMIN", companyId: "A" }, [{ companyId: "A", role: "AGENT" }])) === null, "but their own company's people");
  const ta = src(A + "settings/(center)/team/actions.ts");
  check("CN-12", /const members = teamRowsInView\(me, allMembers\)/.test(ta) && /const companies = teamRowsInView\(me,/.test(ta), "fetchTeam filters people and companies");
  check("CN-12", src(A + "settings/(center)/team/photo-actions.ts").includes("photoRefusal(me, rows)"), "photo actions check the scope");
}

// ── CN-14: customer files never run as pages of this origin ──
{
  const M = await load("../src/lib/media-serve.ts");
  const html = (await call(M.mediaHeaders, { mime: "text/html", fileName: "x.html" })) ?? {};
  check("CN-14", html["content-type"] === "application/octet-stream" && /^attachment/.test(html["content-disposition"] ?? ""), "an HTML document downloads as octet-stream");
  check("CN-14", html["x-content-type-options"] === "nosniff" && /sandbox/.test(html["content-security-policy"] ?? ""), "with nosniff and a sandbox CSP");
  const svg = (await call(M.mediaHeaders, { mime: "image/svg+xml", fileName: "x.svg" })) ?? {};
  check("CN-14", /^attachment/.test(svg["content-disposition"] ?? ""), "SVG (can carry script) is never inline");
  const jpg = (await call(M.mediaHeaders, { mime: "image/jpeg", fileName: "x.jpg" })) ?? {};
  check("CN-14", jpg["content-type"] === "image/jpeg" && /^inline/.test(jpg["content-disposition"] ?? "") && jpg["x-content-type-options"] === "nosniff", "a photo still shows inline");
  const ogg = (await call(M.mediaHeaders, { mime: "audio/ogg; codecs=opus", fileName: "v.ogg" })) ?? {};
  check("CN-14", ogg["content-type"] === "audio/ogg", "a voice note still plays");
  for (const p of ["inbox/[id]/media/[messageId]/route.ts", "settings/(center)/files/[id]/route.ts", "payments/[id]/receipt/route.ts"]) {
    const s = src(A + p);
    check("CN-14", s.includes("mediaHeaders(") && !s.includes('"content-type": file.mimeType'), `${p} serves through lib/media-serve.ts`);
  }
}

// ── CN-15: password spray, the other ERPs' code step, a mandatory bot check ──
{
  const H = await load("../src/lib/houzs-login.ts");
  check("CN-15", (await call(H.isIpLockedOut, 50)) === true && (await call(H.isIpLockedOut, 49)) === false, "50 failures from one address stop it");
  const TS = await load("../src/lib/turnstile.ts");
  check("CN-15", (await call(TS.turnstileRefusal, undefined, "1")) === TS.TURNSTILE_NOT_CONFIGURED, "TURNSTILE_REQUIRED without the secret refuses sign-in");
  check("CN-15", (await call(TS.turnstileRefusal, "s", "1")) === null && (await call(TS.turnstileRefusal, undefined, undefined)) === null, "secret set, or not required: no refusal");
  const la = src("src/app/login/actions.ts");
  check("CN-15", /reserveAttempt\(db, `x:\$\{system\}:\$\{tag\}`, CODE_MAX_PER_CHALLENGE\)/.test(la), "Hookka / Conts code step: capped per challenge");
  check("CN-15", (la.match(/isIpLockedOut\(await recentFailedFromIp\(db, ip\)\)/g) ?? []).length === 2, "both steps stop an address that keeps failing");
  check("CN-15", /signInRefused\(db, "", WRONG_CODE_REASON, system, \{ challenge: tag \}\)/.test(la), "a wrong code is logged with the challenge fingerprint");
  check("CN-15", /turnstileRefusal\(env\.TURNSTILE_SECRET_KEY, env\.TURNSTILE_REQUIRED\)/.test(la), "the login action honours TURNSTILE_REQUIRED");
}

// ── CN-17: PR previews run on the staging Worker ──
{
  const pv = src(".github/workflows/preview.yml");
  check("CN-17", /cli\/index\.js upload --env staging/.test(pv), "previews upload to [env.staging], not the production Worker");
  check("CN-17", !/database is production/.test(pv), "the preview comment no longer says production");
}

// ── CN-18: Next.js past the Server Actions DoS ──
{
  const pkg = JSON.parse(src("package.json") || "{}");
  const v = (pkg.dependencies?.next ?? "0.0.0").replace(/^[^\d]*/, "").split(".").map(Number);
  check("CN-18", v[0] > 16 || (v[0] === 16 && (v[1] > 4 || (v[1] === 4 && v[2] >= 5))), `next ${pkg.dependencies?.next} is at least 16.4.5`);
}

// ── CN-20: security headers on every response ──
{
  const nc = src("next.config.ts");
  check("CN-20", /async headers\(\)/.test(nc), "next.config has headers()");
  for (const h of ["frame-ancestors 'self'", "X-Frame-Options", "X-Content-Type-Options", "Strict-Transport-Security", "Referrer-Policy"]) check("CN-20", nc.includes(h), `sets ${h}`);
}

// ── CN-21: the webhook signature is always checked once the secret is set ──
{
  const S = await load("../src/lib/whatsapp/signature.ts");
  const enforced = await call(S.signatureEnforced, false, false);
  check("CN-21", enforced === true, "without WHATSAPP_SIGNATURE_ARMING enforcement is on, even with no recent valid delivery");
  check("CN-21", enforced === true && (await call(S.mustRefuse, "invalid", enforced)) === true && (await call(S.mustRefuse, "absent", enforced)) === true, "an unsigned or forged delivery is refused");
  check("CN-21", (await call(S.signatureEnforced, true, false)) === false, "arming mode (setup only) still lets an unverified one through");
  const wr = src("src/app/api/webhooks/whatsapp/route.ts");
  check("CN-21", /signatureEnforced\(arming, arming \? await signatureArmed\(db\) : true\)/.test(wr), "the webhook uses it");
}

// ── CN-22: shared secrets compared in constant time ──
{
  check("CN-22", src("src/app/api/cron/route.ts").includes('sameSecret(req.headers.get("x-cron-key") ?? "", secret)'), "cron key: hashed compare");
  check("CN-22", src("src/app/api/admin/sync-org/route.ts").includes("sameSecret(provided ??"), "sync-org token: hashed compare");
  check("CN-22", /await sameSecret\(p\.get\("hub\.verify_token"\)/.test(src("src/app/api/webhooks/whatsapp/route.ts")), "WhatsApp verify token: hashed compare");
  const W = await load("../src/lib/webhook-auth.ts");
  check("CN-22", (await call(W.sameSecret, "abc", "abc")) === true && (await call(W.sameSecret, "abc", "abd")) === false, "sameSecret is exported and right");
}

// ── CN-23: forms need Settings + Manage settings ──
{
  const fa = src(A + "forms/actions.ts");
  check("CN-23", /async function formEditor\(\)[\s\S]*includes\("settings"\)[\s\S]*can\(me, "settings"\)/.test(fa), "formEditor: Settings module + Manage settings");
  check("CN-23", /async function authorizeForm[\s\S]*?const me = await formEditor\(\)/.test(fa), "every form-id action goes through it");
  check("CN-23", /export async function createForm[\s\S]*?const me = await formEditor\(\)/.test(fa), "createForm too");
}

// ── CN-24: a tag of another company cannot be put on a chat ──
check("CN-24", /eq\(tag\.id, tagId\), eq\(tag\.companyId, convo\.contact\.companyId\)/.test(src("src/app/actions.ts")), "toggleConversationTag scopes the tag");

// ── CN-25: no Super Admin self-bootstrap ──
{
  const ta = src(A + "settings/(center)/team/actions.ts");
  check("CN-25", !/superEmails\.size === 0/.test(ta), "setRoleForm has no 'no Super Admin yet' path");
  check("CN-25", /if \(me\.role !== "SUPER_ADMIN"\) return;/.test(ta), "only a Super Admin changes roles");
  check("CN-25", /const canSuper = me\.role === "SUPER_ADMIN";/.test(src(A + "settings/(center)/team/page.tsx")), "the page offers SUPER ADMIN to Super Admins only");
}

// ── CN-26: phone number ids are digits before they reach a Graph path ──
{
  const G = await load("../src/lib/whatsapp/graph.ts");
  check("CN-26", (await call(G.isPhoneNumberId, "123456789012345")) === true, "a real id passes");
  check("CN-26", (await call(G.isPhoneNumberId, "123/../456")) === false && (await call(G.isPhoneNumberId, "me")) === false, "a path or another object does not");
  const realFetch = globalThis.fetch;
  let fetched = 0;
  globalThis.fetch = async () => {
    fetched++;
    return new Response("{}", { status: 200 });
  };
  const N = await load("../src/lib/whatsapp/numbers.ts");
  const P = await load("../src/lib/whatsapp/profile.ts");
  const cfg = { wabaId: "1", token: "ZZTEST" };
  const results = [
    await call(N.getNumber, cfg, "1/../2"),
    await call(N.requestCode, cfg, "x", "SMS"),
    await call(N.verifyCode, cfg, "x", "123456"),
    await call(N.registerNumber, cfg, "x", "123456"),
    await call(N.deregisterNumber, cfg, "x"),
    await call(P.getBusinessProfile, cfg, "x"),
    await call(P.updateBusinessProfile, cfg, "x", {}),
    await call(P.requestDisplayName, cfg, "x", "n"),
  ];
  globalThis.fetch = realFetch;
  check("CN-26", fetched === 0 && results.every((r) => r && r.ok === false && r.error === G.BAD_PHONE_ID), "every phoneId call refuses a bad id before any request");
}

// ── CN-27: every CSV export leaves an audit row ──
for (const p of ["payments/export/route.ts", "campaigns/[id]/export/route.ts", "dashboard/export/route.ts", "settings/(center)/billing/export/route.ts"]) {
  check("CN-27", /await recordExport\(me, "\w+"/.test(src(A + p)), `${p} records the export`);
}
check("CN-27", /table: "export"[\s\S]*action: "export"/.test(src("src/lib/export-gate.ts")), "recordExport writes an export row");

if (failed.size) {
  for (const [id, msgs] of failed) console.error(`${id}: ${msgs.length} failed — ${msgs.join("; ")}`);
  console.error(`smoke-security-medlow: FAILED ${[...failed.keys()].join(", ")} (${n} checks)`);
  process.exit(1);
}
console.log(`smoke-security-medlow: all ${n} checks passed`);
