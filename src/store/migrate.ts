import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import type { Db } from './db.js';

// In SQL filename order. These timestamps and hashes are also in existing stores:
// append an entry for a new migration; never change a shipped one.
const history = [
  [1795619827673, 'fd755872638779e49d6313387e545996bc120d13083b706dbc004e1c1bae36bb'],
  [1795622494317, 'ed69bd16db430631f25fd21e27bbf1b1dd86af7d8a0a607ef53d18bbc6f7f3ba'],
  [1795623349229, '08051cc625691dd36b0057dd3b1adc213bffb248f5e17fed833610ed5cbd8280'],
  [1795640175530, 'c2c26a232eb0b6e115c7489fe128a470c648e04cd6df25266c3bdf1926f86daa'],
  [1795644341032, '69d106bcd5cffc531957e5808596fc556937557e109ea71b45e6996e45c5d1ad'],
  [1796383941589, 'ca5c985d78befdb2573ca8311ac34210fcea7b2aeb5cc218c5616ebeaffa233f'],
  [1796415656506, '789235e7ff47bd0025b0fe0a6848b7902a44d6c876da2048d69a9c573aea5d2f'],
] as const;

function migrationFiles() {
  const dir = new URL('../../migrations/', import.meta.url);
  const files = readdirSync(dir)
    .filter((name) => name.endsWith('.sql'))
    .sort();
  if (files.length !== history.length) throw new Error('incomplete or unregistered SQL migrations');
  return history.map(([when, hash], i) => {
    const file = files[i] as string;
    const sql = readFileSync(new URL(file, dir), 'utf8');
    if (createHash('sha256').update(sql).digest('hex') !== hash)
      throw new Error(`migration ${file} does not match its recorded hash`);
    return { when, hash, sql };
  });
}

export function migrate(db: Db): void {
  const files = migrationFiles();
  // Two openers must never both see the same migration as pending.
  db.transaction(() => {
    db.exec(`CREATE TABLE IF NOT EXISTS __drizzle_migrations
             (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at numeric)`);
    // The legacy SERIAL primary key is NULL in SQLite; insertion order is rowid.
    const applied = db
      .prepare('SELECT hash, created_at FROM __drizzle_migrations ORDER BY rowid')
      .all() as { hash: string; created_at: number }[];
    const untracked =
      !applied.length &&
      db
        .prepare(
          `SELECT 1 FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' AND name != '__drizzle_migrations'`,
        )
        .get();
    if (
      untracked ||
      applied.some((row, i) => row.hash !== files[i]?.hash || row.created_at !== files[i]?.when)
    ) {
      throw new Error(
        'unfamiliar store migration history; check COCKPIT_DB and the cockpit version',
      );
    }
    const record = db.prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)');
    for (const file of files.slice(applied.length)) {
      db.exec(file.sql);
      record.run(file.hash, file.when);
    }
  }).immediate();
}
