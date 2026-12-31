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

const nv = await import("../src/lib/new-version.ts");
const { createUpdater, createSaves, pageBusy, watchPage, busyNow, updater, AWAY_MS, IDLE_MS, MIN_AGE_MS } = nv;
const POLL_AGE = 10 * 60_000;
const QUIET = 30_000;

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
  p.poll = (keepsNothing) => p.u.poll(() => p.refreshes++, keepsNothing);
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
p.clock += QUIET;
await p.poll();
assert(p.reloads === 1 && p.refreshes === 0, "newer build, free and quiet: one reload");
assert(p.address === "/inbox/c1", "the reload names no address, so the screen is the same one");

// ── The pollers: 10 minutes old, free, quiet for 30 seconds, one try for each version ──
const quiet = (o) => {
  const p = page(o);
  p.clock += QUIET;
  return p;
};
p = quiet({ age: POLL_AGE - 1 });
await p.poll();
assert(p.reloads === 0 && p.refreshes === 0 && p.u.state().held, "a page younger than 10 minutes is not reloaded");
p = quiet({ age: POLL_AGE });
await p.poll();
assert(p.reloads === 1, "10 minutes old, free and quiet: the poller takes it");
p = page();
p.clock += QUIET - 1;
await p.poll();
assert(p.reloads === 0 && p.u.state().held, "scrolled or touched in the last 30 seconds: waits");
p.clock += 1;
await p.poll();
assert(p.reloads === 1, "quiet again: taken");
p = quiet();
p.savedAt = p.clock - QUIET + 1;
await p.poll();
assert(p.reloads === 0, "saved in the last 30 seconds: waits");

const tab = new Map();
p = quiet({ stored: tab });
await p.poll();
p = quiet({ stored: tab }); // the load that followed, still the old build
await p.poll();
assert(p.reloads === 0 && p.u.state().held, "still old after trying: not tried again, the bar shows");
p.server = "c";
await p.poll();
assert(p.reloads === 1, "a later version gets its own try");
p = quiet({ refuses: true });
await p.poll();
assert(p.reloads === 0 && p.u.state().held, "storage refused: never by itself");

// ── The other moments keep 2 hours ──
p = page({ age: MIN_AGE_MS - 1 });
await p.u.check();
p.clock += IDLE_MS;
p.u.tick();
p.u.moved();
p.u.tick();
assert(p.reloads === 0, "idle or a page change under 2 hours: waits");

// ── Once something was done on this screen, it is left only by a page change ──
p = quiet();
p.u.touch();
await p.poll();
p.clock += IDLE_MS;
p.u.tick();
assert(p.reloads === 0 && p.u.state().held, "something done on this screen: neither a poll nor 10 idle minutes reloads");
p.hidden = true;
p.u.hide();
p.clock += AWAY_MS;
p.hidden = false;
p.u.show();
p.u.tick();
assert(p.reloads === 0, "nor a return");
p.u.moved();
p.u.tick();
assert(p.reloads === 1, "another page was opened: taken there");

// A screen that keeps nothing in memory (the live dashboard: its choices are in the address) keeps polling.
p = quiet();
p.u.touch();
await p.poll(true);
assert(p.reloads === 1, "live dashboard: a picked period does not stop it for good");
p = quiet();
p.u.touch();
p.busy = true;
await p.poll(true);
assert(p.reloads === 0 && p.u.state().held, "but it still waits while something could be lost");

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
const doc = ({ marked = false, dialogs = [], focus = null, shown = 1 } = {}) => ({
  querySelector: () => (marked ? {} : null),
  querySelectorAll: () => dialogs.map((shut) => ({ closest: () => (shut ? {} : null), getClientRects: () => ({ length: shown }) })),
  activeElement: focus,
});
const busy = (d, touched = [], picking = []) => pageBusy(d, new Set(touched), new Set(picking), new WeakMap());
assert(!busy(doc({ focus: el("BODY") })), "an untouched page is free");
assert(busy(doc({ marked: true })), "a picked file or a recording a screen holds (data-busy)");
assert(busy(doc({ dialogs: [false] })), "an open dialog");
assert(!busy(doc({ dialogs: [true] })), "the phone's closed More sheet is not an open dialog");
assert(!busy(doc({ dialogs: [false], shown: 0 })), "a phone slide-over hidden by CSS on a wide screen is not an open dialog");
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

// ── The page's own listeners, fed what a browser feeds them ──
class FakeElement {
  constructor(tagName, props = {}) {
    Object.assign(this, { tagName, isConnected: true, value: "", defaultValue: "", dataset: {}, link: false }, props);
  }
  closest(sel) {
    return (this.link && sel.includes("a[href]")) || (this.bar && sel.includes("[data-update-bar]")) ? this : null;
  }
}
class FakeInput extends FakeElement {
  constructor(props = {}) {
    super("INPUT", { type: "text", ...props });
  }
}
const heard = new Map();
const fire = (type, target, more = {}) => {
  for (const f of heard.get(type) ?? []) f({ type, target, ...more });
};
globalThis.Element = FakeElement;
globalThis.HTMLInputElement = FakeInput;
globalThis.document = {
  hidden: false,
  activeElement: null,
  addEventListener: (type, f) => heard.set(type, [...(heard.get(type) ?? []), f]),
  querySelector: () => null,
  querySelectorAll: () => [],
};
globalThis.window = { fetch: async () => ({}), location: { reload() {} } };
watchPage();

// A controlled React field keeps defaultValue equal to value, also when it is rubbed out.
const type = (field, value) => {
  field.value = field.defaultValue = value;
  fire("input", field);
};
const remark = new FakeElement("TEXTAREA", { value: "gate code", defaultValue: "gate code" });
fire("focusin", remark);
type(remark, "");
assert(busyNow(), "a saved remark rubbed out and not saved");
remark.isConnected = false;
assert(!busyNow(), "gone with its screen");
const reply = new FakeElement("TEXTAREA", { value: "kept words", defaultValue: "kept words", dataset: { kept: "" } });
fire("focusin", reply);
type(reply, "");
assert(!busyNow(), "a box whose text is kept is free once empty");
reply.isConnected = false;

updater.moved();
fire("click", new FakeElement("A", { link: true }));
fire("scroll", new FakeElement("DIV"));
fire("wheel", new FakeElement("DIV"));
fire("pointerdown", new FakeElement("DIV"));
fire("keydown", new FakeElement("BODY"), { key: "ArrowDown" });
assert(!updater.acted(), "scrolling, moving and following a link change nothing");
for (const [what, act] of [
  ["a click on a drop-down choice, a switch or a chip", () => fire("click", new FakeElement("BUTTON"))],
  ["typing", () => fire("input", new FakeElement("TEXTAREA"))],
  ["a choice", () => fire("change", new FakeElement("SELECT", { isConnected: false }))],
  ["a paste", () => fire("paste", new FakeElement("DIV"))],
  ["a drop", () => fire("drop", new FakeElement("DIV"))],
  ["a key in a field", () => fire("keydown", new FakeElement("TEXTAREA"), { key: "a" })],
  ["Enter on a list", () => fire("keydown", new FakeElement("DIV"), { key: "Enter" })],
]) {
  updater.moved();
  fire("focusin", new FakeElement("DIV"));
  act();
  assert(updater.acted(), `done on this screen: ${what}`);
}
// The update bar and its question are not the screen: Later or Not yet must not hold the new version back.
updater.moved();
fire("click", new FakeElement("BUTTON", { bar: true }));
fire("keydown", new FakeElement("BUTTON", { bar: true }), { key: "Enter" });
assert(!updater.acted(), "Later and Refresh now are not done on this screen");
globalThis.document.querySelector = (sel) => (sel === "[data-update-ask]" ? {} : null);
fire("click", new FakeElement("BUTTON"));
assert(!updater.acted(), "nor is Not yet, or anything else while the question is open");
globalThis.document.querySelector = () => null;
fire("click", new FakeElement("BUTTON"));
assert(updater.acted(), "control: the same button on the screen counts");

// Refresh now does not ask just because the screen was touched.
updater.moved();
fire("click", new FakeElement("BUTTON"));
assert(updater.acted() && !busyNow(), "a touched screen alone is nothing to ask about");

// An iPhone before iOS 16.4 sends no cancel when the picker is backed out of.
const file = new FakeInput({ type: "file", files: [] });
fire("click", file);
assert(busyNow(), "the picker is open");
fire("pointerdown", new FakeElement("DIV"));
assert(!busyNow(), "the page is touched again, so the picker is shut");
delete globalThis.document;
delete globalThis.window;

// ── Scrolled away from where a chat opens ──
const box = (scrollTop) => ({ querySelectorAll: (sel) => (sel === "[data-scroll-hold]" ? [{ scrollTop }] : []) });
assert(!nv.scrolledAway(box(0)) && !nv.scrolledAway(box(-47)), "at the start of a team chat box: free");
assert(nv.scrolledAway(box(-900)) && nv.scrolledAway(box(300)), "older messages, or further down a thread: held");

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
d.writeDraft("inbox.c1.kind", "note");
d.forgetMode("inbox.c1", "inbox.c1.kind");
assert(d.readDraft("inbox.c1.kind") === "" && !kept.has("hc.draft.inbox.c1.kind"), "a sent note does not leave the chat in note mode");
d.writeDraft("inbox.c4", "half a note");
d.writeDraft("inbox.c4.kind", "note");
d.forgetMode("inbox.c4", "inbox.c4.kind");
assert(d.readDraft("inbox.c4.kind") === "note", "an unsent note stays a note");
d.claimDrafts("Ann@example.test");
d.claimDrafts("ann@example.test");
assert(d.readDraft("inbox.c4") === "half a note", "the same person keeps their text");
d.claimDrafts("ben@example.test");
assert(d.readDraft("inbox.c4") === "" && !kept.has("hc.draft.inbox.c2"), "another person in the same tab gets none of it");
d.clearDrafts();
assert([...kept.keys()].join() === "hc.inbox.search" && d.readDraft("team.thread9") === "", "signed out: every kept text goes, nothing else");

// ── Wired where it has to be ──
const composer = read("src/components/inbox/Composer.tsx");
assert(composer.includes("useDraft(`inbox.${conversationId}`)") && composer.includes("useDraft(`inbox.${conversationId}.kind`)"), "reply and note text, and which of the two");
assert(/data-busy=\{[^}]*files\.length \|\| voiceState !== "idle" \|\| clip \|\| busy/.test(composer), "picked files, recording and upload hold the reload");
const team = read("src/app/(app)/internal/Composer.tsx");
assert(team.includes("useDraft(`team.${parentId ?? channelId}`)") && /data-busy=\{[^}]*items\.length/.test(team), "team chat keeps text and holds for files");
assert(read("src/app/login/LoginView.tsx").includes("useEffect(() => clearDrafts(), []);"), "the sign-in page clears kept text");
assert(composer.includes("forgetMode(`inbox.${conversationId}`, `inbox.${conversationId}.kind`)"), "opening a chat with an empty box forgets note mode");
assert(composer.includes('if (sent.kind === "note") setKind("note");'), "a note that failed to send comes back as a note");
assert(composer.includes("data-kept") && team.includes("data-kept"), "kept boxes are marked");
assert(read("src/app/(app)/layout.tsx").includes("<DraftOwner who={me.email} />"), "kept text is tied to the signed-in person");
const list = read("src/components/inbox/ConversationList.tsx");
assert(list.includes("useDraft(`list.filters.${homeCompanyId}`)") && !list.includes("useState<Filters>"), "list filters survive a reload, one set for each company");
const thread = read("src/components/inbox/ThreadScroll.tsx");
assert(thread.includes('el.toggleAttribute("data-hold", !stick.current)') && thread.includes('removeAttribute("data-hold")'), "reading old messages holds the reload");
assert(read("src/app/(app)/internal/ChannelView.tsx").split("data-scroll-hold").length === 3, "both team chat boxes too");
assert(read("src/lib/new-version.ts").includes("|| scrolledAway(document)"), "and the updater asks");
assert(read("src/app/(app)/dashboard/live.tsx").includes("<LiveRefresh seconds={10} keepsNothing />"), "the live dashboard says it keeps nothing");
assert(read("src/components/inbox/LiveRefresh.tsx").includes("updater.poll(() => router.refresh(), keepsNothing)"), "and the poller passes it on");
assert(composer.includes('if (!canReply && draft) setKind("note");'), "without the reply right, kept words are kept as a note");
assert(list.includes("data-hold={older.length > 0 || overdueLimit > OVERDUE_PAGE || undefined}"), "older chats loaded into the list hold the reload");
assert(read("src/lib/new-version.ts").includes('busy: () => busyNow() || !!document.querySelector("[data-hold]")'), "held by itself, not asked about");
const banner = read("src/components/shell/UpdateBanner.tsx");
assert(banner.includes("(later && !held)) return null") && /\{!held && \(\s*<button[^]*?s\.updateLater/.test(banner), "skipped refreshes: the bar cannot be put off");
assert(banner.includes("busyNow() ? setAsking(true) : reload()"), "Refresh now asks first when something could be lost");
assert(banner.includes("data-update-bar") && banner.includes("data-update-ask"), "the bar and its question are marked");

// -- One key for every build, or an open page's buttons stop working at the next release --
const { spawnSync } = await import("node:child_process");
for (const [file, secret] of [
  ["deploy.yml", "NEXT_SERVER_ACTIONS_ENCRYPTION_KEY"],
  ["deploy-staging.yml", "STAGING_NEXT_SERVER_ACTIONS_ENCRYPTION_KEY"],
]) {
  const steps = read(`.github/workflows/${file}`).split(/\n {6}- /).slice(1);
  const passes = `NEXT_SERVER_ACTIONS_ENCRYPTION_KEY: \${{ secrets.${secret} }}`;
  const at = (re) => steps.findIndex((st) => re.test(st));
  const build = at(/run: pnpm run cf:build/);
  const deploy = at(/run: (pnpm run deploy\n|node \S+opennextjs\S+ deploy)/);
  assert(steps[build].includes(passes) && steps[deploy].includes(passes), `${file}: build and deploy get the key`);
  const guard = at(/name: Server actions key is set/);
  assert(guard >= 0 && guard < build && steps[guard].includes(passes), `${file}: checked before the build`);
  const script = steps[guard].split("run: |\n")[1].replace(/^ {10}/gm, "");
  const run = (key) => spawnSync("bash", ["-eo", "pipefail", "-c", script], { env: { PATH: process.env.PATH, NEXT_SERVER_ACTIONS_ENCRYPTION_KEY: key }, encoding: "utf8" });
  const none = run("");
  assert(none.status === 1 && none.stdout.includes(`::error::`) && none.stdout.includes(secret), `${file}: no key stops the run and names the secret`);
  assert(run("throwaway").status === 0, `${file}: with a key it goes on`);
}

// -- An action the new release no longer has: say refresh, keep the text --
p = page();
await p.u.stale();
assert(p.u.state().held && p.reloads === 0, "the bar, which cannot be put off, offers the refresh");
p = page({ server: "a" });
await p.u.stale();
assert(!p.u.state().held, "same build: no bar");
const count = (src, needle) => src.split(needle).length - 1;
const reply1 = read("src/components/inbox/Composer.tsx");
assert(count(reply1, "staleSend(e)") === 5, "reply box: message, template, files, voice note, contact card");
const team1 = read("src/app/(app)/internal/Composer.tsx");
assert(count(team1, "staleSend(e)") === 2 && team1.includes("unstable_rethrow(e)"), "team chat: send and the rules agreement are caught");
for (const src of [reply1, team1]) assert(src.includes("unstable_isUnrecognizedActionError(e)") && src.includes("updater.stale()"), "a removed action is told apart, and the bar is brought up");
const dict = read("src/lib/i18n/dict.ts");
assert(count(dict, "staleText: ") === 2 && count(dict, "staleOther: ") === 2, "English and Chinese");

console.log(`smoke-new-version: ${n} assertions passed`);
