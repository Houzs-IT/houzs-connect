// A customer's reaction is stored as a message row of its own, "[reaction] 👍", whose
// payload names the message it is on (api/webhooks/whatsapp/route.ts). The thread draws
// it on that message, as WhatsApp does, instead of on a line of its own.

type Item = { kind: string; interactivePayload?: unknown; waMessageId?: string | null; createdAt: Date | string };

/**
 * Take the reactions out of the thread's items (oldest first). `on` is what each message
 * wears now, by Meta's message id: a customer has one reaction per message, so the last
 * one counts, and one taken back leaves nothing. A reaction to a message that is not
 * among the items, or stored before the payload named it, keeps its own line.
 */
export function placeReactions<T extends Item>(items: T[]): { items: T[]; on: Map<string, { emoji: string; at: Date | string }> } {
  const shown = new Set(items.flatMap((it) => (it.waMessageId ? [it.waMessageId] : [])));
  const on = new Map<string, { emoji: string; at: Date | string }>();
  const rest = items.filter((it) => {
    const p = it.kind === "message" ? (it.interactivePayload as { reactsTo?: unknown; emoji?: unknown } | null) : null;
    if (typeof p?.reactsTo !== "string" || !shown.has(p.reactsTo)) return true;
    if (typeof p.emoji === "string" && p.emoji) on.set(p.reactsTo, { emoji: p.emoji, at: it.createdAt });
    else on.delete(p.reactsTo);
    return false;
  });
  return { items: rest, on };
}
