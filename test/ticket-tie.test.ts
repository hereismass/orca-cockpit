import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { panelId } from '../src/dashboard/panel-view.js';
import { addIdToTitle } from '../src/dashboard/pr-title.js';
import type { StoreAccess } from '../src/dashboard/store.js';
import { addTicket } from '../src/dashboard/ticket-add.js';
import { listNotes } from '../src/notes.js';
import type { JsonItem } from '../src/output.js';
import { showBody } from '../src/read.js';
import { openStore, type Store } from '../src/store/db.js';
import { tieCommand } from '../src/store/task-tie.js';
import { tieRequest } from '../src/ticket-tie-rule.js';
import { settingsWith, type TestDashboard, testDashboard } from './dashboard-harness.js';
import { fakeRunner, graphqlVars, ok, tempStore } from './helpers.js';
import { DS_A, NOW, OWNER, P, readyBoard, schema } from './notion-fake.js';
import { another, notion, other, page } from './start-work-notion.js';

const id = `notion-tasks:task:${page}`;
const repo = 'acme/atlas';
const board = { dataSource: DS_A, label: 'Atlas', kind: 'work' as const, repository: repo };
const pr = `${repo}#12`;
const ws = 'orca-workspaces:workspace:project::/demo/tooltip';
const created = 'notion-tasks:task:100000000000400080000000000000c4';
const link = {
  mode: 'link',
  ticket: id,
  board: null,
  title: null,
  assign: true,
  start: true,
  workspace: panelId(ws),
  pr,
  rename: true,
};

let temp: ReturnType<typeof tempStore>;
let dashboard: TestDashboard | undefined;
beforeEach(() => {
  temp = tempStore();
});
afterEach(async () => {
  await dashboard?.close();
  dashboard = undefined;
  temp.cleanup();
});

const SOURCE: Record<string, string> = {
  task: 'notion-tasks',
  pr_waiting: 'github-prs',
  workspace: 'orca-workspaces',
};

function insert(db: Store, item: string, kind: string, state: string, data: object, title = '') {
  db.sqlite
    .prepare(
      'INSERT INTO items (id,kind,source,title,url,state,first_seen_at,fetched_at,changed_at,data) VALUES (?,?,?,?,?,?,?,?,?,?)',
    )
    .run(item, kind, SOURCE[kind], title, null, state, 'now', 'now', 'now', JSON.stringify(data));
}

/** GitHub as `gh` answers: the read of one pull request, and the title's PATCH. */
function github() {
  const gh = { title: 'Tooltip: keep focus', state: 'OPEN', author: 'me', refuse: false };
  const run = fakeRunner((command, args) => {
    if (command !== 'gh') throw new Error('Unexpected command');
    if (args.includes('PATCH')) {
      if (gh.refuse) return { code: 1, stdout: '', stderr: 'HTTP 502' };
      gh.title = JSON.parse(String(run.calls.at(-1)?.opts?.input)).title;
      return ok({ number: 12, title: gh.title });
    }
    // The pull request read again into the store afterwards: not this test's.
    if (graphqlVars(args).reviewQuery !== undefined) return { code: 1, stdout: '', stderr: '' };
    const node = { title: gh.title, state: gh.state, author: { login: gh.author } };
    return ok({ data: { viewer: { login: 'me' }, repository: { pullRequest: node } } });
  });
  return { gh, run, writes: () => run.calls.filter((c) => c.args.includes('PATCH')) };
}

/** A ticket Start work would take, the owner's open pull request, and its workspace. */
function world(over: { ticket?: object; board?: object; ws?: object; theirs?: boolean } = {}) {
  const n = notion(temp.path);
  const db = openStore(temp.path);
  insert(db, id, 'task', 'to_do', {
    dataSource: DS_A,
    mine: true,
    database: 'Atlas',
    taskId: 'AT-7',
    prs: [],
    prFields: [{ id: P.ghRel, empty: true }],
    ...over.ticket,
  });
  // Someone else's: GitHub says the workspace is on it, but it is not one of the owner's.
  if (!over.theirs)
    insert(db, `github-prs:pr_waiting:${pr}`, 'pr_waiting', 'open', { repo, number: 12 }, 'Old');
  insert(db, ws, 'workspace', 'active', {
    workspaceKind: 'git',
    isMain: false,
    project: 'atlas',
    pr: { repo, number: 12, state: 'open' },
    ...over.ws,
  });
  const tasks = [{ ...board, ...over.board }];
  writeFileSync(join(dirname(temp.path), 'settings.json'), JSON.stringify({ tasks }));
  const g = github();
  dashboard = testDashboard(temp.path, g.run, {
    settings: settingsWith({ tasks }),
    notion: n.deps,
  });
  return { n, db, ...g };
}

const ties = (db: Store) =>
  listNotes(db, { kind: 'task_tie' }).map((note) => [note.itemId, note.data]);

it('links a ticket: checked in Notion, only its status written, tied, then its ID appended to the title GitHub gives', async () => {
  const w = world();
  expect(await dashboard?.handle('ticket.add', link)).toMatchObject({
    ok: true,
    ticket: id,
    tied: true,
    title: { outcome: 'added', id: 'AT-7' },
    titleError: null,
  });
  // Already assigned (on the second page of people): only the status.
  expect(w.n.patches).toEqual([{ [P.status]: { status: { name: 'In progress' } } }]);
  expect(ties(w.db)).toEqual([[id, { source: DS_A, workspace: ws, pr: { repo, number: 12 } }]]);
  // The title goes on standard input, never on the command line.
  const [write] = w.writes();
  expect(write?.args).toEqual([
    ...['api', '--hostname', 'github.com', '--method', 'PATCH'],
    ...['repos/acme/atlas/pulls/12', '--input', '-'],
  ]);
  expect(write?.opts?.input).toBe(JSON.stringify({ title: 'Tooltip: keep focus (AT-7)' }));
  expect(w.run.calls.flatMap((c) => c.args).some((a) => a.includes('Tooltip'))).toBe(false);
  // The work has a ticket now: a second one is refused.
  expect(await dashboard?.handle('ticket.add', link)).toMatchObject({ ok: false });
  expect(w.writes()).toHaveLength(1);
  w.db.close();
});

it('keeps the ticket step when the title fails, and tries the title alone again', async () => {
  const w = world();
  w.gh.refuse = true;
  expect(await dashboard?.handle('ticket.add', link)).toMatchObject({
    ok: true,
    tied: true,
    title: null,
    titleError: expect.stringContaining('GitHub did not confirm'),
  });
  expect(ties(w.db)).toHaveLength(1);
  w.gh.refuse = false;
  expect(await dashboard?.handle('ticket.rename', { id })).toMatchObject({
    ok: true,
    title: { outcome: 'added', id: 'AT-7' },
  });
  expect(w.n.patches).toHaveLength(1);
  w.db.close();
});

const taken = {
  [P.assigned]: { people: [{ id: OWNER }] },
  [P.status]: { status: { name: 'In progress' } },
};
const ready = { mine: false, ready: true, status: 'Ready for dev' };
it.each<[string, object, object, object[] | null]>([
  ['nobody assigned: assigned to the owner alone and moved, then tied', {}, {}, [taken]],
  ['already the owner’s: done, nothing written, tied', { assigned: [OWNER] }, {}, []],
  ['taken by someone else: refused', { assigned: [other] }, {}, null],
  ['no longer ready for dev: refused', { status: 'In progress' }, {}, null],
  ['Move to In progress unticked: refused before Notion', {}, { start: false }, null],
])('links a ticket ready for dev %s', async (_name, inNotion, request, patches) => {
  const w = world({ ticket: ready });
  Object.assign(w.n.state, { schema: readyBoard(), status: 'Ready for dev', assigned: [] });
  Object.assign(w.n.state, inNotion);
  // No title: here the Notion tasks are not read again after the take (the fake lists none).
  const answer = await dashboard?.handle('ticket.add', { ...link, rename: false, ...request });
  expect(answer).toMatchObject(patches ? { ok: true, tied: true } : { ok: false });
  expect(w.n.patches).toEqual(patches ?? []);
  expect(ties(w.db)).toHaveLength(patches ? 1 : 0);
  w.db.close();
});

const { rename: _, ...request } = link;
it.each<[string, object]>([
  ['an unknown key', { command: 'x' }],
  ['a pull request that is not a key', { pr: `${pr} --x` }],
  ['no block at all', { workspace: null, pr: null }],
  ['a link not assigned to the owner', { assign: false }],
  ['a new title on two lines', { mode: 'create', ticket: null, board: 'Atlas', title: 'a\nb' }],
  ['a new title too long', { mode: 'create', ticket: null, board: 'C', title: 'x'.repeat(301) }],
])('the worker refuses a request with %s', (_name, over) => {
  expect(typeof tieRequest({ ...request, ...over })).toBe('string');
  expect(typeof tieRequest(request)).toBe('object');
});

const create = { mode: 'create', ticket: null, board: 'Atlas', title: 'New' };
it.each<[string, Parameters<typeof world>[0], ((n: ReturnType<typeof notion>) => void)?, object?]>([
  ['someone else’s pull request, its workspace on it', { theirs: true }],
  ['someone else’s pull request, for a new ticket', { theirs: true }, undefined, create],
  ['a workspace on another pull request', { ws: { pr: { repo, number: 13, state: 'open' } } }],
  ['a workspace sent alone that is on a pull request', {}, undefined, { pr: null }],
  ['a ticket with a pull request in Notion', { ticket: { prs: [{ repo, number: 3 }] } }],
  ['PR fields not seen empty', { ticket: { prFields: [{ id: P.ghRel, empty: false }] } }],
  ['a repository with no board in the settings', { board: { repository: 'acme/other' } }],
  ['a board with no repository in the settings', { board: { repository: undefined } }],
  [
    'a workspace alone whose repository is not known yet',
    { ws: { pr: null } },
    undefined,
    { ...create, pr: null },
  ],
  [
    'a workspace alone in a fork: the board’s repository name, another owner',
    { ws: { pr: null, repository: 'someone/atlas' } },
    undefined,
    { ...create, pr: null },
  ],
  ['a main checkout', { ws: { isMain: true } }],
  [
    'Notion: no longer assigned to the owner',
    {},
    (n) => {
      n.state.assigned = [other, another];
    },
  ],
  [
    'Notion: its PR field holds a link',
    {},
    (n) => {
      n.state.prField = { ...n.state.prField, relation: [{ id: 'x' }] };
    },
  ],
])('refuses %s: nothing written, nothing tied', async (_name, over, notionChange, request) => {
  const w = world(over);
  notionChange?.(w.n);
  expect(await dashboard?.handle('ticket.add', { ...link, ...request })).toMatchObject({
    ok: false,
  });
  expect([w.n.patches, w.n.creates]).toEqual([[], []]);
  expect(ties(w.db)).toEqual([]);
  expect(w.run.calls).toEqual([]);
  w.db.close();
});

it.each([
  [
    'everything ticked, on a board whose PR field is a url',
    true,
    { 'Github PR': { id: P.ghUrl, name: 'Github PR', type: 'url', url: {} } },
    {
      [P.assigned]: { people: [{ id: OWNER }] },
      [P.status]: { status: { name: 'In progress' } },
      [P.ghUrl]: { url: 'https://github.com/acme/atlas/pull/12' },
    },
  ],
  ['nothing ticked: the title alone, and no tie to a ticket not the owner’s', false, {}, {}],
])('creates one page with %s', async (_name, ticked, fields, props) => {
  const w = world();
  w.n.state.schema = schema(fields);
  const synced = vi.fn(async () => {
    insert(w.db, created, 'task', 'in_progress', { dataSource: DS_A, mine: ticked });
    return { ok: true, error: null };
  });
  const request = { ...link, mode: 'create', ticket: null, board: 'Atlas', title: ' New one ' };
  const { rename: _, ...req } = { ...request, workspace: ws, assign: ticked, start: ticked };
  const answer = await tieCommand(w.db, req, [board], NOW, () => w.n.deps, synced);
  expect(w.n.creates).toEqual([
    {
      parent: { type: 'data_source_id', data_source_id: DS_A },
      properties: {
        [P.title]: { title: [{ type: 'text', text: { content: 'New one' } }] },
        ...props,
      },
    },
  ]);
  expect(answer).toMatchObject({ ticket: created, tied: ticked });
  expect(ties(w.db)).toEqual(ticked ? [[created, expect.objectContaining({ workspace: ws })]] : []);
  w.db.close();
});

it.each<[string, (number | null)[], string | null, number]>([
  ['in Notion’s answer to the create', [42], 'AT-42', 0],
  ['read back once Notion has numbered it', [null, null, 42], 'AT-42', 2],
  ['never given', [], null, 3],
])(
  'a created ticket’s ID, %s, goes into the pull request’s title',
  async (_n, numbers, ref, reads) => {
    const w = world();
    w.n.state.numbers = numbers;
    // The sync lists the new ticket before Notion has numbered it.
    const synced = vi.fn(async () => {
      insert(w.db, created, 'task', 'in_progress', { dataSource: DS_A, mine: true, taskId: null });
      return { ok: true, error: null };
    });
    const { rename: _, ...req } = {
      ...link,
      mode: 'create',
      ticket: null,
      board: 'Atlas',
      title: 'New',
      workspace: ws,
    };
    const tie = await tieCommand(w.db, req, [board], NOW, () => w.n.deps, synced);
    expect(tie).toMatchObject({ ticket: created, tied: true, taskId: ref });
    expect(w.n.reads).toHaveLength(reads);
    expect(w.n.reads.every((q) => q === `?filter_properties=${P.uid}`)).toBe(true);
    // The worker's step after the tie, as `ticket.add` runs it with `rename`.
    const show = async () => showBody(w.db, 'all', NOW);
    const store = { tie: async () => tie, show, refresh: async () => null };
    const answer = await addTicket(
      {
        store: store as unknown as StoreAccess,
        run: w.run,
        show,
        syncTasks: async () => undefined,
        busy: new Set(),
      },
      { ...req, workspace: panelId(ws), rename: true },
    );
    expect(answer).toMatchObject(
      ref
        ? { title: { outcome: 'added', id: ref }, titleError: null }
        : { title: null, titleError: expect.stringContaining('ID') },
    );
    expect(w.writes().map((c) => c.opts?.input)).toEqual(
      ref ? [JSON.stringify({ title: `Tooltip: keep focus (${ref})` })] : [],
    );
    w.db.close();
  },
);

it('links a workspace alone by its own repository, not by its project’s name', async () => {
  const w = world({ ws: { project: 'renamed', pr: null, repository: 'Acme/Atlas' } });
  expect(await dashboard?.handle('ticket.add', { ...link, pr: null })).toMatchObject({
    ok: true,
    tied: true,
  });
  expect(ties(w.db)).toEqual([[id, { source: DS_A, workspace: ws, pr: null }]]);
  w.db.close();
});

it('says Insert content when Notion refuses the create, and ties nothing', async () => {
  const w = world();
  w.n.state.denied = 'restricted_resource';
  const synced = vi.fn();
  const req = {
    ...link,
    mode: 'create',
    ticket: null,
    board: 'Atlas',
    title: 'New',
    workspace: ws,
  };
  const { rename: _, ...request } = req;
  await expect(tieCommand(w.db, request, [board], NOW, () => w.n.deps, synced)).rejects.toThrow(
    /Insert content/,
  );
  expect(synced).not.toHaveBeenCalled();
  expect(ties(w.db)).toEqual([]);
  w.db.close();
});

it.each<[string, object, object, string | null, number]>([
  ['appends to the title GitHub gives now', {}, {}, 'added', 2],
  ['leaves a title holding the ID already', { title: 'Focus (at-7)' }, {}, 'already', 1],
  ['refuses a closed pull request', { state: 'CLOSED' }, {}, null, 1],
  ['refuses someone else’s', { author: 'someone' }, {}, null, 1],
  ['asks nothing for an ID of another shape', {}, { taskId: 'AT-7 --x' }, null, 0],
  ['asks nothing once it is not an open one of the owner’s', {}, { gone: true }, null, 0],
])('the title: %s', async (_name, onGithub, over, outcome, calls) => {
  const { gh, run, writes } = github();
  Object.assign(gh, onGithub);
  const { gone, ...data } = over as { gone?: boolean };
  const items = [
    {
      id,
      kind: 'task',
      goneAt: null,
      data: {
        mine: true,
        taskId: 'AT-7',
        tie: { workspace: null, pr: { repo, number: 12 } },
        ...data,
      },
    },
    { id: 'p', kind: 'pr_waiting', goneAt: gone ? 'then' : null, data: { repo, number: 12 } },
  ] as unknown as JsonItem[];
  const answer = addIdToTitle(run, items, id, null);
  if (outcome) await expect(answer).resolves.toMatchObject({ outcome, id: 'AT-7' });
  else await expect(answer).rejects.toThrow();
  expect(run.calls).toHaveLength(calls);
  expect(writes().map((c) => c.opts?.input)).toEqual(
    outcome === 'added' ? [JSON.stringify({ title: 'Tooltip: keep focus (AT-7)' })] : [],
  );
});
