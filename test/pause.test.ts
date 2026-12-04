import { describe, expect, it } from 'vitest';
import { type PauseState, RUNNING, settle } from '../src/dashboard/pause.js';

/**
 * When the plugin's timers sync: the latest of the last flip by hand and the last boundary of the
 * working hours that has passed. Times are the Mac's local time (New York in the tests);
 * 27 November 2026 is a Friday.
 */

const HOURS = { days: [1, 2, 3, 4, 5], start: 8 * 60, end: 19 * 60 };
const at = (local: string) => new Date(local).toISOString();
const paused = (local: string): PauseState => ({ paused: true, since: at(local) });
const running = (local: string): PauseState => ({ paused: false, since: at(local) });

describe('working hours', () => {
  it.each<[string, PauseState, string, PauseState]>([
    ['pauses at the end', RUNNING, '2026-11-27T19:00', paused('2026-11-27T19:00')],
    [
      'stays paused over the weekend, since Friday',
      paused('2026-11-27T19:00'),
      '2026-11-29T12:00',
      paused('2026-11-27T19:00'),
    ],
    [
      'resumes at a working day’s start',
      paused('2026-11-27T19:00'),
      '2026-11-30T08:00',
      running('2026-11-30T08:00'),
    ],
    [
      'keeps a pause by hand until the next boundary',
      paused('2026-11-30T10:00'),
      '2026-11-30T18:30',
      paused('2026-11-30T10:00'),
    ],
    [
      'resumes after a pause by hand at the next start',
      paused('2026-11-30T10:00'),
      '2026-12-01T08:00',
      running('2026-12-01T08:00'),
    ],
    [
      'pauses a resume by hand at that day’s end',
      running('2026-11-28T10:00'),
      '2026-11-28T19:00',
      paused('2026-11-28T19:00'),
    ],
    [
      'takes the last boundary after the Mac slept through several',
      paused('2026-11-27T19:00'),
      '2026-12-02T09:30',
      running('2026-12-02T08:00'),
    ],
  ])('%s', (_, state, now, expected) => {
    expect(settle(state, HOURS, new Date(now))).toEqual(expected);
  });

  it('leaves the toggle alone without working hours', () => {
    const state = paused('2026-11-27T10:00');
    expect(settle(state, null, new Date('2026-12-30T10:00'))).toBe(state);
  });
});
