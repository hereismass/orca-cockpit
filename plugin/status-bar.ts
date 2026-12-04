import type { ShowBody, StatusBody } from '../src/read.js';
import type { StatusBarUpdate } from './orca-worker-api';
import { isBlocked, myReadyPullRequests, reviewRequests } from './panel/model/view';

/**
 * The status bar item: how many pull requests wait for the owner's review (the same count as
 * the panel's "To review"), accent when there are some, danger when a source's last sync
 * failed. Its tooltip says how many of the owner's own are blocked. The item also keeps the
 * worker running while Orca runs (Orca starts a plugin's worker for its status bar items).
 */

const STATUS_ITEM = 'cockpit';

export function statusBarOf(
  status: Pick<StatusBody, 'collectors'>,
  show: ShowBody,
): StatusBarUpdate {
  const items = show.items;
  const firstSync = status.collectors.find((c) => c.name === 'github-prs')?.firstSyncedAt ?? null;
  const toReview = reviewRequests(items, firstSync).length;
  const blocked = myReadyPullRequests(items).filter(isBlocked).length;
  const failed = status.collectors.filter((c) => c.status === 'error').map((c) => c.name);
  return {
    id: STATUS_ITEM,
    text: `${toReview} to review`,
    icon: 'bell',
    tone: failed.length ? 'danger' : toReview > 0 ? 'accent' : 'neutral',
    tooltip: [
      `cockpit: ${toReview} to review, ${blocked} of yours blocked`,
      failed.length ? `last sync failed: ${failed.join(', ')}` : null,
    ]
      .filter(Boolean)
      .join('\n'),
  };
}

/** The store could not be read: say so, and why, in the tooltip. */
export function statusBarError(message: string): StatusBarUpdate {
  return {
    id: STATUS_ITEM,
    text: 'cockpit ?',
    icon: 'warning',
    tone: 'warning',
    tooltip: `cockpit could not read the store: ${message}`,
  };
}
