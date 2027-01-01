// Types for the Cloudflare bindings surfaced via getCloudflareContext().env.
// Hand-authored (kept dependency-light); regenerate/extend with `wrangler types`
// once more bindings are added.

interface CloudflareEnv {
  // Hyperdrive binding -> Supabase Postgres (prod). Absent in local dev, where
  // DATABASE_URL from .dev.vars is used instead (see db/pg.ts resolveDatabaseUrl).
  HYPERDRIVE?: { connectionString: string };

  // Direct Postgres URL for local dev / scripts (from .dev.vars).
  DATABASE_URL?: string;

  // HMAC key for the signed session cookie (ERP-account login). Set as a
  // Worker secret in prod; in .dev.vars for local.
  SESSION_SECRET?: string;

  // Cloudflare Turnstile secret (bot-check on the login form). Set as a Worker
  // secret in prod; the login action skips the check when it's unset. The public
  // site key is a build-time NEXT_PUBLIC_TURNSTILE_SITE_KEY env, not a binding.
  TURNSTILE_SECRET_KEY?: string;
  // App Store / Google Play review account and its demo company (src/lib/store-review.ts).
  // Secrets; absent means no such account exists and nothing changes.
  STORE_REVIEW_EMAIL?: string;
  STORE_REVIEW_COMPANY_CODE?: string;

  // The Houzs ERP's TOTP_ENCRYPTION_KEY (same value, `wrangler secret put`), so
  // a Houzs account's two-step code can be checked at sign-in when the ERP has
  // sealed its secret (lib/houzs-login.ts). Unset => such an account cannot
  // sign in to Connect (the code step is never skipped).
  TOTP_ENCRYPTION_KEY?: string;

  // WhatsApp transport (see src/lib/whatsapp/cloud-api.ts).
  WHATSAPP_MODE?: string;
  WHATSAPP_APP_SECRET?: string;
  WHATSAPP_TOKEN?: string;
  WHATSAPP_PHONE_NUMBER_ID?: string;
  WHATSAPP_VERIFY_TOKEN?: string;
  /** WhatsApp Business Account id — needed to list/create message templates. */
  WHATSAPP_WABA_ID?: string;

  // "1" on PR previews and staging: no Meta token, no call_rest_api.
  CONNECT_PREVIEW?: string;
  // "1" on the staging Worker only: shows the STAGING strip.
  CONNECT_STAGING?: string;

  // ERP org sync (see src/lib/sync/erp-org.ts + app/api/admin/sync-org).
  // ERP_API_BASE defaults to https://erp.houzscentury.com when unset.
  ERP_API_BASE?: string;
  // Shared Bearer token the ERP treats as a fail-open service user.
  ERP_SERVICE_TOKEN?: string;
  // Guards POST /api/admin/sync-org (x-sync-token header must equal this).
  SYNC_ADMIN_TOKEN?: string;

  // Shared secrets for the inbound automation webhooks (see src/lib/webhook-auth.ts).
  // Callers send them as `x-connect-key` or `Authorization: Bearer`.
  ERP_WEBHOOK_SECRET?: string; // POST /api/webhooks/erp
  THECONTS_WEBHOOK_SECRET?: string; // POST /api/webhooks/erp from The Conts ERP: company "the-conts" only
  DRIVER_WEBHOOK_SECRET?: string; // POST /api/webhooks/driver

  // OUTBOUND to the ERP: the delivery flows' call_rest_api nodes send this as
  // X-Chat-Key to {callback_url} (the ERP's /api/chat-callback). Must equal the
  // ERP worker's CHAT_CALLBACK_KEY. Referenced from a flow header as
  // `{secret:ERP_CALLBACK_KEY}` (see src/lib/automation/rest.ts); never an
  // attribute, never in a body.
  ERP_CALLBACK_KEY?: string;
  // What a call_rest_api node may reach beyond the built-in erp.houzscentury.com,
  // comma-separated: a host name, or a host with the exact path. A Google Apps
  // Script always needs its full path (src/lib/automation/rest.ts). A private or
  // internal address is refused even when listed.
  REST_API_ALLOWED_HOSTS?: string;

  // Service Binding to the ERP worker (autocount-sync-api, same account). The
  // automation engine's call_rest_api uses it for erp.houzscentury.com instead
  // of a network fetch — see src/lib/automation/rest.ts RestBindings for why.
  ERP?: { fetch: (input: string | Request, init?: RequestInit) => Promise<Response> };

  // IT Support (src/lib/it-support/hub.ts): the Houzs IT Hub's origin (a [vars]
  // entry) and Connect's key for it (`wrangler secret put IT_HUB_API_KEY`). Either
  // unset => IT Support is off: no menu entry, and /it-support says so.
  IT_HUB_URL?: string;
  IT_HUB_API_KEY?: string;

  // "1" once chat.hookka.com, chat.theconts.com and chat.2990shome.com answer:
  // switching company then moves to that company's own address
  // (lib/company-brand.ts companyOrigin). Unset, everyone stays on this address.
  COMPANY_DOMAINS_LIVE?: string;

  // Signing in with a Hookka or Conts account (src/lib/erp-logins.ts): each ERP's
  // origin (a [vars] entry) and Connect's key for its /api/connect/verify-login
  // (`wrangler secret put HOOKKA_LOGIN_KEY`, the ERP's CONNECT_LOGIN_KEY). Either
  // unset => that ERP's accounts cannot sign in; Houzs ERP accounts still can.
  HOOKKA_LOGIN_URL?: string;
  HOOKKA_LOGIN_KEY?: string;
  CONTS_LOGIN_URL?: string;
  CONTS_LOGIN_KEY?: string;

  // Guards POST /api/cron: the dedicated cron worker (cron-worker/) sends this as
  // `x-cron-key` every 2 min. Unset => the route refuses every call (503), so the
  // scheduler is off until the secret is set on BOTH this Worker and the cron one.
  CRON_SECRET?: string;

  // The maintenance switch (src/lib/system-upgrade/). SYSTEM_UPGRADE_CODE is a [vars]
  // entry; unset, the gate is off. SYSTEM_UPGRADE_FORCE_OPEN_UNTIL (an ISO time, at most
  // 24 hours ahead) opens Connect whatever the IT Hub says; normally unset.
  SYSTEM_UPGRADE_CODE?: string;
  SYSTEM_UPGRADE_FORCE_OPEN_UNTIL?: string;
  // Secret. Locks the WhatsApp deliveries kept while Connect is closed (held.ts): "1:<base64 of
  // 32 random bytes>". Add a second key as "1:...,2:..."; drop the old one only with the box empty.
  SYSTEM_UPGRADE_HOLD_KEYS?: string;

  // R2 bucket for Internal staff-chat attachments (images + files). prod ->
  // houzs-connect-files, staging -> houzs-connect-files-staging, and a local
  // (miniflare) bucket under `next dev`. See src/app/(app)/internal/media and
  // the postAttachmentMessage action. Structural type only, to keep this file
  // free of @cloudflare/workers-types.
  FILES?: R2BucketLike;
}

interface R2ObjectLike {
  readonly key: string;
  readonly etag: string;
  readonly size: number;
  readonly httpMetadata?: { contentType?: string };
}
interface R2ObjectBodyLike extends R2ObjectLike {
  readonly body: ReadableStream;
  arrayBuffer(): Promise<ArrayBuffer>;
}
interface R2BucketLike {
  get(key: string): Promise<R2ObjectBodyLike | null>;
  put(
    key: string,
    value: ArrayBuffer | ArrayBufferView | ReadableStream | string,
    options?: { httpMetadata?: { contentType?: string }; customMetadata?: Record<string, string> }
  ): Promise<R2ObjectLike>;
  /** Written only when the condition holds; null when it does not. */
  put(key: string, value: string, options: { onlyIf: { etagMatches?: string; etagDoesNotMatch?: string } }): Promise<R2ObjectLike | null>;
  list(options: { prefix: string; limit?: number; cursor?: string }): Promise<{ objects: R2ObjectLike[]; truncated: boolean; cursor?: string }>;
  delete(key: string | string[]): Promise<void>;
}
