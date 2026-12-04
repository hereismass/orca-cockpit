import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { openStore, storePath } from '../src/store/db.js';
import { tempStore } from './helpers.js';

let cleanup: (() => void) | undefined;
afterEach(() => cleanup?.());

// The shipped journal, independent of the new migrator. Legacy stores used the hash
// of the entire SQL file and omitted the SERIAL id (which SQLite leaves NULL).
const legacy = [
  ['0000_init', 1795619827673],
  ['0001_sync_freshness_and_warnings', 1795622494317],
  ['0002_fetch_sequence', 1795623349229],
  ['0003_first_sync_time', 1795640175530],
  ['0004_messages', 1795644341032],
] as const;
function legacyStore(path: string, count: number) {
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.exec(
    'CREATE TABLE __drizzle_migrations (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at numeric)',
  );
  for (const [tag, when] of legacy.slice(0, count)) {
    const sql = readFileSync(new URL(`../migrations/${tag}.sql`, import.meta.url), 'utf8');
    db.exec(sql);
    db.prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)').run(
      createHash('sha256').update(sql).digest('hex'),
      when,
    );
  }
  return db;
}

describe('store', () => {
  it('defaults to Application Support and honours COCKPIT_DB', () => {
    expect(storePath({})).toBe(
      join(homedir(), 'Library', 'Application Support', 'cockpit', 'cockpit.db'),
    );
    expect(storePath({ COCKPIT_DB: '/tmp/x/other.db' })).toBe('/tmp/x/other.db');
  });

  it('creates the file, runs migrations, and uses WAL', () => {
    const t = tempStore();
    cleanup = t.cleanup;
    const store = openStore(join(t.path, '..', 'nested', 'cockpit.db'));
    const tables = store.sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all()
      .map((r) => (r as { name: string }).name);
    expect(tables).toEqual(
      expect.arrayContaining([
        'items',
        'sync_state',
        'changes',
        'notes',
        'messages',
        'task_chats',
        '__drizzle_migrations',
      ]),
    );
    expect(store.sqlite.pragma('journal_mode', { simple: true })).toBe('wal');
    expect(store.sqlite.pragma('foreign_keys', { simple: true })).toBe(1);
    // Safe to open twice: the migrations ran once.
    const again = openStore(join(t.path, '..', 'nested', 'cockpit.db'));
    expect(again.sqlite.prepare('SELECT count(*) AS n FROM __drizzle_migrations').get()).toEqual({
      n: 7,
    });
    again.close();
    store.close();
  });

  it('lets several processes create and write a new store at the same time', async () => {
    const t = tempStore();
    cleanup = t.cleanup;
    const dbModule = fileURLToPath(new URL('../src/store/db.ts', import.meta.url));
    const script = `
      import { openStore } from ${JSON.stringify(dbModule)};
      const s = openStore(process.env.TARGET);
      s.sqlite.prepare("INSERT INTO notes (author, kind, created_at) VALUES ('test', 'ping', 'now')").run();
      s.close();
    `;
    const runs = Array.from(
      { length: 6 },
      () =>
        new Promise<number | null>((resolve) => {
          const child = spawn(
            process.execPath,
            ['--import', 'tsx', '--input-type=module', '-e', script],
            {
              env: { ...process.env, TARGET: t.path },
              stdio: ['ignore', 'ignore', 'inherit'],
            },
          );
          child.on('exit', resolve);
        }),
    );
    expect(await Promise.all(runs)).toEqual([0, 0, 0, 0, 0, 0]);
    const store = openStore(t.path);
    expect(store.sqlite.prepare('SELECT count(*) AS n FROM notes').get()).toEqual({ n: 6 });
    expect(store.sqlite.prepare('SELECT count(*) AS n FROM __drizzle_migrations').get()).toEqual({
      n: 7,
    });
    store.close();
  });

  it.each([1, 2, 3, 4, 5])(
    'preserves a legacy store with %i migrations and runs only the rest',
    (count) => {
      const t = tempStore();
      cleanup = t.cleanup;
      const db = legacyStore(t.path, count);
      const history = 'SELECT rowid, * FROM __drizzle_migrations ORDER BY rowid';
      const before = db.prepare(history).all();
      db.exec(`
      INSERT INTO items (id, source, kind, title, first_seen_at, fetched_at, changed_at)
        VALUES ('github-prs:pr_waiting:acme/a#1', 'github-prs', 'pr_waiting', 'x', 'a', 'a', 'a');
      INSERT INTO changes (item_id, source, kind, change, at) VALUES
        ('github-prs:pr_waiting:acme/a#1', 'github-prs', 'pr_waiting', 'appeared', '2026-11-02T00:00:00.000Z'),
        ('github-prs:pr_waiting:acme/a#1', 'github-prs', 'pr_waiting', 'changed', '2026-11-01T00:00:00.000Z');
      INSERT INTO sync_state (collector, last_succeeded_at) VALUES
        ('github-prs', '2026-11-20T00:00:00.000Z'), ('orca-workspaces', NULL);
    `);
      // Stores that already ran the backfill must keep their original first sync time.
      const first = count < 4 ? '2026-11-01T00:00:00.000Z' : '2026-10-30T00:00:00.000Z';
      if (count >= 4)
        db.prepare(
          "UPDATE sync_state SET first_succeeded_at = ? WHERE collector = 'github-prs'",
        ).run(first);
      db.close();
      const store = openStore(t.path);
      try {
        expect(
          store.sqlite
            .prepare(
              'SELECT collector, first_succeeded_at AS at FROM sync_state ORDER BY collector',
            )
            .all(),
        ).toEqual([
          { collector: 'github-prs', at: first },
          { collector: 'orca-workspaces', at: null },
        ]);
        const after = store.sqlite.prepare(history).all();
        expect(after).toHaveLength(7);
        expect(after.slice(0, count)).toEqual(before);
      } finally {
        store.close();
      }
    },
  );

  it.each([
    ['missing journal', 'DROP TABLE __drizzle_migrations'],
    ['missing step', 'DELETE FROM __drizzle_migrations WHERE rowid = 2'],
    ['changed hash', "UPDATE __drizzle_migrations SET hash = 'other' WHERE rowid = 1"],
    ['changed timestamp', 'UPDATE __drizzle_migrations SET created_at = 0 WHERE rowid = 2'],
    [
      'extra step',
      "INSERT INTO __drizzle_migrations (hash, created_at) VALUES ('future', 9999999999999)",
    ],
  ])('refuses a %s before migrating anything', (_, damage) => {
    const t = tempStore();
    cleanup = t.cleanup;
    const db = legacyStore(t.path, 3);
    try {
      db.exec(damage);
      const version = db.pragma('data_version', { simple: true });
      expect(() => openStore(t.path)).toThrow(/unfamiliar.*history/);
      expect(db.pragma('data_version', { simple: true })).toBe(version);
    } finally {
      db.close();
    }
  });
});
