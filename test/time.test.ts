import { describe, expect, it } from 'vitest';
import { ago, parseDuration, parseSince, toIso } from '../src/lib/time.js';

const now = new Date('2026-11-25T12:00:00.000Z');

describe('time', () => {
  it('parses durations', () => {
    expect(parseDuration('30m')).toBe(30 * 60_000);
    expect(parseDuration('12h')).toBe(12 * 3_600_000);
    expect(parseDuration('7d')).toBe(7 * 86_400_000);
    expect(parseDuration('2w')).toBe(14 * 86_400_000);
    expect(parseDuration('soon')).toBeNull();
  });

  it('parses --since as a duration, or a date/time read as local time unless it has a zone', () => {
    // vitest.config.ts runs tests in America/New_York (UTC-5 in November).
    expect(parseSince('24h', now).toISOString()).toBe('2026-11-24T12:00:00.000Z');
    expect(parseSince('2026-11-20', now).toISOString()).toBe('2026-11-20T05:00:00.000Z');
    expect(parseSince('2026-11-20T08:30', now).toISOString()).toBe('2026-11-20T13:30:00.000Z');
    expect(parseSince('2026-11-20 08:30', now).toISOString()).toBe('2026-11-20T13:30:00.000Z');
    expect(parseSince('2026-11-20T08:30:00Z', now).toISOString()).toBe('2026-11-20T08:30:00.000Z');
    expect(parseSince('2026-11-20T08:30:00+01:00', now).toISOString()).toBe(
      '2026-11-20T07:30:00.000Z',
    );
    expect(() => parseSince('yesterday', now)).toThrow(/--since/);
  });

  it('normalises source times', () => {
    expect(toIso(1795600000000)).toBe('2026-11-25T09:46:40.000Z');
    expect(toIso(1795600000)).toBe('2026-11-25T09:46:40.000Z');
    expect(toIso('2026-11-20T09:00:00Z')).toBe('2026-11-20T09:00:00.000Z');
    expect(toIso(null)).toBeNull();
    expect(toIso('not a date')).toBeNull();
  });

  it('formats relative times', () => {
    expect(ago('2026-11-25T11:59:30.000Z', now)).toBe('just now');
    expect(ago('2026-11-25T11:45:00.000Z', now)).toBe('15m ago');
    expect(ago('2026-11-25T09:00:00.000Z', now)).toBe('3h ago');
    expect(ago('2026-11-22T12:00:00.000Z', now)).toBe('3d ago');
    expect(ago(null, now)).toBe('-');
  });
});
