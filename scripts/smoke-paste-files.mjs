// Pure smoke (no DB): Ctrl+V in the inbox reply box. A screenshot or copied file
// becomes an attachment; copied Excel cells or Word text (which also carry a
// picture of themselves) stay text.

import { register as registerCjs } from "tsx/cjs/api";
import { register as registerEsm } from "tsx/esm/api";

registerCjs();
registerEsm();

const { isPastedText } = await import("../src/lib/whatsapp/media-limits.ts");

let n = 0;
function assert(cond, msg) {
  n++;
  if (!cond) throw new Error(`ASSERT FAILED: ${msg}`);
}
const clip = (data) => ({ getData: (type) => data[type] ?? "" });

assert(!isPastedText(clip({})), "a screenshot or a file copied in Explorer is a file");
assert(!isPastedText(clip({ "text/html": '<img src="x">' })), "an image copied from a web page is a file");
assert(!isPastedText(clip({ "text/plain": "invoice.pdf" })), "a file copied in Finder is a file");
assert(isPastedText(clip({ "text/plain": "A\tB", "text/html": "<table></table>" })), "Excel cells are text");

console.log(`smoke-paste-files: ${n} assertions passed`);
