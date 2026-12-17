/**
 * A reply is due within this many minutes of the customer's message. Drives the
 * SLA badge colour (amber → red), the "SLA overdue" tab, and the first-reply
 * "on time / late" mark. Lives outside the client components so server code can
 * read the number too.
 */
export const SLA_MINUTES = 30;

/**
 * The "X days" rule: a staff member is reminded once a customer has waited this
 * many days with no reply typed by a person (bot and automation sends do not
 * count).
 */
export const REMIND_AFTER_DAYS = 1;
