// Pure smoke (no DB): a phone can do in a chat what the desktop header does, and
// is told the truth about it.
//   - the phone's sheet offers Assign / Remind me / Resolve by the same two rights
//     as the desktop buttons it stands in for;
//   - "done" is said only after the server said true (a refusal answers false);
//   - a swipe only shows a row's buttons, and never on a viewer's or another
//     company's row.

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

// ── Swipe distances ──
const { swipeOffset, swipeEnd } = await import("../src/components/inbox/swipe.ts");
const W = 168;
assert(swipeOffset(60, false, W) === 0, "a closed row does not move right");
assert(swipeOffset(-900, false, W) === -W, "a row moves no further than its buttons");
assert(swipeOffset(40, true, W) === -W + 40, "an open row follows the finger back");
assert(!swipeEnd(-20, false, W) && swipeEnd(-80, false, W), "a small slip shuts again, a real swipe opens");
assert(swipeEnd(-150, true, W) && !swipeEnd(-80, true, W), "an open row shuts once pulled a third back");

// ── Same rights as the desktop buttons ──
const sheet = read("src/components/inbox/ChatActionsSheet.tsx");
assert(/\{canAssign && \(\s*<Tile[^]*?label=\{s\.assign\}/.test(sheet), "Assign needs Assign chats");
assert(/\{!readOnly && \(\s*<Tile[^]*?s\.resolve/.test(sheet), "a viewer gets no Resolve");
assert(/: \(\) => setStep\("resolve"\)\}/.test(sheet), "the Resolve tile asks first");
assert(sheet.split('status: "CLOSED"').length === 2 && sheet.indexOf('status: "CLOSED"') > sheet.indexOf('step === "resolve"'), "only the question's own button resolves");
const header = read("src/components/inbox/HeaderActions.tsx");
assert(header.split('"CLOSED"').length === 2 && /onClick=\{resolve\}/.test(header) && header.indexOf("onClick={resolve}") > header.indexOf("aria-label={s.resolveAsk}"), "the desktop button asks first too");
const list = read("src/components/inbox/ConversationList.tsx");
assert(list.includes("if (!narrow || !canChange || foreign) return row;"), "only a phone's own-company rows swipe, and not for a viewer");

// ── A refusal is never called done ──
const bodyOf = (src, fn) => {
  const from = src.indexOf(`export async function ${fn}(`);
  assert(from >= 0, `${fn} exists`);
  return src.slice(from, src.indexOf("\n}\n", from));
};
const root = read("src/app/actions.ts");
const inbox = read("src/app/(app)/inbox/actions.ts");
for (const [src, fn] of [
  [root, "assignConversation"],
  [root, "setConversationStatus"],
  [inbox, "markConversationUnread"],
  [inbox, "pushConversationToQueue"],
  [inbox, "unassignConversation"],
]) assert(/if \(!auth\) return false;[^]*return true;$/.test(bodyOf(src, fn)), `${fn} answers false when refused and true when done`);
assert(bodyOf(inbox, "enrollConversationInDrip").includes('return result === "enrolled";'), "joining a drip is done only when it happened");

// ── No connection: the chat stays on screen ──
const live = read("src/components/inbox/LiveRefresh.tsx");
assert(!/catch \{[^}]*refresh\(\)/.test(live) && live.split("refresh();").length === 3, "a poll that did not get through does not refresh the page");
assert(/const refresh = \(\) => \{[^}]*if \(!navigator\.onLine\)/.test(live) && live.includes('addEventListener("online", onOnline)'), "offline waits, and coming back online catches up");
assert(/navigator\.onLine\) void updater\.poll\(\(\) => router\.refresh\(\)\)/.test(read("src/app/(app)/internal/LiveRefresh.tsx")), "team chat waits too");

// ── iPhone: a field under 16px makes Safari zoom in and stay zoomed ──
assert(/@media \(pointer: coarse\) \{\s*input,\s*textarea,\s*select \{\s*font-size: 16px;/.test(read("src/app/globals.css")), "fields are 16px on a touch screen");

// ── The list keeps the person's photo and stays readable in dark mode ──
assert(read("src/app/(app)/inbox/layout.tsx").includes("photo: await getMyPhotoSrc()"), "the chat list's top bar gets the photo");
assert(!/bg-\[rgba\(2/.test(list) && read("src/app/globals.css").split("--color-row-overdue:").length === 3, "row colours have a light and a dark value");

// ── Reopening on the sign-in page does not ask a signed-in person again ──
assert(/signout !== "unfinished" && \(await getCurrentMember\(\)\)\) redirect\("\/"\)/.test(read("src/app/login/page.tsx")), "the sign-in page lets a signed-in person straight in");
assert(JSON.parse(read("public/site.webmanifest")).start_url === "/", "the home-screen icon opens the app, not the page it was added from");

console.log(`smoke-mobile-chat-actions: ${n} assertions passed`);
