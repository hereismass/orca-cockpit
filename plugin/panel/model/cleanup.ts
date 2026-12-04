import { refusalFresh } from '../../../src/cleanup-rule.js';
import type { Removal } from './contract';

/**
 * The Clean up action on a workspace row, as pure code that can be tested without a browser. A
 * click counts down first, with an Undo (`undo.ts`).
 */

/** What a workspace row offers and says about cleaning it up. */
export type RowCleanup =
  /** No action: the main checkout, a bot's home, not git. */
  | { kind: 'none' }
  | { kind: 'ready' }
  | { kind: 'counting'; seconds: number; force: boolean }
  /** Sent, or running in the worker. */
  | { kind: 'removing'; force: boolean }
  /**
   * Not removed, with Orca's words. `canForce`: git refused it because of changes in the folder,
   * so the row offers Remove anyway; any other failure offers Clean up again.
   */
  | { kind: 'failed'; message: string; forced: boolean; canForce: boolean; at: string }
  /** Orca may still be removing it, or cockpit cannot tell: no action until it changes. */
  | { kind: 'unsure'; message: string };

export function rowCleanup(
  canCleanUp: boolean,
  counting: { seconds: number; force: boolean } | null,
  removal: Pick<Removal, 'state' | 'forced' | 'message' | 'canForce' | 'at'> | null,
  /** Remove anyway is offered only within 5 minutes of git's refusal (`FORCE_WINDOW_MS`). */
  now: Date,
): RowCleanup {
  if (!canCleanUp) return { kind: 'none' };
  if (counting) return { kind: 'counting', ...counting };
  if (!removal) return { kind: 'ready' };
  switch (removal.state) {
    case 'removing':
      return { kind: 'removing', force: removal.forced };
    case 'failed':
      return {
        kind: 'failed',
        message: removal.message ?? 'Orca did not say why',
        forced: removal.forced,
        canForce: removal.canForce === true && refusalFresh(removal.at, now),
        at: removal.at,
      };
    case 'maybe':
      return { kind: 'unsure', message: removal.message ?? 'Orca may still be removing it' };
    default:
      return {
        kind: 'unsure',
        message: removal.message ?? 'not known whether it was removed',
      };
  }
}
