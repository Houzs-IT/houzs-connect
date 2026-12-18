// Pure smoke for lib/contact-scope.ts: who sees every contact and who sees only their own.
// No DB, no network.

import { register as registerCjs } from "tsx/cjs/api";
import { register as registerEsm } from "tsx/esm/api";

registerCjs();
registerEsm();

function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERT FAILED: ${msg}`);
}

const { contactScopeKind } = await import("../src/lib/contact-scope.ts");

for (const r of ["SUPER_ADMIN", "OWNER", "ADMIN"]) assert(contactScopeKind(r, false) === "all", `${r} sees every contact`);
for (const r of ["SALES", "AGENT", "MANAGER", "VIEWER", "DRIVER", null]) assert(contactScopeKind(r, false) === "own", `${r} sees only their own customers`);
for (const r of ["SALES", "AGENT", "MANAGER", "VIEWER"]) assert(contactScopeKind(r, true) === "all", `${r} with "See every chat" sees every contact`);

console.log("smoke-contact-scope: ok");
