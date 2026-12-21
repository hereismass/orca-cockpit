import { isBotHome } from '../../../src/cleanup-rule.js';
import { githubUrl } from '../../../src/link-rule.js';
import type { JsonItem } from './contract.js';
import { type PrView, prView } from './view.js';

/**
 * To review's "Waiting on author": the pull requests of other people the owner reviewed, so that
 * a review keeps one home, To review, from Start review until it is merged or closed. Pure.
 *
 * - Reviewed (`pr_reviewed`), not back to them: listed while open; once approved, only while a
 *   workspace of theirs is still on it (nothing is asked of them any more).
 * - Merged, closed, or neither asking for their review nor reviewed by them: listed only while
 *   a workspace of theirs is on it, from what GitHub last said of that workspace's pull request
 *   (`data.pr`, whose `mine` says whose it is).
 *
 * A workspace on someone else's pull request is never a row of My work of its own: it is on its
 * pull request's To review row (a further one as another line of it, `more`: one row per pull
 * request), or on a row of its own here; one Start work or Add ticket tied to a ticket of the
 * owner's stays with that ticket in My work. A ticket of the owner's that also links one of their
 * own pull requests stays on that row of My work. `workLists` (`work.ts`) applies this.
 */

/** The owner's review as it stands, in the words the row says it. */
export type Verdict = 'you approved' | 'you asked for changes' | 'you commented';

export interface WaitingRow {
  /** The pull request; for a workspace's alone, made from what GitHub last said of it. */
  pr: PrView;
  /** The owner's review as it stands; null when none does (dismissed, asked again). */
  verdict: Verdict | null;
  /**
   * A workspace's pull request alone: its state as GitHub last said. Null: one the owner
   * reviewed, followed as open (`pr_reviewed`).
   */
  alone: 'open' | 'merged' | 'closed' | null;
}

const rec = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

const VERDICTS: Record<string, Verdict> = {
  approved: 'you approved',
  changes_requested: 'you asked for changes',
  commented: 'you commented',
};

/** The pull requests the owner reviewed, not back to them and not listed above: all candidates. */
export function reviewedOf(items: JsonItem[], listed: PrView[]): WaitingRow[] {
  const ids = new Set(listed.map((p) => p.id));
  return items
    .filter((i) => i.kind === 'pr_reviewed' && i.goneAt === null && !ids.has(i.id))
    .map((i) => ({
      pr: prView(i),
      verdict: VERDICTS[String(i.data.myReview)] ?? null,
      alone: null,
    }));
}

/**
 * Workspaces on someone else's pull request that no To review row holds (`held`, workspace ids):
 * a row each, the most recently active first. Not a bot's home, nor a main checkout.
 */
export function othersWorkspaces(items: JsonItem[], held: ReadonlySet<string>): JsonItem[] {
  return items
    .filter(
      (i) =>
        i.kind === 'workspace' &&
        i.goneAt === null &&
        !held.has(i.id) &&
        i.data.isMain !== true &&
        !isBotHome(i.data) &&
        rec(i.data.pr).mine === false,
    )
    .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
}

/** The row of a workspace's pull request alone, from what GitHub last said of it. */
export function workspaceRow(ws: JsonItem): WaitingRow {
  const pr = rec(ws.data.pr);
  const repo = str(pr.repo) ?? '';
  const number = num(pr.number);
  const state = str(pr.state);
  return {
    pr: {
      id: `waiting:${ws.id}`,
      repo,
      number,
      ref: number === null ? repo : `${repo}#${number}`,
      shortRef: `${repo.split('/').pop() ?? repo}#${number}`,
      headRef: null,
      title: str(pr.title) ?? ws.title,
      url: githubUrl(pr.url),
      author: str(pr.author),
      isDraft: pr.isDraft === true,
      createdAt: null,
      updatedAt: ws.updatedAt,
      checksFailing: false,
      hasConflict: false,
      changesRequested: false,
      approved: false,
      toAnswer: 0,
      waitingOn: [],
      waitingSince: null,
      requestedFrom: null,
      askedAt: null,
      askedKnown: false,
      back: null,
    },
    verdict: null,
    alone: state === 'merged' || state === 'closed' ? state : 'open',
  };
}
