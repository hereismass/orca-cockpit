import type { Settings } from './settings.js';
import { bad, botName, isObject, type Skip, unknownKeys, unsafeLabel } from './settings-lists.js';

/** An Orca automation id, which becomes an argument of `orca automations run`. */
export const AUTOMATION_ID = /^[A-Za-z0-9][A-Za-z0-9-]{0,99}$/;

/** Todoist's sort labels: a short list of short names, as the collector keeps labels. */
const MAX_SORT_LABELS = 10;
const MAX_SORT_LABEL = 60;

/**
 * `todoist` in the settings: the labels Personal tasks sorts first, and the bot whose automation
 * starts a chat about a task (`chat`, written by `cockpit setup bot --task-chat`). A bad `chat`
 * is left out on its own: the sort labels hold.
 */
export function parseTodoist(raw: unknown, skip: Skip): Settings['todoist'] {
  if (!isObject(raw)) throw bad('"todoist" must be an object');
  unknownKeys(raw, ['sortLabels', 'chat'], 'todoist.', bad);
  const labels = raw.sortLabels ?? [];
  const label = (l: unknown) =>
    typeof l === 'string' &&
    l.trim() !== '' &&
    [...l.trim()].length <= MAX_SORT_LABEL &&
    !unsafeLabel(l);
  if (!Array.isArray(labels) || labels.length > MAX_SORT_LABELS || !labels.every(label))
    throw bad(
      `"todoist.sortLabels" must be a list of at most ${MAX_SORT_LABELS} Todoist labels like ["urgent", "short"], each at most ${MAX_SORT_LABEL} characters`,
    );
  const out: Settings['todoist'] = { sortLabels: labels.map((l: string) => l.trim()), chat: null };
  const chat = raw.chat;
  if (chat !== undefined && chat !== null)
    skip(() => {
      if (!isObject(chat))
        throw bad('"todoist.chat" must be an object like { "bot": "<bot>", "automation": "<id>" }');
      unknownKeys(chat, ['bot', 'automation'], 'todoist.chat.', bad);
      const bot = botName(chat.bot, 'todoist.chat.bot');
      if (typeof chat.automation !== 'string' || !AUTOMATION_ID.test(chat.automation))
        throw bad('"todoist.chat.automation" must be an Orca automation id');
      out.chat = { bot, automation: chat.automation };
    });
  return out;
}
