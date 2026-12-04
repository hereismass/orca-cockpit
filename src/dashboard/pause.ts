import { lastBoundary, type WorkingHours } from '../working-hours.js';

/**
 * Whether the plugin's timers sync. One state, flipped by two kinds of event: the panel's toggle,
 * and the working hours' boundaries (the end pauses, every day; the start resumes, on a working
 * day). The latest event wins, so a flip by hand holds until the next boundary. `cockpit sync`
 * never looks at it.
 */
export interface PauseState {
  paused: boolean;
  /** When the last event that changed the state happened; null: never changed (running). */
  since: string | null;
}

export const RUNNING: PauseState = { paused: false, since: null };

/**
 * The state once every boundary up to `now` has been applied: one later than the last change
 * that says otherwise flips it. Used at start, every minute, and so after the Mac wakes.
 */
export function settle(state: PauseState, hours: WorkingHours | null, now: Date): PauseState {
  if (!hours) return state;
  const b = lastBoundary(hours, now);
  if (b.paused === state.paused) return state;
  if (state.since !== null && b.at.getTime() <= Date.parse(state.since)) return state;
  return { paused: b.paused, since: b.at.toISOString() };
}

/** A state restored from the worker's note: anything else is read as running. */
export function pauseStateOf(v: unknown): PauseState {
  if (v === null || typeof v !== 'object') return RUNNING;
  const r = v as Record<string, unknown>;
  const since = typeof r.since === 'string' && !Number.isNaN(Date.parse(r.since)) ? r.since : null;
  // A pause always says since when; one that does not is not trusted.
  if (r.paused === true && since !== null) return { paused: true, since };
  return r.paused === false ? { paused: false, since } : RUNNING;
}

/**
 * With working hours set, how often the worker looks whether one of their boundaries has passed.
 * Every minute rather than a timer set for the next one: a timer does not count the hours the Mac
 * sleeps, and this way it finds the right state soon after it wakes.
 */
const HOURS_CHECK_EVERY_MS = 60_000;

export interface Pause {
  /** Whether the timers may sync now, once any boundary passed has been applied. */
  timed(): Promise<boolean>;
  /** A flip by hand, from the panel's toggle; after the restored state, so it is not lost. */
  set(paused: boolean): Promise<void>;
  /** Since when the timers sync nothing; null while they run. */
  pausedSince(): string | null;
  close(): void;
}

/** The worker's pause: restored from its note, kept to the working hours, flipped by the panel. */
export function startPause(o: {
  hours: WorkingHours | null;
  now: () => Date;
  /** The state the earlier worker kept (anything: it is checked), once read. */
  restored: Promise<unknown>;
  /** Keeps the state across restarts. */
  keep: (state: PauseState) => void;
  /** It flipped: the panels load again, and a resume syncs at once. */
  changed: (state: PauseState) => void;
}): Pause {
  let state = RUNNING;
  let closed = false;
  // A boundary may have passed while Orca was closed. No sync for a resume here: the first timed
  // sync follows in seconds.
  const ready = o.restored.then((v) => {
    state = settle(pauseStateOf(v), o.hours, o.now());
    o.keep(state);
  });
  function apply(next: PauseState): void {
    if (next.paused === state.paused || closed) return;
    state = next;
    o.keep(state);
    o.changed(state);
  }
  const check = o.hours
    ? setInterval(
        () => void ready.then(() => apply(settle(state, o.hours, o.now()))),
        HOURS_CHECK_EVERY_MS,
      )
    : null;
  check?.unref?.();
  return {
    async timed() {
      await ready;
      const was = state.paused;
      apply(settle(state, o.hours, o.now()));
      // A resume found here runs its own full sync (`changed`): the tick adds nothing to it.
      return !was && !state.paused;
    },
    async set(paused) {
      await ready;
      apply({ paused, since: o.now().toISOString() });
    },
    pausedSince: () => (state.paused ? state.since : null),
    close() {
      closed = true;
      if (check) clearInterval(check);
    },
  };
}
