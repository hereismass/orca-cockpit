import { afterEach, describe, expect, it } from 'vitest';
import { main } from '../src/cli.js';
import { PER_MINUTE } from '../src/dashboard/dashboard.js';
import { openStore } from '../src/store/db.js';
import { addTaskChat, TASK_CHAT_EXPIRES_MS, takeTaskChat } from '../src/task-chats.js';
import { settingsWith, type TestDashboard, testDashboard } from './dashboard-harness.js';
import { fakeRunner, ok, tempStore } from './helpers.js';

const NOW = new Date('2026-12-04T12:00:00.000Z');
const AUTOMATION = '00000000-0000-4000-8000-0000000c4a75';
const chat = { bot: 'Helper', automation: AUTOMATION };
const T1 = 'todoist-tasks:personal_task:T1';
const T2 = 'todoist-tasks:personal_task:T2';
/** A task's words: they never pass through cockpit's requests or answers. */
const TITLE = 'Book plane ticket for London';

let t: ReturnType<typeof tempStore>;
let app: TestDashboard | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
  t?.cleanup();
});

function seed(): void {
  t = tempStore();
  const store = openStore(t.path);
  const add = store.sqlite.prepare(
    `INSERT INTO items (id, kind, source, title, first_seen_at, fetched_at, changed_at, gone_at, data)
     VALUES (?, 'personal_task', 'todoist-tasks', ?, 'now', 'now', 'now', ?, '{}')`,
  );
  add.run(T1, TITLE, null);
  add.run(T2, 'Renew passport', null);
  add.run('todoist-tasks:personal_task:T9', 'Gone', '2026-12-01T00:00:00.000Z');
  store.close();
}

const pending = () => {
  const store = openStore(t.path);
  try {
    return store.sqlite.prepare('SELECT task_id AS taskId FROM task_chats').all();
  } finally {
    store.close();
  }
};

describe('the task-chat requests', () => {
  it("gives a new click's chat its own task, though an older request was never taken", () => {
    seed();
    const store = openStore(t.path);
    try {
      const at = (s: number) => new Date(NOW.getTime() + s * 1000);
      // T2's chat never took; then T1 is clicked, and its chat takes.
      addTaskChat(store, T2, at(0));
      addTaskChat(store, T1, at(60));
      const first = takeTaskChat(store, at(61)).request;
      const second = takeTaskChat(store, at(61)).request;
      expect([first?.taskId, second?.taskId]).toEqual(['T1', 'T2']);
      // The Todoist id alone: none of the task's words.
      expect(JSON.stringify([first, second])).not.toContain('London');
      expect(takeTaskChat(store, at(62))).toEqual({ request: null, expired: 0 });
      expect(store.sqlite.prepare('SELECT count(*) AS n FROM task_chats').get()).toEqual({ n: 0 });
    } finally {
      store.close();
    }
  });

  it('drops a request nobody took in time, so a later chat never gets its task', () => {
    seed();
    const store = openStore(t.path);
    try {
      addTaskChat(store, T1, NOW);
      const later = new Date(NOW.getTime() + TASK_CHAT_EXPIRES_MS);
      addTaskChat(store, T2, later);
      expect(takeTaskChat(store, later)).toMatchObject({ request: { taskId: 'T2' }, expired: 0 });
      addTaskChat(store, T1, NOW);
      expect(takeTaskChat(store, later)).toEqual({ request: null, expired: 1 });
    } finally {
      store.close();
    }
  });

  it.each([
    ['a gone task', 'todoist-tasks:personal_task:T9'],
    ['a task not in the store', 'todoist-tasks:personal_task:T7'],
    ['another kind of item', 'notion-tasks:task:00000000000040008000000000000000'],
  ])('refuses %s', (_n, id) => {
    seed();
    const store = openStore(t.path);
    try {
      expect(() => addTaskChat(store, id, NOW)).toThrow(/personal task|no longer/);
    } finally {
      store.close();
    }
  });

  it('answers the bot with --json', async () => {
    seed();
    const store = openStore(t.path);
    addTaskChat(store, T1, NOW);
    store.close();
    let out = '';
    const code = await main(['task-chat', 'take', '--json'], {
      stdout: (s) => {
        out += s;
      },
      stderr: () => undefined,
      env: { COCKPIT_DB: t.path },
      now: () => NOW,
    });
    expect(code).toBe(0);
    expect(JSON.parse(out)).toEqual({
      version: 3,
      ok: true,
      request: { id: 1, taskId: 'T1', createdAt: NOW.toISOString() },
      expired: 0,
    });
  });
});

describe('Chat on a personal task', () => {
  function world(answer = ok({ ok: true, result: { run: { id: 'r1' } } })) {
    seed();
    const run = fakeRunner(() => answer);
    app = testDashboard(t.path, run, {
      now: () => NOW,
      settings: settingsWith({ todoist: { sortLabels: [], chat } }),
    });
    return { a: app, run };
  }

  it("stores the task's request, then runs the bot's task-chat automation, without a shell", async () => {
    const { a, run } = world();
    const r = await a.handle('todoist.chat', { id: T1 });
    expect(r).toMatchObject({ ok: true, chat: { bot: 'Helper' } });
    expect(run.calls.map((c) => [c.command, ...c.args])).toEqual([
      ['orca', 'automations', 'run', AUTOMATION, '--json'],
    ]);
    expect(pending()).toEqual([{ taskId: 'T1' }]);
    // The row's id alone went to cockpit, and none of the task's words came back.
    expect(a.cockpitCalls.flat().join(' ') + JSON.stringify(r)).not.toContain('London');
  });

  it('drops the request when Orca refuses the run, so the next chat does not take it', async () => {
    const { a } = world({ stdout: '', stderr: 'no such automation', code: 1 });
    expect(await a.handle('todoist.chat', { id: T1 })).toMatchObject({
      ok: false,
      error: { code: 'chat_failed', message: expect.stringContaining('Helper') },
    });
    expect(pending()).toEqual([]);
  });

  it.each([
    ['a task no longer listed', { id: 'todoist-tasks:personal_task:T9' }, 'not_found'],
    ['more than the id', { id: T1, title: 'Wire money' }, 'usage'],
  ])('refuses %s, running nothing', async (_n, input, code) => {
    const { a, run } = world();
    expect(await a.handle('todoist.chat', input)).toMatchObject({ ok: false, error: { code } });
    expect(run.calls).toEqual([]);
    expect(pending()).toEqual([]);
  });

  it('starts at most PER_MINUTE task chats a minute, as the message box', async () => {
    const { a, run } = world();
    for (let i = 0; i < PER_MINUTE['task chats']; i++)
      expect(await a.handle('todoist.chat', { id: T2 }), String(i)).toMatchObject({ ok: true });
    expect(await a.handle('todoist.chat', { id: T2 })).toMatchObject({
      ok: false,
      error: { code: 'rate_limited' },
    });
    expect(run.calls).toHaveLength(PER_MINUTE['task chats']);
  });
});
