import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { addNote } from '../src/notes.js';
import { boardStatuses } from '../src/notion/board-statuses.js';
import { readSchema } from '../src/notion/schema.js';
import { ticketStep } from '../src/notion/start-work.js';
import type { TaskSetting } from '../src/settings.js';
import { openStore } from '../src/store/db.js';
import { ticketMove } from '../src/ticket-move-rule.js';
import { settingsWith, type TestDashboard, testDashboard } from './dashboard-harness.js';
import { fakeRunner, tempStore } from './helpers.js';
import { DS_A, NOW, P, schema, status } from './notion-fake.js';
import { another, notion, other, page } from './start-work-notion.js';

const id = `notion-tasks:task:${page}`;
const board: TaskSetting = { dataSource: DS_A, label: 'Atlas', kind: 'work' };
const pr = { repo: 'acme/widgets', number: 17, url: 'https://github.com/acme/widgets/pull/17' };
const ws = 'orca-workspaces:workspace:project::/demo/cockpit-work-1';
const prPage = '20000000-0000-4000-8000-000000000017';

type Item = Parameters<typeof ticketMove>[0];
const item = (over: Partial<Item> & Pick<Item, 'id' | 'kind'>): Item => ({
  source: over.kind === 'task' ? 'notion-tasks' : 'x',
  goneAt: null,
  state: null,
  url: null,
  data: {},
  ...over,
});
const ticket = (data: Record<string, unknown> = {}) =>
  item({
    id,
    kind: 'task',
    state: 'in_progress',
    data: {
      mine: true,
      status: 'In progress',
      startedStatus: 'In progress',
      reviewStatus: 'Code Review',
      doneStatus: 'Done',
      prs: [],
      ...data,
    },
  });
const mine = (over: Record<string, unknown> = {}) =>
  item({ id: 'pr', kind: 'pr_waiting', url: pr.url, data: { ...pr, isDraft: false, ...over } });
const workspace = (state: string, n = 17, wsId = ws) =>
  item({ id: wsId, kind: 'workspace', data: { pr: { ...pr, number: n, state } } });
const started = { startWork: { repo: 'acme/demo', phase: 'done', workspace: ws } };
/** GitHub's answer for a pull request a ticket links, with no workspace (`linked_pr`). */
const checked = (state: string, startedFor: string[] = []) =>
  item({ id: 'linked', kind: 'linked_pr', state, data: { ...pr, startedFor } });

it.each([
  ['review: Notion links one of the owner’s open PRs', ticket({ prs: [pr] }), [mine()], 'review'],
  [
    'review: through its Start work workspace',
    ticket(started),
    [mine(), workspace('open')],
    'review',
  ],
  ['none: the PR is a draft', ticket({ prs: [pr] }), [mine({ isDraft: true })], null],
  ['none: already in review', ticket({ prs: [pr], status: 'Code Review' }), [mine()], null],
  [
    'none: from a status after review, never back',
    ticket({ prs: [pr], status: 'QA' }),
    [mine()],
    null,
  ],
  [
    'none: the board has no review status',
    ticket({ prs: [pr], reviewStatus: null }),
    [mine()],
    null,
  ],
  ['done: its workspace says merged', ticket(started), [workspace('merged')], 'done'],
  [
    'done: a workspace on its Notion PR says merged',
    ticket({ prs: [pr] }),
    [workspace('merged', 17, 'w2')],
    'done',
  ],
  ['none: closed without merging', ticket({ prs: [pr] }), [workspace('closed')], null],
  [
    'none: one of two linked PRs not known merged',
    ticket({ ...started, prs: [{ ...pr, number: 18 }] }),
    [workspace('merged')],
    null,
  ],
  [
    'done: both linked PRs merged',
    ticket({ ...started, prs: [{ ...pr, number: 18 }] }),
    [workspace('merged'), workspace('merged', 18, 'w2')],
    'done',
  ],
  [
    'done: GitHub says its PR merged, no workspace',
    ticket({ prs: [pr] }),
    [checked('merged')],
    'done',
  ],
  [
    'done: its Start work workspace gone, the PR it pointed to merged',
    ticket(started),
    [checked('merged', [id])],
    'done',
  ],
  [
    'review: through the pull request Add ticket tied it to',
    ticket({ tie: { workspace: null, pr } }),
    [mine()],
    'review',
  ],
  [
    'done: Add ticket tied it to a workspace, whose PR merged',
    ticket({ tie: { workspace: ws, pr: null } }),
    [workspace('merged')],
    'done',
  ],
  [
    'none: its Start work record dropped since the last sync, though GitHub’s answer still names it',
    ticket(),
    [checked('merged', [id])],
    null,
  ],
  ['none: GitHub says closed without merging', ticket({ prs: [pr] }), [checked('closed')], null],
  ['none: GitHub did not answer for its PR', ticket({ prs: [pr] }), [], null],
  [
    'none: the board has no done status',
    ticket({ ...started, doneStatus: null }),
    [workspace('merged')],
    null,
  ],
  ['none: someone else’s ticket', ticket({ prs: [pr], mine: false }), [mine()], null],
  ['none: a workspace gone', ticket(started), [{ ...workspace('merged'), goneAt: 'then' }], null],
] as [string, Item, Item[], string | null][])('%s', (_name, t, items, to) => {
  expect(ticketMove(t, [t, ...items])?.to ?? null).toBe(to);
});

it.each([
  ['one review status, two Complete ones: no done guess', undefined, null, 0],
  ['the settings name the done status', 'Done', 'Done', 0],
  ['a settings done status outside Complete is refused, saying so', 'In review', null, 1],
] as [string, string | undefined, string | null, number][])('%s', (_name, over, done, warnings) => {
  const d = boardStatuses(readSchema(schema()).status.groupOf, { done: over });
  expect(d).toMatchObject({ inProgress: 'In progress', review: 'In review', done });
  expect(d.warnings).toHaveLength(warnings);
});

let temp: ReturnType<typeof tempStore>;
let dashboard: TestDashboard;
beforeEach(() => {
  temp = tempStore();
});
afterEach(async () => {
  await dashboard?.close();
  temp.cleanup();
});

/** One ticket in To-do, started with Start work, whose workspace now has the owner's open PR. */
function world() {
  const n = notion(temp.path);
  n.state.prPages = [{ id: prPage, url: pr.url }];
  const db = openStore(temp.path);
  const insert = db.sqlite.prepare(
    'INSERT INTO items (id,kind,source,title,url,state,first_seen_at,fetched_at,changed_at,data) VALUES (?,?,?,?,?,?,?,?,?,?)',
  );
  const row = (i: Item) =>
    insert.run(
      i.id,
      i.kind,
      i.source,
      'Never run these words',
      i.url,
      i.state,
      'now',
      'now',
      'now',
      JSON.stringify(i.data),
    );
  row({
    ...ticket({
      dataSource: DS_A,
      status: 'Ready',
      reviewStatus: 'In review',
      doneStatus: null,
      prFields: [{ id: P.ghRel, empty: true }],
    }),
    state: 'to_do',
  });
  row({ ...mine(), id: 'github-prs:pr_waiting:acme/widgets#17', state: 'open' });
  row({ ...workspace('open'), source: 'orca-workspaces' });
  addNote(db, {
    itemId: id,
    author: 'cockpit',
    kind: 'task_work',
    data: started.startWork,
    now: NOW,
  });
  db.close();
  writeFileSync(join(dirname(temp.path), 'settings.json'), JSON.stringify({ tasks: [board] }));
  dashboard = testDashboard(
    temp.path,
    fakeRunner(() => {
      throw new Error('no command expected');
    }),
    { settings: settingsWith({ tasks: [board] }), notion: n.deps },
  );
  return n;
}
const move = { id, to: 'review', from: 'Ready' };

it('writes only the status and the PR into an empty PR field, once, after reading the ticket again', async () => {
  const n = world();
  expect(await dashboard.handle('ticket.move', move)).toMatchObject({
    ok: true,
    move: { outcome: 'moved', warning: null },
  });
  // A second click (the store not read back yet) finds it already there: nothing written.
  expect(await dashboard.handle('ticket.move', move)).toMatchObject({
    move: { outcome: 'already', warning: null },
  });
  expect(n.patches).toEqual([
    { [P.status]: { status: { name: 'In review' } }, [P.ghRel]: { relation: [{ id: prPage }] } },
  ]);
  // Notion's status text never goes on a command line: only its digest.
  expect(dashboard.cockpitCalls.flat()).not.toContain('Ready');
  expect(dashboard.cockpitCalls.find((c) => c.includes('move'))?.at(-1)).toMatch(/^[0-9a-f]{64}$/);
});

it.each([
  [
    'the panel showed another status',
    () => {},
    { from: 'Backlog' },
    { move: { outcome: 'dropped' } },
    [],
  ],
  [
    'Notion’s status changed',
    (n) => {
      n.state.status = 'In progress';
    },
    {},
    { move: { outcome: 'dropped', reason: expect.stringMatching(/status/) } },
    [],
  ],
  [
    'no longer assigned to the owner',
    (n) => {
      n.state.assigned = [other, another];
    },
    {},
    { move: { outcome: 'dropped', reason: expect.stringMatching(/assigned/) } },
    [],
  ],
  [
    'the PR field was filled meanwhile: left as it is',
    (n) => {
      n.state.prField = { ...n.state.prField, relation: [{ id: prPage }] };
    },
    {},
    { move: { outcome: 'moved' } },
    [{ [P.status]: { status: { name: 'In review' } } }],
  ],
  [
    'the board’s workflow refuses: a retry is offered',
    (n) => {
      n.state.denied = 'status_change_not_allowed';
    },
    {},
    { ok: false, error: { code: 'move_failed' } },
    [{ [P.status]: { status: { name: 'In review' } }, [P.ghRel]: { relation: [{ id: prPage }] } }],
  ],
] as [string, (n: ReturnType<typeof notion>) => void, object, object, object[]][])(
  'never writes beyond what it checked: %s',
  async (_name, setup, input, answer, patches) => {
    const n = world();
    setup(n);
    expect(await dashboard.handle('ticket.move', { ...move, ...input })).toMatchObject(answer);
    expect(n.patches).toEqual(patches);
  },
);

it('moves a done ticket to the done status the settings name, and touches no PR field', async () => {
  const n = notion(temp.path);
  n.state.status = 'In progress';
  n.state.schema = schema({ Status: status() });
  const done = { to: 'done', status: 'Done', from: 'In progress', pr: null } as const;
  await ticketStep(n.deps, page, { ...board, done: 'Done' }, { move: done, known: [] });
  expect(n.patches).toEqual([{ [P.status]: { status: { name: 'Done' } } }]);
});

it.each([
  [
    'the same number in another repository',
    [],
    'https://github.com/other/thing/pull/17',
    /ID in the title/,
  ],
  ['a PR field Notion hides from the board', ['hidden'], pr.url, /every PR field/],
])('leaves the PR field empty, saying why: %s', async (_name, hidden, found, why) => {
  const n = notion(temp.path);
  n.state.prPages = [{ id: prPage, url: found }];
  const review = { to: 'review', status: 'In review', from: 'Ready', pr: pr.url } as const;
  expect(
    await ticketStep(n.deps, page, board, { move: review, known: [P.ghRel, ...hidden] }),
  ).toEqual({ outcome: 'moved', warning: expect.stringMatching(why) });
  expect(n.patches).toEqual([{ [P.status]: { status: { name: 'In review' } } }]);
});
