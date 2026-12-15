import { arr, type Json, num, obj, str } from '../lib/json.js';
import { toIso } from '../lib/time.js';
import { isBot, isViewer } from './github-pr-item.js';

/**
 * Whether a pull request to review is back to the owner: after their last review or comment,
 * someone else (not a bot) commented or replied on it, or asked them for a review again.
 * Commits alone do not make it so; their number is told.
 */

/** Comments and reviews read per pull request, the newest; past this, a warning may say so. */
const WINDOW = 50;

/**
 * What the rule reads of a pull request to review, asked in a call of its own (as the owner's
 * own pull requests' threads are). Reviews, not the timeline: GitHub's timeline leaves out the
 * reviews that only reply in a thread, which are how an author answers inline comments.
 */
export const BACK_BODY = `backComments: comments(last: ${WINDOW}) {
    totalCount nodes { createdAt author { __typename login } }
  }
  backReviews: reviews(last: ${WINDOW}) {
    totalCount nodes { submittedAt body author { __typename login } comments(first: 50) { nodes { replyTo { id } } } }
  }
  backRequests: timelineItems(last: 20, itemTypes: [REVIEW_REQUESTED_EVENT]) {
    nodes { ... on ReviewRequestedEvent { createdAt actor { login } requestedReviewer { __typename ... on User { login } } } }
  }
  backCommits: commits(last: 100) { nodes { commit { committedDate } } }`;

/** What `data.backToYou` holds (docs/json.md). */
export interface BackToYou {
  /** The newest comment, reply or request since the owner's last action. */
  at: string;
  /** Who made the newest comment or reply, else who asked again; null: a deleted account. */
  by: string | null;
  /** Comments and reviews by others since: on the pull request, or new inline ones. */
  comments: number;
  /** Replies by others in review threads since. */
  replies: number;
  /** A review was asked of the owner again since. */
  askedAgain: boolean;
  /** Commits since (by their commit date), up to the last 100. */
  commits: number;
}

interface Event {
  at: string;
  /** The author's login; null for a deleted account. */
  by: string | null;
  mine: boolean;
  bot: boolean;
  comments: number;
  replies: number;
}

function events(pr: Json, viewer: string): Event[] {
  const out: Event[] = [];
  for (const c of arr(obj(pr.backComments)?.nodes).map(obj)) {
    const at = toIso(c?.createdAt);
    const author = obj(c?.author);
    const by = str(author?.login);
    if (at)
      out.push({ at, by, mine: isViewer(by, viewer), bot: isBot(author), comments: 1, replies: 0 });
  }
  for (const r of arr(obj(pr.backReviews)?.nodes).map(obj)) {
    // A pending review has no time: it is not posted yet.
    const at = toIso(r?.submittedAt);
    const author = obj(r?.author);
    const by = str(author?.login);
    if (!at) continue;
    const inline = arr(obj(r?.comments)?.nodes).map(obj);
    const replies = inline.filter((c) => obj(c?.replyTo) !== undefined).length;
    const said = (str(r?.body)?.trim() ?? '') !== '' || inline.length > replies;
    out.push({
      at,
      by,
      mine: isViewer(by, viewer),
      bot: isBot(author),
      comments: said ? 1 : 0,
      replies,
    });
  }
  return out;
}

/** When the owner last reviewed or commented, among what was read; null: never, as far as read. */
export function lastAction(pr: Json, viewer: string): string | null {
  return events(pr, viewer)
    .filter((e) => e.mine)
    .reduce<string | null>((last, e) => (last === null || e.at > last ? e.at : last), null);
}

/**
 * Whether it is back to the owner, and what happened since their last action. Null when it is
 * not, or when the fields were not read (`backComments` missing) or the owner is not known.
 */
export function backToYou(pr: Json, viewer: string | null): BackToYou | null {
  if (viewer === null || !obj(pr.backComments)) return null;
  const since = lastAction(pr, viewer);
  if (since === null) return null;
  const others = events(pr, viewer)
    .filter((e) => !e.mine && !e.bot && e.at > since && e.comments + e.replies > 0)
    .sort((a, b) => b.at.localeCompare(a.at));
  const asks = arr(obj(pr.backRequests)?.nodes)
    .map(obj)
    .filter((e) => {
      const r = obj(e?.requestedReviewer);
      return r?.__typename === 'User' && isViewer(str(r.login), viewer);
    })
    .map((e) => ({ at: toIso(e?.createdAt), by: str(obj(e?.actor)?.login) }))
    .filter((e): e is { at: string; by: string | null } => e.at !== null && e.at > since)
    .sort((a, b) => b.at.localeCompare(a.at));
  const newest = [others[0]?.at, asks[0]?.at]
    .filter((a): a is string => !!a)
    .sort()
    .pop();
  if (!newest) return null;
  const commits = arr(obj(pr.backCommits)?.nodes).filter(
    (n) => (toIso(obj(obj(n)?.commit)?.committedDate) ?? '') > since,
  ).length;
  return {
    at: newest,
    by: others.length > 0 ? (others[0]?.by ?? null) : (asks[0]?.by ?? null),
    comments: others.reduce((n, e) => n + e.comments, 0),
    replies: others.reduce((n, e) => n + e.replies, 0),
    askedAgain: asks.length > 0,
    commits,
  };
}

/**
 * A pull request whose last comments or reviews were all read without one of the owner's, but
 * that has more: whether the owner acted before cannot be told.
 */
export function backUnknown(pr: Json, viewer: string | null): boolean {
  if (viewer === null || !obj(pr.backComments) || lastAction(pr, viewer) !== null) return false;
  return [pr.backComments, pr.backReviews].some((c) => {
    const read = arr(obj(c)?.nodes).length;
    return (num(obj(c)?.totalCount) ?? 0) > read;
  });
}
