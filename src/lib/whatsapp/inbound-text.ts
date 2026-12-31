// What the inbox stores for an inbound WhatsApp message that is not plain text.
// Kept out of the webhook route: a Next route file may only export handlers.

export type InboundNonText = {
  type: string;
  location?: { latitude?: number; longitude?: number; name?: string; address?: string };
  contacts?: Array<{ name?: { formatted_name?: string }; phones?: Array<{ phone?: string; wa_id?: string }> }>;
  reaction?: { message_id?: string; emoji?: string };
  /** What an "unsupported" message was, as far as WhatsApp says: "album", "revoke", "unknown". */
  unsupported?: { type?: string };
};

/**
 * The notice WhatsApp sends ahead of photos picked together. It carries nothing of its
 * own, and each photo arrives as its own message right after it, so it is not stored.
 */
export function isAlbumNotice(m: InboundNonText): boolean {
  return m.type === "unsupported" && m.unsupported?.type === "album";
}

export const MEDIA_TYPE: Record<string, "IMAGE" | "DOCUMENT" | "AUDIO" | "VIDEO"> = {
  image: "IMAGE",
  sticker: "IMAGE",
  document: "DOCUMENT",
  audio: "AUDIO",
  video: "VIDEO",
};

/** What the stored words of a reaction begin with, given or taken back. */
export const REACTION_WORDS = "[reaction";

/**
 * Words for a message that carries no text of its own. A voice note, sticker,
 * location or reaction used to be stored as "" — an empty bubble in the inbox
 * that nobody could read or answer (HC-0169).
 */
export function describeNonText(m: InboundNonText): string {
  switch (m.type) {
    case "image":
    case "document":
      return "[attachment]";
    case "audio":
      return "[voice message]";
    case "video":
      return "[video]";
    case "sticker":
      return "[sticker]";
    case "location": {
      const l = m.location ?? {};
      const map = l.latitude != null && l.longitude != null ? `https://maps.google.com/?q=${l.latitude},${l.longitude}` : null;
      return ["[location]", l.name, l.address, map].filter(Boolean).join("\n");
    }
    case "contacts":
      return [
        "[contact]",
        ...(m.contacts ?? []).map((c) =>
          [c.name?.formatted_name, ...(c.phones ?? []).map((p) => p.phone ?? p.wa_id)].filter(Boolean).join(" ")
        ),
      ].join("\n");
    case "reaction":
      return m.reaction?.emoji ? `${REACTION_WORDS}] ${m.reaction.emoji}` : `${REACTION_WORDS} removed]`;
    default:
      return m.type === "unsupported" && m.unsupported?.type === "revoke"
        ? "[The customer deleted a message]"
        : "[This message cannot be shown here - ask the customer to send it again]";
  }
}
