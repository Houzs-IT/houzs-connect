// The phone screens added for the app stores (account removal, chat rules,
// report and block, update card, forgot password) keep what they tell people and
// what they can do. Renders the real components. No DB, no network.

import { createRequire } from "node:module";
import { register as registerCjs } from "tsx/cjs/api";

registerCjs();
const require = createRequire(import.meta.url);

// The report menu calls server actions; rendering needs none of them.
const actions = require.resolve("../src/app/(app)/internal/safety-actions.ts");
require.cache[actions] = { id: actions, filename: actions, loaded: true, exports: {} };

const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const { ShellProvider } = require("../src/components/shell/ShellProvider.tsx");
const { SheetPanel } = require("../src/components/LaunchSheet.tsx");
const { ReportSheet } = require("../src/components/ReportMenu.tsx");
const { ChatRules } = require("../src/app/(app)/internal/ChatRules.tsx");
const { RemovalRow } = require("../src/app/(app)/settings/(center)/profile/AccountRemoval.tsx");
const { UpdateCard } = require("../src/components/shell/UpdateBanner.tsx");
const { ForgotPassword } = require("../src/app/login/ForgotPassword.tsx");
const { DICTS } = require("../src/lib/i18n/dict.ts");

let n = 0;
function assert(cond, msg) {
  n++;
  if (!cond) throw new Error(`ASSERT FAILED: ${msg}`);
}

const none = () => {};
const h = React.createElement;
const render = (lang, node) => renderToStaticMarkup(h(ShellProvider, { lang, menuCollapsed: false }, node)).replaceAll("&#x27;", "'");
const report = (lang, over) =>
  render(
    lang,
    h(ReportSheet, {
      step: "menu", name: "ZZTEST Person", message: true, canBlock: false, blocked: false, reason: null, note: "", error: null, pending: false,
      onClose: none, onStep: none, onReason: none, onNote: none, onSubmit: none, onBlock: none, frame: SheetPanel, ...over,
    })
  );

for (const lang of ["en", "zh"]) {
  const t = DICTS[lang];
  const L = t.safety;

  const rules = render(lang, h(ChatRules, { title: L.rulesTitle, rules: L.rules, agree: L.agree, cancel: L.cancel, onAgree: none, onClose: none, frame: SheetPanel }));
  assert(L.rules.length === 3 && L.rules.every((r) => rules.includes(r)), `${lang}: every rule is shown`);
  assert(rules.includes(L.agree) && rules.includes(L.cancel) && rules.includes('role="dialog"'), `${lang}: agree and a way out`);

  const menu = report(lang, {});
  assert(menu.includes(L.reportMessage) && menu.includes(L.reportPerson) && !menu.includes(L.block), `${lang}: a channel message has no block`);
  assert(menu.includes("ZZTEST Person"), `${lang}: the menu says who`);
  assert(report(lang, { canBlock: true }).includes(L.block), `${lang}: a one-to-one chat can block`);
  assert(report(lang, { canBlock: true, blocked: true }).includes(L.unblock), `${lang}: and unblock`);

  const form = report(lang, { step: "message" });
  assert((form.match(/type="radio"/g) ?? []).length === 4, `${lang}: the four reasons the server takes`);
  assert(!form.includes('checked=""'), `${lang}: no reason is picked for them`);
  assert(/type="submit"[^>]*disabled/.test(form), `${lang}: nothing is sent without a reason`);
  assert(form.includes(L.note) && form.includes(L.cancel), `${lang}: note and cancel`);
  assert(!/type="submit"[^>]*disabled=""/.test(report(lang, { step: "message", reason: "rude" })), `${lang}: a reason enables send`);

  for (const step of ["message", "block"]) {
    const bad = report(lang, { step, canBlock: true, reason: "rude", error: L.failed });
    assert(bad.includes(L.failed) && bad.indexOf(L.failed) < bad.lastIndexOf(L.cancel), `${lang}: a failed ${step} is said above the buttons`);
  }

  assert(report(lang, { step: "block", canBlock: true }).includes(L.blockAsk), `${lang}: blocking says what it does`);
  assert(report(lang, { step: "thanks" }).includes(L.thanks), `${lang}: sent says who got it`);

  const row = render(lang, h(RemovalRow, { title: t.set.removalTitle, sub: t.set.removalSub, sent: false, failed: null, onAsk: none }));
  assert(row.includes("<button") && row.includes(t.set.removalSub), `${lang}: removal is one row that opens the question`);
  const sent = render(lang, h(RemovalRow, { title: t.set.removalTitle, sub: "SENT", sent: true, failed: null, onAsk: none }));
  assert(!sent.includes("<button") && sent.includes('role="status"'), `${lang}: once sent it cannot be asked again`);
  assert(render(lang, h(RemovalRow, { title: "a", sub: "b", sent: false, failed: t.set.removalFailed, onAsk: none })).includes('role="alert"'), `${lang}: a failure is said`);

  const card = render(lang, h(UpdateCard, { title: t.shell.updateReady, action: t.shell.updateRefresh, busy: false, onUpdate: none }));
  assert(card.includes(t.shell.updateReady) && card.includes(t.shell.updateRefresh), `${lang}: update card`);
  assert(!card.includes("fixed"), `${lang}: the update card takes its own row and covers nothing`);

  const forgot = render(lang, h(ForgotPassword, { L: t.login, resetLinks: [{ name: "ZZ ERP", href: "https://erp.example.test/forgot" }], onBack: none }));
  assert([t.login.forgot, t.login.forgotBody, t.login.forgotAsk, t.login.gotIt, "https://erp.example.test/forgot"].every((s) => forgot.includes(s)), `${lang}: forgot password keeps its facts`);
}

console.log(`smoke-launch-screens: ${n} assertions passed`);
