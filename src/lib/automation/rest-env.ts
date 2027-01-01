// What an outbound call needs from the Worker it runs in. Shared by the flow step
// (engine.ts) and the repeat of a customer's answer (answer-retry.ts).

import { getCloudflareContext } from "@opennextjs/cloudflare";
import type { RestBindings } from "./rest";

/** Hostnames served by the ERP worker, all answered by the one ERP binding. */
const ERP_HOSTS = ["erp.houzscentury.com"];

export function erpBindings(): RestBindings {
  let erp: CloudflareEnv["ERP"];
  try {
    erp = getCloudflareContext().env.ERP;
  } catch {
    erp = undefined; // not inside the Worker (seed script, tests)
  }
  if (!erp) return {};
  return Object.fromEntries(ERP_HOSTS.map((h) => [h, erp]));
}
/** REST_API_ALLOWED_HOSTS: hosts a call_rest_api node may reach beyond the built-in list. */
export function extraRestHosts(): string | undefined {
  try {
    return getCloudflareContext().env.REST_API_ALLOWED_HOSTS ?? process.env.REST_API_ALLOWED_HOSTS;
  } catch {
    return process.env.REST_API_ALLOWED_HOSTS;
  }
}
/** PR preview or staging. Read from the Worker env as well: `next dev` puts
 *  .dev.vars there but not on process.env. */
export function isPreview(): boolean {
  if (process.env.CONNECT_PREVIEW === "1") return true;
  try {
    return getCloudflareContext().env.CONNECT_PREVIEW === "1";
  } catch {
    return false; // not inside the Worker (seed script, tests)
  }
}
