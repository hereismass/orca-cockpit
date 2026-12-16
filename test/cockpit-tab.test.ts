import { readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { openCockpitTab, tabFilePath } from '../src/dashboard/cockpit-tab.js';
import { fakeRunner, ok, tempStore } from './helpers.js';

/** "Open cockpit in a tab" writes to Orca: one folder project, one editor tab, nothing else. */

const store = tempStore();
const env = { COCKPIT_DB: store.path };
afterAll(() => store.cleanup());

describe('opening cockpit in a tab', () => {
  it('makes its own file, adds only its folder as a folder project, then opens only that file', async () => {
    const run = fakeRunner(() => ok({ ok: true, result: {} }));
    await openCockpitTab(run, env);
    const file = tabFilePath(env);
    expect(dirname(dirname(file))).toBe(dirname(store.path));
    expect(readFileSync(file, 'utf8')).not.toBe('');
    expect(run.calls.map((c) => [c.command, ...c.args])).toEqual([
      ['orca', 'repo', 'add', '--path', dirname(file), '--kind', 'folder', '--json'],
      ['orca', 'plugin', 'open', 'local.cockpit', '--editor', file, '--json'],
    ]);
  });

  it('opens nothing when Orca refuses the folder, and says which step failed', async () => {
    const run = fakeRunner(() => ({ stdout: '', stderr: 'no such folder', code: 1 }));
    await expect(openCockpitTab(run, env)).rejects.toThrow(/orca repo add: no such folder/);
    expect(run.calls).toHaveLength(1);
  });
});
