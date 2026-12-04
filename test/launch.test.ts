import { execFile } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, describe, expect, it } from 'vitest';
import { LaunchError, launchLine, writePrompt } from '../src/dashboard/launch.js';

/**
 * The one line cockpit has a shell read: the launcher, a checked model, and a prompt the shell
 * reads from a file. Run here through a real `sh`, with a launcher that prints its arguments.
 */

const bin = mkdtempSync(join(tmpdir(), 'cockpit-launcher-'));
const launcher = join(bin, 'print-args');
writeFileSync(launcher, '#!/bin/sh\nfor a in "$@"; do printf "%s\\0" "$a"; done\n');
chmodSync(launcher, 0o755);
afterAll(() => rmSync(bin, { recursive: true, force: true }));

async function shell(line: string): Promise<string[]> {
  const { stdout } = await promisify(execFile)('/bin/sh', ['-c', line], {
    cwd: bin,
    timeout: 5000,
  });
  return stdout.split('\0').slice(0, -1);
}

const HOSTILE = [
  `Plan the work.\n'single' "double" \`id\` $(touch pwned) \${HOME} $HOME \\ ; | & < > !! * ~`,
  `'; touch pwned; echo '`,
  `"$(touch pwned)"`,
  `--model 'x/y#z' --prompt`,
];

describe('the launcher’s line', () => {
  it.each(HOSTILE)(
    'hands the prompt over as one argument, runs none of it, and removes its file (%#)',
    async (prompt) => {
      const file = await writePrompt(prompt);
      expect(statSync(file.path).mode & 0o777).toBe(0o600);
      expect(statSync(dirname(file.path)).mode & 0o777).toBe(0o700);
      const line = launchLine(
        [launcher, '-p', 'my-profile', 'new'],
        { id: 'openai/gpt-6.2-sol', effort: 'high' },
        file.path,
      );
      expect(line).not.toContain(prompt);
      expect(await shell(line)).toEqual([
        '-p',
        'my-profile',
        'new',
        '--model',
        'openai/gpt-6.2-sol#high',
        '--prompt',
        prompt,
      ]);
      expect(existsSync(file.path)).toBe(false);
      expect(existsSync(join(bin, 'pwned'))).toBe(false);
      await file.remove();
      expect(existsSync(dirname(file.path))).toBe(false);
    },
  );

  it('adds no model for the agent’s default, and refuses a model, effort or path it cannot quote', async () => {
    const file = await writePrompt('p');
    expect(await shell(launchLine([launcher], null, file.path))).toEqual(['--prompt', 'p']);
    await file.remove();
    for (const model of [
      { id: "openai/x'; touch pwned; '", effort: 'high' },
      { id: 'openai/x#high', effort: 'low' },
      { id: '-x/y', effort: 'high' },
      { id: 'openai/x', effort: '' },
      { id: 'openai/x', effort: 'high; touch pwned' },
      { id: 'openai/x', effort: 'ultra' },
    ])
      expect(() => launchLine([launcher], model, '/tmp/p')).toThrow(LaunchError);
    for (const path of ["/tmp/it's", '/tmp/a b', 'relative', '/tmp/$(id)'])
      expect(() => launchLine([launcher], null, path)).toThrow(LaunchError);
    for (const command of [[], ['-p'], ['x', '$(id)'], ['x;rm'], ['eval x y']])
      expect(() => launchLine(command, null, '/tmp/p')).toThrow(LaunchError);
  });
});
