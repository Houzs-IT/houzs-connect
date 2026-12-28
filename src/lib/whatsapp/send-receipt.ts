// What a run really handed to WhatsApp. The inbox's own actions return nothing,
// so whoever has to say "sent" or "not sent" (an approved AI draft) would have
// to guess from the thread. Every outbound row notes itself here instead: which
// row, and whether WhatsApp took it. Outside `withSendReceipt` nothing is kept.

import { AsyncLocalStorage } from "node:async_hooks";

/** ok: null = not known: the call to WhatsApp got no answer, so the customer may or may not have it. */
export type SendReceipt = {
  /** The inbox row. */
  messageId: string;
  ok: boolean | null;
  reason: string | null;
  /** The message as the inbox shows it. */
  text: string | null;
  /** WhatsApp's own id; null when it gave none, and always in DEMO. */
  waMessageId: string | null;
  /** True only when WhatsApp itself said no, or was never asked. `ok: false` alone is also
   *  an answer nobody could read (a gateway error, no message id): that one may have gone. */
  surelyNotSent: boolean;
};

const store = new AsyncLocalStorage<SendReceipt[]>();

/** Note a row before the call to WhatsApp; the caller fills in how it went. */
export function beginSend(messageId: string, text: string | null = null): SendReceipt {
  const r: SendReceipt = { messageId, ok: null, reason: null, text, waMessageId: null, surelyNotSent: false };
  store.getStore()?.push(r);
  return r;
}

/** Run `fn` and also give what it sent, even when it throws. */
export async function withSendReceipt<T>(fn: () => Promise<T>): Promise<{ value: T; sends: SendReceipt[] }> {
  const sends: SendReceipt[] = [];
  const value = await store.run(sends, fn);
  return { value, sends };
}
