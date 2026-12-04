/** Times as the panel shows them. Pure, so they can be tested without a browser. */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** How long ago, in one unit: `just now`, `5 min`, `3 h`, `1 day`, `12 days`. */
export function age(at: string | null | undefined, now: Date): string {
  if (!at) return '';
  const ms = now.getTime() - new Date(at).getTime();
  if (Number.isNaN(ms)) return '';
  if (ms < MINUTE) return 'just now';
  if (ms < HOUR) return `${Math.floor(ms / MINUTE)} min`;
  if (ms < DAY) return `${Math.floor(ms / HOUR)} h`;
  const days = Math.floor(ms / DAY);
  return days === 1 ? '1 day' : `${days} days`;
}

/** `5 min ago`, `just now`. */
export function ago(at: string | null | undefined, now: Date): string {
  const a = age(at, now);
  return a === '' || a === 'just now' ? a : `${a} ago`;
}

/**
 * `19:05` on `now`'s day, else `Fri 19:05`; in the Mac's locale (its 12- or 24-hour clock) and
 * time zone, as the panel's browser has them.
 */
export function clock(at: string, now: Date): string {
  const d = new Date(at);
  const time = new Intl.DateTimeFormat(undefined, { timeStyle: 'short' }).format(d);
  if (d.toDateString() === now.toDateString()) return time;
  return `${new Intl.DateTimeFormat(undefined, { weekday: 'short' }).format(d)} ${time}`;
}

/** `Wed 25 Nov`, in the Mac's locale and time zone. */
export function today(now: Date): string {
  return new Intl.DateTimeFormat(undefined, {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
  }).format(now);
}
