// Pure smoke (no DB): a Pending chat can be taken out of Pending (owner 2026-12-22:
// "加 remove from pending按钮"). The menu item on a Pending chat sets it back to Open.

import { register as registerCjs } from "tsx/cjs/api";
import { register as registerEsm } from "tsx/esm/api";

registerCjs();
registerEsm();

const { pendingToggle } = await import("../src/components/inbox/pending-toggle.ts");

let n = 0;
function assert(cond, msg) {
  n++;
  if (!cond) throw new Error(`ASSERT FAILED: ${msg}`);
}

const onPending = pendingToggle(true);
assert(onPending.label === "removePending" && onPending.status === "OPEN", "a Pending chat offers Remove from pending, which sets it to Open");
const onOpen = pendingToggle(false);
assert(onOpen.label === "markPending" && onOpen.status === "PENDING", "any other chat offers Mark as pending");

const fs = await import("node:fs");
const dict = fs.readFileSync(new URL("../src/lib/i18n/dict.ts", import.meta.url), "utf8");
assert(dict.includes('removePending: "Remove from pending"'), "the English label exists");
assert(dict.includes('removePending: "移出待处理"'), "the Chinese label exists");

console.log(`smoke-remove-pending: ${n} assertions passed`);
