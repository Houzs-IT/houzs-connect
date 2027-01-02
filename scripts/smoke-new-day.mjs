// Pure smoke (no DB): a dashboard left open over midnight asks once for the new day (src/lib/new-day.ts).

import { mock } from "node:test";
import { register as registerCjs } from "tsx/cjs/api";
import { register as registerEsm } from "tsx/esm/api";

registerCjs();
registerEsm();

let n = 0;
function assert(cond, msg) {
  n++;
  if (!cond) throw new Error(`ASSERT FAILED: ${msg}`);
}

globalThis.window ??= new EventTarget();
globalThis.document ??= Object.assign(new EventTarget(), { visibilityState: "visible" });
const net = { onLine: true };
Object.defineProperty(globalThis, "navigator", { value: net, configurable: true });

const { watchDay } = (await import("../src/lib/new-day.ts")).default;

const MIN = 60_000;
const malaysia = (text) => Date.parse(`${text}+08:00`);
mock.timers.enable({ apis: ["setTimeout", "Date"], now: malaysia("2026-12-31T23:59:00") });
const at = (text) => mock.timers.setTime(malaysia(text));
const look = () => document.dispatchEvent(new Event("visibilitychange"));

// Left open and looked at: 31 December to 1 January.
let asked = 0;
watchDay("2026-12-31", () => asked++);
mock.timers.tick(MIN - 1);
assert(asked === 0, "nothing is asked before midnight");
mock.timers.tick(10_000);
assert(asked === 1, "the new day is asked for just after midnight");
mock.timers.tick(3 * 24 * 60 * MIN);
look();
assert(asked === 1, "the old day is asked about once");

// Out of sight, then without a connection: waits for both.
at("2027-01-31T23:59:00");
asked = 0;
watchDay("2027-01-31", () => asked++);
document.visibilityState = "hidden";
mock.timers.tick(60 * MIN);
assert(asked === 0, "a page nobody looks at asks nothing");
document.visibilityState = "visible";
net.onLine = false;
look();
assert(asked === 0, "without a connection the page stays as it is");
net.onLine = true;
window.dispatchEvent(new Event("online"));
assert(asked === 1, "it asks when the connection is back");

// The page is closed before midnight.
at("2027-02-28T23:59:00");
asked = 0;
watchDay("2027-02-28", () => asked++)();
mock.timers.tick(60 * MIN);
look();
assert(asked === 0, "a closed page asks nothing");

mock.timers.reset();
console.log(`new day smoke OK (${n} assertions)`);
process.exit(0);
