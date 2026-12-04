import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { refusedForChanges } from '../src/cleanup-rule.js';
import type { DashboardOptions } from '../src/dashboard/dashboard.js';
import { panelId } from '../src/dashboard/panel-view.js';
import { scrub } from '../src/dashboard/scrub.js';
import type { Json } from '../src/lib/json.js';
import { openStore } from '../src/store/db.js';
import { type TestDashboard, testDashboard } from './dashboard-harness.js';
import { storedItems, tempStore } from './helpers.js';
import { type Mac, mac, removeFromPs } from './world.js';

/**
 * The Clean up action on a workspace row, as the plugin's worker answers it, against a
 * temporary store (through the real `cockpit` command) and an invented Mac (fake Orca, GitHub
 * and git: nothing here runs a real command, `orca` least of all).
 */

let db: string;
let cleanup: () => void;
let app: TestDashboard | undefined;
let m: Mac;
beforeEach(() => {
  const t = tempStore();
  db = t.path;
  cleanup = t.cleanup;
  m = mac();
});
afterEach(async () => {
  await app?.close();
  app = undefined;
  cleanup();
});

const BASE = '/Users/example/workspaces/widgets';
const storedId = (name: string, repo = 'repo-aaaa') =>
  `orca-workspaces:workspace:${repo}::${BASE}/${name}`;
const pageId = (name: string, repo?: string) => panelId(storedId(name, repo));
const worktreeId = (name: string) => `repo-aaaa::${BASE}/${name}`;
const worktree = (name: string) =>
  m.ps.result.worktrees.find((w) => w.displayName === name) as Json;

/** A worker on the invented Mac, after two full syncs (so GitHub has been asked). */
async function start(opts: Partial<DashboardOptions> = {}) {
  app = testDashboard(db, m.run, {
    // A folder is on disk while Orca lists its workspace.
    pathExists: (p) => m.ps.result.worktrees.some((w) => w.path === p),
    ...opts,
  });
  await app.sync();
  await app.sync();
  return app;
}

type Answer = Record<string, unknown> & {
  removal?: Json;
  error?: { code: string; message: string };
  retryAfterMs?: number;
};

const remove = (a: TestDashboard, body: unknown) =>
  a.handle('cleanup.remove', body) as Promise<Answer>;
const states = async (a: TestDashboard) => ((await a.load()).removals ?? []) as Json[];
const stateOf = async (a: TestDashboard, name: string) =>
  (await states(a)).find((r) => r.workspaceId === pageId(name));

const orcaCalls = () => m.run.calls.filter((c) => c.command === 'orca');

function stored(id: string) {
  const s = openStore(db);
  try {
    return storedItems(s).find((r) => r.id === id);
  } finally {
    s.close();
  }
}

/** An `orca worktree rm` that waits until the test lets it go, then answers as Orca would. */
function held(): { release: () => void; started: Promise<void> } {
  let release: () => void = () => undefined;
  let started: () => void = () => undefined;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const begun = new Promise<void>((r) => {
    started = r;
  });
  const before = m.rm;
  m.rm = async (args) => {
    started();
    await gate;
    return before(args);
  };
  return { release, started: begun };
}

const refusedBy = (code: string, message: string) => () => ({
  stdout: JSON.stringify({ ok: false, error: { code, message } }),
  stderr: '',
  code: 1,
});

describe('the first click', () => {
  it('answers at once, runs Orca’s removal in the background without --force, and the row goes', async () => {
    const a = await start();
    const gate = held();
    const r = await remove(a, { id: pageId('in-review') });
    expect(r).toMatchObject({
      ok: true,
      removal: {
        workspaceId: pageId('in-review'),
        title: 'in-review',
        state: 'removing',
        forced: false,
        message: null,
      },
    });
    // The answer came while Orca's removal is still held.
    await gate.started;
    expect(await stateOf(a, 'in-review')).toMatchObject({ state: 'removing' });

    gate.release();
    await a.removalsIdle();
    expect(m.removals).toEqual([
      [
        'worktree',
        'rm',
        '--worktree',
        `id:${worktreeId('in-review')}`,
        '--delete-branch',
        '--json',
      ],
    ]);
    // Read again after the removal: the row is gone, and so is its state.
    expect(stored(storedId('in-review'))?.goneAt).not.toBeNull();
    expect(await states(a)).toEqual([]);
  });

  it('never passes --force, whatever the body says besides', async () => {
    const a = await start();
    await remove(a, { id: pageId('shipped'), force: false, forced: true, args: ['--force'] });
    await a.removalsIdle();
    expect(m.removals).toHaveLength(1);
    expect(m.removals[0]).not.toContain('--force');
  });

  it('asks for no branch deletion on the default branch, nor with a detached HEAD', async () => {
    const a = await start();
    worktree('spike').defaultBranch = 'example/spike';
    await remove(a, { id: pageId('spike') });
    await remove(a, { id: pageId('review-a') });
    await a.removalsIdle();
    expect(m.removals).toEqual(
      expect.arrayContaining([
        ['worktree', 'rm', '--worktree', `id:${worktreeId('spike')}`, '--json'],
        ['worktree', 'rm', '--worktree', `id:${worktreeId('review-a')}`, '--json'],
      ]),
    );
  });

  it('removes only the workspace on the branch the panel showed', async () => {
    const a = await start();
    const r = await remove(a, { id: pageId('shipped'), branch: 'example/something-else' });
    expect(r.error?.code).toBe('changed');
    await a.removalsIdle();
    expect(m.removals).toEqual([]);
    expect((await remove(a, { id: pageId('shipped'), branch: 'example/shipped' })).ok).toBe(true);
    await a.removalsIdle();
    expect(m.removals).toHaveLength(1);
  });
});

describe('a refusal, then Remove anyway', () => {
  it('shows Orca’s own words, keeps them across reloads, and removes it with --force', async () => {
    const a = await start();
    m.dirty.add('in-review');
    await remove(a, { id: pageId('in-review') });
    await a.removalsIdle();
    const refused = await stateOf(a, 'in-review');
    expect(refused).toMatchObject({
      state: 'failed',
      forced: false,
      canForce: true,
      // Orca's message, with the folder's path replaced by the workspace's name.
      message: "fatal: 'in-review' contains modified or untracked files, use --force to delete it",
    });
    expect(JSON.stringify(await states(a))).not.toContain('/Users/example');
    expect(stored(storedId('in-review'))?.goneAt).toBeNull();
    // A panel opened later (a reload) sees the same.
    expect(await stateOf(a, 'in-review')).toEqual(refused);
    await a.sync();
    expect(await stateOf(a, 'in-review')).toEqual(refused);

    const r = await remove(a, { id: pageId('in-review'), force: true });
    expect(r.removal).toMatchObject({ state: 'removing', forced: true });
    await a.removalsIdle();
    expect(m.removals.at(-1)).toEqual([
      'worktree',
      'rm',
      '--worktree',
      `id:${worktreeId('in-review')}`,
      '--force',
      '--delete-branch',
      '--json',
    ]);
    expect(stored(storedId('in-review'))?.goneAt).not.toBeNull();
    expect(await states(a)).toEqual([]);
  });

  it('knows git’s refusal for changes, in Orca’s wordings, after this workspace’s own folder only', () => {
    const here = '/Users/example/work/a.b/x';
    const cases: [string, boolean][] = [
      // What Orca 1.4 answers, as seen live: the first line lost its leading space.
      [`Failed to delete worktree at ${here}. M README.md\n?? a.txt\n?? b.txt`, true],
      [
        `Failed to delete worktree at ${here}. ?? "a b.txt"\nR  old.ts -> new.ts\nMM src/c.ts\n`,
        true,
      ],
      [`fatal: '${here}' contains modified or untracked files, use --force to delete it`, true],
      // Another folder, nothing after the folder, or other words after it.
      ['Failed to delete worktree at /Users/example/work/other. ?? a.txt', false],
      [`Failed to delete worktree at ${here}x. ?? a.txt`, false],
      [`Failed to delete worktree at ${here}.`, false],
      [`Failed to delete worktree at ${here}. CA certificate error`, false],
      [`Failed to delete worktree at ${here}. ?? a.txt\nerror: something else happened`, false],
      ["fatal: '/elsewhere' contains modified or untracked files, use --force to delete it", false],
      [`error: ${here} contains modified or untracked files`, false],
      // A lock, whatever its free-text reason says.
      [
        `Failed to delete worktree at ${here}. Worktree is locked by Git. Lock reason: contains modified or untracked files`,
        false,
      ],
      [`Failed to delete worktree at ${here}. ?? locked.txt`, false],
      ['Orca is not running', false],
      ['cannot remove: a terminal Orca cannot verify is open', false],
    ];
    for (const [message, refused] of cases)
      expect(refusedForChanges(message, here), message).toBe(refused);
  });

  it('lets Remove anyway answer a refusal for 5 minutes only, and says how old it is', async () => {
    let clock = new Date('2026-11-26T08:00:00.000Z');
    const a = await start({ now: () => clock });
    m.dirty.add('in-review');
    await remove(a, { id: pageId('in-review') });
    await a.removalsIdle();
    expect(await stateOf(a, 'in-review')).toMatchObject({
      canForce: true,
      at: '2026-11-26T08:00:00.000Z',
    });
    clock = new Date(clock.getTime() + 5 * 60_000);
    // Past the window: the row offers Clean up again, and forcing is refused.
    expect(await stateOf(a, 'in-review')).toMatchObject({ state: 'failed', canForce: false });
    const late = await remove(a, { id: pageId('in-review'), force: true });
    expect(late.error?.code).toBe('not_refused');
    // Clean up asks git again, and a fresh refusal may be answered.
    await remove(a, { id: pageId('in-review') });
    await a.removalsIdle();
    clock = new Date(clock.getTime() + 4 * 60_000);
    expect((await remove(a, { id: pageId('in-review'), force: true })).ok).toBe(true);
    await a.removalsIdle();
    expect(m.removals.filter((x) => x.includes('--force'))).toHaveLength(1);
  });
});

describe('Remove anyway only answers git’s refusal (M1)', () => {
  const first = async (a: TestDashboard) => {
    await remove(a, { id: pageId('in-review') });
    await a.removalsIdle();
  };
  const dirty = () => m.dirty.add('in-review');
  it.each<[string, (a: TestDashboard) => Promise<unknown>]>([
    ['with no refusal on record (a first click)', async () => dirty()],
    [
      'after the worker restarts, which forgets the refusal',
      async (a) => {
        dirty();
        await first(a);
        await a.close();
        app = testDashboard(db, m.run, { pathExists: () => true });
      },
    ],
    [
      'after Orca was unavailable',
      async (a) => {
        m.rm = refusedBy('runtime_unavailable', 'Orca is not running');
        await first(a);
      },
    ],
    [
      'after a refusal not about the folder’s changes',
      async (a) => {
        m.rm = refusedBy('runtime_error', 'a terminal Orca cannot verify is open');
        await first(a);
      },
    ],
    [
      'after the workspace could not be read again',
      async (a) => {
        m.psFails = true;
        await first(a);
        m.psFails = false;
      },
    ],
    [
      'after it was on another branch than the panel showed',
      async (a) => {
        worktree('in-review').branch = 'refs/heads/example/other-work';
        await remove(a, { id: pageId('in-review'), branch: 'example/in-review' });
        await a.removalsIdle();
      },
    ],
    [
      // Read again since the refusal, before the panel loaded: the refusal is about another state.
      'after the workspace changed since git refused',
      async (a) => {
        dirty();
        await first(a);
        worktree('in-review').status = 'working';
        await a.handle('dashboard.sync', {});
      },
    ],
    [
      'after a forced removal that failed',
      async (a) => {
        dirty();
        await first(a);
        m.rm = refusedBy('runtime_error', 'Orca is not running');
        await remove(a, { id: pageId('in-review'), force: true });
        await a.removalsIdle();
      },
    ],
  ])('is refused %s, and nothing runs', async (_, setup) => {
    await setup(await start());
    const a = app as TestDashboard;
    const before = m.removals.filter((r) => r.includes('--force')).length;
    expect((await remove(a, { id: pageId('in-review'), force: true })).error?.code).toBe(
      'not_refused',
    );
    await a.removalsIdle();
    expect(m.removals.filter((r) => r.includes('--force')).length).toBe(before);
    expect((await stateOf(a, 'in-review'))?.canForce ?? false).toBe(false);
  });
});

describe('several at once', () => {
  it('runs removals side by side, each row showing its own', async () => {
    const a = await start();
    const gate = held();
    const answers = await Promise.all([
      remove(a, { id: pageId('shipped') }),
      remove(a, { id: pageId('busy') }),
      remove(a, { id: pageId('spike') }),
    ]);
    expect(answers.map((r) => r.ok)).toEqual([true, true, true]);
    // All three are running together.
    await vi.waitFor(() => expect(m.removals).toHaveLength(3));
    expect((await states(a)).map((s) => s.state)).toEqual(['removing', 'removing', 'removing']);
    // The same workspace twice while it runs: refused, nothing more asked of Orca.
    const again = await remove(a, { id: pageId('busy') });
    expect(again.error?.code).toBe('in_progress');

    gate.release();
    await a.removalsIdle();
    expect(m.removals).toHaveLength(3);
    for (const name of ['shipped', 'busy', 'spike']) {
      expect(stored(storedId(name))?.goneAt).not.toBeNull();
    }
    expect(await states(a)).toEqual([]);
  });
});

describe('an honest outcome', () => {
  const dropped = () => removeFromPs(m, ['--worktree', `id:${worktreeId('shipped')}`]);
  const none = () => undefined;
  // when; its folder on disk; setup; the row's state (null: gone); Orca asked; the row gone
  it.each<[string, boolean, () => void, string | null, boolean, boolean]>([
    ['removed, folder gone', false, none, null, true, true],
    // Never "removed" while the folder is still on disk.
    ['no longer listed, folder on disk', true, none, 'unknown', true, true],
    ['it cannot be read again first', false, () => (m.psFails = true), 'failed', false, false],
    ['Orca dropped it, folder on disk (N3)', true, dropped, 'unknown', false, true],
  ])('when %s', async (_, onDisk, setup, state, asked, gone) => {
    const a = await start({
      pathExists: (p) => onDisk || m.ps.result.worktrees.some((w) => w.path === p),
    });
    setup();
    await remove(a, { id: pageId('shipped') });
    await a.removalsIdle();
    m.psFails = false;
    expect(m.removals.length > 0).toBe(asked);
    expect(stored(storedId('shipped'))?.goneAt != null).toBe(gone);
    const s = await stateOf(a, 'shipped');
    expect(s?.state ?? null).toBe(state);
    expect(JSON.stringify(s ?? {})).not.toContain('/Users/example');
  });
});

describe('what is never removed', () => {
  it('refuses the main checkout, a bot’s home, a folder that is not git, and a workspace Orca does not say is not the main checkout, by id', async () => {
    const a = await start();
    // A bot's home, a folder workspace, and a workspace without isMainWorktree, as Orca lists them.
    const { isMainWorktree: _, ...unsaid } = worktree('spike');
    m.ps.result.worktrees.push(
      {
        ...worktree('spike'),
        worktreeId: `repo-aaaa::${BASE}/home`,
        path: `${BASE}/home`,
        displayName: 'home',
        bot: 'HelperBot',
        botHome: true,
      },
      {
        ...worktree('spike'),
        worktreeId: `repo-aaaa::${BASE}/notes`,
        path: `${BASE}/notes`,
        displayName: 'notes',
        workspaceKind: 'folder-workspace',
      },
      {
        ...unsaid,
        worktreeId: `repo-aaaa::${BASE}/unsaid`,
        path: `${BASE}/unsaid`,
        displayName: 'unsaid',
      },
    );
    await a.sync();
    for (const name of ['widgets', 'home', 'notes', 'unsaid']) {
      const r = await remove(a, { id: pageId(name) });
      expect(r.error?.code, name).toBe('not_removable');
      expect(JSON.stringify(r)).not.toContain('/Users/example');
      const forced = await remove(a, { id: pageId(name), force: true });
      expect(forced.ok, name).toBe(false);
    }
    expect(m.removals).toEqual([]);
    expect(orcaCalls().filter((c) => c.args[1] === 'rm')).toEqual([]);
  });

  it('refuses when Orca says right before that it is the main checkout now', async () => {
    const a = await start();
    worktree('shipped').isMainWorktree = true;
    const r = await remove(a, { id: pageId('shipped') });
    expect(r.ok).toBe(true);
    await a.removalsIdle();
    expect(m.removals).toEqual([]);
    expect(await stateOf(a, 'shipped')).toMatchObject({
      state: 'failed',
      message: expect.stringContaining('main checkout'),
    });
  });
});

describe('the id the panel sends', () => {
  it('is only the panel’s own id: a stored id, Orca’s id or a path names nothing', async () => {
    const a = await start();
    for (const id of [
      storedId('shipped'),
      worktreeId('shipped'),
      `${BASE}/shipped`,
      'orca-workspaces:workspace:w:0000000000000000',
      '',
    ]) {
      const r = await remove(a, { id });
      expect(r.error?.code, id).toBe('not_found');
    }
    // A workspace that went away since the panel loaded: its id names nothing now.
    removeFromPs(m, ['--worktree', `id:${worktreeId('spike')}`]);
    await a.sync();
    expect((await remove(a, { id: pageId('spike') })).error?.code).toBe('not_found');
    expect(m.removals).toEqual([]);
  });

  it('is mapped to that workspace’s own Orca id, read again right before', async () => {
    const a = await start();
    const before = orcaCalls().length;
    await remove(a, { id: pageId('abandoned') });
    await a.removalsIdle();
    // `ps` before, `rm` with Orca's id for exactly that workspace, `ps` after.
    expect(
      orcaCalls()
        .slice(before)
        .map((c) => c.args.slice(0, 2).join(' ')),
    ).toEqual(['worktree ps', 'worktree rm', 'worktree ps']);
    expect(m.removals[0]?.[3]).toBe(`id:${worktreeId('abandoned')}`);
  });

  it('sends no path in a state, an error or a message', () => {
    expect(scrub(`fatal: '${BASE}/x/y' is dirty (see ${BASE}/x/y/.git).`, undefined)).toBe(
      "fatal: '…' is dirty (see …).",
    );
    expect(scrub('see https://github.com/acme/widgets/pull/1.', undefined)).toBe(
      'see https://github.com/acme/widgets/pull/1.',
    );
  });
});
