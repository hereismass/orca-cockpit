import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { itemId, notionTasks } from '../src/collectors/notion-tasks.js';
import type { Json } from '../src/lib/json.js';
import type { NotionDeps } from '../src/notion/api.js';
import { pageUrl, REQUEST_GAP_MS } from '../src/notion/query.js';
import { pullRequest } from '../src/notion/schema.js';
import { defaultSettings, type TaskSetting } from '../src/settings.js';
import { openStore, type Store } from '../src/store/db.js';
import { syncOne } from '../src/sync/engine.js';
import { fakeRunner, storedItems, tempStore } from './helpers.js';
import {
  type Db,
  DS_A,
  DS_B,
  DS_C,
  DS_PR,
  DS_PROJ,
  fakeNotion,
  keychain,
  NOW,
  OWNER,
  P,
  readyBoard,
  SETTINGS,
  schema,
  status,
  type Task,
  TOKEN,
  TOKEN_2,
  task,
} from './notion-fake.js';

/** The Notion tasks collector against an invented Notion (`notion-fake.ts`). */

let store: Store;
let cleanup: () => void;
let dir: string;
beforeEach(() => {
  const t = tempStore();
  cleanup = t.cleanup;
  dir = dirname(t.path);
  store = openStore(t.path);
});
afterEach(() => {
  store.close();
  cleanup();
});

function deps(
  notion: ReturnType<typeof fakeNotion>,
  tasks: TaskSetting[] = SETTINGS,
  internal = false,
  ignored: string[] = [],
) {
  const sleeps: number[] = [];
  const nd: NotionDeps = {
    fetch: notion.fetch,
    keychain: keychain(internal),
    lockPath: join(dir, 'notion-token.lock'),
    now: () => NOW,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  };
  return {
    sleeps,
    deps: {
      db: store.sqlite,
      run: fakeRunner(() => {
        throw new Error('the Notion collector runs no command');
      }),
      env: {},
      now: () => NOW,
      settings: () => ({ ...defaultSettings(), tasks, ignored }),
      notion: () => nd,
    },
  };
}

const present = () => storedItems(store).filter((r) => r.goneAt === null && r.kind === 'task');
const titles = () =>
  present()
    .map((r) => r.title)
    .sort();

/** A pull request the owner is asked to review, as `github-prs` stores it (invented). */
function toReview(url: string, gone = false) {
  const m = /github\.com\/(.+)\/pull\/(\d+)$/.exec(url) as RegExpExecArray;
  const at = NOW.toISOString();
  store.sqlite
    .prepare(`INSERT INTO items
    (id, source, kind, title, url, state, first_seen_at, fetched_at, changed_at, gone_at, data)
    VALUES (@id, 'github-prs', 'pr_to_review', 'A pull request', @url, 'open', @at, @at, @at, @gone, @data)
    ON CONFLICT (id) DO UPDATE SET gone_at = excluded.gone_at`)
    .run({
      id: `github-prs:pr_to_review:${m[1]}#${m[2]}`,
      url,
      at,
      gone: gone ? at : null,
      data: JSON.stringify({ repo: m[1], number: Number(m[2]) }),
    });
}

/** A schema with `first` listed before the usual properties, and `over` after them. */
function withFirst(first: Record<string, Json>, over: Record<string, Json>): Json {
  const s = schema(over);
  return { ...s, properties: { ...first, ...(s.properties as Json) } };
}

describe('notion-tasks collector', () => {
  it('lists open tasks assigned to the owner: To-do and In progress, not Complete, not others’', async () => {
    const notion = fakeNotion({
      [DS_A]: {
        schema: schema(),
        tasks: [
          task('Write the legend', 'Not started', { uid: 12 }),
          task('Tune the cache', 'In review', { uid: 13, edited: '2026-11-27T09:00:00.000Z' }),
          task('Shipped thing', 'Done'),
          task('Dropped thing', 'Dropped'),
          task('Someone else’s', 'In progress', { mine: false }),
        ],
      },
      [DS_B]: { schema: schema({ ID: null }), tasks: [task('Plan the launch', 'Ready')] },
    });
    const out = await syncOne(deps(notion).deps, notionTasks);
    expect(out).toMatchObject({ ok: true, seen: 3, appeared: 3, warnings: [] });
    expect(titles()).toEqual(['Plan the launch', 'Tune the cache', 'Write the legend']);
    const cache = present().find((r) => r.title === 'Tune the cache');
    const id = cache?.id.split(':')[2] as string;
    expect(cache).toMatchObject({
      source: 'notion-tasks',
      kind: 'task',
      state: 'in_progress',
      url: `https://www.notion.so/${id}`,
      sourceUpdatedAt: '2026-11-27T09:00:00.000Z',
      data: {
        database: 'Atlas',
        dataSource: DS_A,
        kind: 'work',
        status: 'In review',
        // Its board's In progress status that says review; two Complete ones: no guess.
        startedStatus: 'In progress',
        reviewStatus: 'In review',
        doneStatus: null,
        taskId: 'AT-13',
        prs: [],
        prFields: [{ id: P.ghRel, empty: true }],
        mine: true,
      },
    });
    // Nothing else: the person, the notes, Notion's own address (with the title in it).
    expect(Object.keys(cache?.data ?? {}).sort()).toEqual(
      [
        'database',
        'dataSource',
        'kind',
        'mine',
        'prs',
        'prFields',
        'status',
        'startedStatus',
        'reviewStatus',
        'doneStatus',
        'taskId',
      ].sort(),
    );
    expect(JSON.stringify(present())).not.toMatch(/never stored|someone|app\.notion\.com/);
    // A database without a unique ID property: no task id.
    expect(present().find((r) => r.title === 'Plan the launch')?.data.taskId).toBeNull();
    expect(present().find((r) => r.title === 'Write the legend')?.state).toBe('to_do');
  });

  it('asks only for the properties it stores, and filters on the open statuses by name', async () => {
    const notion = fakeNotion({ [DS_A]: { schema: schema(), tasks: [] } });
    await syncOne(deps(notion, [SETTINGS[0] as TaskSetting]).deps, notionTasks);
    const query = notion.calls.find((c) => c.path.endsWith('/query'));
    expect(query?.query.getAll('filter_properties').sort()).toEqual(
      [P.title, P.status, P.uid, P.ghRel].map(decodeURIComponent).sort(),
    );
    expect(query?.body).toEqual({
      filter: {
        and: [
          { property: P.assigned, people: { contains: OWNER } },
          {
            or: ['Not started', 'Ready', 'In progress', 'In review'].map((name) => ({
              property: P.status,
              status: { equals: name },
            })),
          },
        ],
      },
      page_size: 100,
    });
    // Only reads: who connected cockpit, the structure (GET) and the query.
    expect(notion.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'GET /v1/users/me',
      `GET /v1/data_sources/${DS_A}`,
      `POST /v1/data_sources/${DS_A}/query`,
    ]);
  });

  it('pages through results, one request after another, and says how many requests it made', async () => {
    const many = Array.from({ length: 5 }, (_, i) => task(`Task ${i}`, 'Ready'));
    const notion = fakeNotion({
      [DS_A]: { schema: schema(), tasks: many },
      [DS_B]: { schema: schema(), tasks: [] },
    });
    const { deps: d, sleeps } = deps(notion);
    const out = await syncOne(d, notionTasks);
    expect(out).toMatchObject({ ok: true, seen: 5 });
    // The owner; Atlas: its structure, then 3 pages of 2; Beacon: its structure, then 1 query.
    expect(notion.calls.map((c) => c.method)).toEqual([
      'GET',
      'GET',
      'POST',
      'POST',
      'POST',
      'GET',
      'POST',
    ]);
    // Spaced out: at most about 3 a second.
    expect(sleeps).toEqual(Array(6).fill(REQUEST_GAP_MS));
  });

  it('reads the pull request each task links to: the related page’s GitHub address, or a url property', async () => {
    const pr1 = 'dddddddd-1111-4111-8111-000000000001';
    const pr2 = 'dddddddd-1111-4111-8111-000000000002';
    const gone = 'dddddddd-1111-4111-8111-000000000003';
    const notOnGithub = 'dddddddd-1111-4111-8111-000000000004';
    const notion = fakeNotion(
      {
        [DS_A]: {
          schema: schema(),
          tasks: [
            task('Linked once', 'In progress', { rel: [pr1] }),
            task('Only an unreadable PR', 'Ready', { rel: [gone] }),
            task('Linked twice', 'Ready', { rel: [pr2, pr1, gone, notOnGithub] }),
          ],
        },
        [DS_B]: {
          schema: schema({
            'Github PR': { id: P.ghUrl, name: 'Github PR', type: 'url', url: {} },
            'GitHub Pull Requests': {
              id: P.ghRel,
              name: 'GitHub Pull Requests',
              type: 'relation',
              relation: {},
            },
          }),
          tasks: [
            task('By address', 'Ready', { url: 'https://github.com/acme/web/pull/42' }),
            task('By a bad address', 'Ready', {
              url: 'https://github.com.evil.example/a/b/pull/1',
            }),
          ],
        },
      },
      {
        [pr1]: 'https://github.com/acme/widgets/pull/10',
        [pr2]: 'https://github.com/Acme/Widgets/pull/11',
        [gone]: 404,
        [notOnGithub]: 'https://example.com/acme/widgets/pull/12',
      },
    );
    const out = await syncOne(deps(notion).deps, notionTasks);
    expect(out).toMatchObject({ ok: true, seen: 5 });
    const prsOf = (title: string) =>
      ((present().find((r) => r.title === title)?.data.prs ?? []) as { id: string }[]).map(
        (p) => p.id,
      );
    expect(prsOf('Linked once')).toEqual(['acme/widgets#10']);
    expect(prsOf('Linked twice')).toEqual(['Acme/Widgets#11', 'acme/widgets#10']);
    expect(prsOf('By address')).toEqual(['acme/web#42']);
    expect(prsOf('By a bad address')).toEqual([]);
    expect(present().find((r) => r.title === 'Only an unreadable PR')?.data).toMatchObject({
      prs: [],
      prFields: [{ id: P.ghRel, empty: false }],
    });
    expect(present().find((r) => r.title === 'Linked once')?.data.prs).toEqual([
      {
        id: 'acme/widgets#10',
        repo: 'acme/widgets',
        number: 10,
        url: 'https://github.com/acme/widgets/pull/10',
        page: pr1.replace(/-/g, ''),
      },
    ]);
    // Each pull request page read once in a sync, however many tasks link to it.
    const pageReads = () =>
      notion.calls.filter((c) => c.path.startsWith('/v1/pages/')).map((c) => c.path);
    expect(pageReads().sort()).toEqual(
      [pr1, pr2, gone, notOnGithub].map((id) => `/v1/pages/${id}`).sort(),
    );
    // And once for good: the next sync reads only the pages that named no pull request.
    notion.calls.length = 0;
    await syncOne(deps(notion).deps, notionTasks);
    expect(pageReads().sort()).toEqual([gone, notOnGithub].map((id) => `/v1/pages/${id}`).sort());
    expect(prsOf('Linked twice')).toEqual(['Acme/Widgets#11', 'acme/widgets#10']);
    expect(JSON.stringify(present())).not.toContain('A pull request');
  });

  it('does not forget a hidden PR relation when another PR field remains visible', async () => {
    const url = { id: P.ghUrl, type: 'url', name: 'GitHub Pull Requests', url: {} };
    const board = {
      schema: schema({ 'GitHub Pull Requests': url }),
      tasks: [task('Plan', 'Ready')],
    };
    const read = () =>
      syncOne(deps(fakeNotion({ [DS_A]: board }), SETTINGS.slice(0, 1)).deps, notionTasks);
    expect(await read()).toMatchObject({ ok: true });
    expect(present()[0]?.data.prFields).toEqual([
      { id: P.ghUrl, empty: true },
      { id: P.ghRel, empty: true },
    ]);
    board.schema = schema({ 'Github PR': null, 'GitHub Pull Requests': url });
    board.tasks = [task('Another ticket', 'Ready')];
    expect(await read()).toMatchObject({ ok: true });
    expect(present()[0]?.data.prFields).toEqual([
      { id: P.ghUrl, empty: true },
      { id: P.ghRel, empty: false },
    ]);
  });

  it('says a board has no pull request link only when its settings say so, never from what Notion shows', async () => {
    const noLink = { schema: schema({ 'Github PR': null }), tasks: [task('Mine', 'Ready')] };
    const sync = (names: Partial<TaskSetting>) =>
      syncOne(
        deps(fakeNotion({ [DS_A]: noLink }), [{ ...(SETTINGS[0] as TaskSetting), ...names }]).deps,
        notionTasks,
      );
    // No link in the schema: Notion may be hiding one, so nothing is said.
    await sync({});
    expect(present()[0]?.data.noPrLink).toBeUndefined();
    // A named link the board lacks: still nothing.
    await sync({ prLink: 'Pull request' });
    expect(present()[0]?.data.noPrLink).toBeUndefined();
    expect(await sync({ prLink: false })).toMatchObject({ ok: true, warnings: [] });
    expect(present()[0]?.data).toMatchObject({ prFields: [], noPrLink: true });
  });

  it('fails a database it cannot read, naming it and why, and keeps the others', async () => {
    const noInProgress = {
      ...status(),
      status: {
        options: [{ id: 'o1', name: 'Open' }],
        groups: [{ id: 'g1', name: 'To-do', option_ids: ['o1'] }],
      },
    };
    const cases: [Partial<Db>, RegExp, Partial<TaskSetting>?][] = [
      [{ schema: schema({ 'Assigned To': null }) }, /"Assigned To".*"assignee"/],
      [
        { schema: schema() },
        /"Notes" property is a rich_text, not a people property.*"assignee"/,
        { assignee: 'Notes' },
      ],
      [{ schema: schema({ Status: null }) }, /it has no status property/],
      [{ schema: schema({ Name: null }) }, /it has no title property/],
      [
        { schema: schema({ Status: noInProgress }) },
        /its status property "Status" has no "in progress" group/,
      ],
      [
        { refuse: 400 },
        /Notion refused to list the tasks assigned to you \(Notion answered HTTP 400 \(validation_error\).*Read user information without email addresses/,
      ],
    ];
    for (const [broken, why, names] of cases) {
      const notion = fakeNotion({
        [DS_A]: { schema: schema(), tasks: [task('Hidden', 'Ready')], ...broken },
        [DS_B]: { schema: schema(), tasks: [task('Shown', 'Ready')] },
      });
      const settings = [{ ...(SETTINGS[0] as TaskSetting), ...names }, ...SETTINGS.slice(1)];
      const out = await syncOne(deps(notion, settings).deps, notionTasks);
      expect(out.ok).toBe(true);
      expect(out.warnings, String(why)).toEqual([expect.stringMatching(/^Atlas: /)]);
      expect(out.warnings[0]).toMatch(why);
      expect(titles()).toEqual(['Shown']);
    }
  });

  it('finds a status property by type, whatever its name', async () => {
    const notion = fakeNotion({
      [DS_A]: {
        schema: schema({ Status: status('stats') }),
        tasks: [task('Named oddly', 'In progress')],
      },
    });
    await syncOne(deps(notion, [SETTINGS[0] as TaskSetting]).deps, notionTasks);
    expect(titles()).toEqual(['Named oddly']);
  });

  it('keeps a failed database’s tasks as they were, and marks the rest gone as they leave', async () => {
    const keep = task('Kept while Beacon fails', 'Ready');
    const done = task('Will be done', 'In progress');
    const reassigned = task('Will be reassigned', 'Ready');
    const deleted = task('Will be deleted', 'Ready');
    const a: Db = { schema: schema(), tasks: [done, reassigned, deleted] };
    const b: Db = { schema: schema(), tasks: [keep] };
    await syncOne(deps(fakeNotion({ [DS_A]: a, [DS_B]: b })).deps, notionTasks);
    expect(present()).toHaveLength(4);

    done.status = 'Done';
    reassigned.mine = false;
    a.tasks = a.tasks.filter((t) => t !== deleted);
    b.schema = 'fail';
    const out = await syncOne(deps(fakeNotion({ [DS_A]: a, [DS_B]: b })).deps, notionTasks);
    expect(out).toMatchObject({ ok: true, gone: 3 });
    expect(out.warnings[0]).toMatch(
      /^Beacon: Notion answered HTTP 500.*its tasks are as of its last sync$/,
    );
    expect(titles()).toEqual(['Kept while Beacon fails']);
  });

  it.each([
    ['another board', [SETTINGS[1] as TaskSetting], ['Atlas one', 'Beacon two']],
    ['no board', [], ['Atlas one', 'Beacon one']],
  ])(
    'keeps the tasks of a board left out for an error in the settings, with %s read',
    async (_, read, kept) => {
      const a: Db = { schema: schema(), tasks: [task('Atlas one', 'Ready')] };
      const b: Db = { schema: schema(), tasks: [task('Beacon one', 'Ready')] };
      await syncOne(deps(fakeNotion({ [DS_A]: a, [DS_B]: b })).deps, notionTasks);
      b.tasks = [task('Beacon two', 'Ready')];
      const notion = fakeNotion({ [DS_A]: a, [DS_B]: b });
      const out = await syncOne(deps(notion, read, false, ['tasks']).deps, notionTasks);
      expect(out.ok).toBe(true);
      expect(titles()).toEqual(kept);
    },
  );

  it('forgets a gone task’s title, and never writes a title to the change log', async () => {
    const t = task('Secret plans', 'Ready');
    const a: Db = { schema: schema(), tasks: [t] };
    const one = [SETTINGS[0] as TaskSetting];
    await syncOne(deps(fakeNotion({ [DS_A]: a }), one).deps, notionTasks);
    t.title = 'Secret plans, renamed';
    await syncOne(deps(fakeNotion({ [DS_A]: a }), one).deps, notionTasks);
    a.tasks = [];
    await syncOne(deps(fakeNotion({ [DS_A]: a }), one).deps, notionTasks);
    const row = storedItems(store)[0];
    expect(row?.goneAt).not.toBeNull();
    expect(row?.title).toBe('');
    expect(row?.data).toMatchObject({ database: 'Atlas', status: 'Ready' });
    expect(JSON.stringify(store.sqlite.prepare('SELECT * FROM changes').all())).not.toContain(
      'Secret',
    );
  });

  it('fails as a whole when every database fails, or when Notion is not connected', async () => {
    const out = await syncOne(
      deps(
        fakeNotion({ [DS_A]: { schema: 404, tasks: [] }, [DS_B]: { schema: 'fail', tasks: [] } }),
      ).deps,
      notionTasks,
    );
    expect(out.ok).toBe(false);
    expect(out.error).toMatch(
      /^Atlas: Notion cannot find this data source.*; Beacon: Notion answered HTTP 500/,
    );

    const { deps: d } = deps(fakeNotion({}));
    const none = {
      ...d,
      notion: () => ({ ...d.notion(), keychain: { ...keychain(), read: async () => null } }),
    };
    const off = await syncOne(none, notionTasks);
    expect(off).toMatchObject({ ok: false });
    expect(off.error).toContain('not connected to Notion');
  });

  it.each([
    ['in the middle of a sync, at a database’s query', /\/query$/, false],
    // As the owner's Mac holds it today: written before internal tokens, with no `kind`.
    ['from a Keychain item with no kind', undefined, true],
  ] as [string, RegExp | undefined, boolean][])(
    'refreshes a token Notion refuses %s, once, and lists the tasks',
    async (_, refusedOn, legacy) => {
      const notion = fakeNotion(
        {
          [DS_A]: { schema: schema(), tasks: [task('After the refresh', 'Ready')] },
          [DS_B]: { schema: schema(), tasks: [task('Also', 'Ready')] },
        },
        {},
        { refused: new Set([TOKEN]), ...(refusedOn ? { refusedOn } : {}) },
      );
      const d = deps(notion).deps;
      const kc = d.notion().keychain as ReturnType<typeof keychain>;
      if (legacy) {
        const { kind: _, ...old } = JSON.parse((await kc.read()) as string);
        await kc.write(JSON.stringify(old));
      }
      const out = await syncOne(d, notionTasks);
      // Not a 401 per database: the token was refreshed and the sync started again.
      expect(out).toMatchObject({ ok: true, seen: 2, warnings: [] });
      expect(titles()).toEqual(['After the refresh', 'Also']);
      expect(notion.calls.filter((c) => c.path === '/v1/oauth/token')).toHaveLength(1);
      expect(kc.writes.at(-1)).toContain(TOKEN_2);
      expect(JSON.parse(kc.writes.at(-1) as string).kind).toBe('oauth');
    },
  );

  it('lists the tasks of the person connect found for an internal integration’s token, never asking Notion who', async () => {
    const notion = fakeNotion(
      {
        [DS_A]: {
          schema: schema(),
          tasks: [task('Mine', 'Ready'), task('Theirs', 'Ready', { mine: false })],
        },
      },
      {},
      // Notion names a workspace, not a person, for such a token.
      { owner: { type: 'workspace', workspace: true } },
    );
    const out = await syncOne(deps(notion, [SETTINGS[0] as TaskSetting], true).deps, notionTasks);
    expect(out).toMatchObject({ ok: true });
    expect(titles()).toEqual(['Mine']);
    expect(notion.count('/v1/users/me')).toBe(0);
  });

  it('fails saying why when Notion does not name the person who connected it, never listing zero tasks', async () => {
    const owned = (owner: Parameters<typeof fakeNotion>[2]) =>
      fakeNotion({ [DS_A]: { schema: schema(), tasks: [task('Mine', 'Ready')] } }, {}, owner);
    const one = [SETTINGS[0] as TaskSetting];
    // A first sync lists the task; the failures below keep it.
    await syncOne(deps(owned({}), one).deps, notionTasks);
    for (const [owner, why] of [
      [{ type: 'workspace', workspace: true }, 'a workspace, not a person'],
      [{ type: 'user', user: { object: 'user' } }, 'not given'],
      ['fail', 'Notion answered HTTP 403'],
    ] as const) {
      const notion = owned({ owner });
      const out = await syncOne(deps(notion, one).deps, notionTasks);
      expect(out.ok, why).toBe(false);
      expect(out.error, why).toContain(why);
      expect(out.error, why).toContain('Read user information without email addresses');
      expect(
        notion.calls.some((c) => c.path.endsWith('/query')),
        why,
      ).toBe(false);
      expect(titles(), why).toEqual(['Mine']);
    }
  });

  it('marks every task gone and forgets its title once Notion is not connected, or no database is configured', async () => {
    const a: Db = { schema: schema(), tasks: [task('Secret plans', 'Ready')] };
    const one = [SETTINGS[0] as TaskSetting];
    await syncOne(deps(fakeNotion({ [DS_A]: a }), one).deps, notionTasks);
    const { deps: d } = deps(fakeNotion({ [DS_A]: a }), one);
    const off = await syncOne(
      {
        ...d,
        notion: () => ({ ...d.notion(), keychain: { ...keychain(), read: async () => null } }),
      },
      notionTasks,
    );
    expect(off).toMatchObject({ ok: false, gone: 1 });
    expect(off.error).toContain('not connected to Notion');
    expect(storedItems(store).map((r) => [r.title, r.goneAt !== null])).toEqual([['', true]]);

    // Back, then the database leaves the settings.
    await syncOne(deps(fakeNotion({ [DS_A]: a }), one).deps, notionTasks);
    expect(titles()).toEqual(['Secret plans']);
    const notion = fakeNotion({});
    const none = await syncOne(deps(notion, []).deps, notionTasks);
    expect(none).toMatchObject({ ok: true, gone: 1 });
    expect(storedItems(store).map((r) => r.title)).toEqual(['']);
    expect(notion.calls).toEqual([]);
  });

  it('leaves out what it should not list or read', async () => {
    const pr1 = 'dddddddd-1111-4111-8111-000000000001';
    const broken = 'dddddddd-1111-4111-8111-000000000005';
    const notion = fakeNotion(
      {
        [DS_A]: {
          schema: withFirst(
            // Two unique IDs, the other listed first: the one named "ID" is the task's.
            { 'Old ID': { id: 'olD1', name: 'Old ID', type: 'unique_id', unique_id: {} } },
            {
              // Relations and urls not named as the link to code are never followed.
              Project: { id: 'pRoJ', name: 'Project', type: 'relation', relation: {} },
              Website: { id: 'wEbS', name: 'Website', type: 'url', url: {} },
            },
          ),
          tasks: [
            task('In the trash', 'Ready', { trashed: true }),
            task('Done since the filter ran', 'Ready', { answeredStatus: 'Done' }),
            task('A'.repeat(400), 'Ready', { uid: 5 }),
            task('Odd relation ids', 'Ready', { rel: ['not-a-page-id', pr1] }),
          ],
        },
        [DS_B]: {
          schema: schema(),
          tasks: [task('Its pull request page fails', 'Ready', { rel: [broken] })],
        },
      },
      { [pr1]: 'https://github.com/acme/widgets/pull/10', [broken]: 500 },
    );
    const out = await syncOne(deps(notion).deps, notionTasks);
    expect(titles()).toEqual([`${'A'.repeat(300)}…`, 'Odd relation ids'].sort());
    expect(present().find((r) => r.title.startsWith('AAA'))?.data.taskId).toBe('AT-5');
    const query = notion.calls.find((c) => c.path.endsWith(`${DS_A}/query`));
    expect(query?.query.getAll('filter_properties').sort()).toEqual(
      [P.title, P.status, P.uid, P.ghRel].map(decodeURIComponent).sort(),
    );
    // Only page ids are read, and only the related page's: a 500 there fails that database.
    expect(notion.calls.filter((c) => c.path.startsWith('/v1/pages/')).map((c) => c.path)).toEqual([
      `/v1/pages/${pr1}`,
      `/v1/pages/${broken}`,
    ]);
    expect(out.warnings).toEqual([
      expect.stringMatching(
        /^Beacon: Notion answered HTTP 500.*its tasks are as of its last sync$/,
      ),
    ]);
  });

  it('stops after 1000 tasks in a database, says so, and marks none of its tasks gone', async () => {
    const many = Array.from({ length: 21 }, (_, i) => task(`Task ${i}`, 'Ready'));
    const a: Db = { schema: schema(), tasks: many };
    const one = [SETTINGS[0] as TaskSetting];
    // The fake gives 2 per page: 10 pages are 20 tasks; the 21st is past the limit.
    const first = await syncOne(deps(fakeNotion({ [DS_A]: a }), one).deps, notionTasks);
    expect(first).toMatchObject({ ok: true, seen: 20 });
    expect(first.warnings).toEqual([
      'Atlas: more than 1000 open tasks; only the first were read, and none was marked gone',
    ]);
    // Still over the limit, and "Task 0" no longer among the first read: it is kept, not gone.
    a.tasks = [...many.slice(1), task('Task 21', 'Ready')];
    const second = await syncOne(deps(fakeNotion({ [DS_A]: a }), one).deps, notionTasks);
    expect(second.gone).toBe(0);
    expect(present().map((r) => r.title)).toContain('Task 0');
    expect(present()).toHaveLength(21);
  });

  it('reads a board by the names its settings give, and says which named one it lacks', async () => {
    const prPage = 'dddddddd-1111-4111-8111-0000000000b1';
    const PROJECT = '20000000-0000-4000-8000-00000000000c';
    const REVIEW = 'https://github.com/acme/widgets/pull/22';
    // Today's names nowhere: every property renamed, and statuses no pattern finds.
    const own = status();
    own.status.options = ['Backlog', 'Todo', 'Doing', 'Waiting', 'Shipped', 'Dropped'].map(
      (name, i) => ({ id: `o${i + 1}`, name }),
    );
    const renamed = (name: string, p: Json) => ({ ...p, name });
    const base = schema().properties as Record<string, Json>;
    const board = (link: boolean) =>
      schema({
        Status: own,
        'Assigned To': null,
        Owner: renamed('Owner', base['Assigned To'] as Json),
        'Github PR': null,
        ...(link && { 'Pull request': renamed('Pull request', base['Github PR'] as Json) }),
        Epic: {
          id: P.project,
          name: 'Epic',
          type: 'relation',
          relation: { data_source_id: DS_PROJ, type: 'dual_property' },
        },
      });
    const names: Partial<TaskSetting> = {
      assignee: 'Owner',
      prLink: 'Pull request',
      prNumber: 'Number',
      project: 'Epic',
      ready: 'Todo',
      inProgress: 'Doing',
      review: 'Waiting',
      done: 'Shipped',
    };
    const tasks = [
      task('Mine', 'Doing', { rel: [prPage] }),
      task('Up for grabs', 'Todo', { mine: false, unassigned: true, project: PROJECT }),
      task('Their linked', 'Waiting', { mine: false, rel: [prPage] }),
    ];
    toReview(REVIEW);
    const sync = (link: boolean, given: Partial<TaskSetting>) =>
      syncOne(
        deps(
          fakeNotion(
            { [DS_A]: { schema: board(link), tasks } },
            { [prPage]: REVIEW },
            { prNumber: 'Number', projects: { [PROJECT]: 'Offline mode' } },
          ),
          [{ ...(SETTINGS[0] as TaskSetting), ...given }],
        ).deps,
        notionTasks,
      );
    const row = (title: string) => present().find((r) => r.title === title);

    expect(await sync(true, names)).toMatchObject({ ok: true, warnings: [] });
    expect(titles()).toEqual(['Mine', 'Their linked', 'Up for grabs']);
    expect(row('Mine')?.data).toMatchObject({
      mine: true,
      startedStatus: 'Doing',
      reviewStatus: 'Waiting',
      doneStatus: 'Shipped',
      prs: [{ url: REVIEW }],
    });
    expect(row('Up for grabs')?.data).toMatchObject({ ready: true, project: 'Offline mode' });

    // A named link the board lacks, and a ready status outside To-do: said, the rest read.
    const out = await sync(false, { ...names, ready: 'Doing' });
    expect(out.ok).toBe(true);
    expect(out.warnings).toEqual([
      expect.stringMatching(/^Atlas: .*"Pull request".*"prLink"/),
      expect.stringMatching(/^Atlas: .*"ready"/),
    ]);
    expect(titles()).toEqual(['Mine']);
    expect(row('Mine')?.data.prs).toEqual([]);

    // No link property, and none named: no tie to code, and nothing to say.
    const { prLink: _, ...unlinked } = names;
    expect(await sync(false, unlinked)).toMatchObject({ ok: true, warnings: [] });
  });

  describe('tasks linked to pull requests to review', () => {
    const prPage = 'dddddddd-1111-4111-8111-0000000000a1';
    const sameNumber = 'dddddddd-1111-4111-8111-0000000000a2';
    const mineElsewhere = 'dddddddd-1111-4111-8111-0000000000a3';
    const REVIEW = 'https://github.com/acme/widgets/pull/21';
    const pulls = {
      [prPage]: REVIEW,
      // Another repository's pull request with the same number: never taken for it.
      [sameNumber]: 'https://github.com/acme/other/pull/21',
      [mineElsewhere]: 'https://github.com/acme/widgets/pull/30',
    };

    it('lists any task linked to one, whoever it is assigned to and whatever its status, as not the owner’s', async () => {
      toReview(REVIEW);
      const notion = fakeNotion(
        {
          [DS_A]: {
            schema: schema(),
            tasks: [
              task('Their ticket', 'In progress', { mine: false, rel: [prPage] }),
              task('Their done ticket', 'Done', { mine: false, uid: 5, rel: [prPage] }),
              task('Other repo’s ticket', 'Ready', { mine: false, rel: [sameNumber] }),
              task('Unlinked ticket', 'Ready', { mine: false }),
              task('My own', 'Ready', { rel: [mineElsewhere] }),
            ],
          },
        },
        pulls,
      );
      const out = await syncOne(deps(notion, [SETTINGS[0] as TaskSetting]).deps, notionTasks);
      expect(out).toMatchObject({ ok: true, seen: 3 });
      expect(titles()).toEqual(['My own', 'Their done ticket', 'Their ticket']);
      const done = present().find((r) => r.title === 'Their done ticket');
      expect(done).toMatchObject({
        state: 'complete',
        data: {
          status: 'Done',
          taskId: 'AT-5',
          mine: false,
          prs: [{ id: 'acme/widgets#21', repo: 'acme/widgets', number: 21, url: REVIEW }],
        },
      });
      expect(present().find((r) => r.title === 'My own')?.data.mine).toBe(true);

      // The pull requests database: searched once, by number, for the number alone.
      const prQuery = notion.calls.filter((c) => c.path === `/v1/data_sources/${DS_PR}/query`);
      expect(prQuery).toHaveLength(1);
      expect(prQuery[0]?.body).toEqual({
        filter: { or: [{ property: 'PR Number', number: { equals: 21 } }] },
        page_size: 100,
      });
      // The linked tasks: one query, for that page alone, asking for the same properties.
      const queries = notion.calls.filter((c) => c.path === `/v1/data_sources/${DS_A}/query`);
      expect(queries).toHaveLength(2);
      expect(queries[1]?.body).toEqual({
        filter: { or: [{ property: P.ghRel, relation: { contains: prPage } }] },
        page_size: 100,
      });
      expect(queries[1]?.query.getAll('filter_properties').sort()).toEqual(
        [P.title, P.status, P.uid, P.ghRel].map(decodeURIComponent).sort(),
      );
      // The owner, Atlas's structure, the pull requests database, the owner's tasks, the linked
      // ones, and the one pull request page of the owner's task that is not to review.
      expect(notion.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
        'GET /v1/users/me',
        `GET /v1/data_sources/${DS_A}`,
        `POST /v1/data_sources/${DS_A}/query`,
        `POST /v1/data_sources/${DS_PR}/query`,
        `POST /v1/data_sources/${DS_A}/query`,
        `GET /v1/pages/${mineElsewhere}`,
      ]);
    });

    it('asks nothing more when there is nothing to review', async () => {
      toReview(REVIEW, true);
      const notion = fakeNotion(
        {
          [DS_A]: {
            schema: schema(),
            tasks: [task('Their ticket', 'In progress', { mine: false, rel: [prPage] })],
          },
        },
        pulls,
      );
      await syncOne(deps(notion, [SETTINGS[0] as TaskSetting]).deps, notionTasks);
      expect(titles()).toEqual([]);
      expect(notion.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
        'GET /v1/users/me',
        `GET /v1/data_sources/${DS_A}`,
        `POST /v1/data_sources/${DS_A}/query`,
      ]);
    });

    it('lists the owner’s task linked to one once, as the owner’s, without reading its page', async () => {
      toReview(REVIEW);
      const notion = fakeNotion(
        {
          [DS_A]: {
            schema: schema(),
            tasks: [task('Mine, on review', 'Ready', { rel: [prPage] })],
          },
        },
        pulls,
      );
      const out = await syncOne(deps(notion, [SETTINGS[0] as TaskSetting]).deps, notionTasks);
      expect(out).toMatchObject({ ok: true, seen: 1 });
      expect(present()[0]?.data).toMatchObject({ mine: true, prs: [{ id: 'acme/widgets#21' }] });
      expect(notion.calls.some((c) => c.path.startsWith('/v1/pages/'))).toBe(false);
    });

    it('finds them by address in a url property, and reads the pull requests database once for two databases', async () => {
      toReview(REVIEW);
      toReview('https://github.com/acme/web/pull/42');
      const urlSchema = schema({
        'Github PR': { id: P.ghUrl, name: 'Github PR', type: 'url', url: {} },
      });
      const notion = fakeNotion(
        {
          [DS_A]: {
            schema: schema(),
            tasks: [task('Related', 'Ready', { mine: false, rel: [prPage] })],
          },
          [DS_B]: {
            schema: urlSchema,
            tasks: [
              task('By address', 'Done', {
                mine: false,
                url: 'https://github.com/acme/web/pull/42',
              }),
              task('Other address', 'Ready', {
                mine: false,
                url: 'https://github.com/acme/web/pull/43',
              }),
            ],
          },
          [DS_C]: { schema: schema({ 'Github PR': null }), tasks: [] },
        },
        pulls,
      );
      const three: TaskSetting[] = [
        ...SETTINGS,
        { dataSource: DS_C, label: 'Cedar', kind: 'personal' },
      ];
      const out = await syncOne(deps(notion, three).deps, notionTasks);
      expect(out).toMatchObject({ ok: true, seen: 2 });
      expect(titles()).toEqual(['By address', 'Related']);
      expect(notion.calls.filter((c) => c.path === `/v1/data_sources/${DS_PR}/query`)).toHaveLength(
        1,
      );
      const beacon = notion.calls.filter((c) => c.path === `/v1/data_sources/${DS_B}/query`);
      expect(beacon[1]?.body?.filter).toEqual({
        or: [REVIEW, 'https://github.com/acme/web/pull/42'].map((u) => ({
          property: P.ghUrl,
          url: { equals: u },
        })),
      });
      // Cedar has no link property: no second query.
      expect(notion.calls.filter((c) => c.path === `/v1/data_sources/${DS_C}/query`)).toHaveLength(
        1,
      );
    });

    it('forgets a linked task once its pull request is no longer to review, or it is no longer linked', async () => {
      toReview(REVIEW);
      const theirs = task('Their ticket', 'In progress', { mine: false, rel: [prPage] });
      const unlinked = task('Will be unlinked', 'Ready', { mine: false, rel: [prPage] });
      const a: Db = { schema: schema(), tasks: [theirs, unlinked] };
      const one = [SETTINGS[0] as TaskSetting];
      await syncOne(deps(fakeNotion({ [DS_A]: a }, pulls), one).deps, notionTasks);
      expect(titles()).toEqual(['Their ticket', 'Will be unlinked']);

      unlinked.rel = [];
      const out = await syncOne(deps(fakeNotion({ [DS_A]: a }, pulls), one).deps, notionTasks);
      expect(out).toMatchObject({ gone: 1 });
      expect(titles()).toEqual(['Their ticket']);

      toReview(REVIEW, true);
      const last = await syncOne(deps(fakeNotion({ [DS_A]: a }, pulls), one).deps, notionTasks);
      expect(last).toMatchObject({ gone: 1 });
      expect(titles()).toEqual([]);
      const gone = storedItems(store).filter((r) => r.kind === 'task');
      expect(gone.every((r) => r.title === '' && r.goneAt !== null)).toBe(true);
    });

    it.each([
      ['not shared with the connection', 404 as const],
      ['without "PR Number"', 'fail' as const],
    ])(
      'lists the owner’s tasks when the pull requests database cannot be searched (%s), and says so',
      async (_, prDb) => {
        toReview(REVIEW);
        const a: Db = {
          schema: schema(),
          tasks: [task('Mine', 'Ready'), task('Theirs', 'Ready', { mine: false, rel: [prPage] })],
        };
        const b: Db = { schema: schema({ 'Github PR': null }), tasks: [task('Beacon’s', 'Ready')] };
        // First sync ever, with the pull requests database out of reach.
        const out = await syncOne(
          deps(fakeNotion({ [DS_A]: a, [DS_B]: b }, pulls, { prDb })).deps,
          notionTasks,
        );
        expect(out).toMatchObject({ ok: true, seen: 2 });
        expect(titles()).toEqual(['Beacon’s', 'Mine']);
        expect(out.warnings).toEqual([
          expect.stringMatching(
            /^Atlas: the tasks linked to pull requests to review are not known: Notion did not search the GitHub pull requests database its link leads to by "PR Number" .*; its own tasks are up to date$/,
          ),
        ]);

        // Readable again: the linked task appears; out of reach again: it is forgotten, the owner's
        // stay, and new ones of the owner's still appear.
        await syncOne(deps(fakeNotion({ [DS_A]: a, [DS_B]: b }, pulls)).deps, notionTasks);
        expect(titles()).toEqual(['Beacon’s', 'Mine', 'Theirs']);
        a.tasks = [...a.tasks, task('New of mine', 'Ready')];
        const again = await syncOne(
          deps(fakeNotion({ [DS_A]: a, [DS_B]: b }, pulls, { prDb })).deps,
          notionTasks,
        );
        expect(again).toMatchObject({ ok: true, gone: 1 });
        expect(titles()).toEqual(['Beacon’s', 'Mine', 'New of mine']);
      },
    );

    it('still finds tasks by address when the pull requests database of its relation cannot be searched', async () => {
      toReview(REVIEW);
      const both = schema({
        'Github PR': { id: P.ghUrl, name: 'Github PR', type: 'url', url: {} },
        'GitHub Pull Requests': {
          id: P.ghRel,
          name: 'GitHub Pull Requests',
          type: 'relation',
          relation: { data_source_id: DS_PR, type: 'dual_property' },
        },
      });
      const out = await syncOne(
        deps(
          fakeNotion(
            {
              [DS_A]: {
                schema: both,
                tasks: [
                  task('By address', 'Ready', { mine: false, url: REVIEW }),
                  task('By relation', 'Ready', { mine: false, rel: [prPage] }),
                ],
              },
            },
            pulls,
            { prDb: 404 },
          ),
          [SETTINGS[0] as TaskSetting],
        ).deps,
        notionTasks,
      );
      expect(titles()).toEqual(['By address']);
      expect(out.warnings).toEqual([
        expect.stringMatching(
          /^Atlas: the tasks linked to pull requests to review are not known: /,
        ),
      ]);
    });

    it('lists the owner’s tasks when the query for linked tasks fails, and says so', async () => {
      toReview(REVIEW);
      const a: Db = {
        schema: schema(),
        tasks: [task('Mine', 'Ready'), task('Theirs', 'Ready', { mine: false, rel: [prPage] })],
      };
      const out = await syncOne(
        deps(fakeNotion({ [DS_A]: a }, pulls, { refuseLinked: true }), [SETTINGS[0] as TaskSetting])
          .deps,
        notionTasks,
      );
      expect(out).toMatchObject({ ok: true, seen: 1 });
      expect(titles()).toEqual(['Mine']);
      expect(out.warnings).toEqual([
        expect.stringMatching(
          /^Atlas: the tasks linked to pull requests to review are not known: Notion did not list them \(Notion answered HTTP 500.*; its own tasks are up to date$/,
        ),
      ]);
    });

    it('forgets someone else’s task while its database fails, and keeps the owner’s', async () => {
      toReview(REVIEW);
      const a: Db = {
        schema: schema(),
        tasks: [task('Mine', 'Ready'), task('Theirs', 'Ready', { mine: false, rel: [prPage] })],
      };
      const one = [SETTINGS[0] as TaskSetting];
      await syncOne(deps(fakeNotion({ [DS_A]: a }, pulls), one).deps, notionTasks);
      expect(titles()).toEqual(['Mine', 'Theirs']);
      a.schema = 'fail';
      const out = await syncOne(deps(fakeNotion({ [DS_A]: a }, pulls), one).deps, notionTasks);
      expect(out.ok).toBe(false);
      expect(titles()).toEqual(['Mine']);
      const theirs = storedItems(store).find((r) => r.kind === 'task' && r.goneAt);
      expect(theirs?.title).toBe('');
    });

    it('reads no pull request page for someone else’s task, keeping only its links to review', async () => {
      toReview(REVIEW);
      const notion = fakeNotion(
        {
          [DS_A]: {
            schema: schema(),
            tasks: [task('Theirs', 'Ready', { mine: false, rel: [mineElsewhere, prPage] })],
          },
        },
        pulls,
      );
      await syncOne(deps(notion, [SETTINGS[0] as TaskSetting]).deps, notionTasks);
      expect(present()[0]?.data).toMatchObject({ mine: false, prs: [{ id: 'acme/widgets#21' }] });
      expect(notion.calls.some((c) => c.path.startsWith('/v1/pages/'))).toBe(false);
    });

    it('uses only page ids and data source ids Notion gives as ids', async () => {
      toReview(REVIEW);
      // A page of the pull requests database whose id is not an id: never a condition.
      const odd = fakeNotion(
        { [DS_A]: { schema: schema(), tasks: [task('Theirs', 'Ready', { mine: false })] } },
        { 'not-a-page-id': REVIEW },
      );
      await syncOne(deps(odd, [SETTINGS[0] as TaskSetting]).deps, notionTasks);
      expect(odd.calls.filter((c) => c.path === `/v1/data_sources/${DS_A}/query`)).toHaveLength(1);
      // A relation leading to something that is not a data source id: not followed.
      const crafted = fakeNotion(
        {
          [DS_A]: {
            schema: schema({
              'Github PR': {
                id: P.ghRel,
                name: 'Github PR',
                type: 'relation',
                relation: { data_source_id: '../../pages/x?', type: 'dual_property' },
              },
            }),
            tasks: [],
          },
        },
        pulls,
      );
      await syncOne(deps(crafted, [SETTINGS[0] as TaskSetting]).deps, notionTasks);
      expect(crafted.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
        'GET /v1/users/me',
        `GET /v1/data_sources/${DS_A}`,
        `POST /v1/data_sources/${DS_A}/query`,
      ]);
    });

    it('says when there are more linked tasks than it reads, and keeps the owner’s up to date', async () => {
      toReview(REVIEW);
      const many = Array.from({ length: 21 }, (_, i) =>
        task(`Linked ${i}`, 'Ready', { mine: false, rel: [prPage] }),
      );
      const out = await syncOne(
        deps(
          fakeNotion(
            { [DS_A]: { schema: schema(), tasks: [task('Mine', 'Ready'), ...many] } },
            pulls,
          ),
          [SETTINGS[0] as TaskSetting],
        ).deps,
        notionTasks,
      );
      expect(out).toMatchObject({ ok: true, seen: 21 });
      expect(out.warnings).toEqual([
        'Atlas: more than 1000 matches for the pull requests to review; only the first were read',
      ]);
    });
  });

  it('lists the tickets nobody has taken in a board’s ready-for-dev status, with their project, and forgets them once taken', async () => {
    const PROJECT = '20000000-0000-4000-8000-00000000000a';
    const OTHER_PROJECT = '20000000-0000-4000-8000-00000000000b';
    const ready = (title: string, over: Partial<Task> = {}) =>
      task(title, 'Ready for dev', { mine: false, unassigned: true, ...over });
    const taken = ready('Cache the lap list', { uid: 41, project: PROJECT });
    const a: Db = {
      schema: readyBoard(),
      tasks: [
        taken,
        ready('Retry an upload', { uid: 42 }),
        task('Mine, ready', 'Ready for dev', { uid: 43 }),
        ready('Not ready yet', { status: 'Not started' }),
        task('Someone else’s', 'Ready for dev', { mine: false }),
      ],
    };
    // No ready-for-dev status on this board: no such query.
    const b: Db = { schema: schema(), tasks: [ready('Plain board', { status: 'Ready' })] };
    const notion = () =>
      fakeNotion(
        { [DS_A]: a, [DS_B]: b },
        {},
        { projects: { [PROJECT]: 'Offline mode', [OTHER_PROJECT]: 'Never stored' } },
      );
    const first = notion();
    expect(await syncOne(deps(first).deps, notionTasks)).toMatchObject({ ok: true, warnings: [] });
    const row = (title: string) => present().find((r) => r.title === title);
    expect(
      present()
        .map((r) => r.title)
        .sort(),
    ).toEqual(['Cache the lap list', 'Mine, ready', 'Retry an upload']);
    expect(row('Cache the lap list')?.data).toMatchObject({
      mine: false,
      ready: true,
      project: 'Offline mode',
    });
    expect(row('Retry an upload')?.data).toMatchObject({ mine: false, ready: true, project: null });
    expect(row('Mine, ready')?.data).toMatchObject({ mine: true });
    expect(row('Mine, ready')?.data.ready).toBeUndefined();
    // One more query for the board that has the status, one for the projects, whichever boards.
    expect(first.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'GET /v1/users/me',
      `GET /v1/data_sources/${DS_A}`,
      `POST /v1/data_sources/${DS_A}/query`,
      `POST /v1/data_sources/${DS_A}/query`,
      `POST /v1/data_sources/${DS_PROJ}/query`,
      `GET /v1/data_sources/${DS_B}`,
      `POST /v1/data_sources/${DS_B}/query`,
    ]);
    expect(first.calls[3]?.query.getAll('filter_properties')).toContain(P.project);
    expect(JSON.stringify(storedItems(store))).not.toContain('Never stored');

    taken.unassigned = false;
    await syncOne(deps(notion()).deps, notionTasks);
    const gone = storedItems(store).find((r) => r.data.taskId === 'AT-41');
    expect(gone).toMatchObject({ title: '', data: { project: null } });
    expect(gone?.goneAt).not.toBeNull();
    expect(JSON.stringify(store.sqlite.prepare('SELECT * FROM changes').all())).not.toMatch(
      /Offline mode|Cache the lap/,
    );
  });

  it('keeps the owner’s tasks up to date when the tickets ready for dev cannot be read, and says so', async () => {
    const a: Db = {
      schema: readyBoard(),
      tasks: [
        task('Mine', 'In progress'),
        task('Up for grabs', 'Ready for dev', { mine: false, unassigned: true }),
      ],
    };
    const notion = fakeNotion({ [DS_A]: a }, {}, { refuseReady: true });
    const out = await syncOne(deps(notion, [SETTINGS[0] as TaskSetting]).deps, notionTasks);
    expect(out).toMatchObject({ ok: true });
    expect(titles()).toEqual(['Mine']);
    expect(out.warnings).toEqual([expect.stringMatching(/^Atlas: the tickets ready for dev/)]);
  });

  it('reads a pull request address strictly', () => {
    expect(pullRequest('https://github.com/acme/web/pull/42')).toEqual({
      id: 'acme/web#42',
      repo: 'acme/web',
      number: 42,
      url: 'https://github.com/acme/web/pull/42',
    });
    for (const bad of [
      'http://github.com/acme/web/pull/42',
      'https://github.com/acme/web/pull/42/files',
      'https://github.com/acme/web/issues/42',
      'https://user@github.com/acme/web/pull/42',
      'https://github.com/acme/web/pull/42?x=1',
      'https://evilgithub.com/acme/web/pull/42',
      'https://api.github.com/acme/web/pull/42',
      'https://github.com.evil.example/acme/web/pull/42',
      null,
    ])
      expect(pullRequest(bad)).toBeNull();
    expect(pageUrl('0123abcd-0000-4000-8000-00000000abcd')).toBe(
      'https://www.notion.so/0123abcd000040008000' + '00000000abcd',
    );
    expect(itemId('0123ABCD-0000-4000-8000-00000000abcd')).toBe(
      'notion-tasks:task:0123abcd00004000800000000000abcd',
    );
  });
});
