import type { Runner } from '../lib/exec.js';
import type { NotionDeps } from '../notion/api.js';
import type { Settings } from '../settings.js';
import type { ItemRow } from '../store/rows.js';
import type { TodoistDeps } from '../todoist/api.js';

/** What a collector hands back for one item. The engine adds `source` and the cockpit times. */
export interface ItemInput {
  /** `<source>:<kind>:<external id>`. */
  id: string;
  kind: string;
  title: string;
  url?: string | null;
  state?: string | null;
  sourceCreatedAt?: string | null;
  sourceUpdatedAt?: string | null;
  /**
   * Fields only this source has. Give list elements a stable `id` field (a login, a pane key,
   * `pr:42`) so the change log names them by id rather than by position.
   */
  data: Record<string, unknown>;
}

export interface CollectorContext {
  run: Runner;
  env: NodeJS.ProcessEnv;
  now: Date;
  /**
   * Rows in the store, read when this is called (a live query, so a call after a slow fetch
   * sees what other runs wrote meanwhile): this collector's own rows by default, or another
   * source's by name. Plain objects; changing them changes nothing in the store.
   */
  items(source?: string): ItemRow[];
  /**
   * Local workspace identities reserved by Start work, including creates still in flight, with
   * the ticket's item id.
   */
  workClaims(): { ticket: string; project: string; name: string; workspace: string | null }[];
  /** The ties Add ticket recorded: a ticket's workspace and pull request (`owner/name`, number). */
  ties(): {
    ticket: string;
    workspace: string | null;
    repo: string | null;
    number: number | null;
  }[];
  /**
   * The settings file, read when this is called; throws when it cannot be read. Only a
   * collector that needs a setting calls it, so a bad file fails that collector alone.
   */
  settings(): Settings;
  /**
   * What a call to Notion needs (`src/notion/api.ts`): the Keychain item, `fetch`, the refresh
   * lock. Throws where there is none.
   */
  notion(): NotionDeps;
  /** What a call to Todoist needs (`src/todoist/api.ts`): the Keychain item and `fetch`. */
  todoist(): TodoistDeps;
}

export interface SyncResult {
  /** Every item currently at the source. */
  items: ItemInput[];
  /**
   * Which existing rows this result speaks for. A row it speaks for that is missing from
   * `items` is marked gone. Defaults to every row of the collector. Return false when the
   * source only answered in part (a truncated page, an unreachable host).
   */
  covers?: (row: ItemRow) => boolean;
  /** Shown by `sync` and kept in `sync_state` until the next full sync. */
  warnings?: string[];
  /**
   * The source failed as a whole: the sync is recorded as failed, as if `sync` had thrown this
   * message, but `items` and `covers` are still applied, so rows that can no longer be right
   * (another day's events) go anyway. Usually `items` is empty and `covers` speaks only for those.
   */
  error?: string;
  /**
   * The source is not connected (Todoist with no token in the Keychain): nothing was asked, and
   * every row is marked gone. Said in this sync's answer only, not stored.
   */
  off?: true;
}

export interface RefreshResult {
  /** The item(s) as they are now at the source. */
  items: ItemInput[];
  /**
   * Items that no longer qualify (merged, closed, review no longer requested, deleted).
   * `lastSeen`, when given, is written to the row as it is marked gone, so `state` reads
   * `merged` rather than the stale `open`.
   */
  gone: { id: string; lastSeen?: ItemInput }[];
}

/** Thrown by `refresh` when the reference names nothing. Not recorded as a collector error. */
export class ItemNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ItemNotFoundError';
  }
}

export interface Collector {
  /** Also the `source` of every item it writes. */
  name: string;
  kinds: readonly string[];
  /**
   * Field paths as the change log names them (`updatedAt`, `data.lastOutputAt`, ...) whose changes are stored but
   * do not, on their own, produce a `changes` row. Keeps the log about events rather than
   * heartbeats.
   */
  volatileFields?: readonly RegExp[];
  /**
   * Called for an incoming item that already has a row; returns the item to store. Lets a
   * collector keep the stored value of a field the source reports as not yet known.
   */
  carryOver?(previous: ItemRow, next: ItemInput): ItemInput;
  /**
   * Called for a row as a sync marks it gone; what it returns replaces the row's `title` and
   * `data`, and is not logged as a change. Lets a collector not keep someone else's words about
   * something that is no longer there (`gmail` blanks a gone mail's subject and sender).
   */
  forget?(row: ItemRow): { title: string; data: Record<string, unknown> };
  sync(ctx: CollectorContext): Promise<SyncResult>;
  /** True if `ref` (an item id, a URL, a path, ...) is something this collector can refresh. */
  handles(ref: string): boolean;
  /** Refreshes one item. Throws `ItemNotFoundError` when `ref` names nothing. */
  refresh(ctx: CollectorContext, ref: string): Promise<RefreshResult>;
}
