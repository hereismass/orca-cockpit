/**
 * What the mail collector, the worker and the panel share about mail. No imports: the panel's
 * bundle takes it as it is.
 */

/** One search: at most this many threads per account (Orca's own limit). */
export const SEARCH_LIMIT = 50;

/** Gmail's thread id as Orca's ref holds it: hex. Nothing else ever reaches a link. */
export const THREAD_ID = /^[0-9a-f]{1,32}$/;

/**
 * Which unread inbox mail of an account is listed: what Gmail's Primary tab shows (`primary`,
 * the default), or what Gmail marks important (`important`).
 */
export type MailRule = 'primary' | 'important';
export const MAIL_RULES: readonly MailRule[] = ['primary', 'important'];
export const DEFAULT_MAIL_RULE: MailRule = 'primary';
