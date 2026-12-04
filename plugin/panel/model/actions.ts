import type { WakeResult } from './contract';

/**
 * What the panel gets back when it asks its worker for an action (`plugin.request`): the
 * answer, or why there is none. `refused`: the worker said no, with its reason (nothing was
 * done); `unreachable`: the worker did not answer.
 */
export type ActionResult<T> =
  | { ok: true; body: T }
  | {
      ok: false;
      reason: 'refused' | 'unreachable';
      error: string;
      /** The error code the worker gave, and anything else in its answer. */
      code: string | null;
      body: Record<string, unknown> | null;
      /** The worker took it on, then its answer never came: it may have been done. */
      taken?: boolean;
    };

export type SendResult =
  | { ok: true; wake: WakeResult }
  /** `maybe`: the worker took it on but its answer never came: it may have been saved. */
  | { ok: false; reason: 'refused' | 'unreachable' | 'maybe'; error: string };

/** Said under a list whose actions are off because the worker does not answer. */
export const NOT_ANSWERING =
  'cockpit’s worker is not answering, so its actions are off; `orca plugin logs local.cockpit` says why.';

/**
 * How long a note about a finished action (a move made with a remark, a review started) stays
 * under its row, unless dismissed sooner: a row is two lines once nothing asks the owner anything.
 * A note that still asks something (a failed write with its Retry) stays.
 */
export const DONE_NOTE_MS = 10 * 60_000;

/** A note about an action finished at `at` has had its time. */
export function doneNoteOver(at: Date, now: Date): boolean {
  return now.getTime() - at.getTime() >= DONE_NOTE_MS;
}
