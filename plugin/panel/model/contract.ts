import type { Removal } from '../../../src/dashboard/cleanup.js';
import type { Snapshot } from '../../../src/dashboard/dashboard.js';
import type { EnvScan, LocalEnv } from '../../../src/dashboard/local-envs.js';
import type { MailOpened, OpenAnswer } from '../../../src/dashboard/open.js';
import type { PromptTextResult, ShowResult, StartResult } from '../../../src/dashboard/review.js';
import type { WakeResult } from '../../../src/dashboard/wake.js';
import type { ActionAnswer, ActionView } from '../../../src/dashboard/work-actions.js';
import type { JsonMessage } from '../../../src/messages.js';
import type {
  JsonItem as StoredItem,
  CollectorStatus as StoredStatus,
} from '../../../src/output.js';

/**
 * What the plugin's worker answers the panel, as the worker's own types: the panel and the worker
 * ship in one build, so they never differ. Imported as types only, so nothing of the worker is
 * bundled into the panel. The items are the `--json` contract's (docs/json.md), minus what the
 * panel does not show (`panel-view.ts`); every field from a source in an item's `data` may be
 * missing or null.
 */

export type { ActionView, EnvScan, JsonMessage, LocalEnv, Removal, Snapshot, WakeResult };

/**
 * An item as the panel reads it. `appearedAt` may be left out (the panel's tests' invented items
 * do): `firstSeenAt` then stands in (`view.ts`).
 */
export type JsonItem = Omit<StoredItem, 'appearedAt'> & { appearedAt?: string };

/**
 * A source's state (`cockpit status --json`), as far as the panel reads it. `firstSyncedAt` may
 * be left out, as the panel's tests' invented sources do: no review request's time is then known.
 */
export type CollectorStatus = Partial<Pick<StoredStatus, 'firstSyncedAt'>> &
  Pick<
    StoredStatus,
    | 'name'
    | 'kinds'
    | 'status'
    | 'inProgress'
    | 'lastSucceededAt'
    | 'ageSeconds'
    | 'dataAsOf'
    | 'lastError'
    | 'lastErrorAt'
    | 'warnings'
    | 'items'
  >;

/** An answer to a request: `--json`'s `version` and `ok`, and what it says. */
type Answer<T> = { version: number; ok: true } & T;

/** `review.start`. */
export type ReviewStart = Answer<StartResult>;
/** `review.prompt`: the prompt's text, exactly as Orca is given it. */
export type ReviewPromptText = Answer<PromptTextResult>;
/** `review.show`, and `workspace.show`. */
export type ReviewShow = Answer<ShowResult>;
/** `mail.open`: where the thread opened, and anything the owner should know about it. */
export type MailOpen = Answer<OpenAnswer<MailOpened>>;

/** `mail.todoist`: the message left for the bot, or `sent: false` when it was sent before. */
export type MailTodoist =
  | Answer<{ sent: true; message: JsonMessage; wake: WakeResult }>
  | Answer<{ sent: false; message: null; wake: null }>;

/** `todoist.chat`: the bot whose Home Chat takes the task. */
export type TaskChat = Answer<{ chat: { bot: string } }>;

/** `messages.send`. */
export type AddMessageResponse = Answer<{ message: JsonMessage; wake: WakeResult }>;

/** `envs.scan`: each workspace's local web servers, by its id, or why Orca did not list them. */
export type EnvsScan = Answer<EnvScan>;

/** `cleanup.remove`. */
export type RemovalStarted = Answer<{ removal: Removal }>;

/** `action.run`. */
export type ActionRun = ActionAnswer;

/** What the worker posts to the panel (`orca.panels.post`). */
export interface PanelEvents {
  /** The store may have changed: load again. */
  changed: { at: string };
  sync: { running: boolean };
  wake: WakeResult;
  /** The answer to a request the worker took on (it answered `{ pending }` at once). */
  answer: { ticket: string; body: Record<string, unknown> };
}
