// Who is acting, carried to the audit trigger (db/audit-trail-ddl.ts).
//
// Each request has one postgres.js client (db/client.ts). auditingSql wraps it:
// once a request knows its person (setAuditActor, called where the session, the
// AI Connector token or the API key is checked), every INSERT / UPDATE / DELETE
// it sends runs in its own short transaction that first sets `connect.actor`
// with set_config(..., true). The setting is transaction-local, so it can never
// leak to another request through Hyperdrive's pool. Drizzle's own transactions
// get the same first statement. Reads are untouched, and a request with no
// person (webhooks, cron) runs exactly as before: the trigger records "system".

import type { Sql } from "postgres";

export type AuditPerson = { memberId?: string | null; name?: string | null; email?: string | null; claimedByCaller?: boolean };

export type AuditActor = {
  /** member: a signed-in person; api_key: a company API key; erp: the ERP's webhook; system: nobody. */
  kind: "member" | "api_key" | "erp" | "system";
  memberId?: string | null;
  name?: string | null;
  email?: string | null;
  companyId?: string | null;
  /** web | ai_connector | api | erp_webhook | driver_webhook | cron */
  via: string;
  /** The real person behind a shared credential (an API key, the ERP's one webhook secret) or a "Log in as" session. */
  onBehalfOf?: AuditPerson | null;
};

export type ActorHolder = { actor: AuditActor | null };

const SET_ACTOR = "select set_config('connect.actor', $1, true)";

/** A statement that changes rows (what the trigger sees). */
export function isWriteStatement(q: string): boolean {
  return /^\s*(?:with\b[\s\S]*?\b)?(?:insert|update|delete)\b/i.test(q);
}

/** The setting as the trigger reads it: no empty keys. */
export function actorSetting(a: AuditActor): string {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(a)) if (v !== null && v !== undefined && v !== "") out[k] = v;
  return JSON.stringify(out);
}

type Unsafe = (q: string, params?: unknown[], opts?: unknown) => PromiseLike<unknown> & { values(): PromiseLike<unknown> };

function inActorTx(target: Sql, setting: string, q: string, params: unknown[] | undefined, opts: unknown) {
  const run = (values: boolean) =>
    target.begin(async (tx) => {
      await tx.unsafe(SET_ACTOR, [setting]);
      const pq = (tx.unsafe as unknown as Unsafe)(q, params, opts);
      return values ? await pq.values() : await pq;
    }) as Promise<unknown>;
  let once: Promise<unknown> | null = null;
  const plain = () => (once ??= run(false));
  return {
    then: (ok?: (v: unknown) => unknown, bad?: (e: unknown) => unknown) => plain().then(ok, bad),
    catch: (bad?: (e: unknown) => unknown) => plain().catch(bad),
    finally: (f?: () => void) => plain().finally(f),
    values: () => run(true),
  };
}

/** The request's client, with the actor stamped on every write once one is set. */
export function auditingSql(raw: Sql, holder: ActorHolder): Sql {
  return new Proxy(raw, {
    get(target, prop) {
      if (prop === "unsafe") {
        return (q: string, params?: unknown[], opts?: unknown) => {
          const a = holder.actor;
          if (!a || !isWriteStatement(q)) return (target.unsafe as unknown as Unsafe)(q, params, opts);
          return inActorTx(target, actorSetting(a), q, params, opts);
        };
      }
      if (prop === "begin") {
        return (...args: unknown[]) => {
          const fn = args.pop() as (tx: Sql) => unknown;
          const a = holder.actor;
          if (!a) return (target.begin as unknown as (...x: unknown[]) => unknown)(...args, fn);
          return (target.begin as unknown as (...x: unknown[]) => unknown)(...args, async (tx: Sql) => {
            await tx.unsafe(SET_ACTOR, [actorSetting(a)]);
            const r = fn(tx);
            return Array.isArray(r) ? Promise.all(r) : r;
          });
        };
      }
      return Reflect.get(target, prop, target);
    },
  });
}

const holders = new WeakMap<object, ActorHolder>();

export function registerHolder(db: object, holder: ActorHolder): void {
  holders.set(db, holder);
}

/** Stamp who is acting on every later write of this request's client. Never throws. */
export function setAuditActor(db: object, actor: AuditActor | null): void {
  const h = holders.get(db);
  if (h) h.actor = actor;
}

/** Who this request's client is acting as (null = the system). */
export function auditActorOf(db: object): AuditActor | null {
  return holders.get(db)?.actor ?? null;
}
