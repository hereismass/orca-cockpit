import { visible } from '../lib/words.js';
import { MAIL_TASK_FIRST_LINE, MAIL_WORDS_LABELS } from '../messages.js';
import type { MailSetting } from '../settings.js';
import { gmailThreadUrl } from './open.js';

/**
 * The message a mail row's "→ Todoist" leaves for the bot: a plain request it can follow as it
 * follows any message, and the mail named by its subject, its sender, its account and a link that
 * opens it in Gmail as that account. Never the mail's text or snippet.
 *
 * The subject and the sender are someone else's words. Each is one line without control or
 * invisible characters (`visible`: zero-width ones, tag characters and variation selectors, hidden
 * text a model still reads, and blank fillers), quoted as a JSON string (a quote or a backslash in
 * it escaped), on a line that says they are the mail's words: a subject cannot end its quote, add a line, hide words, or pass for the owner's
 * request. The account and its kind come from the settings file, the link from a hex thread id.
 * Both lines are blanked once the message is finished (`forgetMailWords`).
 */
export function todoistMessage(mail: {
  subject: string;
  from: string | null;
  setting: MailSetting;
  threadId: string;
}): string | null {
  const link = gmailThreadUrl(mail.setting.account, mail.threadId);
  if (link === null) return null;
  const quoted = (text: string) =>
    JSON.stringify(visible(text, { oneLine: true }).replace(/\s+/g, ' ').trim());
  const [subject, from] = MAIL_WORDS_LABELS;
  return [
    MAIL_TASK_FIRST_LINE,
    `${subject}${quoted(mail.subject)}`,
    `${from}${mail.from ? quoted(mail.from) : 'unknown'}`,
    `Account: ${mail.setting.kind}, ${mail.setting.account}`,
    `Open it in Gmail: ${link}`,
  ].join('\n');
}
