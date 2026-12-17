// Pure smoke (no DB): the logos the app shows at 16–24 px stay small files.
//
// Audit 2026-12-17: logo-hc-mark.png was 3544×3544 and logo-hookka.png 2038×907,
// shown at 16–24 px (the Hookka one in every page's rail). The browser decodes the
// full image before scaling it down (about 50 MB for the 3544² one). Exported at
// 128 and 256 px wide; this fails if a full-size export comes back.

import { readFileSync } from "node:fs";

const MAX_SIDE = 512;
const SMALL_LOGOS = ["public/logo-hc-mark.png", "public/logo-hookka.png"];

let n = 0;
for (const path of SMALL_LOGOS) {
  const b = readFileSync(new URL(`../${path}`, import.meta.url));
  if (b.toString("latin1", 1, 4) !== "PNG") throw new Error(`ASSERT FAILED: ${path} is not a PNG`);
  const w = b.readUInt32BE(16);
  const h = b.readUInt32BE(20);
  n++;
  if (w > MAX_SIDE || h > MAX_SIDE) {
    throw new Error(`ASSERT FAILED: ${path} is ${w}×${h}; export it at ${MAX_SIDE} px or less, it is shown at 16–24 px`);
  }
}
console.log(`smoke-logo-size: ${n} logos within ${MAX_SIDE} px`);
