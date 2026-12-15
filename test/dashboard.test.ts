import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli.js';
import {
  type DashboardOptions,
  PER_MINUTE,
  REQUESTS,
  type Snapshot,
} from '../src/dashboard/dashboard.js';
import { panelId } from '../src/dashboard/panel-view.js';
import { MESSAGES_LOADED } from '../src/dashboard/store-view.js';
import type { Runner } from '../src/lib/exec.js';
import { MAX_MESSAGE_LENGTH } from '../src/messages.js';
import { openStore } from '../src/store/db.js';
import { settingsWith, type TestDashboard, testDashboard } from './dashboard-harness.js';
import { answerSearch, fixture, ok, sourcesRunner, tempStore } from './helpers.js';

/**
 * The plugin's worker core, end to end once: a sync from the panel and what the panel then loads,
 * through the real `cockpit` command on a temporary store; then what the worker accepts from the
 * panel. GitHub and Orca are invented.
 */

const NOW = new Date('2026-11-25T12:00:00.000Z');

const bothOk = () =>
  sourcesRunner({
    gh: (args) => answerSearch(args, fixture('github-search.json')),
    orca: () => ok(fixture('orca-ps.json')),
  });

let db: string;
let cleanup: () => void;
let app: TestDashboard | undefined;
beforeEach(() => {
  const t = tempStore();
  db = t.path;
  cleanup = t.cleanup;
});
afterEach(async () => {
  await app?.close();
  app = undefined;
  cleanup();
});

function start(run: Runner = bothOk(), opts: Partial<DashboardOptions> = {}) {
  app = testDashboard(db, run, { now: () => NOW, ...opts });
  return app;
}

async function cliJson(args: string[]) {
  let out = '';
  await main(args, {
    stdout: (t) => {
      out += t;
    },
    stderr: () => undefined,
    env: { COCKPIT_DB: db },
    run: sourcesRunner({}),
    now: () => NOW,
  });
  return JSON.parse(out);
}

/** The command's answer minus what docs/json.md says the panel is not given. */
function leaveOut(body: { items: { id: string; kind: string; data: Record<string, unknown> }[] }) {
  const copy = structuredClone(body);
  for (const item of copy.items) {
    if (item.kind === 'workspace_pr') {
      item.id = panelId(item.id);
      item.data.workspaceId = panelId(item.data.workspaceId as string);
    }
    if (item.kind !== 'workspace') continue;
    item.id = panelId(item.id);
    for (const f of ['path', 'worktreeId', 'comment', 'local']) delete item.data[f];
    for (const agent of item.data.agents as Record<string, unknown>[]) {
      for (const f of ['prompt', 'lastMessage', 'title', 'name', 'orcaSessionId']) delete agent[f];
    }
  }
  return copy;
}

/** Every key anywhere in a JSON value. */
function keys(value: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(value)) for (const v of value) keys(v, out);
  else if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      out.add(k);
      keys(v, out);
    }
  }
  return out;
}

/** `bothOk`, with GitHub's or Orca's answers held until `release`. */
function holding(source: 'gh' | 'orca') {
  const base = bothOk();
  let release: () => void = () => undefined;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const run = (async (command, args, opts) => {
    if (command === source || (source === 'orca' && command.endsWith('orca'))) await gate;
    return base(command, args, opts);
  }) as Runner;
  return { run, release: () => release() };
}

describe('a sync from the panel', () => {
  it('answers as cockpit sync --json, and the load is the command line’s JSON without paths, prompts or comments', async () => {
    const a = start();
    expect(await a.handle('dashboard.sync', {})).toMatchObject({
      version: 3,
      ok: true,
      results: [
        { collector: 'github-prs', ok: true },
        { collector: 'orca-workspaces', ok: true },
        // Not connected: it asks Todoist nothing, and succeeds.
        { collector: 'todoist-tasks', ok: true, seen: 0 },
      ],
    });
    expect(a.posts.filter((p) => p.event === 'sync').map((p) => p.payload)).toEqual([
      { running: true },
      { running: false },
    ]);
    const s = (await a.load()) as unknown as Snapshot;
    const { store: _path, ...status } = await cliJson(['status', '--json']);
    expect(s.status).toEqual(status);
    const cli = await cliJson(['show', 'all', '--json']);
    expect(s.show).toEqual(leaveOut(cli));
    // The command line keeps them all; the panel gets none of them, anywhere, not even in ids.
    const dropped = ['path', 'worktreeId', 'comment', 'prompt', 'lastMessage', 'orcaSessionId'];
    for (const k of dropped) expect(keys(cli).has(k), k).toBe(true);
    for (const k of dropped) expect(keys(s).has(k), k).toBe(false);
    const text = JSON.stringify(s);
    for (const secret of ['/Users/example', 'Add retry with backoff', 'retry work', db]) {
      expect(text).not.toContain(secret);
    }
  });

  it('refuses a load Orca would refuse for its size, naming what fills it, rather than not answering', async () => {
    const store = openStore(db);
    const insert = store.sqlite.prepare(
      "INSERT INTO items (id,kind,source,title,state,first_seen_at,fetched_at,changed_at,data) VALUES (?,'task','notion-tasks',?,'to_do','now','now','now','{}')",
    );
    for (let i = 0; i < 1_200; i++) insert.run(`notion-tasks:task:${i}`, 'x'.repeat(1_000));
    store.close();
    expect(await start().load()).toMatchObject({
      ok: false,
      error: { code: 'too_large', message: expect.stringContaining('1200 task rows') },
    });
  });

  it('does not say a source is syncing after its sync was killed, before the next one ends', async () => {
    const gh = holding('gh');
    const a = start(gh.run);
    const startedAgo = (ms: number) => {
      const s = openStore(db);
      s.sqlite
        .prepare(
          `INSERT INTO sync_state (collector, last_started_at, last_finished_at) VALUES ('github-prs', ?, ?)
           ON CONFLICT (collector) DO UPDATE SET last_started_at = excluded.last_started_at`,
        )
        .run(new Date(NOW.getTime() - ms).toISOString(), '2026-11-25T08:00:00.000Z');
      s.close();
    };
    const syncingNow = async () => {
      await a.read();
      const s = (await a.load()) as unknown as Snapshot;
      return s.status.collectors.find((c) => c.name === 'github-prs')?.inProgress;
    };
    // Started 5 minutes ago and never ended: it was killed (Orca quit, the Mac slept).
    startedAgo(5 * 60_000);
    expect(await syncingNow()).toBe(false);
    // Started seconds ago by another program (a terminal): it is running.
    startedAgo(10_000);
    expect(await syncingNow()).toBe(true);
    // This worker's own sync, however long it takes, is running until it ends.
    startedAgo(5 * 60_000);
    const full = a.sync();
    expect(await syncingNow()).toBe(true);
    gh.release();
    await full;
    expect(await syncingNow()).toBe(false);
  });
});

describe('pausing the timers', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('syncs nothing on a timer while paused, even after a restart; Refresh and a resume still sync', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval', 'clearTimeout', 'clearInterval'] });
    const run = bothOk();
    const settings = settingsWith({ syncEveryMs: 10 * 60_000 });
    const pausedSince = async (d: TestDashboard) =>
      ((await d.load()) as unknown as Snapshot).sync.pausedSince;
    const gh = () => run.calls.filter((c) => c.command === 'gh').length;

    let a = start(run, { settings });
    expect(await a.handle('dashboard.pause', { paused: true })).toMatchObject({ ok: true });
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(run.calls).toEqual([]);
    // Refresh syncs once, and the pause holds.
    expect(await a.handle('dashboard.sync', {})).toMatchObject({ ok: true });
    expect(gh()).toBeGreaterThan(0);
    expect(await pausedSince(a)).toBe(NOW.toISOString());

    // Orca restarts: the new worker is paused too.
    await a.close();
    const before = run.calls.length;
    a = start(run, { settings });
    expect(await pausedSince(a)).toBe(NOW.toISOString());
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(run.calls).toHaveLength(before);

    // A resume syncs at once.
    const synced = gh();
    expect(await a.handle('dashboard.pause', { paused: false })).toMatchObject({ ok: true });
    await a.sync();
    expect(gh()).toBeGreaterThan(synced);
    expect(await pausedSince(a)).toBeNull();
  });
});

describe('what the panel may ask', () => {
  it('refuses a malformed request of every kind, asking nothing of anyone and storing nothing', async () => {
    const run = bothOk();
    const a = start(run);
    const id = { id: 'github-prs:pr_to_review:acme/widgets#999' };
    const task = { id: 'notion-tasks:task:00000000000040008000000000000000' };
    const big = (body: object, bytes: number) => ({ ...body, pad: 'x'.repeat(bytes) });
    const cases: [string, unknown, string][] = [
      ['dashboard.drop', {}, 'unknown_request'],
      ['messages.send', null, 'usage'],
      ['messages.send', { text: 42 }, 'usage'],
      ['messages.send', { text: '   ' }, 'empty'],
      ['messages.send', { text: 'x'.repeat(MAX_MESSAGE_LENGTH + 1) }, 'too_long'],
      ['messages.send', big({ text: 'hello' }, 64 * 1024), 'too_long'],
      ['work.options', id, 'usage'],
      ['work.start', { ...id, repo: 'other/widgets', prompt: 'text' }, 'usage'],
      [
        'work.resume',
        { id: 'notion-tasks:task:00000000000040008000000000000000', model: 'other' },
        'usage',
      ],
      ...[
        'cleanup.remove',
        'review.start',
        'review.show',
        'review.prompt',
        'workspace.show',
      ].flatMap((name): [string, unknown, string][] => [
        [name, null, 'usage'],
        [name, 'x', 'usage'],
        [name, [], 'usage'],
        [name, { id: 7 }, 'usage'],
        [name, id, 'not_found'],
        [name, big(id, 4 * 1024), 'too_long'],
      ]),
      ['cleanup.remove', { ...id, force: 1 }, 'usage'],
      ['cleanup.remove', { ...id, branch: 3 }, 'usage'],
      ['ticket.move', { id: 7, to: 'done', from: 'In review' }, 'usage'],
      ['ticket.move', { ...task, to: 'Done', from: 'In review' }, 'usage'],
      ['ticket.move', { ...task, to: 'done', from: 'In review', status: 'Done' }, 'usage'],
      ['ticket.move', big({ ...task, to: 'done', from: 'x' }, 4 * 1024), 'too_long'],
      ...((): [string, unknown, string][] => {
        const link = { mode: 'link', ticket: task.id, assign: true, start: true, rename: true };
        const block = { workspace: null, pr: 'acme/widgets#999' };
        return [
          ['ticket.add', { ...link, workspace: null, pr: null }, 'usage'],
          [
            'ticket.add',
            { ...link, ...block, workspace: 'orca-workspaces:workspace:w:0' },
            'not_found',
          ],
          // Well formed, but no such pull request of the owner's in the store.
          ['ticket.add', { ...link, ...block }, 'usage'],
          ['ticket.rename', { id: 7 }, 'usage'],
          ['ticket.rename', task, 'title'],
        ];
      })(),
      ...((): [string, unknown, string][] => {
        const todo = { id: 'todoist-tasks:personal_task:6X7rM8997g3RQmvh', due: 'none' };
        return [
          ['todoist.close', { ...todo, id: 7 }, 'usage'],
          ['todoist.close', { ...todo, id: task.id }, 'usage'],
          ['todoist.close', { ...todo, id: `${todo.id}/close` }, 'usage'],
          ['todoist.close', { ...todo, due: 'tomorrow' }, 'usage'],
          ['todoist.close', { id: todo.id }, 'usage'],
          ['todoist.close', { ...todo, project: 'Home' }, 'usage'],
          ['todoist.close', big(todo, 4 * 1024), 'too_long'],
          ['todoist.chat', { ...todo, id: 7 }, 'usage'],
          ['todoist.chat', { id: task.id }, 'usage'],
          ['todoist.chat', todo, 'usage'],
          // No task-chat bot in the settings: no chat, whatever the task.
          ['todoist.chat', { id: todo.id }, 'off'],
          ['todoist.chat', big({ id: todo.id }, 4 * 1024), 'too_long'],
        ];
      })(),
      ['action.run', { label: 7 }, 'usage'],
      ['action.run', { label: 'Release' }, 'not_found'],
      ['action.run', big({ label: 'Release' }, 4 * 1024), 'too_long'],
      ['mail.open', { id: 7 }, 'usage'],
      ['mail.open', id, 'not_found'],
      ['mail.open', big(id, 4 * 1024), 'too_long'],
      ['mail.todoist', { id: 7 }, 'usage'],
      ['mail.todoist', { text: 'file this' }, 'usage'],
      ['mail.todoist', id, 'not_found'],
      ['mail.todoist', big(id, 4 * 1024), 'too_long'],
      ['mention.dismiss', {}, 'usage'],
      ['mention.dismiss', { id: 7 }, 'usage'],
      // Through `cockpit worker dismiss-mention`: no such mention listed.
      ['mention.dismiss', { id: 'github-prs:mention:1' }, 'usage'],
      ['mention.dismiss', big({ id: 'github-prs:mention:1' }, 4 * 1024), 'too_long'],
      ['dashboard.pause', {}, 'usage'],
      ['dashboard.pause', { paused: 'yes' }, 'usage'],
      ['link.open', {}, 'usage'],
      ['link.open', { url: 'https://evil.example/acme/widgets/pull/1' }, 'usage'],
      ['link.open', { url: 'javascript:alert(1)' }, 'usage'],
      ['link.open', { url: 'https://user@github.com/acme/widgets/pull/1' }, 'usage'],
      ['envs.scan', big({}, 4 * 1024), 'too_long'],
      ['envs.open', {}, 'usage'],
      ['envs.open', { ...id, port: '6006' }, 'usage'],
      ['envs.open', { ...id, port: 6006.5 }, 'usage'],
      ['envs.open', { ...id, url: 'http://127.0.0.1:6006/' }, 'usage'],
      ['envs.open', { ...id, port: 6006 }, 'not_found'],
      ['envs.open', big({ ...id, port: 6006 }, 4 * 1024), 'too_long'],
    ];
    for (const [name, body, code] of cases) {
      const r = await a.handle(name, body);
      expect(r, `${name} ${JSON.stringify(body)?.slice(0, 60)}`).toMatchObject({
        version: 3,
        ok: false,
        error: { code },
      });
    }
    // Every request it can make is in the table.
    for (const name of REQUESTS.filter((n) => !n.startsWith('dashboard.'))) {
      expect(
        cases.some(([n]) => n === name),
        name,
      ).toBe(true);
    }
    expect(run.calls).toEqual([]);
    const s = (await a.load()) as unknown as Snapshot;
    expect([s.messages, s.removals]).toEqual([[], []]);
  });

  it('limits how often each action is asked for, per minute', async () => {
    const a = start();
    const limits: [string, unknown, number][] = [
      ['messages.send', { text: 'hello' }, PER_MINUTE.messages],
      ['cleanup.remove', { id: 'nope' }, PER_MINUTE.removals],
      ['review.start', { id: 'nope' }, PER_MINUTE['review requests']],
      ['workspace.show', { id: 'nope' }, PER_MINUTE['Show requests']],
      ['mail.open', { id: 'nope' }, PER_MINUTE.opens],
      ['action.run', { label: 'nope' }, PER_MINUTE['work actions']],
      ['todoist.close', { id: 'nope' }, PER_MINUTE['task closes']],
    ];
    for (const [name, body, max] of limits) {
      for (let i = 0; i < max; i++) {
        const r = (await a.handle(name, body)) as { error?: unknown };
        expect(r.error, `${name} ${i}`).not.toMatchObject({
          code: 'rate_limited',
        });
      }
      const r = (await a.handle(name, body)) as { retryAfterMs?: number };
      expect(r, name).toMatchObject({ ok: false, error: { code: 'rate_limited' } });
      expect(r.retryAfterMs, name).toBeGreaterThan(0);
    }
    const s = (await a.load()) as unknown as Snapshot;
    expect(s.messages).toHaveLength(MESSAGES_LOADED);
  });
});

describe('ids the panel is given', () => {
  it('replace Orca worktree ids with a stable digest, the same for a workspace and its PR', () => {
    const ws = panelId('orca-workspaces:workspace:repo-1::/Users/someone/work/a');
    const pr = panelId('github-prs:workspace_pr:repo-1::/Users/someone/work/a');
    expect(ws).toMatch(/^orca-workspaces:workspace:w:[0-9a-f]{16}$/);
    expect(pr.slice('github-prs:workspace_pr:'.length)).toBe(
      ws.slice('orca-workspaces:workspace:'.length),
    );
    expect(panelId('orca-workspaces:workspace:repo-1::/Users/someone/work/b')).not.toBe(ws);
    expect(panelId('github-prs:pr_waiting:acme/a#1')).toBe('github-prs:pr_waiting:acme/a#1');
  });
});
