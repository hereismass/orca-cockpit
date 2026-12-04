import { describe, expect, it } from 'vitest';
import type { RunResult } from '../src/lib/exec.js';
import { UpdateError, update } from '../src/update.js';
import { fakeRunner } from './helpers.js';

/** `cockpit update` against a stand-in for git, pnpm and Orca: nothing here runs a real command. */

const CLONE = '/Users/you/code/cockpit';
const NODE = '/opt/node-26/bin/node';
const res = (stdout = '', code = 0, stderr = ''): RunResult => ({ stdout, stderr, code });

/** A world where every step works, unless `answer` says otherwise for a command line. */
function world(answer: (line: string) => RunResult | undefined = () => undefined) {
  return fakeRunner((command, args) => {
    const line = lineOf(command, args);
    const given = answer(line);
    if (given) return given;
    if (line === 'git -C status --porcelain') return res();
    if (line === 'git -C branch --show-current') return res('main\n');
    if (line === 'git -C symbolic-ref --quiet --short refs/remotes/origin/HEAD')
      return res('origin/main\n');
    if (line === 'git -C pull --ff-only') return res('Fast-forward\n');
    if (line === 'git -C rev-parse --short HEAD') return res('bbb2222\n');
    if (line.startsWith('pnpm ')) return res();
    if (line === 'orca plugin update local.cockpit') return res('updated\n');
    throw new Error(`unexpected command: ${line}`);
  });
}

const lineOf = (command: string, args: string[]) =>
  [command.split('/').pop(), ...args.filter((a) => a !== CLONE)].join(' ');
const lines = (run: ReturnType<typeof world>) => run.calls.map((c) => lineOf(c.command, c.args));
const STATUS = 'git -C status --porcelain';
const BRANCH = [
  'git -C branch --show-current',
  'git -C symbolic-ref --quiet --short refs/remotes/origin/HEAD',
];

async function updateIn(run: ReturnType<typeof world>) {
  const out: string[] = [];
  let code: number | Error;
  try {
    code = await update({
      run,
      env: { PATH: '/usr/bin' },
      out: (l) => out.push(l),
      clone: CLONE,
      node: NODE,
    });
  } catch (err) {
    code = err as Error;
  }
  return { code, out: out.join('\n') };
}

describe('cockpit update', () => {
  it('pulls, then installs and builds in the clone under the wrapper’s Node, copies the plugin and updates it in Orca', async () => {
    const run = world();
    const { code, out } = await updateIn(run);
    expect(code).toBe(0);
    expect(lines(run)).toEqual([
      STATUS,
      ...BRANCH,
      'git -C pull --ff-only',
      'pnpm install --frozen-lockfile',
      'pnpm build',
      'pnpm plugin:copy',
      'orca plugin update local.cockpit',
      'git -C rev-parse --short HEAD',
    ]);
    // In the clone: corepack takes pnpm's version from the folder it runs in, not from --dir.
    for (const c of run.calls.filter((c) => c.command === 'pnpm')) {
      expect(c.opts?.cwd).toBe(CLONE);
      expect(c.opts?.env?.PATH).toBe('/opt/node-26/bin:/usr/bin');
    }
    expect(out).toMatch(/bbb2222/);
  });

  it('stops before changing anything on changes of its own, another branch, or a pull git refuses, and never stashes, resets or forces', async () => {
    const cases: [string, (line: string) => RunResult | undefined, string[]][] = [
      ['changes of its own', (l) => (l === STATUS ? res(' M src/cli.ts\n') : undefined), [STATUS]],
      [
        'a feature branch',
        (l) => (l === BRANCH[0] ? res('acme-fix\n') : undefined),
        [STATUS, ...BRANCH],
      ],
      [
        'no default branch known',
        (l) => (l === BRANCH[1] ? res('', 1) : undefined),
        [STATUS, ...BRANCH],
      ],
      [
        'a pull that is not a fast-forward',
        (l) =>
          l === 'git -C pull --ff-only'
            ? res('', 128, 'fatal: Not possible to fast-forward, aborting.')
            : undefined,
        [STATUS, ...BRANCH, 'git -C pull --ff-only'],
      ],
    ];
    for (const [why, answer, ran] of cases) {
      const run = world(answer);
      const { code } = await updateIn(run);
      expect(code, why).toBeInstanceOf(UpdateError);
      expect(lines(run), why).toEqual(ran);
    }
  });

  it('shows Orca’s approval and stops when the new version needs one, never approving it', async () => {
    const asked =
      'local.cockpit asks for new access.\nRun: orca plugin update local.cockpit --approve ap1-abc';
    const run = world((l) =>
      l === 'orca plugin update local.cockpit' ? res(asked, 3) : undefined,
    );
    const { code, out } = await updateIn(run);
    expect(code).toBe(3);
    expect(out).toContain(asked);
    expect(run.calls.some((c) => c.args.includes('--approve'))).toBe(false);
  });
});
