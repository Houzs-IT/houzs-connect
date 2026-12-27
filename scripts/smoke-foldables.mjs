// Pure smoke (no DB): folding and unfolding in the middle of work throws nothing
// away, and an unfolded screen or small tablet gets room to work in.
//   - the fold rule: the shell and the inbox panes are chosen by CSS and the
//     route only, so a resize never swaps one component tree for another;
//   - on a touch screen 768-1023px wide the 208px module menu is put away and
//     opens over the page; a mouse never matches that rule;
//   - typing into a receipt keeps it on screen when folded, without navigating;
//   - a form dialog taller than the screen scrolls.
// These read the source only; smoke-foldables-browser.mjs runs the behaviour.

import fs from "node:fs";

let n = 0;
function assert(cond, msg) {
  n++;
  if (!cond) throw new Error(`ASSERT FAILED: ${msg}`);
}
const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");

// ── The fold rule ──
for (const p of ["src/app/(app)/layout.tsx", "src/app/(app)/inbox/layout.tsx", "src/components/inbox/InboxPanes.tsx"]) {
  assert(!/matchMedia|innerWidth|useMediaQuery|user-?agent/i.test(read(p)), `${p} does not choose its tree by screen size`);
}

// ── One range, said the same way in CSS and in script ──
const css = read("src/app/globals.css");
const RANGE = "(pointer: coarse) and (width >= 48rem) and (width < 64rem)";
assert(css.includes(`@custom-variant touch-tablet {\n  @media ${RANGE} {`), "the touch-tablet variant is a touch screen 768-1023px");
assert(css.split(`@media ${RANGE}`).length === 3, "the show-menu button uses the same range");
const shell = read("src/components/shell/ShellProvider.tsx");
const query = shell.match(/export const TOUCH_TABLET = "([^"]+)"/)?.[1];
assert(query === "(pointer: coarse) and (min-width: 48rem) and (max-width: 63.999rem)", "the script's query is the same range");

// ── The module menu ──
const menu = read("src/components/shell/SecondaryMenu.tsx");
assert(menu.includes("const overlay = !wide && !phoneList;"), "Settings' wide menu stays beside the page");
assert(menu.includes('"touch-tablet:hidden"'), "the menu starts put away on a touch tablet");
assert(/touch-tablet:fixed[^"]*touch-tablet:left-16/.test(menu), "it opens over the page, beside the rail");
assert(menu.includes("setMenuOver(false) : setMenuCollapsed(true)"), "closing it there does not change the remembered desktop choice");
const top = read("src/components/shell/TopbarControls.tsx");
assert(
  /matchMedia\(TOUCH_TABLET\)\.matches && document\.querySelector\('\[data-secondary-menu="overlay"\]'\)\s*\? setMenuOver\(true\)\s*: setMenuCollapsed\(false\)/.test(top),
  "the button opens an overlay menu over the page, and un-collapses any other"
);

// ── The top bar on a touch screen narrower than a laptop ──
assert(top.includes("pointer-coarse:max-xl:hidden"), "the signed-in name does not wrap out of the top bar on a tablet");

// ── A receipt being edited stays on screen when the screen folds ──
const review = read("src/app/(app)/payments/PaymentReview.tsx");
assert(!/router\.replace|history\.(replace|push)State/.test(review), "typing does not rewrite the address");

// ── Dialogs on a 466px-high screen ──
for (const p of ["src/app/(app)/automations/NewAutomation.tsx", "src/app/(app)/contacts/HeaderActions.tsx"]) {
  assert(read(p).includes("grid place-items-center overflow-y-auto"), `${p}: the dialog scrolls`);
}

console.log(`smoke-foldables: ${n} assertions passed`);
