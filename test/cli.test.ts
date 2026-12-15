import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Io, main } from '../src/cli.js';
import type { Runner } from '../src/lib/exec.js';
import { answerSearch, fixture, NO_TODOIST, ok, sourcesRunner, tempStore } from './helpers.js';

let db: string;
let cleanup: () => void;
beforeEach(() => {
  const t = tempStore();
  db = t.path;
  cleanup = t.cleanup;
});
afterEach(() => cleanup());

const NOW = new Date('2026-11-25T12:00:00.000Z');

async function cli(args: string[], run: Runner = sourcesRunner({})) {
  return cliWith(args, { run });
}

async function cliWith(args: string[], extra: Partial<Io>) {
  let stdout = '';
  let stderr = '';
  const code = await main(args, {
    stdout: (t) => {
      stdout += t;
    },
    stderr: (t) => {
      stderr += t;
    },
    env: { COCKPIT_DB: db },
    run: sourcesRunner({}),
    now: () => NOW,
    width: 120,
    todoist: NO_TODOIST,
    ...extra,
  });
  return { code, stdout, stderr, json: () => JSON.parse(stdout) };
}

const bothOk = () =>
  sourcesRunner({
    gh: (args) => answerSearch(args, fixture('github-search.json')),
    orca: () => ok(fixture('orca-ps.json')),
  });

describe('cockpit CLI', () => {
  it('sync exits non-zero when one collector fails, and still runs the other', async () => {
    const run = sourcesRunner({
      gh: () => ({ stdout: '', stderr: 'error connecting to api.github.com', code: 1 }),
      orca: () => ok(fixture('orca-ps.json')),
    });
    const r = await cli(['sync', '--json'], run);
    expect(r.code).toBe(1);
    const body = r.json();
    expect(body).toMatchObject({ version: 3, ok: false });
    expect(
      body.results.map((x: { collector: string; ok: boolean }) => [x.collector, x.ok]),
    ).toEqual([
      ['github-prs', false],
      ['orca-workspaces', true],
      // No calendars, mail accounts or task databases in the settings, and Todoist not
      // connected: they read nothing, and succeed.
      ['google-calendar', true],
      ['gmail', true],
      ['notion-tasks', true],
      ['todoist-tasks', true],
    ]);
    const status = (await cli(['status', '--json'])).json();
    expect(status.collectors[0]).toMatchObject({
      name: 'github-prs',
      status: 'error',
      lastError: expect.stringContaining('api.github.com'),
    });
    expect(status.collectors[1]).toMatchObject({
      name: 'orca-workspaces',
      status: 'ok',
      items: { workspace: 3 },
    });
  });

  it('sync <collector> runs only that collector', async () => {
    const run = bothOk();
    const r = await cli(['sync', 'orca-workspaces'], run);
    expect(r.code).toBe(0);
    // Local git reads of the workspace folders aside, only Orca is asked.
    expect(run.calls.map((c) => c.command).filter((c) => c !== 'git')).toEqual(['orca']);
  });

  it('sync --item refreshes one item through the collector that recognises it', async () => {
    await cli(['sync'], bothOk());
    const run = bothOk();
    const r = await cli(
      ['sync', '--item', 'orca-workspaces:workspace:repo-bbbb::/Users/example/code/tools'],
      run,
    );
    expect(r.code).toBe(0);
    // Local git reads of the workspace folders aside, only Orca is asked.
    expect(run.calls.map((c) => c.command).filter((c) => c !== 'git')).toEqual(['orca']);
    expect(r.stdout).toContain(
      'refreshed orca-workspaces:workspace:repo-bbbb::/Users/example/code/tools',
    );
  });

  it('exits 2 on bad usage and 1 on a failure, as JSON with --json', async () => {
    const cases: [string[], number, string][] = [
      [['sync', 'jira', '--json'], 2, 'usage'],
      [['show', 'tickets', '--json'], 2, 'usage'],
      [['sync', '--item', 'something-else', '--json'], 2, 'usage'],
      [['changes', '--since', 'last tuesday', '--json'], 2, 'usage'],
      [['status', '--json', '--bogus'], 2, 'usage'],
      [['nope', '--json'], 2, 'usage'],
    ];
    for (const [args, code, error] of cases) {
      const r = await cli(args);
      expect(r.code, args.join(' ')).toBe(code);
      expect(r.json(), args.join(' ')).toMatchObject({
        version: 3,
        ok: false,
        error: { code: error },
      });
    }
    expect((await cli(['show', 'tickets'])).code).toBe(2);
    // A store that cannot be opened (its path is a directory).
    db = join(db, '..');
    const broken = await cli(['status', '--json']);
    expect(broken.code).toBe(1);
    expect(broken.json()).toMatchObject({ version: 3, ok: false, error: { code: 'failed' } });
  });

  it('sync --item exits 2, without recording an error, when the reference names nothing', async () => {
    await cli(['sync'], bothOk());
    const r = await cli(['sync', '--item', '/Users/example/nowhere', '--json'], bothOk());
    expect(r.code).toBe(2);
    expect(r.json()).toMatchObject({
      ok: false,
      results: [{ collector: 'orca-workspaces', ok: false, notFound: true }],
    });
    const status = (await cli(['status', '--json'])).json();
    expect(status.collectors[1].lastError).toBeNull();
  });

  it('status shows the warnings of the last sync', async () => {
    await cli(['sync'], bothOk());
    const empty = { ok: true, result: { worktrees: [] } };
    const r = await cli(['sync', 'orca-workspaces'], sourcesRunner({ orca: () => ok(empty) }));
    expect(r.stdout).toContain('warning: Orca listed no workspaces while the store holds 3');
    const status = await cli(['status', '--json']);
    expect(status.json().collectors[1]).toMatchObject({
      status: 'ok',
      warnings: ['Orca listed no workspaces while the store holds 3; none were marked gone'],
      items: { workspace: 3 },
    });
    expect((await cli(['status'])).stdout).toContain('  warning: Orca listed no workspaces');
  });

  it('show --json follows the documented shape', async () => {
    await cli(['sync'], bothOk());
    const body = (await cli(['show', 'all', '--json'])).json();
    expect(body).toMatchObject({
      version: 3,
      ok: true,
      kind: 'all',
      generatedAt: NOW.toISOString(),
    });
    expect(body.items).toHaveLength(7);
    expect(Object.keys(body.items[0]).sort()).toEqual(
      [
        'appearedAt',
        'changedAt',
        'createdAt',
        'data',
        'fetchedAt',
        'firstSeenAt',
        'goneAt',
        'id',
        'kind',
        'source',
        'state',
        'title',
        'updatedAt',
        'url',
      ].sort(),
    );
    const review = (await cli(['show', 'pr_to_review', '--json'])).json();
    expect(review.items.map((i: { id: string }) => i.id)).toEqual([
      'github-prs:pr_to_review:acme/widgets#101',
      'github-prs:pr_to_review:acme/tools#7',
    ]);
  });

  it('show hides gone items unless --include-gone', async () => {
    await cli(['sync'], bothOk());
    const fewer = fixture<{ result: { worktrees: unknown[] } }>('orca-ps.json');
    fewer.result.worktrees = fewer.result.worktrees.slice(0, 1);
    await cli(['sync', 'orca-workspaces'], sourcesRunner({ orca: () => ok(fewer) }));
    expect((await cli(['show', 'workspace', '--json'])).json().items).toHaveLength(1);
    const all = (await cli(['show', 'workspace', '--json', '--include-gone'])).json().items;
    expect(all).toHaveLength(3);
    expect(all.filter((i: { goneAt: string | null }) => i.goneAt !== null)).toHaveLength(2);
    expect((await cli(['show', 'workspace', '--include-gone'])).stdout).toContain('(gone)');
  });

  it('changes lists what happened since a time', async () => {
    await cli(['sync'], bothOk());
    const body = (await cli(['changes', '--since', '1h', '--json'])).json();
    expect(body).toMatchObject({ version: 3, ok: true, since: '2026-11-25T11:00:00.000Z' });
    expect(body.changes).toHaveLength(7);
    expect(body.changes[0]).toMatchObject({
      change: 'appeared',
      fields: [],
      title: expect.any(String),
    });
    expect(
      (await cli(['changes', '--since', '2026-11-26T00:00:00Z', '--json'])).json().changes,
    ).toHaveLength(0);
  });
});

describe('what the Orca plugin runs', () => {
  it('offers bots no way to write as the message box or as cockpit', async () => {
    // `--via` is gone from the bots' command: a message from a terminal or a bot is `cli`.
    expect((await cli(['messages', 'add', '--via', 'page', 'x'])).code).toBe(2);
    expect((await cli(['messages', 'add', 'from a terminal', '--json'])).json()).toMatchObject({
      message: { via: 'cli' },
    });
    // No `notes add`, and the worker's own way in is refused without its switch.
    expect((await cli(['notes', 'add', '--item=x', '--author=cockpit', '--kind=k'])).code).toBe(2);
    expect((await cli(['worker', 'message', '--json', '--', 'hi'])).code).toBe(2);
    expect((await cli(['worker', 'note', '--kind=worker_state', '--json'])).code).toBe(2);
    expect((await cli(['messages', 'list', '--json'])).json().messages).toHaveLength(1);
    // Nor does `--help` mention it.
    expect((await cli(['--help'])).stdout).not.toContain('worker');
  });

  it('gives the plugin’s worker its own way in, behind its switch', async () => {
    const worker = (args: string[]) =>
      cliWith(args, { env: { COCKPIT_DB: db, COCKPIT_WORKER: '1' } });
    const m = await worker(['worker', 'message', '--json', '--', '--not an option']);
    expect(m.code).toBe(0);
    expect(m.json()).toMatchObject({ ok: true, message: { text: '--not an option', via: 'page' } });

    // Only its own kind, about no item (`--item` is not an option).
    expect((await worker(['worker', 'note', '--kind=ranking', '--json'])).code).toBe(2);
    expect((await worker(['worker', 'note', '--kind=review_prompt', '--json'])).code).toBe(2);
    expect(
      (await worker(['worker', 'note', '--kind=worker_state', '--item=x', '--json'])).code,
    ).toBe(2);
    // Its state is kept as one note, about no item: the last one.
    for (const n of [1, 2, 3]) {
      await worker(['worker', 'note', '--kind=worker_state', `--data={"n":${n}}`, '--json']);
    }
    const state = (await cli(['notes', 'list', '--kind=worker_state', '--json'])).json().notes;
    expect(state).toHaveLength(1);
    expect(state[0]).toMatchObject({ itemId: null, author: 'cockpit', data: { n: 3 } });
  });

  it('watch prints a line now and one after each change made by another program', async () => {
    vi.useFakeTimers();
    try {
      const lines: Record<string, unknown>[] = [];
      let stop: () => void = () => undefined;
      const done = cliWith(['watch', '--json'], {
        stdout: (t) => {
          for (const l of t.split('\n').filter(Boolean)) lines.push(JSON.parse(l));
        },
        untilStopped: () =>
          new Promise((resolve) => {
            stop = resolve;
          }),
      });
      // It looks every 2 seconds.
      const look = () => vi.advanceTimersByTimeAsync(2_000);
      await vi.advanceTimersByTimeAsync(0);
      expect(lines).toEqual([
        {
          version: 3,
          ok: true,
          at: NOW.toISOString(),
          waiting: 0,
          lastTakenAt: null,
          storeVersion: expect.any(Number),
        },
      ]);
      await cli(['messages', 'add', 'hello']);
      await look();
      expect(lines[1]).toMatchObject({ waiting: 1, lastTakenAt: null });
      // Each change moves the store's version.
      expect(lines[1]?.storeVersion).toBeGreaterThan(lines[0]?.storeVersion as number);
      await cli(['messages', 'take', '--by', 'bot']);
      await look();
      expect(lines[2]).toMatchObject({ waiting: 0, lastTakenAt: NOW.toISOString() });
      // Nothing changed: no line.
      await look();
      expect(lines).toHaveLength(3);
      stop();
      expect((await done).code).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('cockpit binary', () => {
  it('runs as a process, using gh and orca from PATH and $ORCA_CLI_COMMAND', () => {
    const bin = mkdtempSync(join(tmpdir(), 'cockpit-bin-'));
    try {
      const gh = join(bin, 'gh');
      const orca = join(bin, 'fake-orca');
      const fixtures = fileURLToPath(new URL('./fixtures/', import.meta.url));
      // The fixture's four pull requests, as the lookup by number of their fields answers them.
      const search = fixture<{ data: Record<string, { nodes: unknown[] }> }>('github-search.json');
      const prs = [...(search.data.review?.nodes ?? []), ...(search.data.authored?.nodes ?? [])];
      const lookup = join(bin, 'lookup.json');
      writeFileSync(
        lookup,
        JSON.stringify({
          data: Object.fromEntries(prs.map((pr, i) => [`a${i}`, { pullRequest: pr }])),
        }),
      );
      writeFileSync(
        gh,
        `#!/bin/sh\ncase "$*" in "api notifications"*) echo "[]"; exit 0 ;; *"fragment lpr"*) exec /bin/cat "${lookup}" ;; esac\nexec /bin/cat "${fixtures}github-search.json"\n`,
      );
      writeFileSync(orca, '#!/bin/sh\necho "orca is not running" >&2\nexit 3\n');
      chmodSync(gh, 0o755);
      chmodSync(orca, 0o755);
      const cliPath = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
      const r = spawnSync(process.execPath, ['--import', 'tsx', cliPath, 'sync'], {
        env: { PATH: bin, COCKPIT_DB: db, ORCA_CLI_COMMAND: orca, HOME: tmpdir() },
        encoding: 'utf8',
      });
      expect(r.stdout).toContain('github-prs: ok, 4 items');
      expect(r.stderr).toContain('orca-workspaces: FAILED');
      expect(r.status).toBe(1);
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });
});
