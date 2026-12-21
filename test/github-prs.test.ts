import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parsePrRef } from '../src/collectors/github-pr-item.js';
import { githubPrs } from '../src/collectors/github-prs.js';
import type { Json } from '../src/lib/json.js';
import { showBody } from '../src/read.js';
import { defaultSettings } from '../src/settings.js';
import { openStore, type Store } from '../src/store/db.js';
import { dismissMention } from '../src/store/mention-dismiss.js';
import { syncStates } from '../src/store/rows.js';
import { refreshItem, syncOne } from '../src/sync/engine.js';
import {
  answerSearch,
  clone,
  fakeRunner,
  fixture,
  graphqlVars,
  isLookup,
  isNotifications,
  ok,
  SAML_MESSAGE,
  storedItems,
  tempStore,
} from './helpers.js';

type Search = {
  data: {
    viewer: Json;
    review: Json & { nodes: Json[] };
    authored: Json & { nodes: Json[] };
    reviewed: Json & { nodes: Json[] };
  };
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
    // One call per search (none reviewed and no longer asked), then one for the four pull
    // requests' fields, one for the review threads of the two authored, one for what the two to
    // review need to tell whether they are back to the owner, and one page of unread
    // notifications (none: no mention to look up).
    expect(run.calls).toHaveLength(7);
    expect(run.calls.every((c) => c.command === 'gh')).toBe(true);
    expect(run.calls.filter((c) => isNotifications(c.args))).toHaveLength(1);
    expect(
      run.calls
        .filter((c) => !isNotifications(c.args))
        .every((c) => c.args[0] === 'api' && c.args[1] === 'graphql'),
    ).toBe(true);
    const queries = run.calls.map((c) => arg(c.args, 'q')).filter((q) => q !== undefined);
    expect(queries).toHaveLength(3);
    expect(queries.some((q) => q.includes(' review-requested:@me'))).toBe(true);
    expect(queries.some((q) => q.includes('reviewed-by:@me -review-requested:@me'))).toBe(true);
    expect(queries.some((q) => q.includes('author:@me'))).toBe(true);
    // A fixed order keeps offset paging steady while PRs are updated mid-sync.
    expect(queries.every((q) => q.includes('sort:created-asc'))).toBe(true);
    expect(run.calls.filter((c) => isLookup(c.args))).toHaveLength(3);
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

  it.each([
    ['approved', ['APPROVED'], ['APPROVED'], [], 'approved'],
    // GitHub's latest review per person is then the comment; the approval still stands.
    ['approved, then commented', ['COMMENTED'], ['APPROVED'], [], 'approved'],
    ['changes asked', ['CHANGES_REQUESTED'], ['CHANGES_REQUESTED'], [], 'changes_requested'],
    ['only commented', ['COMMENTED'], [], [], 'commented'],
    ['an approval dismissed', ['DISMISSED'], [], [], null],
    ['asked again by name', ['APPROVED'], ['APPROVED'], ['octo-dev'], null],
  ])(
    "keeps a pull request reviewed with the owner's standing verdict: %s",
    async (_, latest, opinionated, asked, verdict) => {
      const body = clone(fixture('github-search.json')) as Search;
      const pr = body.data.review.nodes.find((n) => n.number === 101) as Json;
      body.data.review.nodes = body.data.review.nodes.filter((n) => n !== pr);
      body.data.review.issueCount = body.data.review.nodes.length;
      body.data.reviewed = { issueCount: 1, nodes: [pr] };
      const mine = (states: string[]) => ({
        nodes: states.map((state) => ({ state, author: { login: 'octo-dev' } })),
      });
      pr.latestReviews = mine(latest);
      pr.latestOpinionatedReviews = mine(opinionated);
      pr.reviewRequests = {
        nodes: asked.map((login) => ({ requestedReviewer: { __typename: 'User', login } })),
      };
      await syncOne(deps(github(body)), githubPrs);
      const row = storedItems(store).find(
        (r) => r.id === 'github-prs:pr_reviewed:acme/widgets#101',
      );
      // Kept whether or not it is back to the owner: the panel's Waiting on author.
      expect(row?.data.backToYou).toBeNull();
      expect(row?.data.myReview).toBe(verdict);
    },
  );

  describe('back to you', () => {
    const t = (h: number) => `2026-11-24T1${h}:00:00Z`;
    const iso = (h: number) => `2026-11-24T1${h}:00:00.000Z`;
    const user = (login: string) => ({ __typename: 'User', login });
    const comment = (author: Json, h: number) => ({ createdAt: t(h), author });
    const review = (
      login: string,
      h: number,
      o: { body?: string; inline?: number; replies?: number; state?: string } = {},
    ) => ({
      submittedAt: t(h),
      state: o.state ?? 'COMMENTED',
      body: o.body ?? '',
      author: user(login),
      comments: {
        nodes: [
          ...Array.from({ length: o.inline ?? 0 }, () => ({ replyTo: null })),
          ...Array.from({ length: o.replies ?? 0 }, () => ({ replyTo: { id: 'PRRC_1' } })),
        ],
      },
    });
    const asked = (who: string, h: number) => ({
      createdAt: t(h),
      actor: { login: 'jo-example' },
      requestedReviewer: user(who),
    });
    const commit = (h: number) => ({ commit: { committedDate: t(h) } });
    const back = (o: Partial<Record<string, unknown>>) => ({
      at: null,
      by: 'jo-example',
      comments: 0,
      replies: 0,
      askedAgain: false,
      commits: 0,
      ...o,
    });

    // The owner is octo-dev; jo-example wrote the pull request.
    it.each([
      [
        'not when the owner never reviewed nor commented',
        { comments: [comment(user('jo-example'), 2)] },
        null,
      ],
      [
        'the author answered the owner, with commits since',
        {
          comments: [comment(user('octo-dev'), 1), comment(user('jo-example'), 3)],
          commits: [commit(0), commit(2), commit(2)],
        },
        back({ at: iso(3), comments: 1, commits: 2 }),
      ],
      [
        // Each reply in a thread is a review of its own, which GitHub's timeline leaves out.
        'replies in three threads of a review, and asked again',
        {
          reviews: [
            review('Octo-Dev', 1, { inline: 3 }),
            review('jo-example', 2, { replies: 1 }),
            review('jo-example', 2, { replies: 1 }),
            review('jo-example', 2, { replies: 1 }),
          ],
          requests: [asked('octo-dev', 0), asked('octo-dev', 3)],
        },
        back({ at: iso(3), replies: 3, askedAgain: true }),
      ],
      [
        'asked again, nothing said',
        { reviews: [review('octo-dev', 1, { body: 'Close' })], requests: [asked('octo-dev', 2)] },
        back({ at: iso(2), askedAgain: true }),
      ],
      [
        'not for bots and commits alone',
        {
          comments: [
            comment(user('octo-dev'), 1),
            comment({ __typename: 'Bot', login: 'ci' }, 2),
            comment(user('renovate[bot]'), 3),
          ],
          commits: [commit(2)],
        },
        null,
      ],
      [
        'not once the owner commented again',
        {
          comments: [
            comment(user('octo-dev'), 1),
            comment(user('jo-example'), 2),
            comment(user('octo-dev'), 3),
          ],
        },
        null,
      ],
      [
        "not for another reviewer's wordless approval, nor a request of someone else",
        {
          reviews: [review('octo-dev', 1, { body: 'Close' }), review('sam-example', 2)],
          requests: [asked('sam-example', 3)],
        },
        null,
      ],
      [
        // No longer asking the owner (`pr_reviewed`): back to them as one to review is.
        'reviewed, no longer asked, and answered since',
        {
          reviewed: true,
          reviews: [review('octo-dev', 1, { state: 'CHANGES_REQUESTED', body: 'Retry?' })],
          comments: [comment(user('jo-example'), 2)],
        },
        back({ at: iso(2), comments: 1 }),
      ],
      [
        'reviewed, no longer asked, not after an approval',
        {
          reviewed: true,
          reviews: [review('octo-dev', 1, { state: 'APPROVED' })],
          comments: [comment(user('jo-example'), 2)],
        },
        null,
      ],
    ])('%s', async (_, events, expected) => {
      const body = clone(fixture('github-search.json')) as Search;
      const pr = body.data.review.nodes.find((n) => n.number === 101) as Json;
      const reviewed = 'reviewed' in events;
      if (reviewed) {
        body.data.review.nodes = body.data.review.nodes.filter((n) => n !== pr);
        body.data.review.issueCount = body.data.review.nodes.length;
        body.data.reviewed = { issueCount: 1, nodes: [pr] };
      }
      const conn = (nodes: unknown[] = []) => ({ totalCount: nodes.length, nodes });
      const e = events as Record<string, unknown[] | undefined>;
      pr.backComments = conn(e.comments);
      pr.backReviews = conn(e.reviews);
      pr.backRequests = conn(e.requests);
      pr.backCommits = conn(e.commits);
      await syncOne(deps(github(body)), githubPrs);
      const kind = reviewed ? 'pr_reviewed' : 'pr_to_review';
      const row = storedItems(store).find((r) => r.id === `github-prs:${kind}:acme/widgets#101`);
      expect(row?.data.backToYou ?? null).toEqual(expected);
    });
  });

  describe('mentions', () => {
    const t = (h: number) => `2026-11-24T1${h}:00:00Z`;
    const PR_MENTION = 'github-prs:mention:9001';
    const ISSUE_MENTION = 'github-prs:mention:9002';
    const note = (id: string, reason: string, type: string, url: string | null, h = 5): Json => ({
      id,
      reason,
      unread: true,
      updated_at: t(h),
      subject: { type, title: `Subject ${id}`, url },
    });
    const api = 'https://api.github.com/repos';
    const said = (login: string, h: number | string, body: string, bot = false) => ({
      author: { __typename: bot ? 'Bot' : 'User', login },
      body,
      createdAt: typeof h === 'string' ? h : t(h),
    });
    /** GitHub's unread notifications, and each pull request or issue by `owner/name#n`. */
    function notifying(notifications: Json[] | 'fails', nodes: Record<string, Json | 'refused'>) {
      return fakeRunner((_c, args) => {
        if (isNotifications(args)) {
          return notifications === 'fails'
            ? { stdout: '', stderr: 'gh: HTTP 502', code: 1 }
            : ok(notifications);
        }
        const v = graphqlVars(args);
        if (!(v.query ?? '').includes('issueOrPullRequest')) {
          return answerSearch(args, fixture('github-search.json'));
        }
        const data: Json = {};
        const errors: Json[] = [];
        for (let i = 0; `o${i}` in v; i++) {
          const node = nodes[`${v[`o${i}`]}/${v[`n${i}`]}#${v[`p${i}`]}`];
          if (node === 'refused') {
            data[`a${i}`] = null;
            errors.push({ type: 'FORBIDDEN', path: [`a${i}`], message: SAML_MESSAGE });
          } else data[`a${i}`] = { issueOrPullRequest: node ?? null };
        }
        return ok(errors.length ? { data, errors } : { data });
      });
    }
    const PR_NODE = {
      ...said('jo-example', 0, 'Adds a retry.'),
      comments: {
        nodes: [
          said('jo-example', 1, 'Thanks! @Octo-Dev, does the backoff look right?'),
          // A bot quoting the mention later, and someone naming another account.
          said('ci', 3, '> @octo-dev, does the backoff look right?', true),
          said('sam-example', 4, 'cc @octo-devs'),
        ],
      },
      reviews: { nodes: [] },
    };
    const ISSUE_NODE = {
      ...said('nora-example', 2, 'Where are the styles? @acme/maps'),
      comments: { nodes: [] },
    };
    const NOTIFICATIONS = [
      note('9001', 'mention', 'PullRequest', `${api}/acme/widgets/pulls/101`),
      note('9002', 'team_mention', 'Issue', `${api}/acme/handbook/issues/12`),
      note('9003', 'review_requested', 'PullRequest', `${api}/acme/widgets/pulls/101`),
      note('9004', 'mention', 'Discussion', null),
      note('9005', 'mention', 'PullRequest', `${api}/secret-org/app/pulls/3`, 6),
      // Read after its one mention, unread again by a later comment: no new mention, no row.
      {
        ...note('9006', 'team_mention', 'Issue', `${api}/acme/handbook/issues/12`),
        last_read_at: t(3),
      },
    ];
    const NODES = {
      'acme/widgets#101': PR_NODE,
      'acme/handbook#12': ISSUE_NODE,
      'secret-org/app#3': 'refused' as const,
    };
    const mention = (id: string) => storedItems(store).find((r) => r.id === id);

    it("reads who mentioned the owner, and when, from GitHub's unread notifications", async () => {
      const out = await syncOne(deps(notifying(NOTIFICATIONS, NODES)), githubPrs);
      expect(out.ok).toBe(true);
      expect(mention(PR_MENTION)).toMatchObject({
        kind: 'mention',
        title: 'Subject 9001',
        url: 'https://github.com/acme/widgets/pull/101',
        data: {
          reason: 'mention',
          repo: 'acme/widgets',
          number: 101,
          type: 'pull_request',
          by: 'jo-example',
          mentionedAt: '2026-11-24T11:00:00.000Z',
        },
      });
      expect(mention(ISSUE_MENTION)).toMatchObject({
        url: 'https://github.com/acme/handbook/issues/12',
        data: { type: 'issue', by: 'nora-example', mentionedAt: '2026-11-24T12:00:00.000Z' },
      });
      // Refused: listed, without who nor when.
      expect(mention('github-prs:mention:9005')?.data).toMatchObject({
        by: null,
        mentionedAt: null,
      });
      expect(mention('github-prs:mention:9006')).toBeUndefined();
      expect(storedItems(store).filter((r) => r.kind === 'mention')).toHaveLength(3);
      expect(out.warnings).toEqual([
        expect.stringMatching(/^1 unread mention on GitHub not on a pull request/),
      ]);
    });

    it('goes when read on GitHub or dismissed, a newer one comes back, and none goes when GitHub fails', async () => {
      await syncOne(deps(notifying(NOTIFICATIONS, NODES)), githubPrs);
      const dismissed = (id = ISSUE_MENTION) =>
        showBody(store, 'mention', clock).items.find((i) => i.id === id)?.data.dismissedAt;
      // Dismiss is cockpit's own: nothing is asked of GitHub.
      const REFUSED = 'github-prs:mention:9005';
      expect(dismissMention(store, ISSUE_MENTION, clock)).toBe(true);
      expect(dismissMention(store, REFUSED, clock)).toBe(true);
      expect(dismissMention(store, 'github-prs:mention:1', clock)).toBe(false);
      expect(dismissed()).toBe(clock.toISOString());

      // Mentions that cannot be read: the pull requests still sync, the mentions stay.
      clock = new Date('2026-11-25T09:00:00.000Z');
      const fails = await syncOne(deps(notifying('fails', NODES)), githubPrs);
      expect(fails).toMatchObject({ ok: true, gone: 0 });
      expect(fails.warnings).toEqual([expect.stringMatching(/mentions could not be read/)]);
      // Opened on GitHub: no longer unread. The refused one changes, and stays dismissed.
      const read = NOTIFICATIONS.filter((n) => n.id !== '9001').map((n) =>
        n.id === '9005' ? { ...n, updated_at: '2026-11-25T08:30:00Z' } : n,
      );
      await syncOne(deps(notifying(read, NODES)), githubPrs);
      expect(mention(PR_MENTION)?.goneAt).toBe(clock.toISOString());
      expect(dismissed()).toBe('2026-11-25T08:00:00.000Z');
      expect(dismissed(REFUSED)).toBe('2026-11-25T08:00:00.000Z');

      // Mentioned again on the issue, after Dismiss: dismissed no longer.
      const again = {
        ...ISSUE_NODE,
        comments: { nodes: [said('nora-example', '2026-11-25T08:45:00Z', 'Ping @acme/maps')] },
      };
      await syncOne(deps(notifying(read, { ...NODES, 'acme/handbook#12': again })), githubPrs);
      expect(dismissed()).toBeNull();
    });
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
    // The fields' lookup, as GitHub answers it, holds no review threads.
    const noThreads = clone(fixture('github-search.json')) as Search;
    for (const n of noThreads.data.authored.nodes) delete n.reviewThreads;
    const run = fakeRunner((_c, args) =>
      isLookup(args) && (graphqlVars(args).query ?? '').includes('reviewThreads')
        ? { stdout: '', stderr: 'gh: HTTP 502', code: 1 }
        : answerSearch(args, noThreads),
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
      // The three searches, the fields and the review threads of #12, the unread
      // notifications, then one call that looks up every missing pull request to name the org.
      expect(run.calls).toHaveLength(7);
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
