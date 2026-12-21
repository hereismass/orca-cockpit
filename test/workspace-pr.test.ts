import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { githubPrs } from '../src/collectors/github-prs.js';
import { orcaWorkspaces } from '../src/collectors/orca-workspaces.js';
import { workspacePrId } from '../src/collectors/workspace-pr.js';
import { GIT_TIMEOUT_MS } from '../src/lib/git.js';
import type { Json } from '../src/lib/json.js';
import { addNote } from '../src/notes.js';
import { openStore, type Store } from '../src/store/db.js';
import { syncStates } from '../src/store/rows.js';
import { refreshItem, syncOne } from '../src/sync/engine.js';
import {
  clone,
  fakeRunner,
  fixture,
  graphqlVars,
  isLookup,
  isNotifications,
  ok,
  storedItems,
  tempStore,
} from './helpers.js';
import {
  EMPTY_SEARCH,
  FOLDERS,
  fakeGit,
  PRS,
  type Ps,
  pr,
  sha,
  type World,
  world,
} from './world.js';

/**
 * The pull request each workspace points to, as GitHub says (`workspace_pr` items), and the
 * copy of it on the workspace (`data.pr`) that readers use without a join.
 */

let store: Store;
let cleanup: () => void;
let clock = new Date('2026-11-25T08:00:00.000Z');
beforeEach(() => {
  const t = tempStore();
  cleanup = t.cleanup;
  store = openStore(t.path);
  clock = new Date('2026-11-25T08:00:00.000Z');
});
afterEach(() => {
  store.close();
  cleanup();
});

/** `locked` is a clone of another repository (secret-org/app); the others of acme/widgets. */
const ws = (name: string) =>
  `orca-workspaces:workspace:${name === 'locked' ? 'repo-ssss' : 'repo-aaaa'}::/Users/example/workspaces/widgets/${name}`;
const row = (id: string) => storedItems(store).find((r) => r.id === id);
const prOf = (name: string) => row(ws(name))?.data.pr as Json | null | undefined;

const deps = (run: ReturnType<typeof fakeRunner>) => ({
  db: store.sqlite,
  run,
  env: {},
  now: () => clock,
});

/** What `cockpit sync` does: GitHub first, then Orca. */
async function syncBoth(w: World = {}) {
  const run = world(w);
  const g = await syncOne(deps(run), githubPrs);
  const o = await syncOne(deps(run), orcaWorkspaces);
  return { g, o, run };
}

/** A first Orca sync (the workspaces become known), then a full sync. */
async function fresh(w: World = {}) {
  await syncOne(deps(world(w)), orcaWorkspaces);
  return syncBoth(w);
}

function withShipped(edit: (w: Json) => void): Ps {
  const body = clone(fixture<Ps>('orca-ps-cleanup.json'));
  edit(body.result.worktrees[0] as Json);
  return body;
}

describe('the pull request of each workspace', () => {
  it('looks up every workspace in one GraphQL call, and puts GitHub’s answer on it', async () => {
    const { g, o, run } = await fresh();
    expect(g.ok).toBe(true);
    expect(o.ok).toBe(true);
    const gh = run.calls.filter((c) => c.command === 'gh');
    // The three searches (nothing found), the unread notifications, and all workspaces at once.
    expect(gh).toHaveLength(5);
    expect(gh.filter((c) => isLookup(c.args))).toHaveLength(1);
    // One `git remote` per repository (acme/widgets and secret-org/app), and one HEAD per
    // detached workspace (review-a, review-b): nothing else, each with a time limit.
    const gits = run.calls.filter((c) => c.command === 'git');
    expect(gits.filter((c) => c.args.includes('remote'))).toHaveLength(2);
    expect(gits.filter((c) => c.args.includes('rev-parse'))).toHaveLength(2);
    expect(gits).toHaveLength(4);
    expect(gits.every((c) => c.opts?.timeoutMs === GIT_TIMEOUT_MS)).toBe(true);

    // Merged, although Orca still says open.
    expect(prOf('shipped')).toEqual({
      repo: 'acme/widgets',
      number: 41,
      url: 'https://github.com/acme/widgets/pull/41',
      title: 'Example change 41',
      author: 'octo-dev',
      mine: true,
      state: 'merged',
      isDraft: false,
      mergedAt: '2026-11-24T10:00:00.000Z',
      closedAt: '2026-11-24T10:00:00.000Z',
      checkedAt: '2026-11-25T08:00:00.000Z',
    });
    expect(row(ws('shipped'))?.data).not.toHaveProperty('cleanup');
    expect(row(ws('shipped'))?.data).not.toHaveProperty('local');
    // No link: found by branch, closed without merging (the fork's open PR is not it).
    expect(prOf('abandoned')).toMatchObject({ number: 42, state: 'closed', mergedAt: null });
    expect(prOf('in-review')).toMatchObject({ number: 43, state: 'open' });
    // No pull request, the main checkout, an unknown state: no `pr`.
    expect(prOf('spike')).toBeNull();
    expect(prOf('widgets')).toBeNull();
    expect(prOf('locked')).toBeNull();
    expect(prOf('lost')).toBeNull();
    expect(prOf('elsewhere')).toBeNull();
    expect(row(workspacePrId(ws('elsewhere')))).toMatchObject({
      state: 'unknown',
      data: { reason: 'no_github_repo' },
    });
    // Each workspace's own repository, from its `origin` remote, whatever its pull request (Add
    // ticket's board, My work's headings), the main checkout's too: none before GitHub answers
    // about it, nor where it has no GitHub remote.
    expect(
      ['spike', 'shipped', 'locked', 'elsewhere', 'widgets'].map(
        (n) => row(ws(n))?.data.repository,
      ),
    ).toEqual(['acme/widgets', 'acme/widgets', null, null, 'acme/widgets']);

    // The GitHub facts are their own items.
    expect(row(workspacePrId(ws('shipped')))).toMatchObject({
      source: 'github-prs',
      kind: 'workspace_pr',
      state: 'merged',
      data: {
        workspaceId: ws('shipped'),
        lookup: 'linked',
        repo: 'acme/widgets',
        number: 41,
        headOid: sha('example/shipped'),
      },
    });
    expect(g.warnings).toEqual([
      expect.stringMatching(
        /^GitHub refused access to pull requests of secret-org .*https:\/\/github\.com\/orgs\/secret-org\/sso/,
      ),
    ]);
  });

  it('uses a linked pull request only if its head is the workspace branch', async () => {
    const otherBranch = {
      ...PRS,
      'acme/widgets#41': pr('acme/widgets', 41, 'MERGED', 'example/something-else'),
    };
    await fresh({ prs: otherBranch });
    // The link is ignored; the branch itself has no pull request.
    expect(prOf('shipped')).toBeNull();
    expect(row(workspacePrId(ws('shipped')))).toMatchObject({
      state: 'none',
      data: { lookup: 'branch' },
    });

    const otherRepo = {
      ...PRS,
      'acme/widgets#41': pr('acme/widgets', 41, 'MERGED', 'example/shipped', {
        headRepository: { nameWithOwner: 'someone/widgets' },
      }),
    };
    await fresh({ prs: otherRepo });
    expect(prOf('shipped')).toBeNull();
  });

  it('never looks up the default branch, the main checkout or a folder that is not git', async () => {
    await fresh({ ps: withShipped((w) => (w.defaultBranch = 'example/shipped')) });
    // Only their repository, for My work's headings: no pull request.
    expect(prOf('shipped')).toBeNull();
    for (const name of ['shipped', 'widgets']) {
      expect(row(workspacePrId(ws(name)))).toMatchObject({
        state: 'none',
        goneAt: null,
        data: { lookup: 'none', repo: null, number: null, origin: 'acme/widgets' },
      });
    }
  });

  it('keeps the last known state of a workspace whose organisation refuses', async () => {
    const readable = {
      ...PRS,
      'secret-org/app#7': pr('secret-org/app', 7, 'MERGED', 'example/locked'),
    };
    await fresh({ prs: readable });
    expect(prOf('locked')).toMatchObject({ state: 'merged' });

    clock = new Date('2026-11-25T09:00:00.000Z');
    const { g } = await syncBoth();
    expect(g.ok).toBe(true);
    const locked = row(workspacePrId(ws('locked')));
    expect(locked).toMatchObject({ goneAt: null, state: 'merged' });
    expect(locked?.fetchedAt).toBe('2026-11-25T08:00:00.000Z');
    // Still the last answer GitHub gave, dated: `checkedAt` shows how old it is.
    expect(prOf('locked')).toMatchObject({
      state: 'merged',
      checkedAt: '2026-11-25T08:00:00.000Z',
    });
    const state = syncStates(store.sqlite).find((r) => r.collector === 'github-prs');
    expect(state?.lastWarnings).toEqual(g.warnings);
  });

  it('marks nothing gone when one workspace is read again and Orca lists nothing', async () => {
    await fresh();
    const empty = clone(fixture<Ps>('orca-ps-cleanup.json'));
    empty.result.worktrees = [];
    const r = await refreshItem(deps(world({ ps: empty })), orcaWorkspaces, ws('shipped'));
    expect(r).toMatchObject({ ok: true, gone: 0 });
    expect(row(ws('shipped'))?.goneAt).toBeNull();
    // Orca listing others but not this one: it is gone.
    const without = clone(fixture<Ps>('orca-ps-cleanup.json'));
    without.result.worktrees = without.result.worktrees.slice(1);
    await refreshItem(deps(world({ ps: without })), orcaWorkspaces, ws('shipped'));
    expect(row(ws('shipped'))?.goneAt).not.toBeNull();
  });

  it('gives git no GIT_* variable from its own environment', async () => {
    const run = world();
    const env = { PATH: '/usr/bin', GIT_DIR: '/elsewhere/.git', GIT_WORK_TREE: '/elsewhere' };
    await syncOne({ ...deps(run), env }, orcaWorkspaces);
    await syncOne({ ...deps(run), env }, githubPrs);
    const gits = run.calls.filter((c) => c.command === 'git');
    expect(gits.length).toBeGreaterThan(0);
    for (const c of gits) expect(c.opts?.env).toEqual({ PATH: '/usr/bin' });
  });

  it('keeps the workspaces as they were when their lookup fails, and still syncs', async () => {
    await fresh();
    const before = row(workspacePrId(ws('shipped')));
    const run = fakeRunner((command, args) => {
      if (command === 'git') return fakeGit(args, FOLDERS);
      if (isNotifications(args)) return ok([]);
      if (!isLookup(args)) return ok(EMPTY_SEARCH);
      return {
        stdout: JSON.stringify({
          data: { a0: null },
          errors: [{ type: 'INTERNAL', path: ['a0'], message: 'Something went wrong' }],
        }),
        stderr: '',
        code: 1,
      };
    });
    clock = new Date('2026-11-25T09:00:00.000Z');
    const out = await syncOne(deps(run), githubPrs);
    expect(out.ok).toBe(true);
    expect(out.warnings).toEqual([
      expect.stringMatching(
        /^The pull requests of Orca workspaces and of your tickets could not be looked up \(GitHub GraphQL error: Something went wrong\)/,
      ),
    ]);
    expect(row(workspacePrId(ws('shipped')))).toEqual(before);
  });
});

describe('the pull requests linked to the owner’s tickets', () => {
  const ticketId = (n: number) => `notion-tasks:task:${String(n).padStart(32, '0')}`;
  const insert = (
    id: string,
    kind: string,
    source: string,
    state: string,
    data: Json,
    gone = false,
  ) =>
    store.sqlite
      .prepare(
        'INSERT INTO items (id,kind,source,title,url,state,first_seen_at,fetched_at,changed_at,gone_at,data) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      )
      .run(
        id,
        kind,
        source,
        'Example',
        null,
        state,
        'then',
        'then',
        'then',
        gone ? 'then' : null,
        JSON.stringify(data),
      );
  const ticket = (n: number, state: string, prs: string[], mine = true) =>
    insert(ticketId(n), 'task', 'notion-tasks', state, {
      mine,
      prs: prs.map((p) => {
        const [repo, number] = p.split('#');
        return { repo, number: Number(number) };
      }),
    });

  it('asks GitHub in the workspaces’ call, keeps what it answers, and forgets a ticket that leaves', async () => {
    // Merged, refused, not found, and one the store follows as open.
    ticket(1, 'in_progress', [
      'acme/widgets#41',
      'secret-org/app#7',
      'acme/widgets#9',
      'acme/widgets#43',
    ]);
    insert('github-prs:pr_waiting:acme/widgets#43', 'pr_waiting', 'github-prs', 'open', {
      repo: 'acme/widgets',
      number: 43,
    });
    // Someone else's ticket: not asked.
    ticket(3, 'in_progress', ['acme/widgets#45'], false);
    // Started with Start work; its workspace is gone, and with it the workspace's answer.
    ticket(2, 'to_do', []);
    const gone = ws('busy');
    insert(
      workspacePrId(gone),
      'workspace_pr',
      'github-prs',
      'open',
      { repo: 'acme/widgets', number: 44 },
      true,
    );
    // Its workspace's last answer was `unknown`: the number is Orca's link, unconfirmed. Not
    // asked, though GitHub would say merged.
    ticket(4, 'to_do', []);
    const unsure = ws('unread');
    insert(workspacePrId(unsure), 'workspace_pr', 'github-prs', 'unknown', {
      repo: 'acme/widgets',
      number: 45,
    });
    for (const [n, workspace] of [
      [2, gone],
      [4, unsure],
    ] as const) {
      addNote(store, {
        itemId: ticketId(n),
        author: 'cockpit',
        kind: 'task_work',
        data: { repo: 'acme/widgets', phase: 'done', workspace, project: 'p', name: `w${n}` },
        now: clock,
      });
    }

    // Add ticket tied it to a pull request.
    ticket(5, 'to_do', []);
    addNote(store, {
      itemId: ticketId(5),
      author: 'cockpit',
      kind: 'task_tie',
      data: { source: 'x', workspace: null, pr: { repo: 'acme/widgets', number: 41 } },
      now: clock,
    });

    const run = world();
    const out = await syncOne(deps(run), githubPrs);
    expect(out.warnings).toEqual([]);
    const lookups = run.calls.filter((c) => c.command === 'gh' && isLookup(c.args));
    expect(lookups).toHaveLength(1);
    const asked = Object.entries(graphqlVars(lookups[0]?.args ?? []))
      .filter(([k]) => /^p\d+$/.test(k))
      .map(([, v]) => v);
    expect(asked.sort()).toEqual(['41', '44', '7', '9']);
    const linked = () =>
      storedItems(store)
        .filter((r) => r.kind === 'linked_pr' && r.goneAt === null)
        .map((r) => [r.id, r.state, r.data.startedFor, r.data.headRef]);
    expect(linked()).toEqual([
      ['github-prs:linked_pr:acme/widgets#41', 'merged', [ticketId(5)], 'example/shipped'],
      ['github-prs:linked_pr:acme/widgets#44', 'merged', [ticketId(2)], 'example/busy'],
    ]);

    store.sqlite
      .prepare("UPDATE items SET state = 'complete' WHERE id IN (?, ?)")
      .run(ticketId(1), ticketId(5));
    await syncOne(deps(world()), githubPrs);
    expect(linked()).toEqual([
      ['github-prs:linked_pr:acme/widgets#44', 'merged', [ticketId(2)], 'example/busy'],
    ]);
  });

  it('a linked pull request GitHub errs on oddly does not stop the workspaces refreshing', async () => {
    await syncOne(deps(world()), orcaWorkspaces);
    ticket(1, 'in_progress', ['acme/widgets#99']);
    const base = world();
    // GitHub has no #99 (NOT_FOUND); this answers with an error of another type instead.
    const run = fakeRunner(async (command, args) => {
      const r = await base(command, args);
      if (command !== 'gh' || !isLookup(args)) return r;
      const vars = graphqlVars(args);
      const at = `a${Object.keys(vars)
        .find((k) => /^p\d+$/.test(k) && vars[k] === '99')
        ?.slice(1)}`;
      const body = JSON.parse(r.stdout);
      body.errors = [
        ...body.errors.filter((e: Json) => (e.path as string[])[0] !== at),
        { type: 'INTERNAL', path: [at], message: 'Something went wrong' },
      ];
      return { ...r, stdout: JSON.stringify(body) };
    });
    expect((await syncOne(deps(run), githubPrs)).ok).toBe(true);
    // The first GitHub sync: the workspace's row exists only if the lookup went through.
    expect(row(workspacePrId(ws('shipped')))?.state).toBe('merged');
    expect(storedItems(store).filter((r) => r.kind === 'linked_pr')).toEqual([]);
  });
});
