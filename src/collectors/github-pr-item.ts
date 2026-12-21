import { arr, bool, type Json, lower, num, obj, str } from '../lib/json.js';
import { toIso } from '../lib/time.js';
import type { ItemInput } from './types.js';

/** What one pull request becomes: its id, its reference, and its item. */

export const SOURCE = 'github-prs';
export const KIND_TO_REVIEW = 'pr_to_review';
export const KIND_WAITING = 'pr_waiting';
/** An open pull request the owner reviewed, not theirs, no longer asking them. */
export const KIND_REVIEWED = 'pr_reviewed';

export interface PrRef {
  repo: string;
  owner: string;
  name: string;
  number: number;
}

/**
 * Whether the viewer's review is requested, from the PR itself where possible. A request by
 * name is in `reviewRequests`. A team request needs the search (the viewer's team membership
 * is not on the PR), which lags behind GitHub by seconds to minutes: when the search does not
 * list the PR, the answer is null (not sure) rather than false.
 */
export function reviewRequested(
  node: Json,
  viewer: string | null,
  search: Json | undefined,
  number: number,
): boolean | null {
  const requests = reviewRequests(node);
  if (requests.some((r) => r.type === 'user' && isViewer(r.login, viewer))) return true;
  if (!requests.some((r) => r.type === 'team')) return false;
  const listed = arr(search?.nodes).some((n) => num(obj(n)?.number) === number);
  return listed ? true : null;
}

export function itemId(kind: string, repo: string, number: number): string {
  return `${SOURCE}:${kind}:${repo}#${number}`;
}

/** Accepts a PR URL, a cockpit item id, or `owner/repo#123`. */
export function parsePrRef(ref: string): PrRef | null {
  const trimmed = ref.trim();
  const url = /^https?:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)(?:[/?#].*)?$/i.exec(
    trimmed,
  );
  if (url?.[1] && url[2] && url[3]) return mk(url[1], url[2], url[3]);
  const id = new RegExp(`^${SOURCE}:pr_[a-z_]+:([^/\\s]+)/([^#\\s]+)#(\\d+)$`).exec(trimmed);
  if (id?.[1] && id[2] && id[3]) return mk(id[1], id[2], id[3]);
  const short = /^([\w.-]+)\/([\w.-]+)#(\d+)$/.exec(trimmed);
  if (short?.[1] && short[2] && short[3]) return mk(short[1], short[2], short[3]);
  return null;
}

function mk(owner: string, name: string, number: string): PrRef {
  return { owner, name, repo: `${owner}/${name}`, number: Number(number) };
}

interface ReviewRequest {
  /** `user:<login>` or `team:<org>/<slug>`: the key the change log uses. */
  id: string;
  type: 'user' | 'team';
  login: string;
  /** The person's or the team's name on GitHub; null when they have none. */
  name: string | null;
}

function reviewRequests(pr: Json): ReviewRequest[] {
  const out: ReviewRequest[] = [];
  for (const n of arr(obj(pr.reviewRequests)?.nodes)) {
    const r = obj(obj(n)?.requestedReviewer);
    if (!r) continue;
    const user = r.__typename === 'User' ? str(r.login) : null;
    if (user) out.push({ id: `user:${user}`, type: 'user', login: user, name: str(r.name) });
    const slug = r.__typename === 'Team' ? str(r.slug) : null;
    if (slug) {
      const org = str(obj(r.organization)?.login);
      const login = org ? `${org}/${slug}` : slug;
      out.push({ id: `team:${login}`, type: 'team', login, name: str(r.name) });
    }
  }
  return out;
}

function checks(pr: Json): Json | null {
  const commit = obj(obj(arr(obj(pr.commits)?.nodes)[0])?.commit);
  const rollup = obj(commit?.statusCheckRollup);
  if (!rollup) return null;
  const ctx = obj(rollup.contexts);
  const counts: Record<string, number> = {};
  for (const list of [ctx?.checkRunCountsByState, ctx?.statusContextCountsByState]) {
    for (const e of arr(list)) {
      const s = lower(obj(e)?.state);
      const n = num(obj(e)?.count) ?? 0;
      if (s && n > 0) counts[s] = (counts[s] ?? 0) + n;
    }
  }
  return { state: lower(rollup.state), total: num(ctx?.totalCount), counts };
}

export function conflicts(mergeable: unknown): boolean | null {
  if (mergeable === 'conflicting') return true;
  if (mergeable === 'mergeable') return false;
  return null;
}

export function isViewer(login: string | null, viewer: string | null): boolean {
  return login !== null && viewer !== null && login.toLowerCase() === viewer.toLowerCase();
}

/** A GitHub App, or an account whose login ends in `[bot]`: an author that is not a person. */
export function isBot(author: Json | undefined): boolean {
  return author?.__typename === 'Bot' || /\[bot\]$/i.test(str(author?.login) ?? '');
}

/**
 * Unresolved review threads whose last comment is not the viewer's: bots' and deleted accounts'
 * count too. Null when the threads were not read.
 */
function threadsToAnswer(pr: Json, viewer: string | null): number | null {
  const threads = obj(pr.reviewThreads);
  if (!threads || viewer === null) return null;
  return arr(threads.nodes).filter((t) => {
    const last = obj(arr(obj(obj(t)?.comments)?.nodes)[0]);
    return bool(obj(t)?.isResolved) === false && !isViewer(str(obj(last?.author)?.login), viewer);
  }).length;
}

/**
 * When a reviewer still waited on was last asked: the newest of the last review request events
 * whose reviewer is still in `requests`. Null when the events were not read, or none of them is
 * for a pending reviewer (one asked for Copilot, or for someone who has since reviewed or was
 * removed, does not count).
 */
function lastRequestedAt(pr: Json, requests: ReviewRequest[]): string | null {
  const pending = new Set(requests.map((r) => r.id.toLowerCase()));
  const events = arr(obj(pr.lastRequests)?.nodes).map(obj);
  for (const e of events.reverse()) {
    const [request] = reviewRequests({ reviewRequests: { nodes: [e] } });
    if (request && pending.has(request.id.toLowerCase())) return toIso(e?.createdAt);
  }
  return null;
}

function latestReviews(pr: Json): { id: string; author: string | null; state: string | null }[] {
  return arr(obj(pr.latestReviews)?.nodes)
    .map(obj)
    .filter((r): r is Json => r !== undefined)
    .map((r) => {
      const author = str(obj(r.author)?.login);
      return { id: author ?? 'ghost', author, state: lower(r.state) };
    });
}

/**
 * GitHub's review decision, except that `approved` holds only while an approval comes from a
 * reviewer not asked to review again since: GitHub keeps APPROVED when the author asks the
 * approver again (and lists them in `reviewRequests` once more), so such a pull request is
 * `review_required` until an approval stands again.
 */
function reviewDecision(
  decision: string | null,
  reviews: { author: string | null; state: string | null }[],
  requests: ReviewRequest[],
): string | null {
  if (decision !== 'approved') return decision;
  const asked = new Set(requests.filter((r) => r.type === 'user').map((r) => r.id.toLowerCase()));
  const askedAgain = (login: string | null) =>
    login !== null && asked.has(`user:${login.toLowerCase()}`);
  const standing = reviews.some((r) => r.state === 'approved' && !askedAgain(r.author));
  return standing ? decision : 'review_required';
}

/**
 * The owner's review as it stands: `approved` or `changes_requested` while GitHub counts it
 * (`latestOpinionatedReviews`: a later comment does not undo it, a dismissal does), else
 * `commented`. Null when their latest review was dismissed, when they are asked to review again,
 * or when the owner is not known: no verdict stands then.
 */
function myReview(pr: Json, requests: ReviewRequest[], viewer: string | null): string | null {
  if (viewer === null) return null;
  if (requests.some((r) => r.type === 'user' && isViewer(r.login, viewer))) return null;
  const mine = (field: string) =>
    arr(obj(pr[field])?.nodes)
      .map(obj)
      .find((r) => isViewer(str(obj(r?.author)?.login), viewer));
  if (lower(mine('latestReviews')?.state) === 'dismissed') return null;
  const state = lower(mine('latestOpinionatedReviews')?.state);
  return state === 'approved' || state === 'changes_requested' ? state : 'commented';
}

/** Maps one GraphQL PullRequest node to an item of `kind`. */
export function toItem(kind: string, pr: Json, viewer: string | null): ItemInput | null {
  const repo = str(obj(pr.repository)?.nameWithOwner);
  const number = num(pr.number);
  if (!repo || number === null) return null;
  const requests = reviewRequests(pr);
  const reviews = latestReviews(pr);
  const mergeable = lower(pr.mergeable);
  const data: Record<string, unknown> = {
    repo,
    number,
    author: str(obj(pr.author)?.login),
    isDraft: bool(pr.isDraft) ?? false,
    reviewDecision: reviewDecision(lower(pr.reviewDecision), reviews, requests),
    checks: checks(pr),
    mergeable,
    hasConflicts: conflicts(mergeable),
    mergeStateStatus: lower(pr.mergeStateStatus),
    headRef: str(pr.headRefName),
    baseRef: str(pr.baseRefName),
    additions: num(pr.additions),
    deletions: num(pr.deletions),
    changedFiles: num(pr.changedFiles),
    comments: num(obj(pr.comments)?.totalCount),
    reviewRequests: requests,
    latestReviews: reviews,
  };
  if (kind === KIND_TO_REVIEW) {
    const direct = requests.some((r) => r.type === 'user' && isViewer(r.login, viewer));
    data.requestedFrom = direct ? 'user' : 'team';
  }
  if (kind === KIND_REVIEWED) data.myReview = myReview(pr, requests, viewer);
  if (kind === KIND_WAITING) {
    data.threadsToAnswer = threadsToAnswer(pr, viewer);
    data.reviewRequestedAt = lastRequestedAt(pr, requests);
  }
  return {
    id: itemId(kind, repo, number),
    kind,
    title: str(pr.title) ?? `${repo}#${number}`,
    url: str(pr.url),
    state: lower(pr.state),
    sourceCreatedAt: toIso(pr.createdAt),
    sourceUpdatedAt: toIso(pr.updatedAt),
    data,
  };
}
