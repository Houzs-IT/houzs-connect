// What may still be sent to a customer who has switched marketing off (said STOP).
// Typed replies are not decided here: WhatsApp only takes them within 24 hours
// of the customer's own message. A template can go at any time, so only a
// service template (delivery, payment, sign-in code) may; a marketing one, or
// one whose kind cannot be checked, may not.

/** Why the template must not go to an opted-out customer, or null when it may. */
export function optOutRefusal(category: string | null, listRead: boolean): string | null {
  const kind = category?.toUpperCase();
  if (kind === "UTILITY" || kind === "AUTHENTICATION") return null;
  if (kind === "MARKETING") return "This customer asked us to stop marketing messages, so this message was not sent.";
  return listRead
    ? "This customer asked us to stop marketing messages, and this template is not on WhatsApp's approved list as a service message. Nothing was sent."
    : "This customer asked us to stop marketing messages, and it could not be checked whether this message is a marketing one. Nothing was sent. Try again in a while.";
}
