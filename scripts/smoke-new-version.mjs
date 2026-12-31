// Pure smoke (no DB): a newer build is taken only while nothing can be lost
// (lib/new-version.ts), and typed text outlives a reload (lib/drafts.ts).

import fs from "node:fs";
import { register as registerCjs } from "tsx/cjs/api";
import { register as registerEsm } from "tsx/esm/api";

registerCjs();
registerEsm();

let n = 0;
function assert(cond, msg) {
  n++;
  if (!cond) throw new Error(`ASSERT FAILED: ${msg}`);
}
const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");

const { createUpdater, createSaves, pageBusy, AWAY_MS, IDLE_MS, MIN_AGE_MS } = await import("../src/lib/new-version.ts");

// ── A page with a clock, a server build and a tab's storage ──
function page({ server = "b", stored = new Map(), age = MIN_AGE_MS, refuses = false } = {}) {
  const p = { clock: 1_000_000, server, age, busy: false, hidden: false, reloads: 0, refreshes: 0, savedAt: -Infinity, address: "/inbox/c1" };
  p.u = createUpdater({
    mine: "a",
    fetchBuild: async () => p.server,
    now: () => p.clock,
    age: () => p.age,
    hidden: () => p.hidden,
    busy: () => p.busy,
    savedAt: () => p.savedAt,
    storage: () => {
      if (refuses) throw new Error("refused");
      return { getItem: (k) => stored.get(k) ?? null, setItem: (k, v) => void stored.set(k, v) };
    },
    reload: () => p.reloads++,
  });
  p.poll = () => p.u.poll(() => p.refreshes++);
  p.stored = stored;
  return p;
}

// ── The pollers ──
let p = page({ server: "a" });
await p.poll();
assert(p.refreshes === 1 && p.reloads === 0, "same build: the page refreshes as before");
p = page({ server: null });
await p.poll();
assert(p.refreshes === 1 && !p.u.state().newer, "an unreadable answer is no new version");

p = page();
p.busy = true;
await p.poll();
assert(p.refreshes === 0 && p.reloads === 0, "newer build and busy: the refresh is skipped, so typed text stays");
assert(p.u.state().held && p.u.state().newer === "b", "and the bar is told that refreshes are skipped");
p.server = null;
await p.poll();
assert(p.refreshes === 0, "a failed read after that does not let a refresh through");
p.server = "a";
await p.poll();
assert(p.refreshes === 1 && !p.u.state().held && !p.u.state().newer, "rolled back: all as before");

p = page();
await p.poll();
assert(p.reloads === 1 && p.refreshes === 0, "newer build and free: one reload");
assert(p.address === "/inbox/c1", "the reload names no address, so the screen is the same one");

// ── No second reload within 2 hours, one try for each version ──
p = page({ age: MIN_AGE_MS - 1 });
await p.poll();
p.u.tick();
assert(p.reloads === 0 && p.refreshes === 0 && p.u.state().held, "a page younger than 2 hours is not reloaded");

const tab = new Map();
p = page({ stored: tab });
await p.poll();
p = page({ stored: tab }); // the load that followed, still the old build
await p.poll();
assert(p.reloads === 0 && p.u.state().held, "still old after trying: not tried again, the bar shows");
p.server = "c";
await p.poll();
assert(p.reloads === 1, "a later version gets its own try");
p = page({ refuses: true });
await p.poll();
assert(p.reloads === 0 && p.u.state().held, "storage refused: never by itself");

// ── (b) back after 2 minutes away ──
const comeBack = async (away) => {
  const p = page();
  p.hidden = true;
  p.u.hide();
  await p.u.check();
  p.u.tick();
  assert(p.reloads === 0, "nothing happens while hidden");
  p.clock += away;
  p.hidden = false;
  p.u.show();
  p.u.tick();
  return p;
};
assert((await comeBack(AWAY_MS)).reloads === 1, "back after 2 minutes: applied");
assert((await comeBack(AWAY_MS - 1)).reloads === 0, "back sooner: not applied");

// ── (c) 10 minutes untouched ──
p = page();
await p.u.check();
p.clock += IDLE_MS - 1;
p.u.tick();
assert(p.reloads === 0, "under 10 minutes idle: waits");
p.clock += 1;
p.busy = true;
p.u.tick();
assert(p.reloads === 0, "idle but holding something: waits");
p.busy = false;
p.u.tick();
assert(p.reloads === 1, "10 minutes idle and free: applied");
p = page();
await p.u.check();
p.clock += IDLE_MS;
p.savedAt = p.clock - 60_000;
p.u.tick();
assert(p.reloads === 0, "a save counts as activity");

// ── (a) another page opened ──
p = page();
await p.u.check();
p.busy = true;
p.u.moved();
p.u.tick();
assert(p.reloads === 0, "the new page is still settling");
p.clock += 3_000;
p.busy = false;
p.u.tick();
assert(p.reloads === 1, "applied on the page that was opened");
p = page();
await p.u.check();
p.u.moved();
p.u.active();
p.u.tick();
assert(p.reloads === 0, "a touch after arriving ends that moment");

// ── What counts as busy ──
const el = (tagName, props = {}) => ({ tagName, isConnected: true, value: "", defaultValue: "", ...props });
const doc = ({ marked = false, dialogs = [], focus = null } = {}) => ({
  querySelector: () => (marked ? {} : null),
  querySelectorAll: () => dialogs.map((shut) => ({ closest: () => (shut ? {} : null) })),
  activeElement: focus,
});
const busy = (d, touched = [], picking = []) => pageBusy(d, new Set(touched), new Set(picking));
assert(!busy(doc({ focus: el("BODY") })), "an untouched page is free");
assert(busy(doc({ marked: true })), "a picked file or a recording a screen holds (data-busy)");
assert(busy(doc({ dialogs: [false] })), "an open dialog");
assert(!busy(doc({ dialogs: [true] })), "the phone's closed More sheet is not an open dialog");
assert(busy(doc({ focus: el("TEXTAREA") })) && busy(doc({ focus: el("INPUT", { type: "text" }) })), "the cursor in a field");
assert(!busy(doc({ focus: el("INPUT", { type: "button" }) })), "a button is not a field");
assert(busy(doc(), [el("TEXTAREA", { value: "hello" })]), "typed text");
assert(!busy(doc(), [el("TEXTAREA")]), "a box emptied after sending");
assert(busy(doc(), [el("INPUT", { type: "text", defaultValue: "Ann" })]), "a saved value rubbed out");
assert(busy(doc(), [el("INPUT", { type: "checkbox" })]) && busy(doc(), [el("SELECT")]), "a tick or a choice");
assert(busy(doc(), [el("INPUT", { type: "file", files: [{}] })]), "a picked file");
assert(!busy(doc(), [el("INPUT", { type: "file", files: [] })]), "a file field already handed on");
assert(busy(doc(), [], [el("INPUT", { type: "file" })]), "the camera or file picker is open");
assert(!busy(doc(), [el("TEXTAREA", { value: "gone", isConnected: false })]), "a field no longer on the page");

// ── A save or upload is not cut ──
let clock = 100_000;
const saves = createSaves(() => clock);
let finish;
const send = saves.wrap(() => new Promise((done) => (finish = done)));
saves.gesture();
let call = send("/inbox", { method: "POST" });
assert(saves.busy(), "a save in flight");
finish();
await call;
assert(saves.busy(), "and for 10 seconds after");
clock += 10_000;
assert(!saves.busy() && saves.savedAt() === 100_000, "then free");
call = send("/inbox", { method: "POST" }); // a once-a-minute background call, long after any touch
assert(saves.busy(), "waited for while in flight");
finish();
await call;
assert(!saves.busy(), "but it is not the person's save");
call = send("/api/version");
assert(!saves.busy(), "reading is not saving");
finish();

// ── Typed text survives ──
const kept = new Map();
globalThis.sessionStorage = new Proxy(
  { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => void kept.set(k, v), removeItem: (k) => void kept.delete(k) },
  { ownKeys: () => [...kept.keys()], getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true }) },
);
const d = await import("../src/lib/drafts.ts");
d.writeDraft("inbox.c1", "half a reply");
d.writeDraft("team.thread9", "half a thread answer");
kept.set("hc.draft.inbox.c2", "written before the reload");
kept.set("hc.inbox.search", "ann");
assert(d.readDraft("inbox.c2") === "written before the reload", "a reload reads it back");
assert(kept.get("hc.draft.inbox.c1") === "half a reply" && d.readDraft("inbox.c3") === "", "one box for each chat");
d.writeDraft("inbox.c1", (now) => `${now}!`);
assert(d.readDraft("inbox.c1") === "half a reply!", "an update builds on what is there");
d.writeDraft("inbox.c1", "");
assert(!kept.has("hc.draft.inbox.c1"), "sent: cleared");
d.clearDrafts();
assert([...kept.keys()].join() === "hc.inbox.search" && d.readDraft("team.thread9") === "", "signed out: every kept text goes, nothing else");

// ── Wired where it has to be ──
const composer = read("src/components/inbox/Composer.tsx");
assert(composer.includes("useDraft(`inbox.${conversationId}`)") && composer.includes("useDraft(`inbox.${conversationId}.kind`)"), "reply and note text, and which of the two");
assert(/data-busy=\{[^}]*files\.length \|\| voiceState !== "idle" \|\| clip \|\| busy/.test(composer), "picked files, recording and upload hold the reload");
const team = read("src/app/(app)/internal/Composer.tsx");
assert(team.includes("useDraft(`team.${parentId ?? channelId}`)") && /data-busy=\{[^}]*items\.length/.test(team), "team chat keeps text and holds for files");
assert(read("src/app/login/LoginView.tsx").includes("useEffect(() => clearDrafts(), []);"), "the sign-in page clears kept text");
const banner = read("src/components/shell/UpdateBanner.tsx");
assert(banner.includes("(later && !held)) return null") && /\{!held && \(\s*<button[^]*?s\.updateLater/.test(banner), "skipped refreshes: the bar cannot be put off");
assert(banner.includes("busyNow() ? setAsking(true) : reload()"), "Refresh now asks first when something could be lost");

console.log(`smoke-new-version: ${n} assertions passed`);
