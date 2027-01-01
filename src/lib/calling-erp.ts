import { OTHER_ERPS, type OtherErp } from "./erp-logins";
import { presentedKey, sharedSecretMatches } from "./webhook-auth";

/** Which ERP is calling Connect: each shows the key Connect signs people in there with. Null = neither. */
export async function callingErp(headers: Headers, env: Partial<Record<"HOOKKA_LOGIN_KEY" | "CONTS_LOGIN_KEY", string>>): Promise<OtherErp | null> {
  const key = presentedKey(headers);
  let found: OtherErp | null = null;
  for (const erp of Object.keys(OTHER_ERPS) as OtherErp[]) {
    if (await sharedSecretMatches(key, env[OTHER_ERPS[erp].keyVar]?.trim())) found = erp;
  }
  return found;
}
