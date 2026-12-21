import { describe, expect, it } from 'vitest';
import { bots } from '../../plugin/panel/model/bots';
import type { JsonItem } from '../../plugin/panel/model/contract';
import { byRepo, workGroups, workspaceInGroup } from '../../plugin/panel/model/repos';
import { reviewState } from '../../plugin/panel/model/review';
import { reviewRequests } from '../../plugin/panel/model/view';
import { myWork, rowWorkspaces, type WorkRow, workLists } from '../../plugin/panel/model/work';
import { daysAgo, FIRST_SYNC, linkedPr, pr, task, workspace } from './items';

/** "My work": the owner's pull requests and workspaces as one list. Invented data. */

const url = (repo: string, n: number) => `https://github.com/${repo}/pull/${n}`;
/** GitHub's answer about what a workspace points to (`data.pr`). */
const ghPr = (repo: string, n: number, state = 'open') => ({
  repo,
  number: n,
  url: url(repo, n),
  state,
  isDraft: false,
});

/** Everything the panel's "To review" and "My work" list, worked out as the panel does. */
function lists(items: JsonItem[]) {
  const reviews = reviewRequests(items, FIRST_SYNC);
  return { reviews, ...workLists(reviews, items) };
}

/** A task's links, `owner/name#12` lower-cased. */
const linksOfTask = (i: JsonItem) =>
  ((i.data.prs ?? []) as { repo: string; number: number }[]).map(
    (l) => `${l.repo.toLowerCase()}#${l.number}`,
  );

/**
 * What the two old sections showed: "My pull requests" listed every open `pr_waiting` (drafts on
 * a line of their own), "Workspaces" every workspace (some only on demand). And every task that
 * is the owner's, or linked to a pull request to review.
 */
function before(items: JsonItem[]) {
  const live = items.filter((i) => i.goneAt === null);
  const toReview = new Set(
    live
      .filter((i) => i.kind === 'pr_to_review')
      .map((i) => `${String(i.data.repo).toLowerCase()}#${i.data.number}`),
  );
  return {
    prs: live.filter((i) => i.kind === 'pr_waiting').map((i) => i.id),
    workspaces: live.filter((i) => i.kind === 'workspace').map((i) => i.id),
    tasks: live
      .filter(
        (i) =>
          i.kind === 'task' &&
          (i.data.mine !== false || linksOfTask(i).some((k) => toReview.has(k))),
      )
      .map((i) => i.id),
  };
}

/** Each pull request and each workspace the panel now offers, as often as it offers it. */
function reachable(items: JsonItem[]) {
  const { reviewing, tasks, work } = lists(items);
  const rows = [...work.rows, ...work.hidden];
  return {
    prs: rows.flatMap((r) =>
      r.parts.flatMap((p) => (p.pr?.open?.id.includes(':pr_waiting:') ? [p.pr.open.id] : [])),
    ),
    workspaces: [
      ...rows.flatMap((r) => rowWorkspaces(r).map((w) => w.id)),
      // A review workspace is offered on its To review row, with its Clean up.
      ...[...reviewing.values()].map((r) => r.workspaceId),
      // A bot's home is a chip of the Bots line.
      ...bots(items, new Date()).map((b) => b.id),
    ],
    // Across both sections: under My work's rows, and on To review's rows.
    tasks: [
      ...rows.flatMap((r) => r.tasks.map((t) => t.id)),
      ...[...tasks.values()].flat().map((t) => t.id),
    ],
    inReview: [...work.inReview.values()].map((w) => w.id),
    reviewing: [...reviewing.values()].map((r) => r.workspaceId),
  };
}

const rec = (v: unknown) => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});
const repoOfUrl = (u: unknown) =>
  typeof u === 'string' ? (/github\.com\/([^/]+\/[^/]+)\/pull\//.exec(u)?.[1] ?? null) : null;

/**
 * Exactly once, and only ever with the right pull request: a workspace under a pull request is
 * one GitHub says points to it, or (GitHub not having answered) one Orca links to it by a URL in
 * the same repository, on its branch; never a bot's home, a folder that is not git or a main
 * checkout with no agent on it. A ticket is the owner's, not linked to one to review, and on the
 * row of every pull request Notion links it to.
 */
function expectEachOnce(items: JsonItem[]) {
  const was = before(items);
  const now = reachable(items);
  expect([...now.prs].sort()).toEqual([...was.prs].sort());
  expect([...now.workspaces].sort()).toEqual([...was.workspaces].sort());
  expect([...now.tasks].sort()).toEqual([...was.tasks].sort());
  // What To review shows is exactly what My work leaves out.
  expect([...now.inReview].sort()).toEqual([...now.reviewing].sort());
  const byId = new Map(items.map((i) => [i.id, i]));
  const linksOf = (id: string) => {
    const i = byId.get(id);
    return i ? linksOfTask(i) : [];
  };
  const { reviews, tasks: onReview, work } = lists(items);
  for (const [prId, ts] of onReview) {
    const p = reviews.find((r) => r.id === prId);
    expect(p, prId).toBeDefined();
    for (const t of ts)
      expect(linksOf(t.id), t.title).toContain(`${p?.repo.toLowerCase()}#${p?.number}`);
  }
  const reviewKeys = new Set(reviews.map((r) => `${r.repo.toLowerCase()}#${r.number}`));
  const open = new Map(
    items
      .filter((i) => (i.kind === 'pr_waiting' || i.kind === 'pr_to_review') && i.goneAt === null)
      .map((i) => [`${String(i.data.repo).toLowerCase()}#${i.data.number}`, i]),
  );
  for (const row of work.rows) {
    const keys = row.parts.flatMap((p) => (p.pr ? [p.pr.key] : []));
    expect(new Set(keys).size, 'each pull request once').toBe(keys.length);
    for (const t of row.tasks) {
      expect(byId.get(t.id)?.data.mine, t.title).not.toBe(false);
      expect(
        linksOf(t.id).filter((k) => reviewKeys.has(k)),
        t.title,
      ).toEqual([]);
      for (const k of linksOf(t.id)) expect(keys, t.title).toContain(k);
    }
    for (const p of row.parts) {
      for (const w of p.workspaces) {
        expect(w.hidden, w.title).toBe(false);
        if (!p.pr) continue;
        const d = byId.get(w.id)?.data ?? {};
        const gh = rec(d.pr);
        if (typeof gh.number === 'number' && typeof gh.repo === 'string') {
          expect(`${gh.repo.toLowerCase()}#${gh.number}`, w.title).toBe(p.pr.key);
        } else {
          const link = rec(d.linkedPr);
          const followed = open.get(p.pr.key);
          expect(followed, w.title).toBeDefined();
          expect(
            [`${repoOfUrl(link.url)?.toLowerCase()}#${link.number}`, d.branch],
            w.title,
          ).toEqual([p.pr.key, followed?.data.headRef]);
        }
      }
    }
  }
}

/** A row in short: its tickets, then each part, `ref: workspaces` (`-` for none). */
const shape = (r: WorkRow) => [
  ...r.tasks.map((t) => t.title),
  ...r.parts.map((p) => `${p.pr?.ref ?? '-'}: ${p.workspaces.map((w) => w.title).join(',')}`),
];

const REPO = 'acme/widgets';
const API = 'acme/api';
const WEB = 'acme/web';
describe('My work', () => {
  it('holds over generated mixes of pull requests and workspaces', () => {
    // A small deterministic generator: the same mixes on every run. Two repositories with the
    // same numbers and branch names, links with and without a URL, GitHub's answer for either,
    // hidden workspaces that point to a pull request, pull requests both the owner's and to
    // review.
    let seed = 7;
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed % n;
    };
    const repos = [API, WEB];
    const pick = <T,>(xs: T[]) => xs[rand(xs.length)] as T;
    for (let run = 0; run < 300; run++) {
      const items: JsonItem[] = [];
      for (const repo of repos) {
        for (const n of [20, 21, 22, 23].slice(0, 1 + rand(4))) {
          const gone = rand(6) === 0 ? daysAgo(1) : null;
          const updated = { updatedAt: daysAgo(rand(10)), goneAt: gone };
          const kind = rand(4);
          if (kind !== 0) items.push(pr('pr_waiting', repo, n, updated, { headRef: `b${n}` }));
          if (kind <= 1) items.push(pr('pr_to_review', repo, n, updated, { headRef: `b${n}` }));
        }
      }
      for (let w = 0; w < rand(9); w++) {
        const n = 20 + rand(5);
        const how = rand(6);
        const hidden = rand(6);
        const ws = workspace(
          `ws-${run}-${w}`,
          {
            isMain: hidden === 0 ? true : hidden === 1 ? null : false,
            workspaceKind: hidden === 2 ? 'folder-workspace' : 'git',
            bot: hidden === 3 ? 'Helper' : null,
            botHome: hidden === 3 ? true : null,
            agents: rand(2) ? [{ agentType: 'claude', state: 'done' }] : [],
            detachedHead: how === 5,
            branch: how === 5 ? null : rand(3) === 0 ? `w${w}` : `b${n}`,
            linkedPr:
              how === 1 || how === 2 || how === 4
                ? { number: n, url: rand(4) === 0 ? null : url(pick(repos), n) }
                : null,
            pr: how >= 3 ? ghPr(pick(repos), n, rand(3) === 0 ? 'merged' : 'open') : null,
          },
          { updatedAt: daysAgo(rand(10)), goneAt: rand(9) === 0 ? daysAgo(1) : null },
        );
        items.push(ws);
      }
      for (let t = 0; t < rand(5); t++) {
        const links = Array.from({ length: rand(3) }, () => {
          const repo = pick(repos);
          return `${rand(2) ? repo : repo.toUpperCase()}#${20 + rand(5)}`;
        });
        items.push(
          task(
            `task-${run}-${t}`,
            links,
            {
              updatedAt: daysAgo(rand(10)),
              goneAt: rand(9) === 0 ? daysAgo(1) : null,
              state: pick(['to_do', 'in_progress', 'complete']),
            },
            // Someone else's (or a completed one), linked to a pull request to review.
            rand(3) === 0 ? { mine: false } : {},
          ),
        );
      }
      expectEachOnce(items);
    }
  });

  const started = workspace('started');
  const doneTicket = task(
    'Started, workspace gone',
    [],
    {},
    {
      startWork: { repo: REPO, phase: 'done', workspace: 'orca-workspaces:workspace:gone' },
    },
  );
  it.each<[string, JsonItem[], string[][], number?]>([
    [
      'a ticket with three pull requests, one merged with a workspace left: one row with all',
      [
        task('Menus', [`${REPO}#1`, `${REPO}#2`, `${REPO}#3`]),
        pr('pr_waiting', REPO, 1, { updatedAt: daysAgo(1) }),
        pr('pr_waiting', REPO, 2, { updatedAt: daysAgo(2) }, { isDraft: true }),
        workspace('one', { pr: ghPr(REPO, 1) }, { updatedAt: daysAgo(1.5) }),
        workspace('left', { pr: ghPr(REPO, 3, 'merged') }, { updatedAt: daysAgo(6) }),
      ],
      [['Menus', `${REPO}#1: one`, `${REPO}#2: `, `${REPO}#3: left`]],
    ],
    [
      'two tickets and two workspaces on one pull request: one row',
      [
        task('Focus ring', [`${REPO}#5`]),
        task('Tabs focus', [`${REPO}#5`], { updatedAt: daysAgo(2) }),
        pr('pr_waiting', REPO, 5, {}, { headRef: 'tabs' }),
        workspace('x', { pr: ghPr(REPO, 5) }),
        // GitHub not asked yet: Orca's link, on the pull request's branch.
        workspace(
          'y',
          { branch: 'tabs', linkedPr: { number: 5, url: url(REPO, 5) } },
          {
            updatedAt: daysAgo(3),
          },
        ),
      ],
      [['Focus ring', 'Tabs focus', `${REPO}#5: x,y`]],
    ],
    [
      'a merged pull request’s workspaces, with no ticket: kept together',
      [
        workspace('p', { pr: ghPr(REPO, 7, 'merged') }),
        workspace('q', { pr: ghPr(REPO, 7, 'merged') }, { updatedAt: daysAgo(2) }),
      ],
      [[`${REPO}#7: p,q`]],
    ],
    [
      'a ticket whose pull request merged, no workspace left: with that pull request',
      [task('Merged', [`${REPO}#8`]), linkedPr(`${REPO}#8`, 'merged')],
      [['Merged', `${REPO}#8: `]],
    ],
    [
      'Start work: the ticket and its workspace, before any pull request',
      [
        task('Begun', [], {}, { startWork: { repo: REPO, phase: 'done', workspace: started.id } }),
        started,
      ],
      [['Begun', '-: started']],
    ],
    [
      'Start work: the pull request its workspace last pointed to, once it is gone',
      [doneTicket, linkedPr(`${REPO}#9`, 'merged', [doneTicket.id])],
      [['Started, workspace gone', `${REPO}#9: `]],
    ],
    [
      'Add ticket: the ticket with its workspace and its pull request, and one tied to a pull request alone',
      [
        task('Tied', [], {}, { tie: { workspace: started.id, pr: { repo: REPO, number: 11 } } }),
        started,
        pr('pr_waiting', REPO, 11),
        task('Tied to a PR', [], {}, { tie: { workspace: null, pr: { repo: REPO, number: 12 } } }),
        pr('pr_waiting', REPO, 12),
      ],
      [
        ['Tied', `${REPO}#11: `, '-: started'],
        ['Tied to a PR', `${REPO}#12: `],
      ],
    ],
    [
      'never by title or branch name',
      [
        task('Change 10'),
        pr('pr_waiting', REPO, 10, {}, { headRef: 'feature/same' }),
        workspace('same', { branch: 'feature/same' }, { updatedAt: daysAgo(2) }),
      ],
      [[`${REPO}#10: `], ['Change 10'], ['-: same']],
    ],
    [
      'not Orca’s link to a pull request not followed as open: its branch cannot be checked',
      [
        task('Linked', [`${REPO}#11`], { updatedAt: daysAgo(3) }),
        workspace('orca-only', { linkedPr: { number: 11, url: url(REPO, 11) } }),
      ],
      [['-: orca-only'], ['Linked', `${REPO}#11: `]],
    ],
    [
      'never a hidden workspace, even one on the ticket’s pull request',
      [
        task('Hidden ones', [`${REPO}#12`]),
        workspace('main', { isMain: true, pr: ghPr(REPO, 12) }),
        workspace('home', { bot: 'Helper', botHome: true, pr: ghPr(REPO, 12) }),
      ],
      [['Hidden ones', `${REPO}#12: `]],
      1,
    ],
    [
      'another workspace on a pull request under To review: a row of its own, not that pull request',
      [
        pr('pr_to_review', API, 7, {}, { headRef: 'review-7' }),
        // The review workspace, under To review.
        workspace('review', { pr: ghPr(API, 7) }),
        workspace('extra', { pr: ghPr(API, 7) }, { updatedAt: daysAgo(2) }),
        workspace(
          'main',
          {
            isMain: true,
            branch: 'review-7',
            agents: [{ agentType: 'claude', state: 'done' }],
            linkedPr: { number: 7, url: url(API, 7) },
          },
          { updatedAt: daysAgo(3) },
        ),
      ],
      [['-: extra'], ['-: main']],
    ],
  ])('groups by the sources’ links only: %s', (_, items, rows, hidden = 0) => {
    const view = lists(items).work;
    expect(view.rows.map(shape)).toEqual(rows);
    expect(view.hidden).toHaveLength(hidden);
  });
});

describe('main checkouts in My work', () => {
  const agent = (state: string) => [{ agentType: 'claude', state, activityStatus: state }];
  it.each([
    ['a main checkout with a working agent', { isMain: true, agents: agent('working') }, true],
    ['a main checkout with an idle agent', { isMain: true, agents: agent('done') }, true],
    ['a main checkout with no agent', { isMain: true }, false],
    ['a main checkout Orca reports no agents for', { isMain: true, agentsReported: false }, false],
    ['a bot’s home with an agent', { bot: 'Helper', botHome: true, agents: agent('done') }, 'bot'],
    [
      'a workspace Orca does not say is main, with an agent',
      { isMain: null, agents: agent('done') },
      false,
    ],
    [
      'a bot’s home marked main, with an agent',
      { isMain: true, botHome: true, agents: agent('done') },
      'bot',
    ],
  ])('lists or hides %s by the rule', (_, data, listed) => {
    const item = workspace('main', { branch: 'main', ...data });
    const view = myWork([item]);
    expect(view.rows.length, 'listed').toBe(listed === true ? 1 : 0);
    expect(view.hidden.length, 'hidden').toBe(listed === false ? 1 : 0);
    expect(bots([item], new Date()).length, 'bot').toBe(listed === 'bot' ? 1 : 0);
  });

  it('puts a main checkout with an agent on its branch’s pull request row', () => {
    const items = [
      pr('pr_waiting', REPO, 10, {}, { headRef: 'feature/main' }),
      // GitHub is not asked about a main checkout: Orca's link, on the pull request's branch.
      workspace('main', {
        isMain: true,
        agents: agent('done'),
        linkedPr: { number: 10, url: url(REPO, 10) },
      }),
    ];
    expectEachOnce(items);
    expect(myWork(items).rows.map(shape)).toEqual([['acme/widgets#10: main']]);
  });

  it('keeps a main checkout on its ticket’s row once their pull request is merged', () => {
    const ticket = task(
      'Deps',
      [],
      {},
      { tie: { workspace: null, pr: { repo: REPO, number: 10 } } },
    );
    const merged = linkedPr(`${REPO}#10`, 'merged', [ticket.id]);
    const items = [
      ticket,
      { ...merged, data: { ...merged.data, headRef: 'feature/main' } },
      workspace('main', {
        isMain: true,
        agents: agent('done'),
        linkedPr: { number: 10, url: url(REPO, 10), state: 'merged' },
      }),
    ];
    expect(myWork(items).rows.map(shape)).toEqual([['Deps', 'acme/widgets#10: main']]);
  });
});

describe('repository headings', () => {
  it('names a repository after its Orca project in both sections, its main checkout under it, whatever its GitHub name', () => {
    // The clone's folder, and so the Orca project, kept its name when the repository was renamed.
    const repo = 'acme/orca-widgets';
    const items = [
      pr('pr_to_review', repo, 5),
      pr('pr_waiting', 'acme/gadgets', 3),
      workspace('main', { isMain: true, branch: 'main', repository: repo }),
      // New since the last full sync: no repository read yet, only Orca's link.
      workspace('feat', { linkedPr: { number: 2, url: url(repo, 2), state: 'merged' } }),
    ];
    const { reviews, work } = lists(items);
    const groups = workGroups([...work.rows, ...work.hidden], [], work.projects);
    expect(groups.map((g) => [g.name, g.rows.length])).toEqual([
      ['widgets', 2],
      ['gadgets', 1],
    ]);
    expect(byRepo(reviews, (p) => p.repo, work.projects).map((g) => g.name)).toEqual(['widgets']);
    // The heading names their project: no tag repeats it.
    const [own] = groups;
    expect(own?.rows.flatMap(rowWorkspaces).every((w) => workspaceInGroup(w, own ?? null))).toBe(
      true,
    );
  });
});

describe('Notion tasks in My work', () => {
  it('joins the workspace Start work actually made to its ticket, never one of the same name', () => {
    const started = workspace('generated-name');
    const unrelated = workspace('another-id', {}, { title: started.title });
    const t = task(
      'The ticket',
      [],
      {},
      { startWork: { repo: 'acme/demo', phase: 'notion', workspace: started.id } },
    );
    const rows = myWork([t, unrelated, started]).rows;
    expect(rows).toHaveLength(2);
    const row = rows.find((r) => r.tasks.some((x) => x.id === t.id));
    expect(row && rowWorkspaces(row).map((w) => w.id)).toEqual([started.id]);
  });
  const items = [
    pr('pr_waiting', REPO, 10, { title: 'Cache tile lookups', updatedAt: daysAgo(3) }),
    workspace('tile-cache', { pr: ghPr(REPO, 10) }, { updatedAt: daysAgo(2) }),
    pr('pr_waiting', WEB, 42, { title: 'Bump web deps', updatedAt: daysAgo(4) }),
    pr('pr_to_review', API, 7, { title: 'Someone else’s' }),
    // On the pull request Notion links it to, by repository and number (any case).
    task('Make tiles faster', ['ACME/Widgets#10'], { updatedAt: daysAgo(0.5) }),
    // Two of the owner's: both on its row, and so with the other ticket on one of them.
    task('Upgrade everything', [`${WEB}#42`, `${REPO}#10`], { updatedAt: daysAgo(5) }),
    // Linked to a pull request to review: on that row under To review, not here.
    task('Review the API', [`${API}#7`], { updatedAt: daysAgo(6) }),
    // Linked to a pull request that is not one of the owner's open ones: with it.
    task('Merged already', [`${REPO}#9`], { updatedAt: daysAgo(7) }),
    // Not linked: a row of its own, even with a pull request's title.
    task('Bump web deps', [], { updatedAt: daysAgo(1) }),
    // Gone (completed, reassigned): not listed.
    task('Done', [`${REPO}#10`], { goneAt: daysAgo(0.2) }),
  ];

  it('puts a task on the row of every pull request Notion links it to, else on a row of its own', () => {
    expectEachOnce(items);
    const { work } = lists(items);
    expect(work.rows.map(shape)).toEqual([
      ['Make tiles faster', 'Upgrade everything', 'acme/widgets#10: tile-cache', 'acme/web#42: '],
      ['Bump web deps'],
      ['Merged already', 'acme/widgets#9: '],
    ]);
    expect(
      lists(items)
        .tasks.get(`github-prs:pr_to_review:${API}#7`)
        ?.map((t) => t.title),
    ).toEqual(['Review the API']);
    // A row's activity counts its tickets' last edit.
    expect(work.rows[0]?.activeAt).toBe(daysAgo(0.5));
  });

  it('puts every task linked to a pull request to review on its row there, the owner’s or not, once', () => {
    const items = [
      pr('pr_waiting', REPO, 10, { title: 'Cache tile lookups' }),
      pr('pr_to_review', API, 7, { title: 'Someone else’s' }),
      pr('pr_to_review', WEB, 8, { title: 'Another one' }),
      // The owner's, linked to their own pull request and to one to review: on the review row.
      task('Mine, both', [`${REPO}#10`, `${API}#7`]),
      // Someone else's, completed while its pull request still waits.
      task('Theirs, done', [`${API}#7`], { state: 'complete' }, { mine: false, status: 'Done' }),
      // Someone else's, linked to two to review: on the first Notion names that is listed.
      task('Theirs, two', [`${WEB}#8`, `${API}#7`], {}, { mine: false }),
      // Someone else's, no longer linked to one to review: nowhere, even on the owner's row.
      task('Theirs, stray', [`${REPO}#10`], {}, { mine: false }),
      task('Theirs, unlinked', [], {}, { mine: false }),
    ];
    expectEachOnce(items);
    const { tasks, work } = lists(items);
    const on = (id: string) => tasks.get(id)?.map((t) => t.title);
    expect(on(`github-prs:pr_to_review:${API}#7`)).toEqual(['Mine, both', 'Theirs, done']);
    expect(on(`github-prs:pr_to_review:${WEB}#8`)).toEqual(['Theirs, two']);
    expect(work.rows.map(shape)).toEqual([['acme/widgets#10: ']]);
    expect(tasks.get(`github-prs:pr_to_review:${API}#7`)?.[1]).toMatchObject({
      group: 'complete',
      status: 'Done',
      mine: false,
    });
  });

  it('reads a task’s status, label and link, and links only to a Notion page address', () => {
    const view = (over: Partial<JsonItem>, data: Record<string, unknown> = {}) =>
      myWork([task('A task', [], over, data)]).rows[0]?.tasks[0];
    expect(view({ state: 'in_progress' }, { status: 'In review', taskId: 'AT-9' })).toMatchObject({
      title: 'A task',
      status: 'In review',
      group: 'in_progress',
      label: 'Atlas',
      kind: 'work',
      taskId: 'AT-9',
    });
    expect(view({})?.url).toMatch(/^https:\/\/www\.notion\.so\/[0-9a-f]{32}$/);
    for (const url of [
      'https://app.notion.com/p/Title-0123',
      'javascript:alert(1)',
      'https://www.notion.so.evil.example/0123456789abcdef0123456789abcdef',
      'https://www.notion.so/Title-0123456789abcdef0123456789abcdef',
      'http://www.notion.so/0123456789abcdef0123456789abcdef',
      'https://www.notion.so/0123456789abcdef0123456789abcdef/extra',
      'https://www.notion.so/0123456789abcdef0123456789abcdef0',
    ]) {
      expect(view({ url })?.url, url).toBeNull();
    }
  });
});

describe('a review workspace’s agent, on its row', () => {
  it('says no agent is listed when Orca listed none, and not known when Orca did not say', () => {
    // The fallback that offers Copy prompt next to Show: Orca answered with an empty list.
    const none = workspace('review-pr-1', { agents: [], agentsReported: true });
    expect(reviewState(none)).toEqual({ state: 'no_agent', agent: null });
    // No list at all is not "none".
    const notSaid = workspace('review-pr-1', { agents: [], agentsReported: false });
    expect(reviewState(notSaid)).toEqual({ state: 'unknown', agent: null });
    // One listed, once a later sync sees it: the row corrects itself.
    const started = workspace('review-pr-1', {
      agents: [{ agentType: 'opencode', state: 'working', activityStatus: 'working' }],
      agentsReported: true,
    });
    expect(reviewState(started)).toEqual({ state: 'working', agent: 'opencode' });
  });
});

describe('Waiting on author', () => {
  const REPO = 'acme/widgets';
  const reviewed = (n: number, myReview: string, data: Record<string, unknown> = {}) =>
    pr('pr_reviewed', REPO, n, {}, { myReview, backToYou: null, ...data });
  const others = (n: number, state = 'open') => ({ ...ghPr(REPO, n, state), mine: false });
  const answer = {
    at: daysAgo(0.1),
    by: 'jo',
    comments: 1,
    replies: 0,
    askedAgain: false,
    commits: 0,
  };

  it.each<[string, JsonItem[], string[], string[]]>([
    [
      'changes asked, no workspace: listed while open',
      [reviewed(1, 'changes_requested')],
      [`${REPO}#1 you asked for changes -`],
      [],
    ],
    ['approved, no workspace: not listed', [reviewed(2, 'approved')], [], []],
    [
      'approved, its review workspace still there: listed with it, not in My work',
      [reviewed(3, 'approved'), workspace('rev', { pr: others(3) })],
      [`${REPO}#3 you approved rev`],
      [],
    ],
    [
      'back to you: under Back to you, not here, its workspace with it',
      [reviewed(4, 'commented', { backToYou: answer }), workspace('rev', { pr: others(4) })],
      [],
      [],
    ],
    [
      'merged, a workspace left: listed as merged until cleaned up, not in My work',
      [workspace('left', { pr: others(5, 'merged') })],
      [`${REPO}#5 merged left`],
      [],
    ],
    [
      'the owner’s own merged pull request: its workspace stays in My work',
      [workspace('mine', { pr: { ...ghPr(REPO, 6, 'merged'), mine: true } })],
      [],
      ['mine'],
    ],
    [
      'one pull request, one row: a further workspace on it is another block of that row',
      [
        reviewed(7, 'commented'),
        workspace('a', { pr: others(7) }),
        workspace('b', { pr: others(7) }, { updatedAt: daysAgo(2) }),
        workspace('c', { pr: others(8, 'merged') }),
        workspace('d', { pr: others(8, 'merged') }, { updatedAt: daysAgo(2) }),
      ],
      [`${REPO}#7 you commented a,b`, `${REPO}#8 merged c,d`],
      [],
    ],
    [
      'a workspace Start work tied to the owner’s ticket stays with it in My work',
      [
        task(
          'Helping',
          [],
          {},
          { startWork: { repo: REPO, phase: 'done', workspace: workspace('helped').id } },
        ),
        workspace('helped', { pr: others(9) }),
      ],
      [],
      ['Helping', 'helped'],
    ],
    [
      'the owner’s ticket on their own pull request and a reviewed one stays on their row',
      [
        task('Split', [`${REPO}#10`, `${REPO}#11`]),
        pr('pr_waiting', REPO, 10),
        reviewed(11, 'changes_requested'),
      ],
      [`${REPO}#11 you asked for changes -`],
      ['Split'],
    ],
  ])('%s', (_, items, waitingRows, inMyWork) => {
    const l = lists(items);
    const ws = (id: string) =>
      [l.work.inReview.get(id), ...(l.more.get(id) ?? [])].map((w) => w?.title).filter(Boolean);
    // The reviewed rows, then the workspaces' alone, as My work draws them.
    const theirs = l.work.waiting.flatMap((r) =>
      r.parts.map((p) => `${p.pr?.ref} ${p.pr?.states} ${p.workspaces.map((w) => w.title)}`),
    );
    expect([
      ...l.waiting.map((w) => `${w.pr.ref} ${w.verdict} ${ws(w.pr.id).join(',') || '-'}`),
      ...theirs,
    ]).toEqual(waitingRows);
    expect(
      l.work.rows.flatMap((r) => [
        ...r.tasks.map((t) => t.title),
        ...rowWorkspaces(r).map((w) => w.title),
      ]),
    ).toEqual(inMyWork);
  });
});
