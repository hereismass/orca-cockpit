/**
 * The `workingHours` setting: when the plugin's timers sync, in the Mac's local time. They pause
 * at `end` every day and resume at `start` on the days listed; the panel's toggle flips the same
 * state between them (`src/dashboard/pause.ts`). `cockpit sync` ignores it.
 */
export interface WorkingHours {
  /** `Date.getDay()` numbers (Sunday is 0). */
  days: number[];
  /** Minutes after local midnight. */
  start: number;
  end: number;
}

export const WORKING_HOURS_EXAMPLE =
  '{ "days": ["mon", "tue", "wed", "thu", "fri"], "start": "08:00", "end": "19:00" }';
/** `days`, in the order of `Date.getDay()` (Sunday is 0). */
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
/** A one-digit hour is taken too: "8:00" is the likeliest slip, and it would refuse the whole file. */
const CLOCK = /^([01]?\d|2[0-3]):([0-5]\d)$/;

/** The values of a `workingHours` object whose keys `settings.ts` has checked. */
export function parseWorkingHours(
  raw: Record<string, unknown>,
  bad: (why: string) => Error,
): WorkingHours {
  const days = Array.isArray(raw.days) ? raw.days.map((d) => WEEKDAYS.indexOf(d as string)) : [];
  if (days.length === 0 || days.includes(-1) || new Set(days).size !== days.length) {
    throw bad(
      `"workingHours.days" must list days once each, from ${WEEKDAYS.map((d) => `"${d}"`).join(', ')}`,
    );
  }
  const minutes = (key: 'start' | 'end') => {
    const m = typeof raw[key] === 'string' ? CLOCK.exec(raw[key]) : null;
    if (!m)
      throw bad(`"workingHours.${key}" must be a time like "08:00" (24-hour, the Mac's time)`);
    return Number(m[1]) * 60 + Number(m[2]);
  };
  const start = minutes('start');
  const end = minutes('end');
  if (start === end) throw bad('"workingHours.start" and "end" must differ');
  return { days, start, end };
}

/** The working hours' last boundary at or before `now`, in the Mac's local time. */
export function lastBoundary(hours: WorkingHours, now: Date): { paused: boolean; at: Date } {
  let last: { paused: boolean; at: Date } | null = null;
  // The end comes every day, so the last week always holds one.
  for (let back = 0; back <= 7; back++) {
    const y = now.getFullYear();
    const m = now.getMonth();
    const d = now.getDate() - back;
    const day = new Date(y, m, d).getDay();
    const events = [{ paused: true, at: new Date(y, m, d, 0, hours.end) }];
    if (hours.days.includes(day))
      events.push({ paused: false, at: new Date(y, m, d, 0, hours.start) });
    for (const e of events) {
      if (e.at <= now && (last === null || e.at > last.at)) last = e;
    }
  }
  return last as { paused: boolean; at: Date };
}
