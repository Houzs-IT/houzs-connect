// Which sign-in pages get the "Remember me" box (lib/sign-in-device.ts), and how long each
// answer signs someone in for (lib/erp-auth.ts sessionTtl). No database.
//
//   node scripts/smoke-sign-in-device.mjs

import { createRequire } from "node:module";
import assert from "node:assert/strict";
import { register as registerCjs } from "tsx/cjs/api";

registerCjs();
const require = createRequire(import.meta.url);
const { signInDevice } = require("../src/lib/sign-in-device.ts");
const { sessionTtl } = require("../src/lib/erp-auth.ts");

const at = (userAgent, maxTouchPoints = 0, Capacitor) => signInDevice({ Capacitor, navigator: { userAgent, maxTouchPoints } });
const WINDOWS = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36";
const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15";
assert.equal(at(WINDOWS), "computer");
assert.equal(at(WINDOWS, 10), "computer", "a touch-screen PC is a computer");
assert.equal(at(MAC), "computer");
assert.equal(at(MAC, 5), "phone", "an iPad under a Mac's name");
assert.equal(at("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148", 5), "phone");
assert.equal(at("Mozilla/5.0 (Linux; Android 15; SM-F956B) Mobile Safari/537.36", 5), "phone");
assert.equal(at(WINDOWS, 0, { isNativePlatform: () => true }), "app");
assert.equal(at(WINDOWS, 0, { isNativePlatform: () => "yes" }), "computer", "only an exact true");
assert.equal(at(WINDOWS, 0, { isNativePlatform: () => false }), "computer");

const hours = (v) => sessionTtl(v) / 3600_000;
assert.deepEqual([hours("true"), hours("false"), hours("1"), hours(""), hours(null)], [720, 12, 12, 12, 168]);
console.log("OK smoke-sign-in-device");
