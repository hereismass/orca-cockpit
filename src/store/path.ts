import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * `~/Library/Application Support/cockpit/cockpit.db`, or `$COCKPIT_DB` when set. Apart from
 * `db.ts` so that code which never opens the store (the settings, the Orca plugin's worker)
 * does not load SQLite.
 */
export function storePath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.COCKPIT_DB?.trim();
  if (override) return override;
  return join(homedir(), 'Library', 'Application Support', 'cockpit', 'cockpit.db');
}
