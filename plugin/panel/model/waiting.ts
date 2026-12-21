import { isBotHome } from '../../../src/cleanup-rule.js';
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
 * request), or on a row of its own here, drawn as My work draws it (`MyWorkView.waiting`); one
 * Start work or Add ticket tied to a ticket of the owner's stays with that ticket in My work. A
 * ticket of the owner's that also links one of their own pull requests stays on that row of My
 * work. `workLists` (`work.ts`) applies this.
 */

/** The owner's review as it stands, in the words the row says it. */
export type Verdict = 'you approved' | 'you asked for changes' | 'you commented';

export interface WaitingRow {
  pr: PrView;
  /** The owner's review as it stands; null when none does (dismissed, asked again). */
  verdict: Verdict | null;
}

const rec = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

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
    }));
}

/**
 * Workspaces on someone else's pull request that no To review row holds (`held`, workspace ids),
 * the most recently active first. Not a bot's home, nor a main checkout.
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
