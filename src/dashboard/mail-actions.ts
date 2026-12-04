import { messageOf } from '../lib/exec.js';
import { THREAD_ID } from '../mail-rule.js';
import { checkMessageText, type JsonMessage } from '../messages.js';
import type { JsonItem } from '../output.js';
import type { Settings } from '../settings.js';
import { done, type Refusal, refusal } from './answer.js';
import { todoistMessage } from './mail-todoist.js';
import { openMail } from './open.js';
import type { StoreAccess } from './store.js';
import type { StoreView } from './store-view.js';
import type { WakeResult } from './wake.js';

/**
 * The mail is read again this long after a thread was opened: Gmail marks it read once it shows,
 * and the row then leaves the list without waiting for the next full sync.
 */
const MAIL_RECHECK_MS = 30_000;
/** How far back a read looks for an unfinished → Todoist message: a bot stuck on one would
 * otherwise have every read load every message since. */
const TODOIST_LOOKBACK = 200;

/** A mail row's two actions: open its thread, and → Todoist. */
export function mailActions(o: {
  store: StoreAccess;
  settings: Settings;
  settingsError: string | null;
  /** What opening a thread needs (`open.ts`). */
  opener: () => Parameters<typeof openMail>[0];
  current: () => Promise<StoreView>;
  /** A refusal when the rate of `what` is spent, else null. */
  limited: (what: 'opens' | 'messages') => Refusal | null;
  /** Keeps the mail sent for Todoist across a restart (`WorkerMemory.toTodoist`). */
  remember: (toTodoist: Record<string, number>) => void;
  /** A message was added for the bot: the store changed, and the bot may be woken. */
  added: () => WakeResult;
  /** Reads the mail again (`gmail`'s sync). */
  recheck: () => void;
  closed: () => boolean;
}) {
  /**
   * The mail items sent to the bot for Todoist, with their message's id (`memory.toTodoist`);
   * null while it is being saved.
   */
  const toTodoist = new Map<string, number | null>();
  const sentToTodoist = () =>
    Object.fromEntries([...toTodoist].filter((e): e is [string, number] => e[1] !== null));
  /** Those messages seen done: no failure to watch for. In memory only. */
  const doneToTodoist = new Set<number>();

  /**
   * Forgets a mail sent for Todoist once it has left the list (a thread that comes back unread can
   * be sent again) or the bot failed its message (it can be tried again).
   */
  function forgetSentMail(v: StoreView, older: JsonMessage[]): void {
    const listed = new Set(
      v.show.items.filter((i: JsonItem) => i.kind === 'mail' && i.goneAt === null).map((i) => i.id),
    );
    const read = [...v.messages, ...older];
    const failed = new Set(read.filter((m) => m.state === 'failed').map((m) => m.id));
    const sent = new Set(toTodoist.values());
    for (const m of read) if (m.state === 'done' && sent.has(m.id)) doneToTodoist.add(m.id);
    let forgot = false;
    for (const [id, message] of toTodoist) {
      if (message !== null && (!listed.has(id) || failed.has(message))) {
        toTodoist.delete(id);
        forgot = true;
      }
    }
    if (forgot) o.remember(sentToTodoist());
  }

  /**
   * A mail row the panel names by its id only: listed in the store, its account in the settings
   * file and its thread id hex. Nothing else about it comes from the panel.
   */
  async function listedMail(
    id: string,
  ): Promise<{ item: JsonItem; setting: Settings['mail'][number]; threadId: string } | Refusal> {
    const item = (await o.current()).show.items.find(
      (i: JsonItem) => i.id === id && i.kind === 'mail' && i.goneAt === null,
    );
    if (!item) return refusal('not_found', 'this mail is no longer in the list');
    const setting = o.settings.mail.find(
      (m) => m.account.toLowerCase() === String(item.data.account).toLowerCase(),
    );
    const threadId = item.data.threadId;
    if (!setting) return refusal('not_found', 'its account is no longer in the settings file');
    if (typeof threadId !== 'string' || !THREAD_ID.test(threadId)) {
      return refusal('not_found', 'this mail has no thread id to open');
    }
    return { item, setting, threadId };
  }

  let recheck: NodeJS.Timeout | null = null;
  /**
   * Reads the mail again soon, once: 30 seconds after the last thread opened, so that several
   * clicks in a row make one search per account.
   */
  function recheckMail(): void {
    if (o.closed()) return;
    if (recheck) clearTimeout(recheck);
    recheck = setTimeout(() => {
      recheck = null;
      if (!o.closed()) o.recheck();
    }, MAIL_RECHECK_MS);
    recheck.unref?.();
  }

  return {
    /** The earlier worker's mail sent for Todoist (`WorkerMemory.toTodoist`). */
    restore(earlier: Record<string, unknown> | undefined): void {
      for (const [id, message] of Object.entries(earlier ?? {}))
        if (typeof message === 'number') toTodoist.set(id, message);
    },
    sent: sentToTodoist,

    /**
     * After each read of the store: a → Todoist message past the newest loaded, not seen done,
     * is read back to, so a failure there still makes its mail retryable.
     */
    async afterRead(view: StoreView): Promise<void> {
      const { messages } = view;
      const unseen = [...toTodoist.values()].filter(
        (m): m is number =>
          m !== null && !doneToTodoist.has(m) && !messages.some((x) => x.id === m),
      );
      const newest = messages[0]?.id;
      const older =
        unseen.length && newest !== undefined
          ? await o.store
              .messages(Math.min(newest - Math.min(...unseen) + 1, TODOIST_LOOKBACK))
              .catch(() => [])
          : [];
      forgetSentMail(view, older);
    },

    /** Opens a mail row's thread (`open.ts`), as its account: in Chrome when the settings opt in. */
    async open(input: Record<string, unknown>): Promise<object> {
      if (typeof input.id !== 'string') return refusal('usage', 'send { "id": "<mail item id>" }');
      const limit = o.limited('opens');
      if (limit) return limit;
      const mail = await listedMail(input.id);
      if ('error' in mail) return mail;
      try {
        const opened = await openMail(
          o.opener(),
          mail.setting.account,
          mail.threadId,
          o.settings.reuseChromeTabs,
        );
        recheckMail();
        return done(opened);
      } catch (err) {
        return refusal('open_failed', `not opened: ${messageOf(err)}`);
      }
    },

    /**
     * "→ Todoist" on a mail row: a message to the bot asking it to file a task for that mail
     * (`mail-todoist.ts`), saved and woken for as the message box's are. Once per mail while it
     * is listed and its message has not failed (`forgetSentMail`): a second click answers
     * `sent: false`, sends nothing and spends none of the message box's rate.
     */
    async toTodoist(input: Record<string, unknown>): Promise<object> {
      if (o.settingsError) return refusal('settings', `not sent: ${o.settingsError}`);
      if (typeof input.id !== 'string') return refusal('usage', 'send { "id": "<mail item id>" }');
      const already = done({ sent: false, message: null, wake: null });
      if (toTodoist.has(input.id)) return already;
      const limit = o.limited('messages');
      if (limit) return limit;
      const mail = await listedMail(input.id);
      if ('error' in mail) return mail;
      const id = mail.item.id;
      // Checked again and marked with nothing awaited between: two quick clicks send one message.
      if (toTodoist.has(id)) return already;
      const text = todoistMessage({
        subject: mail.item.title,
        from: typeof mail.item.data.from === 'string' ? mail.item.data.from : null,
        setting: mail.setting,
        threadId: mail.threadId,
      });
      if (text === null) return refusal('not_found', 'this mail has no thread id to link to');
      toTodoist.set(id, null);
      let message: JsonMessage;
      try {
        message = await o.store.addMessage(checkMessageText(text));
      } catch (err) {
        toTodoist.delete(id);
        throw err;
      }
      toTodoist.set(id, message.id);
      o.remember(sentToTodoist());
      return done({ sent: true, message, wake: o.added() });
    },

    close(): void {
      if (recheck) clearTimeout(recheck);
    },
  };
}
