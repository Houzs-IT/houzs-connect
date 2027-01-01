// Next.js calls onRequestError when a page, route or server action fails on the server. It is counted like a screen
// error (lib/screen-errors-store.ts), by the route's own pattern, so no id or query is kept.

export async function onRequestError(error: unknown, request: { path: string }, context: { routePath?: string }) {
  try {
    const { getCloudflareContext } = await import("@opennextjs/cloudflare");
    const { errorPath, errorType } = await import("@/lib/screen-errors");
    const { saveScreenError } = await import("@/lib/screen-errors-store");
    const route = context.routePath?.replace(/\/(page|route)$/, "").replace(/\/\([^)]*\)/g, "");
    const work = saveScreenError({
      kind: "server",
      // routePath names a folder such as /inbox/[id]; without it the address itself is reduced to a pattern.
      path: route ? route.slice(0, 120) : errorPath(request.path),
      name: errorType(error instanceof Error ? error.name : null),
      version: process.env.NEXT_PUBLIC_BUILD_ID ?? "dev",
      status: 500,
    }).catch(() => undefined);
    getCloudflareContext().ctx?.waitUntil(work);
    await work;
  } catch {
    // Reporting an error must never make another one.
  }
}
