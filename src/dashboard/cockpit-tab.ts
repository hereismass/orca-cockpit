import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Runner } from '../lib/exec.js';
import { callOrca } from '../lib/orca.js';
import { PLUGIN_KEY } from '../setup/check.js';
import { storePath } from '../store/path.js';

/**
 * cockpit in an Orca editor tab, from the palette's "Open cockpit in a tab". Orca's custom
 * editors always open a file, so cockpit keeps one, in a folder of its own beside the store: the
 * folder is the "cockpit" folder project the owner pops out to its own window once. The page
 * never reads the file.
 *
 * When that window is open, `orca plugin open` does not switch the main window: Orca routes a
 * workspace another window owns to that window and raises it (Orca 1.4.311's
 * `routeWorkspaceSelectionToOwner`).
 */

const NOTE = 'This file opens cockpit in an Orca tab. cockpit never reads it.\n';

export function tabFilePath(env: NodeJS.ProcessEnv): string {
  return join(dirname(storePath(env)), 'cockpit', 'cockpit.cockpit');
}

/** Makes the file if it is missing, adds its folder as a folder project (Orca keeps the one it
 * has), then opens the file in cockpit's editor. Throws saying which step failed. */
export async function openCockpitTab(run: Runner, env: NodeJS.ProcessEnv): Promise<void> {
  const file = tabFilePath(env);
  mkdirSync(dirname(file), { recursive: true });
  if (!existsSync(file)) writeFileSync(file, NOTE);
  for (const args of [
    ['repo', 'add', '--path', dirname(file), '--kind', 'folder', '--json'],
    ['plugin', 'open', PLUGIN_KEY, '--editor', file, '--json'],
  ]) {
    const answer = await callOrca(run, env, args);
    if (!answer.ok) {
      throw new Error(`cockpit's tab did not open: orca ${args[0]} ${args[1]}: ${answer.message}`);
    }
  }
}
