// Checks the page timings a browser sent and passes them on to the Houzs IT Hub,
// which adds them up. Server only; the hub key never leaves the Worker.

import type { PageSpeedRow } from "./page-speed";

const MAX_ROWS = 100;
const COUNTS = ["n", "total_ms", "worst_ms", "slow_n", "stuck_n"] as const;

/** The rows of a request body, with nothing but the known fields; null when the body is not valid. */
export function pageSpeedRows(body: unknown): PageSpeedRow[] | null {
  const rows = (body as { rows?: unknown } | null)?.rows;
  if (!Array.isArray(rows) || rows.length > MAX_ROWS) return null;
  const out: PageSpeedRow[] = [];
  for (const row of rows as Array<Record<string, unknown> | null>) {
    const page = row?.page;
    const device = row?.device;
    if (typeof page !== "string" || page.length > 120 || !/^(\/|phone:)/.test(page)) return null;
    if (device !== "phone" && device !== "desktop") return null;
    const clean: PageSpeedRow = { page, device, n: 0, total_ms: 0, worst_ms: 0, slow_n: 0, stuck_n: 0 };
    for (const key of COUNTS) {
      const v = row?.[key];
      if (typeof v !== "number" || !Number.isInteger(v) || v < 0) return null;
      clean[key] = v;
    }
    out.push(clean);
  }
  return out;
}

type HubEnv = { IT_HUB_URL?: string; IT_HUB_API_KEY?: string; CONNECT_PREVIEW?: string; CONNECT_STAGING?: string };

/**
 * One try, never repeated: the hub adds what it gets, so a retry would count
 * twice. A preview build or staging passes nothing on.
 */
export async function sendPageSpeedToHub(env: HubEnv, person: { id: string; name: string }, rows: PageSpeedRow[]): Promise<void> {
  const base = (env.IT_HUB_URL ?? "").trim().replace(/\/+$/, "");
  const key = (env.IT_HUB_API_KEY ?? "").trim();
  if (env.CONNECT_PREVIEW === "1" || env.CONNECT_STAGING === "1" || !base || !key || !rows.length) return;
  try {
    const res = await fetch(`${base}/api/v1/sys/page-speed`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ person: { key: person.id.slice(0, 60), name: person.name.slice(0, 80) }, rows }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) console.warn(`page speed: the hub answered ${res.status}`);
  } catch (e) {
    console.warn("page speed: the hub was not reached", e instanceof Error ? e.name : "");
  }
}
