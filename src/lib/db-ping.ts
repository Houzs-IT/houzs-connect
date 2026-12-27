// The answer of GET /api/health/db (2026-12-27), which the IT Hub asks so that a stuck
// database connection raises an alarm while the pages themselves still load. The address
// is public: it says ok and how long it took, nothing else. What went wrong goes to the
// Worker's log only.

export const DB_PING_TIMEOUT_MS = 8_000;

export async function dbPing(ask: () => PromiseLike<unknown>, timeoutMs = DB_PING_TIMEOUT_MS): Promise<Response> {
  const started = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let ok = true;
  try {
    await Promise.race([
      (async () => await ask())(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`no answer in ${timeoutMs} ms`)), timeoutMs);
      }),
    ]);
  } catch (e) {
    ok = false;
    // drizzle wraps the driver's error; the reason is in its cause.
    console.warn("[health/db]", e instanceof Error ? (e.cause ?? e) : e);
  } finally {
    clearTimeout(timer);
  }
  return Response.json(
    { ok, db_ms: Date.now() - started },
    { status: ok ? 200 : 503, headers: { "cache-control": "no-store" } }
  );
}
