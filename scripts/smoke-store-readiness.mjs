// What the phone app needs from the screens (store review, December 2026).
// Pure: no database, no network.
//
//   node scripts/smoke-store-readiness.mjs

import fs from "node:fs";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { register as registerCjs } from "tsx/cjs/api";

registerCjs();
const require = createRequire(import.meta.url);
const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");

// ── Voice: a format the device records and WhatsApp takes ──
const voice = require("../src/lib/whatsapp/voice.ts");
const device = (...types) => {
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { mediaDevices: { getUserMedia() {} } } });
  globalThis.MediaRecorder = { isTypeSupported: (t) => types.includes(t) };
  return voice.detectVoiceSupport();
};
const MP4 = "audio/mp4;codecs=mp4a.40.2";
const OGG = "audio/ogg;codecs=opus";
let v = device(MP4, "audio/mp4", "audio/webm;codecs=opus");
assert.ok(v.ok && v.recorderMime === MP4 && v.uploadMime === "audio/mp4" && v.fileName.endsWith(".m4a"), "an iPhone records MP4/AAC");
v = device(OGG, MP4);
assert.ok(v.ok && v.uploadMime === "audio/ogg", "Ogg/Opus stays first where it works");
assert.equal(device("audio/webm;codecs=opus", "audio/mp4").ok, false, "never WebM, nor an MP4 whose codec is not named");
assert.equal(voice.checkVoiceNote({ type: "audio/mp4;codecs=mp4a.40.2", size: 10 }).ok, true);
assert.equal(voice.checkVoiceNote({ type: "audio/ogg", size: 10 }).ok, true);
assert.equal(voice.checkVoiceNote({ type: "audio/webm", size: 10 }).ok, false);
assert.match(voice.voiceArrivesAs("audio/ogg"), /voice note/);
assert.doesNotMatch(voice.voiceArrivesAs("audio/mp4"), /voice note|Ogg/, "an MP4 recording is not called a voice note");
assert.doesNotMatch(read("src/components/inbox/Composer.tsx"), /Recorded as Ogg/, "the panel does not name a format it may not use");
assert.ok(!/address bar/.test(voice.micErrorMessage({ name: "NotAllowedError" }, true)), "the app has no address bar");

// ── Return ──
const { enterSends } = require("../src/lib/enter-key.ts");
const key = (more) => ({ key: "Enter", shiftKey: false, nativeEvent: { isComposing: false }, ...more });
assert.equal(enterSends(key(), false), true, "a computer sends");
assert.equal(enterSends(key(), true), false, "a phone keyboard starts a new line");
assert.equal(enterSends(key({ shiftKey: true }), false), false);
assert.equal(enterSends(key({ nativeEvent: { isComposing: true } }), false), false, "choosing characters");
assert.equal(enterSends(key({ keyCode: 229 }), false), false, "Safari's late confirming Return");
for (const p of ["src/components/inbox/Composer.tsx", "src/app/(app)/internal/Composer.tsx"]) assert.ok(read(p).includes("enterSends(e, "), `${p} uses the rule`);

// ── Downloads: the app's shell only takes links marked download ──
for (const [p, href] of [
  ["src/app/(app)/campaigns/[id]/page.tsx", "href={`/campaigns/${row.id}/export`}"],
  ["src/app/(app)/settings/(center)/billing/page.tsx", "href={`/settings/billing/export?month=${month}`}"],
  ["src/app/(app)/payments/page.tsx", 'href="/payments/export"'],
  ["src/app/(app)/dashboard/page.tsx", "href={`/dashboard/export?period=${w.days}`}"],
]) {
  const s = read(p);
  assert.ok(/^\s*download\b/.test(s.slice(s.indexOf(href) + href.length)), `${p}: the export link is a download`);
}

// ── The app stays on its own address ──
assert.ok(read("src/app/login/actions.ts").includes('formData.get("app") === "1" ? null : companyOrigin('), "sign-in");
assert.ok(read("src/app/company-actions.ts").includes('formData.get("app") === "1" ? null : companyOrigin('), "company switch");
assert.equal(read("src/app/login/LoginView.tsx").split("{appField}").length, 3, "both sign-in forms say they are the app");
assert.ok(read("src/components/shell/TopbarControls.tsx").includes('formData.set("app", "1")'), "and the switcher");

// ── Touch screens and the app ──
assert.ok(read("src/components/inbox/ReplyButton.tsx").includes("[@media(hover:hover)]:md:opacity-0"), "the reply arrow hides only where a mouse can hover");
assert.ok(read("src/components/shell/MobileTabBar.tsx").includes('"broadcast"'), "Broadcast is under More");
for (const p of ["src/app/(app)/payments/PaymentReview.tsx", "src/components/AiFilePreview.tsx", "src/app/(app)/templates/TemplateSide.tsx"]) {
  assert.ok(read(p).includes("openInApp(") && read(p).includes("{viewer}"), `${p}: opens over the page in the app`);
}
assert.ok(read("src/app/(app)/inbox/layout.tsx").includes("canStart={reply}") && read("src/app/actions.ts").includes("if (isReviewEmail(me.email)) return reviewSendableTemplates();"), "the store reviewer can start a chat and has a template to pick");
assert.ok(!read("src/components/inbox/Composer.tsx").includes("reviewer"), "in an open chat too");

// ── Honest states ──
assert.ok(read("src/app/actions.ts").includes("if (!res.ok) return null;"), "a failed template list is not an empty one");
assert.ok(!/AiCard|ReportCard/.test(read("src/app/(app)/dashboard/page.tsx")), "no coming-soon cards");
assert.ok(read("src/app/(app)/settings/(center)/notifications/NotifyPrefs.tsx").includes('state !== "unsupported" &&'), "no dead switches");
assert.ok(read("src/app/login/TurnstileWidget.tsx").includes("labels.retry"), "a security check that never loads says so");

// ── Privacy policy: before and after sign-in, one address, outside the app ──
const { PRIVACY_URL } = require("../src/lib/privacy-url.ts");
assert.equal(new URL(PRIVACY_URL).protocol, "https:");
assert.notEqual(new URL(PRIVACY_URL).host, "chat.houzscentury.com", "another host, so the app opens it in the phone's browser");
assert.ok(read("src/app/login/LoginView.tsx").includes('<a href={PRIVACY_URL} target="_blank"'), "on the sign-in screen");
const settingsMenu = read("src/app/(app)/settings/(center)/SettingsMenu.tsx");
const personal = settingsMenu.slice(settingsMenu.indexOf("title: L.personal"), settingsMenu.indexOf("title: L.business"));
assert.match(personal, /^\s*\{ href: PRIVACY_URL, label: t\.login\.privacy,/m, "in Settings, under Personal: every role, not only admins");
assert.ok(read("src/components/shell/SecondaryMenu.tsx").includes('item.href.startsWith("https://") ? { target: "_blank", rel: "noopener noreferrer" }'), "a menu link to another site opens outside");
const { DICTS } = require("../src/lib/i18n/dict.ts");
for (const [lang, d] of Object.entries(DICTS)) assert.ok(d.login.privacy && d.set.privacySub, `${lang}: the row has words`);

console.log("OK smoke-store-readiness");
