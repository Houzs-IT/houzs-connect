// What Cloudflare runs: the maintenance gate (src/lib/system-upgrade/gate.ts), then the app that
// OpenNext built. Files in .open-next/assets are served by Cloudflare before this.
//
// Why not a Next middleware file: with one, the build fails ("Can't resolve 'net'"), because Next
// then also builds src/instrumentation.ts, which reaches the database driver, for a runtime
// without Node (tried on 1 Jan 2027 with Next 16.5.3 and OpenNext 1.21.2). Here the gate also
// stands in front of everything, server actions included.
import app from "../.open-next/worker.js";
import { systemUpgradeGate } from "../src/lib/system-upgrade/gate";
import { stagingTimer } from "../src/lib/system-upgrade/held";

export * from "../.open-next/worker.js";

const worker = {
  async fetch(request, env, ctx) {
    const answer = await systemUpgradeGate(request, env, (work) => ctx.waitUntil(work)).catch((e) => {
      // A fault in the gate must not take Connect down with it.
      console.error("[system-upgrade] the gate failed: letting the request through", e);
      return null;
    });
    return answer ?? app.fetch(request, env, ctx);
  },
  // Only staging has a trigger for this (wrangler.toml); the live scheduler is cron-worker/.
  async scheduled(_event, env, ctx) {
    await stagingTimer(env, (request, its) => worker.fetch(request, its, ctx));
  },
};

export default worker;
