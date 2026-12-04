import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import Database from 'better-sqlite3';
import { migrate } from './migrate.js';

export type Db = Database.Database;

export interface Store {
  sqlite: Db;
  path: string;
  close(): void;
}

export { storePath } from './path.js';

/**
 * Opens the store (creating it if needed) in WAL mode and applies pending migrations.
 * Several programs may open the store at once, so writers wait up to `busyTimeoutMs`
 * for each other instead of failing.
 */
export function openStore(path: string, opts: { busyTimeoutMs?: number } = {}): Store {
  mkdirSync(dirname(path), { recursive: true });
  const busyTimeoutMs = opts.busyTimeoutMs ?? 10_000;
  const sqlite = new Database(path, { timeout: busyTimeoutMs });
  try {
    // While another process is turning a new file into WAL or migrating it, SQLite can
    // answer SQLITE_BUSY without waiting on busy_timeout, so these steps retry by hand.
    withBusyRetry(busyTimeoutMs, () => {
      sqlite.pragma('journal_mode = WAL');
      migrate(sqlite);
    });
    sqlite.pragma('synchronous = NORMAL');
    sqlite.pragma('foreign_keys = ON');
  } catch (err) {
    sqlite.close();
    throw err;
  }
  return { sqlite, path, close: () => sqlite.close() };
}

/** A number every write to the store moves, whoever makes it (`0005_store_version.sql`). */
export function storeVersion(db: Db): number {
  return (db.prepare('SELECT n FROM store_version').get() as { n: number }).n;
}

function withBusyRetry(timeoutMs: number, fn: () => void): void {
  const deadline = Date.now() + timeoutMs;
  for (let attempt = 0; ; attempt++) {
    try {
      fn();
      return;
    } catch (err) {
      const code = (err as { code?: unknown }).code;
      const busy =
        typeof code === 'string' &&
        (code.startsWith('SQLITE_BUSY') || code.startsWith('SQLITE_LOCKED'));
      if (!busy || Date.now() >= deadline) throw err;
      sleepSync(Math.min(200, 10 * 2 ** attempt));
    }
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
