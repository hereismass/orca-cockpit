const UNIT_MS: Record<string, number> = {
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 7 * 86_400_000,
};

/** ISO 8601 UTC with milliseconds; the one time format the store uses. */
export function iso(date: Date): string {
  return date.toISOString();
}

/** Epoch milliseconds or an ISO string from a source, as a store time. */
export function toIso(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    // Seconds vs milliseconds: anything before 2001 in ms is treated as seconds.
    const ms = value < 1e12 ? value * 1000 : value;
    return new Date(ms).toISOString();
  }
  if (typeof value === 'string' && value.trim()) {
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  return null;
}

/** Parses `30m`, `12h`, `7d`, `2w` (also `90s`) to milliseconds; null if not a duration. */
export function parseDuration(text: string): number | null {
  const m = /^(\d+(?:\.\d+)?)\s*([smhdw])$/i.exec(text.trim());
  if (!m?.[1] || !m[2]) return null;
  const unit = UNIT_MS[m[2].toLowerCase()];
  return unit === undefined ? null : Number(m[1]) * unit;
}

/**
 * `--since` value: a duration back from `now`, or a date/time. A date or time without a zone
 * (`2026-11-25`, `2026-11-25T08:00`) is local time; one with `Z` or an offset is taken as given.
 */
export function parseSince(text: string, now: Date): Date {
  const ms = parseDuration(text);
  if (ms !== null) return new Date(now.getTime() - ms);
  const t = text.trim();
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(t);
  if (dateOnly) {
    // `new Date('2026-11-25')` would be UTC midnight; build local midnight instead.
    const d = new Date(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3]));
    if (!Number.isNaN(d.getTime())) return d;
  }
  // Date-time strings without a zone are local time in JavaScript already.
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(t)) {
    const d = new Date(t.replace(' ', 'T'));
    if (!Number.isNaN(d.getTime())) return d;
  }
  throw new Error(`--since: expected a duration like 12h, 7d, 2w or a date/time, got "${text}"`);
}

/** `3m ago`, `2h ago`, `5d ago`. */
export function ago(isoTime: string | null | undefined, now: Date): string {
  if (!isoTime) return '-';
  const diff = now.getTime() - new Date(isoTime).getTime();
  if (Number.isNaN(diff)) return '-';
  const abs = Math.abs(diff);
  const suffix = diff >= 0 ? 'ago' : 'from now';
  if (abs < 60_000) return diff >= 0 ? 'just now' : 'in <1m';
  if (abs < 3_600_000) return `${Math.floor(abs / 60_000)}m ${suffix}`;
  if (abs < 86_400_000) return `${Math.floor(abs / 3_600_000)}h ${suffix}`;
  return `${Math.floor(abs / 86_400_000)}d ${suffix}`;
}
