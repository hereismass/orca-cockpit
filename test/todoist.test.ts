import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type Io, main } from '../src/cli.js';
import type { Keychain } from '../src/notion/keychain.js';
import { openStore } from '../src/store/db.js';
import type { TodoistIo } from '../src/todoist/commands.js';
import { type TestDashboard, testDashboard } from './dashboard-harness.js';
import { fakeRunner, storedItems, tempStore } from './helpers.js';

// ---- invented values --------------------------------------------------------------------

const TOKEN = '0123456789abcdef0123456789abcdef01234567';
const NOW = new Date('2026-12-02T12:00:00.000Z');
/** Words of the owner's that must never reach a log, the change log or a command line. */
const WORDS = ['PLANTED task words', 'PLANTED project', 'PLANTED description', 'PLANTED label'];
const outputs: string[] = [];
afterAll(() => {
  const all = outputs.join('\n');
  expect(all).not.toContain(TOKEN);
});

class MemoryKeychain implements Keychain {
  value: string | null = null;
  async read() {
    return this.value;
  }
  async exists() {
    return this.value !== null;
  }
  async write(text: string) {
    this.value = text;
  }
  async remove() {
    const had = this.value !== null;
    this.value = null;
    return had;
  }
}

type Task = Record<string, unknown> & { id: string };
const task = (id: string, over: Partial<Task> = {}): Task => ({
  id,
  content: `PLANTED task words ${id}`,
  description: 'PLANTED description',
  project_id: 'P1',
  section_id: null,
  parent_id: null,
  labels: [],
  priority: 1,
  due: null,
  deadline: null,
  checked: false,
  is_deleted: false,
  child_order: 1,
  added_by_uid: '99',
  ...over,
});
const due = (date: string, recurring = false) => ({
  date,
  timezone: null,
  string: recurring ? 'every week' : date,
  lang: 'en',
  is_recurring: recurring,
});

/**
 * Todoist's API v1 in the shapes of its docs: two lists a page of 2 at a time (whatever `limit`
 * asks), a task read, and a close that moves a repeating task a week on. Records every request.
 */
function fakeTodoist() {
  const projects = [
    { id: 'P2', name: 'PLANTED project', parent_id: null, child_order: 2, is_archived: false },
    { id: 'P1', name: 'Inbox', inbox_project: true, parent_id: null, child_order: 9 },
    { id: 'P3', name: 'Old', parent_id: null, child_order: 1, is_archived: true },
  ];
  const tasks: Task[] = [
    task('T1', {
      due: due('2026-11-30'),
      priority: 4,
      labels: ['Urgent', ' PLANTED\nlabel ', 'Urgent'],
    }),
    task('T2', { project_id: 'P2', due: due('2026-12-02', true), labels: ['short'] }),
    task('T3', { project_id: 'P2', parent_id: 'T2' }),
    task('T4', { project_id: 'P3' }),
    task('T5', { due: due('next week, maybe') }),
  ];
  const requests: { method: string; path: string; auth: string | null }[] = [];
  let refuse: { path: RegExp; status: number } | null = null;
  const page = (list: object[], url: URL) => {
    const at = Number(url.searchParams.get('cursor') ?? 0);
    return {
      results: list.slice(at, at + 2),
      next_cursor: at + 2 < list.length ? String(at + 2) : null,
    };
  };
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const fetch = async (raw: string, init: RequestInit) => {
    const url = new URL(raw);
    const method = init.method ?? 'GET';
    const path = url.pathname.replace('/api/v1', '');
    requests.push({ method, path, auth: new Headers(init.headers).get('authorization') });
    expect(url.origin).toBe('https://api.todoist.com');
    expect(init.redirect).toBe('error');
    if (refuse?.path.test(path))
      return json(
        { error: 'no', error_tag: 'UNAUTHORIZED', http_code: refuse.status },
        refuse.status,
      );
    if (method === 'GET' && path === '/projects') return json(page(projects, url));
    if (method === 'GET' && path === '/tasks') return json(page(tasks, url));
    const one = /^\/tasks\/(\w+)(\/close)?$/.exec(path);
    const t = tasks.find((x) => x.id === one?.[1]);
    if (!one || !t) return json({ error: 'Task not found', error_tag: 'NOT_FOUND' }, 404);
    if (method === 'GET' && !one[2]) return json(t);
    if (method === 'POST' && one[2]) {
      const d = t.due as { date: string; is_recurring: boolean } | null;
      if (d?.is_recurring) d.date = '2026-12-09';
      else tasks.splice(tasks.indexOf(t), 1);
      return new Response(null, { status: 204 });
    }
    return json({ error_tag: 'INVALID' }, 400);
  };
  return {
    fetch,
    tasks,
    requests,
    closes: () => requests.filter((r) => r.method === 'POST').map((r) => r.path),
    refuse: (path: RegExp, status: number) => {
      refuse = { path, status };
    },
  };
}

// ---- the harness ------------------------------------------------------------------------

let db: string;
let cleanup: () => void;
let keychain: MemoryKeychain;
let todoist: ReturnType<typeof fakeTodoist>;
let app: TestDashboard | undefined;
beforeEach(() => {
  const t = tempStore();
  db = t.path;
  cleanup = t.cleanup;
  keychain = new MemoryKeychain();
  todoist = fakeTodoist();
});
afterEach(async () => {
  await app?.close();
  app = undefined;
  cleanup();
});

const io = (): Partial<TodoistIo> => ({
  keychain,
  fetch: todoist.fetch,
  ask: async () => TOKEN,
  interrupt: () => ({ signal: new AbortController().signal, stop: () => {} }),
});

async function cli(args: string[], over: Partial<TodoistIo> = {}) {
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
    now: () => NOW,
    width: 120,
    todoist: { ...io(), ...over },
  } satisfies Partial<Io>);
  outputs.push(stdout, stderr);
  return { code, stdout, stderr, json: () => JSON.parse(stdout) };
}

function connected() {
  keychain.value = JSON.stringify({ v: 1, token: TOKEN, connectedAt: '2026-11-20T09:00:00.000Z' });
}

function rows() {
  const store = openStore(db);
  try {
    const items = storedItems(store).filter((i) => i.source === 'todoist-tasks');
    const changes = store.sqlite
      .prepare<[], { fields: string }>('SELECT fields FROM changes')
      .all();
    return { items, changes: JSON.stringify(changes) };
  } finally {
    store.close();
  }
}

// ---- tests ------------------------------------------------------------------------------

describe('the todoist-tasks collector', () => {
  it('lists the open tasks of active projects, every page, keeping only what the section shows', async () => {
    connected();
    const r = await cli(['sync', 'todoist-tasks', '--json']);
    expect(r.json().results[0]).toMatchObject({ ok: true, seen: 4 });
    // 2 pages of projects, 3 of tasks, the two lists side by side; the token in the header,
    // nothing but these two lists.
    expect(todoist.requests.map((q) => `${q.method} ${q.path}`).sort()).toEqual([
      'GET /projects',
      'GET /projects',
      'GET /tasks',
      'GET /tasks',
      'GET /tasks',
    ]);
    expect(new Set(todoist.requests.map((q) => q.auth))).toEqual(new Set([`Bearer ${TOKEN}`]));
    const byId = Object.fromEntries(rows().items.map((i) => [i.id.split(':')[2], i]));
    // T4 is in an archived project.
    expect(Object.keys(byId).sort()).toEqual(['T1', 'T2', 'T3', 'T5']);
    expect(byId.T1).toMatchObject({
      kind: 'personal_task',
      title: 'PLANTED task words T1',
      url: 'https://app.todoist.com/app/task/T1',
      // The Inbox first in the sidebar; every label, as one line, once.
      data: {
        taskId: 'T1',
        project: 'Inbox',
        projectOrder: 0,
        due: '2026-11-30',
        // The API's 4 is p1.
        priority: 1,
        labels: ['Urgent', 'PLANTED label'],
      },
    });
    expect(byId.T2?.data).toMatchObject({
      project: 'PLANTED project',
      projectOrder: 1,
      priority: 4,
    });
    // A due date in a shape not known is said, not guessed.
    expect(byId.T5?.data.due).toBeNull();
    expect(r.json().results[0].warnings).toEqual([expect.stringMatching(/due date/)]);
    // Nothing else of the task is kept: no description or who made it.
    expect(JSON.stringify(rows().items)).not.toMatch(/PLANTED description|added_by/);
  });

  it('forgets a task’s words when it is done, and every task once disconnected; never in changes', async () => {
    connected();
    // Connected, the answer never says off, even once no task is left (→ Todoist goes by it).
    expect((await cli(['sync', 'todoist-tasks', '--json'])).json().results[0].off).toBeUndefined();
    todoist.tasks.splice(0, 1);
    // A label renamed on a task still open: changed on the row, never in the change log.
    Object.assign(todoist.tasks[0] as Task, { labels: ['short', 'PLANTED label renamed'] });
    await cli(['sync', 'todoist-tasks']);
    const gone = rows().items.find((i) => i.id.endsWith(':T1'));
    expect(gone).toMatchObject({ title: '', data: { project: null, labels: [] } });
    expect(gone?.goneAt).not.toBeNull();

    const r = await cli(['todoist', 'disconnect']);
    expect(r.code).toBe(0);
    expect(keychain.value).toBeNull();
    expect(r.stdout).toMatch(/Forgot the 3 Todoist tasks/);
    const after = rows();
    expect(after.items.every((i) => i.goneAt !== null && i.title === '')).toBe(true);
    for (const w of WORDS) expect(JSON.stringify(after), w).not.toContain(w);
    for (const w of WORDS) expect(after.changes, w).not.toContain(w);
    const off = (await cli(['sync', 'todoist-tasks', '--json'])).json().results[0];
    expect(off).toMatchObject({ ok: true, off: true });
  });

  it.each([
    ['Todoist refuses the token', () => todoist.refuse(/^\/tasks$/, 401)],
    ['Todoist fails', () => todoist.refuse(/^\/projects$/, 500)],
  ])('%s: the sync fails saying so, and the tasks stay as they were', async (_n, setup) => {
    connected();
    await cli(['sync', 'todoist-tasks']);
    setup();
    const r = await cli(['sync', 'todoist-tasks', '--json']);
    expect(r.code).toBe(1);
    expect(r.json().results[0].error).toMatch(/Todoist/);
    expect(rows().items.filter((i) => i.goneAt === null)).toHaveLength(4);
  });

  it('never marks a task gone when Todoist listed more than it read', async () => {
    connected();
    await cli(['sync', 'todoist-tasks']);
    // Every page says there is another: the list is never read to its end.
    const fetch = todoist.fetch;
    const endless = async (url: string, init: RequestInit) => {
      const res = await fetch(url, init);
      if (!url.includes('/tasks?')) return res;
      return new Response(JSON.stringify({ results: [], next_cursor: 'again' }));
    };
    const r = await cli(['sync', 'todoist-tasks', '--json'], { fetch: endless });
    expect(r.json().results[0]).toMatchObject({
      ok: true,
      gone: 0,
      warnings: [expect.any(String)],
    });
    expect(rows().items.filter((i) => i.goneAt === null)).toHaveLength(4);
  });
});

describe('cockpit todoist connect', () => {
  it('keeps the token only in the Keychain, after Todoist takes it', async () => {
    const r = await cli(['todoist', 'connect']);
    expect(r.code).toBe(0);
    expect(todoist.requests).toEqual([
      { method: 'GET', path: '/projects', auth: `Bearer ${TOKEN}` },
    ]);
    expect(JSON.parse(keychain.value as string)).toEqual({
      v: 1,
      token: TOKEN,
      connectedAt: NOW.toISOString(),
    });
    expect((await cli(['todoist', 'status', '--json'])).json()).toEqual({
      version: 3,
      ok: true,
      connected: true,
      connectedAt: NOW.toISOString(),
    });
  });

  it('stores nothing when Todoist refuses the token', async () => {
    todoist.refuse(/projects/, 401);
    const r = await cli(['todoist', 'connect']);
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/Todoist/);
    expect(keychain.value).toBeNull();
  });
});

describe('Tick done', () => {
  const T1 = 'todoist-tasks:personal_task:T1';
  const T2 = 'todoist-tasks:personal_task:T2';

  async function world() {
    connected();
    await cli(['sync', 'todoist-tasks']);
    app = testDashboard(
      db,
      fakeRunner(() => ({ stdout: '', stderr: '', code: 0 })),
      {
        now: () => NOW,
        todoist: io(),
      },
    );
    return app;
  }

  it('reads the task again, closes that one task, then reads the list again', async () => {
    const a = await world();
    todoist.requests.length = 0;
    expect(await a.handle('todoist.close', { id: T1, due: '2026-11-30' })).toMatchObject({
      ok: true,
      close: { outcome: 'closed' },
    });
    expect(todoist.requests.map((q) => `${q.method} ${q.path}`).slice(0, 2)).toEqual([
      'GET /tasks/T1',
      'POST /tasks/T1/close',
    ]);
    expect(todoist.closes()).toEqual(['/tasks/T1/close']);
    // The list read again at once: the row is gone, its words with it.
    expect(rows().items.find((i) => i.id === T1)).toMatchObject({ title: '' });
    // Only the id and the date went on the worker's command line: never the task's words.
    for (const w of WORDS) expect(a.cockpitCalls.flat().join(' ')).not.toContain(w);
  });

  it('closes a repeating task once, however often it is asked with the date it showed', async () => {
    const a = await world();
    const tick = { id: T2, due: '2026-12-02' };
    expect(await a.handle('todoist.close', tick)).toMatchObject({ close: { outcome: 'closed' } });
    // A second click, or a retry, with the date the row showed: Todoist moved it a week on.
    expect(await a.handle('todoist.close', tick)).toMatchObject({ close: { outcome: 'dropped' } });
    expect(todoist.closes()).toEqual(['/tasks/T2/close']);
  });

  it.each([
    ['the row showed another due date', { due: '2026-12-01' }, () => {}],
    ['it is no longer listed', { id: 'todoist-tasks:personal_task:T9' }, () => {}],
    [
      'it was done elsewhere',
      {},
      () => {
        todoist.tasks.splice(0, 1);
      },
    ],
  ])('closes nothing when %s', async (_n, input, setup) => {
    const a = await world();
    setup();
    expect(await a.handle('todoist.close', { id: T1, due: '2026-11-30', ...input })).toMatchObject({
      ok: true,
      close: { outcome: 'dropped', reason: expect.any(String) },
    });
    expect(todoist.closes()).toEqual([]);
  });

  it('says so when Todoist refuses the close, and closes on a retry', async () => {
    const a = await world();
    todoist.refuse(/close$/, 503);
    const r = await a.handle('todoist.close', { id: T1, due: '2026-11-30' });
    expect(r).toMatchObject({ ok: false, error: { code: 'close_failed', message: /Todoist/ } });
    todoist.refuse(/^$/, 0);
    expect(await a.handle('todoist.close', { id: T1, due: '2026-11-30' })).toMatchObject({
      close: { outcome: 'closed' },
    });
  });
});
