// Pure smoke for lib/module-access.ts: what each role starts with, how the
// Access page's ticks change it, and where someone without a module lands.
// No DB, no network.

import { register as registerCjs } from "tsx/cjs/api";
import { register as registerEsm } from "tsx/esm/api";

registerCjs();
registerEsm();

function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERT FAILED: ${msg}`);
}

const { MODULES, resolveModules, homeFor, afterSwitch } = await import("../src/lib/module-access.ts");

// Starting points.
// Super Admins have everything; every other role starts with Service, Internal and Contacts; the rest is granted per person.
assert(resolveModules("SUPER_ADMIN", []).length === MODULES.length, "a Super Admin has every module");
for (const r of ["OWNER", "ADMIN", "MANAGER", "AGENT", "SALES", "VIEWER", null]) {
  assert(resolveModules(r, []).join() === "inbox,internal,contacts", `${r} starts with Service, Internal and Contacts`);
}
assert(resolveModules("DRIVER", []).join() === "inbox,internal", "a driver starts with the two chats only");
assert(homeFor(resolveModules("DRIVER", [])) === "/inbox", "a driver lands on Service");
assert(resolveModules("DRIVER", [{ module: "contacts", allowed: true }]).includes("contacts"), "a Super Admin can tick more back for a driver");

// Ticks over the role.
let m = resolveModules("AGENT", [{ module: "payments", allowed: true }]);
assert(m.includes("payments") && m.includes("inbox"), "a tick grants a module");
m = resolveModules("ADMIN", [{ module: "campaigns", allowed: true }, { module: "broadcast", allowed: true }, { module: "drip", allowed: true }, { module: "payments", allowed: true }]);
assert(m.join() === "inbox,internal,contacts,broadcast,campaigns,drip,payments".split(",").sort((a, b) => MODULES.indexOf(a) - MODULES.indexOf(b)).join(), "a granted admin gets exactly the four, in menu order");
m = resolveModules("AGENT", [{ module: "contacts", allowed: false }]);
assert(!m.includes("contacts") && m.includes("inbox"), "an untick takes one away");
assert(resolveModules("SUPER_ADMIN", [{ module: "settings", allowed: false }]).length === MODULES.length, "a Super Admin always keeps everything");
assert(resolveModules("AGENT", [{ module: "nonsense", allowed: true }]).join() === "inbox,internal,contacts", "an unknown module is ignored");
assert(resolveModules("ADMIN", [{ module: "dashboard", allowed: true }])[0] === "dashboard", "kept in menu order");

// Landing.
assert(homeFor(["dashboard", "inbox"]) === "/dashboard", "first module they have");
assert(homeFor(["contacts"]) === "/contacts", "even when Service is off");
assert(homeFor(["settings"]) === "/settings", "settings alone");
assert(homeFor([]) === "/settings/profile", "nothing at all: their own settings");

// Without Service: a switch of company lands on "/", which opens a page they may.
const noInbox = resolveModules("AGENT", [{ module: "inbox", allowed: false }]);
assert(homeFor(noInbox) === "/internal", "a role without Service lands on what it has");
assert(afterSwitch("inbox", noInbox) === "/", "a section not held there is not landed on");
assert(afterSwitch("contacts", noInbox) === "/contacts", "a section held there is kept");
assert(afterSwitch("templates", noInbox) === "/templates", "a page no module gates is kept");
assert(afterSwitch("", noInbox) === "/", "no section");

// The links and fallbacks that used to send everybody to Service go to "/", which picks by module (app/page.tsx).
const { readFileSync } = await import("node:fs");
for (const f of ["app/api/session/handoff/route.ts", "components/Sidebar.tsx", "app/not-found.tsx", "app/company-actions.ts"]) {
  assert(!/"\/inbox"/.test(readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8")), `${f} sends nobody to Service by default`);
}

console.log("smoke-module-access: ok");
