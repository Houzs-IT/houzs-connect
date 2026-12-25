// Screen code must run on an older iPhone, whose Safari cannot read look-behind
// in a pattern: one such pattern stops the whole page from loading.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

// Read on the server only, never sent to a phone.
const server = (p) => p.startsWith("src/lib/mcp/") || p === "src/lib/automation/progress.ts";

const bad = [];
const walk = (dir) => {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p);
    else if (/\.(ts|tsx)$/.test(e.name) && !server(p) && /\(\?<[=!]/.test(readFileSync(p, "utf8"))) bad.push(p);
  }
};
walk("src/app");
walk("src/components");
walk("src/lib");
if (bad.length) {
  console.error("Look-behind in code a browser may load:\n" + bad.join("\n"));
  process.exit(1);
}
console.log("no look-behind in src");
