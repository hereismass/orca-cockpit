import { countWaiting, lastTakenAt } from './messages.js';
import { type Store, storeVersion } from './store/db.js';

/**
 * `cockpit watch`: one line now, and one each time the store changes, whoever changed it (a
 * sync, a bot's `take`, a message added in a terminal). The Orca plugin's worker runs it for as
 * long as it runs, to show new data and to know when the bot took its messages.
 *
 * SQLite's `data_version` moves when another connection commits, so this keeps one connection
 * open and reads it on a timer (a read, never a write).
 */

/** How often the store is looked at. */
const EVERY_MS = 2_000;

export interface WatchLine {
  /** When this was read. */
  at: string;
  /** Messages still waiting for the bot. */
  waiting: number;
  /** When the bot last took messages, or null. */
  lastTakenAt: string | null;
  /** The store's version (`storeVersion`): the plugin's worker skips one it has already read. */
  storeVersion: number;
}

export function readWatchLine(store: Store, now: Date): WatchLine {
  return {
    at: now.toISOString(),
    waiting: countWaiting(store),
    lastTakenAt: lastTakenAt(store),
    storeVersion: storeVersion(store.sqlite),
  };
}

/** Calls `onChange` now and after each change; `stop` ends it. */
export function watchStore(
  store: Store,
  onChange: (line: WatchLine) => void,
  now: () => Date = () => new Date(),
): { stop: () => void } {
  const version = () => Number(store.sqlite.pragma('data_version', { simple: true }));
  let seen = version();
  onChange(readWatchLine(store, now()));
  const timer = setInterval(() => {
    const v = version();
    if (v === seen) return;
    seen = v;
    onChange(readWatchLine(store, now()));
  }, EVERY_MS);
  return { stop: () => clearInterval(timer) };
}
