import { messageOf } from '../lib/exec.js';
import { bool, type Json, lower, num, obj, str } from '../lib/json.js';
import {
  graphql,
  graphqlError,
  graphqlErrors,
  lookupPrs,
  ownerOf,
  type PrLookup,
  type Refusal,
  refusalAdvice,
} from './github-api.js';
import { BACK_BODY, backToYou, backUnknown } from './github-back-to-you.js';
import { KIND_LINKED_PR, lookupWorkspacesAndLinked } from './github-linked.js';
import { KIND_MENTION, lookupMentions, type MentionLookup } from './github-mentions.js';
import {
  conflicts,
  isViewer,
  itemId,
  KIND_TO_REVIEW,
  KIND_WAITING,
  type PrRef,
  parsePrRef,
  reviewRequested,
  SOURCE,
  toItem,
} from './github-pr-item.js';
import { KIND_RELEASE, lookupReleases } from './github-release.js';
import {
  type Hits,
  type ListKey,
  nameRefusals,
  outcome,
  REVIEW_QUERY,
  refusalWarnings,
  type SearchOutcome,
  searchList,
} from './github-search.js';
import { liveWorkspaces, lookupWorkspaces } from './github-workspaces.js';
import {
  type Collector,
  type CollectorContext,
  type ItemInput,
  ItemNotFoundError,
  type RefreshResult,
} from './types.js';
import { KIND_WORKSPACE_PR, workspacePrId } from './workspace-pr.js';

/**
 * Open pull requests that involve the signed-in user, across every repository the account
 * can see, read through the `gh` CLI. It never reads or stores a token: `gh` does the auth.
 *
 * - `pr_to_review`: review requested from the user (directly or through a team).
 * - `pr_waiting`: authored by the user.
 * - `mention`: an unread notification of a mention (`github-mentions.ts`).
 */

/** What the panel, the suggested moves and `--json` read of a pull request. */
const PR_BODY = `
  number title url state isDraft createdAt updatedAt
  repository { nameWithOwner isArchived }
  author { login }
  headRefName baseRefName additions deletions changedFiles
  reviewDecision mergeable mergeStateStatus
  comments { totalCount }
  reviewRequests(first: 30) {
    nodes { requestedReviewer { __typename ... on User { login name } ... on Team { slug name organization { login } } } }
  }
  latestReviews(first: 30) { nodes { state author { login } } }
  commits(last: 1) {
    nodes { commit { statusCheckRollup { state contexts(first: 1) {
      totalCount
      checkRunCountsByState { state count }
      statusContextCountsByState { state count }
    } } } }
  }`;

const PR_FIELDS = `fragment pr on PullRequest {${PR_BODY}\n}`;

/** Review threads read per pull request; past this, a warning says the count is short. */
const THREADS_PAGE = 100;

/**
 * Review request events read per pull request, newest last. Copilot's automatic review adds one
 * on every push, so the latest is often not for a reviewer still waited on.
 */
const REQUEST_EVENTS = 10;

/**
 * What only the owner's own pull requests need, asked in a call of their own so the review
 * requests do not carry it: their review threads (whether each is resolved, and who wrote its
 * last comment), and their last review requests. On 2026-12-03, 20 busy public pull requests
 * (about 390 threads) took 2 to 3.5 s in one call; with their last 10 review requests, 20 others
 * took 1.5 to 3.6 s.
 */
const OWN_BODY = `reviewThreads(first: ${THREADS_PAGE}) {
    totalCount nodes { isResolved comments(last: 1) { nodes { author { login } } } }
  }
  lastRequests: timelineItems(last: ${REQUEST_EVENTS}, itemTypes: [REVIEW_REQUESTED_EVENT]) {
    nodes { ... on ReviewRequestedEvent { createdAt requestedReviewer {
      __typename ... on User { login } ... on Team { slug organization { login } }
    } } }
  }`;

const SINGLE_QUERY = `
query($owner: String!, $name: String!, $number: Int!, $reviewQuery: String!) {
  viewer { login }
  repository(owner: $owner, name: $name) { pullRequest(number: $number) { ...pr ${OWN_BODY} ${BACK_BODY} } }
  review: search(type: ISSUE, query: $reviewQuery, first: 100) {
    issueCount
    nodes { ... on PullRequest { number } }
  }
}
${PR_FIELDS}`;

const LISTS: Record<ListKey, { kind: string; label: string }> = {
  review: { kind: KIND_TO_REVIEW, label: 'review requests' },
  authored: { kind: KIND_WAITING, label: 'authored pull requests' },
};

const prKey = (repo: string, number: number) => `${repo.toLowerCase()}#${number}`;

/** `toItem`, and for a pull request to review whether it is back to the owner (`backToYou`). */
function prItem(kind: string, pr: Json, viewer: string | null): ItemInput | null {
  const item = toItem(kind, pr, viewer);
  if (item && kind === KIND_TO_REVIEW) item.data.backToYou = backToYou(pr, viewer);
  return item;
}

/** `fields` of every pull request the searches found, by number, each asked once. */
async function lookupDetails(
  ctx: CollectorContext,
  lists: Hits[],
  fields: string,
): Promise<Map<string, PrLookup>> {
  const refs = new Map<string, PrRef>();
  for (const hit of lists.flatMap((l) => l.hits)) {
    const ref = parsePrRef(`${str(obj(hit.repository)?.nameWithOwner)}#${num(hit.number)}`);
    if (ref) refs.set(prKey(ref.repo, ref.number), ref);
  }
  const keys = [...refs.keys()];
  const answers = await lookupPrs(
    ctx,
    [...refs.values()].map((r) => ({ owner: r.owner, name: r.name, number: r.number })),
    fields,
  );
  return new Map(answers.map((a, i) => [keys[i] as string, a]));
}

/**
 * One search's pull requests with their fields, and what only the owner's need (`OWN_BODY`) or
 * only those to review need (`BACK_BODY`) when `extra` holds them. One refused on lookup is a
 * refusal of its organisation; one GitHub no longer finds (closed in between) is left out, and
 * the count check (`outcome`) then marks nothing gone.
 */
function withDetails(
  list: Hits,
  details: Map<string, PrLookup>,
  extra: Map<string, PrLookup>,
): Hits {
  const hits: Json[] = [];
  const refused = [...list.refused];
  for (const hit of list.hits) {
    const key = prKey(str(obj(hit.repository)?.nameWithOwner) ?? '', num(hit.number) ?? 0);
    const a = details.get(key);
    const o = extra.get(key);
    const { reviewThreads, lastRequests, backComments, backReviews, backRequests, backCommits } =
      (o?.status === 'found' && o.nodes[0]) || {};
    if (a?.status === 'found' && a.nodes[0])
      hits.push({
        ...a.nodes[0],
        reviewThreads,
        lastRequests,
        backComments,
        backReviews,
        backRequests,
        backCommits,
      });
    else if (a?.status === 'refused') refused.push(a.refusal);
  }
  return { ...list, hits, refused };
}

/** The owner's pull requests with more review threads than were read: their count is short. */
function threadWarnings(lists: { kind: string; outcome: SearchOutcome }[]): string[] {
  return lists
    .filter((l) => l.kind === KIND_WAITING)
    .flatMap((l) => l.outcome.nodes)
    .filter((pr) => (num(obj(pr.reviewThreads)?.totalCount) ?? 0) > THREADS_PAGE)
    .map(
      (pr) =>
        `${str(obj(pr.repository)?.nameWithOwner)}#${num(pr.number)} has more than ${THREADS_PAGE} review threads: only the first ${THREADS_PAGE} were counted for the comments to answer.`,
    );
}

/** Pull requests to review too busy to tell whether they are back to the owner (`backUnknown`). */
function backWarnings(
  lists: { kind: string; outcome: SearchOutcome }[],
  viewer: string | null,
): string[] {
  return lists
    .filter((l) => l.kind === KIND_TO_REVIEW)
    .flatMap((l) => l.outcome.nodes)
    .filter((pr) => backUnknown(pr, viewer))
    .map(
      (pr) =>
        `${str(obj(pr.repository)?.nameWithOwner)}#${num(pr.number)} has more comments or reviews than cockpit reads, none of them yours: whether it is back to you cannot be told.`,
    );
}

export const githubPrs: Collector = {
  name: SOURCE,
  kinds: [
    KIND_TO_REVIEW,
    KIND_WAITING,
    KIND_WORKSPACE_PR,
    KIND_LINKED_PR,
    KIND_RELEASE,
    KIND_MENTION,
  ],
  // Activity time ticks with every comment or push, and check counts move on every sync while
  // CI runs; the meaningful parts (checks.state, comments, additions, ...) are logged anyway.
  volatileFields: [/^updatedAt$/, /^data\.checks\.(total|counts\..*)$/],

  /** GitHub reports `unknown` mergeability until it recomputes it; keep the last known value. */
  carryOver(previous, next) {
    const prev = previous.data;
    const data = { ...next.data };
    const known = (v: unknown) => typeof v === 'string' && v !== 'unknown';
    if (!known(data.mergeable) && known(prev.mergeable)) {
      data.mergeable = prev.mergeable;
      data.hasConflicts = conflicts(prev.mergeable);
    }
    if (!known(data.mergeStateStatus) && known(prev.mergeStateStatus)) {
      data.mergeStateStatus = prev.mergeStateStatus;
    }
    return { ...next, data };
  },

  async sync(ctx) {
    // The workspaces' and tickets' pull requests are looked up alongside the searches. A failure
    // there is not theirs: their rows still refresh, and its rows stay as they were, warned.
    const workspaceLookup = lookupWorkspacesAndLinked(ctx).then(
      (r) => ({ ...r, error: null }),
      (err: unknown) => ({
        items: [] as ItemInput[],
        refused: new Map<string, Refusal>(),
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    // The releases too. A failure there fails the sync and keeps their rows as they were.
    const releaseLookup = lookupReleases(ctx).then(
      (r) => ({ ...r, error: null }),
      (err: unknown) => ({ items: [] as ItemInput[], none: [] as string[], error: messageOf(err) }),
    );
    // Both searches side by side, then the fields of what they found. A list that cannot be read
    // keeps its rows as they were and fails the sync, but the other list and the workspaces
    // still refresh.
    const searches = await Promise.all(
      (['review', 'authored'] as const).map((key) =>
        searchList(ctx, key).then(
          (hits) => ({ key, hits, error: null }),
          (err: unknown) => ({ key, hits: null, error: messageOf(err) }),
        ),
      ),
    );
    const found = searches.flatMap((s) => (s.hits ? [s.hits] : []));
    const viewer = found.find((h) => h.viewer !== null)?.viewer ?? null;
    // The fields of what both found, what only the owner's own need and what only those to
    // review need, side by side; and the mentions, which need the owner's login.
    const authored = searches.find((s) => s.key === 'authored')?.hits;
    const toReview = searches.find((s) => s.key === 'review')?.hits;
    const mentionLookup: Promise<MentionLookup & { error: string | null }> = lookupMentions(
      ctx,
      viewer,
    ).then(
      (r) => ({ ...r, error: null }),
      (err: unknown) => ({ items: [], complete: false, warnings: [], error: messageOf(err) }),
    );
    const lookup = (lists: Hits[], fields: string) =>
      lookupDetails(ctx, lists, fields).then(
        (map) => ({ map, error: null }),
        (err: unknown) => ({ map: new Map<string, PrLookup>(), error: messageOf(err) }),
      );
    const [details, own, back] = await Promise.all([
      lookup(found, PR_BODY),
      lookup(authored ? [authored] : [], OWN_BODY),
      lookup(toReview ? [toReview] : [], BACK_BODY),
    ]);
    const lists: { kind: string; outcome: SearchOutcome }[] = [];
    const failed = new Map<string, string[]>();
    for (const s of searches) {
      const { kind, label } = LISTS[s.key];
      // Only the comments to answer and the waiting time hang on the owner's own lookup: when it
      // fails, the list still holds, with those unknown (null), and a warning says why.
      const error = s.error ?? details.error;
      if (s.hits === null || error !== null) {
        failed.set(error ?? '', [...(failed.get(error ?? '') ?? []), label]);
        continue;
      }
      const h = withDetails(s.hits, details.map, s.key === 'review' ? back.map : own.map);
      lists.push({ kind, outcome: outcome(label, h.hits, h.issueCount, h.refused) });
    }
    const items = lists
      .flatMap((l) => l.outcome.nodes.map((pr) => prItem(l.kind, pr, viewer)))
      .filter((i): i is ItemInput => i !== null);

    // Organisations that refused, by lowercase login: their stored rows stay untouched.
    const refusedOrgs = new Map<string, Refusal>();
    const named = (r: Refusal) => {
      const owner = r.org?.toLowerCase();
      if (owner && !refusedOrgs.has(owner)) refusedOrgs.set(owner, r);
    };
    for (const l of lists) l.outcome.refused.forEach(named);
    if (lists.some((l) => l.outcome.refused.some((r) => r.org === null))) {
      const returned = new Set(items.map((i) => i.id));
      await nameRefusals(ctx, ctx.items(), returned, lists, refusedOrgs);
    }

    const workspaces = await workspaceLookup;
    for (const r of workspaces.refused.values()) named(r);
    items.push(...workspaces.items);
    const releases = await releaseLookup;
    items.push(...releases.items);
    const e = releases.error;
    if (e !== null) failed.set(e, [...(failed.get(e) ?? []), 'releases']);
    const mentions = await mentionLookup;
    items.push(...mentions.items);
    const m = mentions.error;
    if (m !== null) failed.set(m, [...(failed.get(m) ?? []), 'mentions']);

    const complete = Object.fromEntries(lists.map((l) => [l.kind, l.outcome.complete]));
    const error = [...failed].map(([e, labels]) => `${labels.join(' and ')}: ${e}`).join('; ');
    const unexplained = lists.flatMap((l) => l.outcome.refused.filter((r) => r.org === null));
    return {
      items,
      covers: (row) => {
        if (row.kind === KIND_RELEASE) return releases.error === null;
        if (row.kind === KIND_MENTION) return mentions.complete;
        if (row.kind === KIND_WORKSPACE_PR || row.kind === KIND_LINKED_PR) {
          return workspaces.error === null && !workspaces.refused.has(row.id);
        }
        const owner = ownerOf(row.data.repo);
        return complete[row.kind] === true && !(owner && refusedOrgs.has(owner));
      },
      ...(error ? { error } : {}),
      warnings: [
        ...lists.map((l) => l.outcome.warning),
        ...refusalWarnings(refusedOrgs, unexplained),
        ...threadWarnings(lists),
        ...backWarnings(lists, viewer),
        ...mentions.warnings,
        own.error === null || !lists.some((l) => l.kind === KIND_WAITING)
          ? null
          : `The review comments to answer and the review requests of your pull requests could not be read (${own.error}); they show as unknown until the next sync.`,
        back.error === null || !lists.some((l) => l.kind === KIND_TO_REVIEW)
          ? null
          : `Whether the pull requests to review are back to you could not be read (${back.error}); none shows as back to you until the next sync.`,
        workspaces.error === null
          ? null
          : `The pull requests of Orca workspaces and of your tickets could not be looked up (${workspaces.error}); their last known state was kept.`,
        ...releases.none.map(
          (repo) =>
            `${repo}: GitHub shows no published release, so its action shows no release status; check the repository's name in the settings' "actions".`,
        ),
      ].filter((w): w is string => w !== null),
    };
  },

  handles(ref) {
    return ref.startsWith(WORKSPACE_PR_PREFIX) || parsePrRef(ref) !== null;
  },

  async refresh(ctx, ref): Promise<RefreshResult> {
    if (ref.startsWith(WORKSPACE_PR_PREFIX)) return refreshWorkspacePr(ctx, ref);
    const pr = parsePrRef(ref);
    if (!pr) throw new ItemNotFoundError(`not a pull request reference: ${ref}`);
    const ids: Record<string, string> = {
      [KIND_TO_REVIEW]: itemId(KIND_TO_REVIEW, pr.repo, pr.number),
      [KIND_WAITING]: itemId(KIND_WAITING, pr.repo, pr.number),
    };
    const rows = new Map(ctx.items().map((r) => [r.id, r]));
    const body = await graphql(ctx, SINGLE_QUERY, {
      owner: pr.owner,
      name: pr.name,
      number: pr.number,
      reviewQuery: `repo:${pr.repo} ${REVIEW_QUERY}`,
    });
    const errors = graphqlErrors(body);
    const data = obj(body.data);
    const node = obj(obj(data?.repository)?.pullRequest);
    if (!node && errors.length > 0 && errors.every((e) => e.type === 'NOT_FOUND')) {
      const known = Object.values(ids).filter((id) => rows.has(id));
      if (known.length === 0)
        throw new ItemNotFoundError(`no pull request ${pr.repo}#${pr.number}`);
      return { items: [], gone: known.map((id) => ({ id })) };
    }
    if (errors.length > 0) throw graphqlError(errors);
    if (!data || !node) throw new Error('gh api graphql: response has no pull request');

    const viewer = str(obj(data.viewer)?.login);
    const open = lower(node.state) === 'open' && bool(obj(node.repository)?.isArchived) !== true;
    const requested = reviewRequested(node, viewer, obj(data.review), pr.number);
    const authoredByViewer = isViewer(str(obj(node.author)?.login), viewer);

    const result: RefreshResult = { items: [], gone: [] };
    const decide = (kind: string, qualifies: boolean | null) => {
      const item = prItem(kind, node, viewer);
      const row = rows.get(ids[kind] ?? '');
      // Not sure: keep the row's current standing, only refreshing its fields.
      const keep = qualifies ?? (row !== undefined && row.goneAt === null);
      if (keep && item) result.items.push(item);
      else if (qualifies === false) {
        result.gone.push({ id: ids[kind] as string, ...(item ? { lastSeen: item } : {}) });
      }
    };
    decide(KIND_TO_REVIEW, open ? requested : false);
    decide(KIND_WAITING, open && authoredByViewer);
    return result;
  },
};

const WORKSPACE_PR_PREFIX = `${SOURCE}:${KIND_WORKSPACE_PR}:`;

/** Looks up what one workspace points to again. A refusal fails the refresh, naming the organisation. */
async function refreshWorkspacePr(ctx: CollectorContext, ref: string): Promise<RefreshResult> {
  const ws = liveWorkspaces(ctx).find((w) => workspacePrId(w.id) === ref);
  const own = ctx.items().find((r) => r.id === ref);
  if (!ws) {
    if (!own) throw new ItemNotFoundError(`no workspace for ${ref}`);
    return { items: [], gone: own.goneAt === null ? [{ id: ref }] : [] };
  }
  const { items, refused } = await lookupWorkspaces(ctx, [ws]);
  const r = refused.get(ref);
  if (r) {
    throw new Error(
      `GitHub refused access to pull requests of ${r.org} ("${r.message}"). ${refusalAdvice(r.org, r.message)}`,
    );
  }
  const item = items[0];
  if (item) return { items: [item], gone: [] };
  // Nothing to say about the workspace (a folder that is not git, no GitHub remote, ...).
  return { items: [], gone: own && own.goneAt === null ? [{ id: ref }] : [] };
}
