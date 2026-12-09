import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parsePrRef } from '../src/collectors/github-pr-item.js';
import { githubPrs } from '../src/collectors/github-prs.js';
import type { Json } from '../src/lib/json.js';
import { defaultSettings } from '../src/settings.js';
import { openStore, type Store } from '../src/store/db.js';
import { syncStates } from '../src/store/rows.js';
import { refreshItem, syncOne } from '../src/sync/engine.js';
import {
  answerSearch,
  clone,
  fakeRunner,
  fixture,
  graphqlVars,
  isLookup,
  ok,
  SAML_MESSAGE,
  storedItems,
  tempStore,
} from './helpers.js';

type Search = {
  data: { viewer: Json; review: Json & { nodes: Json[] }; authored: Json & { nodes: Json[] } };
};

let store: Store;
let cleanup: () => void;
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

let clock = new Date('2026-11-25T08:00:00.000Z');
const deps = (run: ReturnType<typeof fakeRunner>) => ({
  db: store.sqlite,
  run,
  env: {},
  now: () => clock,
});

/** GitHub holding `body`: the searches, and the pull requests looked up by number. */
const github = (body: unknown = fixture('github-search.json')) =>
  fakeRunner((_c, args) => answerSearch(args, body));

/** The value passed to `gh api graphql` for `-f/-F name=...`. */
function arg(args: string[], name: string): string | undefined {
  const hit = args.find((a) => a.startsWith(`${name}=`));
  return hit?.slice(name.length + 1);
}

describe('github-prs collector', () => {
  it('reads each search, then the pull requests by number, through gh, with no token handling', async () => {
    const run = github();
    const out = await syncOne(deps(run), githubPrs);
    expect(out).toMatchObject({ ok: true, seen: 4, appeared: 4 });
    // One call per search, then one for the four pull requests' fields and one for the review
    // threads of the two authored.
    expect(run.calls).toHaveLength(4);
    expect(run.calls.every((c) => c.command === 'gh')).toBe(true);
    expect(run.calls.every((c) => c.args[0] === 'api' && c.args[1] === 'graphql')).toBe(true);
    const queries = run.calls.map((c) => arg(c.args, 'q')).filter((q) => q !== undefined);
    expect(queries).toHaveLength(2);
    expect(queries.some((q) => q.includes('review-requested:@me'))).toBe(true);
    expect(queries.some((q) => q.includes('author:@me'))).toBe(true);
    // A fixed order keeps offset paging steady while PRs are updated mid-sync.
    expect(queries.every((q) => q.includes('sort:created-asc'))).toBe(true);
    expect(run.calls.filter((c) => isLookup(c.args))).toHaveLength(2);
    expect(run.calls.map((c) => c.args.join(' ')).join(' ')).not.toMatch(
      /token|GH_TOKEN|GITHUB_TOKEN/i,
    );
  });

  it('maps review requests and authored pull requests', async () => {
    await syncOne(deps(github()), githubPrs);
    const rows = storedItems(store);
    const byId = Object.fromEntries(rows.map((r) => [r.id, r]));

    expect(byId['github-prs:pr_to_review:acme/widgets#101']).toMatchObject({
      source: 'github-prs',
      kind: 'pr_to_review',
      title: 'Add retry to the widget fetcher',
      url: 'https://github.com/acme/widgets/pull/101',
      state: 'open',
      sourceCreatedAt: '2026-11-20T09:00:00.000Z',
      sourceUpdatedAt: '2026-11-24T16:30:00.000Z',
      data: expect.objectContaining({
        repo: 'acme/widgets',
        number: 101,
        author: 'jo-example',
        requestedFrom: 'user',
        checks: { state: 'success', total: 5, counts: { success: 4, skipped: 1 } },
      }),
    });
    expect(byId['github-prs:pr_to_review:acme/tools#7']?.data).toMatchObject({
      requestedFrom: 'team',
      reviewRequests: [{ id: 'team:acme/platform', type: 'team', login: 'acme/platform' }],
      checks: null,
      mergeable: 'unknown',
      hasConflicts: null,
    });

    expect(byId['github-prs:pr_waiting:acme/widgets#55']?.data).toMatchObject({
      isDraft: true,
      reviewDecision: 'review_required',
      checks: { state: 'failure', counts: { success: 2, failure: 1 } },
      hasConflicts: false,
    });
    expect(byId['github-prs:pr_waiting:octo-dev/dotfiles#12']?.data).toMatchObject({
      isDraft: false,
      reviewDecision: 'changes_requested',
      mergeable: 'conflicting',
      hasConflicts: true,
      checks: { state: 'pending', counts: { in_progress: 1, success: 1 } },
      latestReviews: [{ id: 'sam-example', author: 'sam-example', state: 'changes_requested' }],
      // Unresolved, last comment not the owner's (in any case): a reviewer's, a bot's, a deleted
      // account's.
      threadsToAnswer: 3,
    });
    expect(byId['github-prs:pr_to_review:acme/widgets#101']?.data.reviewRequests).toEqual([
      { id: 'user:octo-dev', type: 'user', login: 'octo-dev', name: null },
      { id: 'user:sam-example', type: 'user', login: 'sam-example', name: 'Sam Example' },
    ]);
    expect(syncStates(store.sqlite)[0]?.lastWarnings).toEqual([]);
  });

  it("dates the wait from the latest request of a reviewer still pending, not Copilot's", async () => {
    const body = clone(fixture('github-search.json')) as Search;
    const pr = body.data.authored.nodes.find((n) => n.number === 12) as Json;
    const user = (login: string) => ({ __typename: 'User', login });
    pr.reviewRequests = { nodes: [{ requestedReviewer: user('nora-example') }] };
    // Oldest first, as GitHub lists them: Nora asked, Ana asked then removed, Copilot on a push.
    pr.lastRequests = {
      nodes: [
        { createdAt: '2026-11-19T09:00:00Z', requestedReviewer: user('Nora-Example') },
        { createdAt: '2026-11-24T09:00:00Z', requestedReviewer: user('ana-example') },
        {
          createdAt: '2026-11-25T06:00:00Z',
          requestedReviewer: { __typename: 'Bot', login: 'copilot' },
        },
      ],
    };
    await syncOne(deps(github(body)), githubPrs);
    const row = storedItems(store).find(
      (r) => r.id === 'github-prs:pr_waiting:octo-dev/dotfiles#12',
    );
    expect(row?.data.reviewRequestedAt).toBe('2026-11-19T09:00:00.000Z');
  });

  it.each([
    // GitHub keeps APPROVED when the approver is asked again, and drops their review.
    ['the approver was asked again', ['tim-example'], [], 'review_required'],
    ['asked again, approval still listed', ['tim-example'], ['tim-example'], 'review_required'],
    ['another reviewer has not answered yet', ['nora-example'], ['Tim-Example'], 'approved'],
  ])('says approved only while an approval stands: %s', async (_, asked, approvers, decision) => {
    const body = clone(fixture('github-search.json')) as Search;
    const pr = body.data.authored.nodes.find((n) => n.number === 12) as Json;
    pr.reviewDecision = 'APPROVED';
    pr.reviewRequests = {
      nodes: asked.map((login) => ({ requestedReviewer: { __typename: 'User', login } })),
    };
    pr.latestReviews = {
      nodes: approvers.map((login) => ({ state: 'APPROVED', author: { login } })),
    };
    await syncOne(deps(github(body)), githubPrs);
    const row = storedItems(store).find((r) => r.id.endsWith('dotfiles#12'));
    expect(row?.data.reviewDecision).toBe(decision);
  });

  it('fails on GraphQL errors and leaves the store alone', async () => {
    await syncOne(deps(github()), githubPrs);
    const before = storedItems(store);
    const run = fakeRunner(() => ({
      stdout: JSON.stringify({
        data: null,
        errors: [{ type: 'FORBIDDEN', message: 'Resource protected by SAML' }],
      }),
      stderr: 'gh: Resource protected by SAML',
      code: 1,
    }));
    const out = await syncOne(deps(run), githubPrs);
    expect(out.ok).toBe(false);
    expect(out.error).toContain('SAML');
    expect(storedItems(store)).toEqual(before);
  });

  it('on HTTP 502 for one search, fails the sync but still refreshes the other list', async () => {
    await syncOne(deps(github()), githubPrs);
    const reviewRows = () => storedItems(store).filter((r) => r.kind === 'pr_to_review');
    const before = reviewRows();
    const next = clone(fixture<Search>('github-search.json'));
    (next.data.authored.nodes[1] as Json).title = 'Fix flaky clock test, take two';
    next.data.review.nodes = [];
    next.data.review.issueCount = 0;
    const run = fakeRunner((_c, args) =>
      (graphqlVars(args).query ?? '').includes('review: search')
        ? { stdout: '', stderr: 'gh: HTTP 502', code: 1 }
        : answerSearch(args, next),
    );
    const out = await syncOne(deps(run), githubPrs);
    expect(out).toMatchObject({ ok: false, gone: 0 });
    expect(out.error).toMatch(/review requests.*502/);
    expect(reviewRows()).toEqual(before);
    expect(storedItems(store).find((r) => r.id.endsWith('dotfiles#12'))?.title).toBe(
      'Fix flaky clock test, take two',
    );
  });

  it('keeps your pull requests when only their review threads cannot be read, and says so', async () => {
    await syncOne(deps(github()), githubPrs);
    const run = fakeRunner((_c, args) =>
      isLookup(args) && (graphqlVars(args).query ?? '').includes('reviewThreads')
        ? { stdout: '', stderr: 'gh: HTTP 502', code: 1 }
        : answerSearch(args, fixture('github-search.json')),
    );
    const out = await syncOne(deps(run), githubPrs);
    expect(out).toMatchObject({ ok: true, gone: 0 });
    expect(out.warnings).toEqual([expect.stringContaining('502')]);
    const mine = storedItems(store).filter((r) => r.kind === 'pr_waiting' && r.goneAt === null);
    expect(mine.length).toBeGreaterThan(0);
    for (const r of mine) expect(r.data).toMatchObject({ threadsToAnswer: null });
  });

  it("counts what was merged since an opted-in action's latest release, and keeps it when GitHub fails", async () => {
    const settings = () => ({
      ...defaultSettings(),
      actions: [
        {
          kind: 'workflow' as const,
          label: 'Release',
          repository: 'acme/widgets',
          workflow: 'release.yml',
          ref: 'main',
          inputs: {},
          hold: 10,
          showRelease: true,
        },
      ],
    });
    const releases = (fail: boolean) =>
      fakeRunner((_c, args) => {
        const query = graphqlVars(args).query ?? '';
        if (fail && query.includes('latestRelease'))
          return { stdout: '', stderr: 'gh: HTTP 502', code: 1 };
        if (query.includes('latestRelease'))
          return ok({
            data: {
              repository: {
                defaultBranchRef: { name: 'trunk' },
                latestRelease: {
                  tagName: 'v4.12.3',
                  url: 'https://github.com/acme/widgets/releases/tag/v4.12.3',
                  publishedAt: '2026-11-20T10:00:00Z',
                },
              },
            },
          });
        if (query.includes('issueCount }')) return ok({ data: { search: { issueCount: 9 } } });
        return answerSearch(args, fixture('github-search.json'));
      });
    const first = releases(false);
    expect(await syncOne({ ...deps(first), settings }, githubPrs)).toMatchObject({ ok: true });
    expect(first.calls.map((c) => arg(c.args, 'q'))).toContain(
      'repo:acme/widgets is:pr is:merged base:trunk merged:>2026-11-20T10:00:00.000Z',
    );
    const row = () => storedItems(store).find((r) => r.kind === 'release');
    const stored = row();
    expect(stored).toMatchObject({ title: 'v4.12.3', goneAt: null, data: { mergedSince: 9 } });

    const out = await syncOne({ ...deps(releases(true)), settings }, githubPrs);
    expect(out.ok).toBe(false);
    expect(out.error).toMatch(/releases.*502/);
    expect(row()).toEqual(stored);
  });

  it('marks pull requests gone when they leave the searches', async () => {
    await syncOne(deps(github()), githubPrs);
    const next = clone(fixture<Search>('github-search.json'));
    next.data.authored.nodes = next.data.authored.nodes.slice(1);
    next.data.authored.issueCount = 1;
    const out = await syncOne(deps(github(next)), githubPrs);
    expect(out).toMatchObject({ gone: 1, warnings: [] });
    const goneRow = storedItems(store).find((r) => r.goneAt !== null);
    expect(goneRow?.id).toBe('github-prs:pr_waiting:acme/widgets#55');
  });

  it('marks nothing gone, per kind, when the answer holds fewer PRs than GitHub counts', async () => {
    await syncOne(deps(github()), githubPrs);
    const next = clone(fixture<Search>('github-search.json'));
    // A node GitHub could not return (null) and one that is simply missing from the page.
    next.data.authored.nodes = [null as unknown as Json];
    next.data.review.nodes = next.data.review.nodes.slice(1);
    next.data.review.issueCount = 1;
    const out = await syncOne(deps(github(next)), githubPrs);
    expect(out).toMatchObject({ ok: true, gone: 1 });
    expect(out.warnings).toEqual([
      'GitHub returned 0 of 2 authored pull requests; pull requests missing from the answer were not marked gone',
    ]);
    const gone = storedItems(store).filter((r) => r.goneAt !== null);
    expect(gone.map((r) => r.id)).toEqual(['github-prs:pr_to_review:acme/widgets#101']);
    expect(syncStates(store.sqlite)[0]?.lastWarnings).toEqual(out.warnings);
  });

  describe('an organisation that refuses access', () => {
    const SAML = {
      type: 'FORBIDDEN',
      extensions: { saml_failure: true },
      message: SAML_MESSAGE,
    };
    const rowsNow = () => storedItems(store);
    const acmeRows = () => rowsNow().filter((r) => r.id.includes(':acme/'));

    /** First sync: the fixture plus a second pull request in octo-dev/dotfiles. */
    async function seed() {
      const first = clone(fixture<Search>('github-search.json'));
      const twelve = first.data.authored.nodes[1] as Json;
      first.data.authored.nodes.push({
        ...clone(twelve),
        number: 13,
        url: 'https://github.com/octo-dev/dotfiles/pull/13',
      });
      first.data.authored.issueCount = 3;
      await syncOne(deps(github(first)), githubPrs);
    }

    it('skips it, keeps its pull requests as they were, and refreshes the others', async () => {
      await seed();
      const before = acmeRows();
      expect(before).toHaveLength(3);

      // acme's pull requests come back as null nodes, each with a SAML error on its path.
      const next = clone(fixture<Search>('github-search.json'));
      next.data.review.nodes = [null, null] as unknown as Json[];
      const twelve = next.data.authored.nodes[1] as Json;
      twelve.title = 'Fix flaky clock test, take two';
      next.data.authored.nodes = [null as unknown as Json, twelve];
      // #13 was merged: it is no longer in the search.
      next.data.authored.issueCount = 2;
      const answer = {
        ...next,
        errors: [
          { ...SAML, path: ['review', 'nodes', 0] },
          { ...SAML, path: ['review', 'nodes', 1] },
          { ...SAML, path: ['authored', 'nodes', 0] },
        ],
      };
      // acme's pull requests are refused again when looked up by number (to name the org).
      const run = fakeRunner((_c, args) =>
        answerSearch(args, answer, {
          'acme/widgets#101': 'refused',
          'acme/tools#7': 'refused',
          'acme/widgets#55': 'refused',
          'octo-dev/dotfiles#13': { number: 13 },
        }),
      );
      clock = new Date('2026-11-25T09:00:00.000Z');
      const out = await syncOne(deps(run), githubPrs);

      expect(out).toMatchObject({ ok: true, error: null, changed: 1, gone: 1 });
      // The two searches, the fields and the review threads of #12, then one call that looks up
      // every missing pull request to name the org.
      expect(run.calls).toHaveLength(5);
      expect(acmeRows()).toEqual(before);
      expect(rowsNow().find((r) => r.id.endsWith('dotfiles#12'))?.title).toBe(
        'Fix flaky clock test, take two',
      );
      expect(rowsNow().find((r) => r.id.endsWith('dotfiles#13'))?.goneAt).toBe(
        '2026-11-25T09:00:00.000Z',
      );
      expect(out.warnings).toEqual([
        `GitHub refused access to pull requests of acme ("${SAML_MESSAGE}"): those it did not return were kept as last seen, not marked gone; the others were refreshed. Its SAML single sign-on session has probably expired: sign in again at https://github.com/orgs/acme/sso, and if that is not enough run \`gh auth refresh -h github.com\`.`,
      ]);
      expect(syncStates(store.sqlite)[0]).toMatchObject({
        lastOutcome: 'success',
        lastWarnings: out.warnings,
      });
    });
  });

  describe('refresh', () => {
    it('parses pull request references', () => {
      expect(parsePrRef('https://github.com/acme/widgets/pull/101')).toMatchObject({
        repo: 'acme/widgets',
        number: 101,
      });
      expect(parsePrRef('https://github.com/acme/widgets/pull/101/files')).toMatchObject({
        number: 101,
      });
      expect(parsePrRef('github-prs:pr_waiting:acme/widgets#55')).toMatchObject({
        owner: 'acme',
        name: 'widgets',
        number: 55,
      });
      expect(parsePrRef('acme/widgets#55')).toMatchObject({ number: 55 });
      expect(parsePrRef('orca-workspaces:workspace:x')).toBeNull();
      expect(parsePrRef('https://github.com/acme/widgets/issues/3')).toBeNull();
    });

    const _single = (pr: Json, listed: number[] = []) =>
      fakeRunner(() =>
        ok({
          data: {
            viewer: { login: 'octo-dev' },
            repository: { pullRequest: pr },
            review: { issueCount: listed.length, nodes: listed.map((number) => ({ number })) },
          },
        }),
      );
    const _reviewPr = () =>
      clone(fixture<Search>('github-search.json').data.review.nodes[0] as Json);
    const _teamPr = () => clone(fixture<Search>('github-search.json').data.review.nodes[1] as Json);

    it('reports a PR that does not exist as not found, without recording an error', async () => {
      const run = fakeRunner(() => ({
        stdout: JSON.stringify({
          data: {
            viewer: { login: 'octo-dev' },
            repository: { pullRequest: null },
            review: { nodes: [] },
          },
          errors: [{ type: 'NOT_FOUND', message: 'Could not resolve to a PullRequest' }],
        }),
        stderr: '',
        code: 1,
      }));
      const out = await refreshItem(deps(run), githubPrs, 'acme/widgets#999');
      expect(out).toMatchObject({ ok: false, notFound: true });
      expect(syncStates(store.sqlite)[0]).toMatchObject({
        lastError: null,
        lastOutcome: null,
      });
    });
  });
});
