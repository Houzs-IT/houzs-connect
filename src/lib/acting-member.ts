// The person a confirmed AI Connector action runs as (owner 2026-12-13: every
// write the app has is usable through the connector, as the signed-in person,
// with exactly their permissions).
//
// The app's server actions find their person through getCurrentMember(), which
// reads the hc_session cookie. A confirmed connector action has no cookie: the
// MCP request carries the connector token. Rather than give the action a
// session cookie (it would leak back to the client as Set-Cookie) or call the
// database around the action's own checks, the connector's confirm step runs
// ONE server action inside runAsMember(): getCurrentMember() then returns that
// member, re-read and re-checked exactly as for a cookie (active, access not
// removed), and every permission / company check inside the action runs
// unchanged.
//
// Only src/lib/mcp/write-registry.ts calls runAsMember: after the person
// confirmed a proposal they made themselves, or when the chat's agent or a
// supervisor approves an AI reply draft in the inbox (lib/ai-drafts.ts).
// scripts/smoke-mcp-write-catalog.mjs pins that. The store is per async call chain, so it never reaches another request.

import { AsyncLocalStorage } from "node:async_hooks";

export type ActingMember = {
  memberId: string;
  /** Audit trail `via` for every write of the call. */
  via: "ai_connector";
  /** The proposal being carried out, for the audit trail. */
  confirmationId: string;
  actionId: string;
};

const store = new AsyncLocalStorage<ActingMember>();

/** The member a confirmed connector action runs as, or null (a normal request). */
export function actingMember(): ActingMember | null {
  return store.getStore() ?? null;
}

/** Run `fn` with getCurrentMember() answering this member. */
export function runAsMember<T>(acting: ActingMember, fn: () => Promise<T>): Promise<T> {
  return store.run(acting, fn);
}
