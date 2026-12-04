import { dirname } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { googleCalendar, videoUrlIn } from '../src/collectors/google-calendar.js';
import type { Json } from '../src/lib/json.js';
import { type CalendarSetting, defaultSettings } from '../src/settings.js';
import { openStore, type Store } from '../src/store/db.js';
import { syncStates } from '../src/store/rows.js';
import { syncOne } from '../src/sync/engine.js';
import { fakeRunner, ok, storedItems, tempStore } from './helpers.js';

/**
 * The calendar collector against an invented Orca: every account, calendar and event here is
 * made up. Tests run in America/New_York (vitest.config.ts), so "today" is that local day.
 */

const WORK = 'work@example.com';
const ME = 'me@example.com';
const SETTINGS: CalendarSetting[] = [
  { account: WORK, calendar: null, kind: 'work' },
  { account: ME, calendar: null, kind: 'personal' },
  { account: ME, calendar: 'Family', kind: 'personal' },
];

/** 10:00 on Friday 27 November in New York. */
const TEN_AM = new Date('2026-11-27T15:00:00.000Z');

const ev = (ref: string, over: Json = {}): Json => ({
  ref: `calendar:x:event:${ref}`,
  title: ref,
  start: '2026-11-27T09:00:00-05:00',
  end: '2026-11-27T09:30:00-05:00',
  allDay: false,
  attendees: [],
  recurring: false,
  status: 'confirmed',
  ...over,
});

type Calendars = Record<string, Json[] | 'fail' | Json[][]>;

/**
 * Answers `orca calendar list` from `calendars` (keyed `account` or `account/calendar`; a list of
 * lists is pages). Anything else fails the test.
 */
function fakeOrca(calendars: Calendars) {
  return fakeRunner((command, args) => {
    if (command !== 'orca' || args[0] !== 'calendar') throw new Error(`unexpected: ${command}`);
    const flag = (name: string) =>
      args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? null;
    const account = flag('account');
    const calendar = flag('calendar');
    if (args[1] !== 'list') throw new Error(`unexpected: orca calendar ${args[1]}`);
    const key = calendar ? `${account}/${calendar}` : (account as string);
    const answer = calendars[key];
    if (answer === undefined || answer === 'fail') {
      return {
        stdout: JSON.stringify({
          ok: false,
          error: { code: 'runtime_error', message: `${account} isn't connected on this computer.` },
        }),
        stderr: '',
        code: 1,
      };
    }
    const pages = Array.isArray(answer[0]) ? (answer as Json[][]) : [answer as Json[]];
    const page = Number(flag('page') ?? 0);
    const next = page + 1 < pages.length ? String(page + 1) : undefined;
    return ok({
      ok: true,
      result: {
        account,
        now: TEN_AM.getTime(),
        timeZone: 'America/New_York',
        calendar: { id: calendar ? `${calendar.toLowerCase()}-id` : account, name: account },
        from: flag('from'),
        to: flag('to'),
        events: pages[page],
        ...(next ? { nextPageToken: next } : {}),
      },
    });
  });
}

let store: Store;
let cleanup: () => void;
let _dir: string;
let clock: Date;
beforeEach(() => {
  const t = tempStore();
  cleanup = t.cleanup;
  _dir = dirname(t.path);
  store = openStore(t.path);
  clock = TEN_AM;
});
afterEach(() => {
  store.close();
  cleanup();
});

function deps(
  run: ReturnType<typeof fakeRunner>,
  calendars: CalendarSetting[] = SETTINGS,
  ignored: string[] = [],
) {
  return {
    db: store.sqlite,
    run,
    env: {},
    now: () => clock,
    settings: () => ({ ...defaultSettings(), calendars, ignored }),
  };
}

const present = () => storedItems(store).filter((r) => r.goneAt === null);
const titles = () =>
  present()
    .map((r) => r.title)
    .sort();
const byTitle = (title: string) => present().find((r) => r.title === title);
const lists = (run: ReturnType<typeof fakeRunner>) => run.calls.filter((c) => c.args[1] === 'list');

describe('google-calendar collector', () => {
  it('asks Orca for the local day of each calendar, read only', async () => {
    const run = fakeOrca({ [WORK]: [], [ME]: [], [`${ME}/Family`]: [] });
    await syncOne(deps(run), googleCalendar);
    expect(lists(run).map((c) => c.args)).toEqual([
      [
        'calendar',
        'list',
        `--account=${WORK}`,
        '--from=2026-11-27T00:00:00-05:00',
        '--to=2026-11-28T00:00:00-05:00',
        '--json',
      ],
      [
        'calendar',
        'list',
        `--account=${ME}`,
        '--from=2026-11-27T00:00:00-05:00',
        '--to=2026-11-28T00:00:00-05:00',
        '--json',
      ],
      [
        'calendar',
        'list',
        `--account=${ME}`,
        '--calendar=Family',
        '--from=2026-11-27T00:00:00-05:00',
        '--to=2026-11-28T00:00:00-05:00',
        '--json',
      ],
    ]);
    // Only ever `list`: one call per calendar.
    expect(run.calls).toHaveLength(3);
  });

  it('stores two accounts’ events in one source, each marked work or personal', async () => {
    const run = fakeOrca({
      [WORK]: [
        ev('Standup', { meetUrl: 'https://acme.zoom.us/j/111' }),
        ev('Offsite', { allDay: true, start: '2026-11-27', end: '2026-11-28' }),
      ],
      [ME]: [
        // In another zone: stored in the Mac's.
        ev('Dentist', { start: '2026-11-27T23:00:00+01:00', end: '2026-11-27T23:30:00+01:00' }),
      ],
      [`${ME}/Family`]: [ev('Birthday', { allDay: true, start: '2026-11-27', end: '2026-11-28' })],
    });
    const out = await syncOne(deps(run), googleCalendar);
    expect(out).toMatchObject({ ok: true, seen: 4, appeared: 4, warnings: [] });
    expect(byTitle('Standup')).toMatchObject({
      id: `google-calendar:event:${WORK}:calendar:x:event:Standup`,
      kind: 'event',
      state: 'confirmed',
      data: {
        account: WORK,
        calendar: null,
        kind: 'work',
        day: '2026-11-27',
        start: '2026-11-27T09:00:00-05:00',
        end: '2026-11-27T09:30:00-05:00',
        allDay: false,
        joinUrl: 'https://acme.zoom.us/j/111',
      },
    });
    expect(byTitle('Offsite')?.data).toMatchObject({
      allDay: true,
      start: '2026-11-27',
      kind: 'work',
    });
    expect(byTitle('Dentist')?.data).toMatchObject({
      kind: 'personal',
      calendar: null,
      start: '2026-11-27T17:00:00-05:00',
      end: '2026-11-27T17:30:00-05:00',
    });
    expect(byTitle('Birthday')?.data).toMatchObject({
      kind: 'personal',
      calendar: 'Family',
    });
  });

  it('leaves out events the owner declined, cancelled ones, and other days’', async () => {
    const run = fakeOrca({
      [WORK]: [
        ev('Kept', {
          attendees: [
            { email: WORK, response: 'accepted', self: true },
            { email: 'boss@example.com', response: 'declined' },
          ],
        }),
        // Orca's `self` mark says it, whatever the address (an alias, say).
        ev('Declined by self', {
          attendees: [{ email: 'alias@example.com', response: 'declined', self: true }],
        }),
        // Without Orca's `self` mark, the account's own address says it.
        ev('Declined by address', {
          attendees: [{ email: 'Work@Example.com', response: 'declined' }],
        }),
        ev('Cancelled', { status: 'cancelled' }),
        // `--to` takes in the next midnight; that is tomorrow's.
        ev('At midnight', { start: '2026-11-28T00:00:00-05:00', end: '2026-11-28T01:00:00-05:00' }),
        ev('Yesterday all day', { allDay: true, start: '2026-11-26', end: '2026-11-27' }),
        ev('Overnight', { start: '2026-11-26T22:00:00-05:00', end: '2026-11-27T02:00:00-05:00' }),
        ev('Week away', { allDay: true, start: '2026-11-23', end: '2026-11-30' }),
      ],
      [ME]: [],
      [`${ME}/Family`]: [],
    });
    await syncOne(deps(run), googleCalendar);
    expect(titles()).toEqual(['Kept', 'Overnight', 'Week away']);
  });

  it('takes the video link from Orca’s meetUrl, else the place, and nowhere else', async () => {
    const run = fakeOrca({
      [WORK]: [
        ev('Meet', { meetUrl: 'https://meet.google.com/abc-defg-hij' }),
        ev('Zoom conference', { meetUrl: 'https://acme.zoom.us/j/111?pwd=x' }),
        // Google sets meetUrl from the event's conference, add-ons included: any host.
        ev('Other conference', { meetUrl: 'https://video.example.net/r/42' }),
        ev('Zoom in place', { location: 'Room 4 / https://acme.zoom.us/j/222.' }),
        ev('Both', {
          meetUrl: 'https://meet.google.com/abc-defg-hij',
          location: 'https://acme.zoom.us/j/333',
        }),
        // The description is never read, even when Orca's list has one.
        ev('Teams in description', {
          description: 'Join https://teams.microsoft.com/l/meetup-join/abc',
        }),
        ev('Wiki in place', { location: 'https://wiki.example.com/page' }),
        ev('Script link', { meetUrl: 'javascript:alert(1)' }),
        ev('Data link', { meetUrl: 'data:text/html,<b>x</b>', location: 'Room 4' }),
        ev('Script then place', {
          meetUrl: 'javascript:alert(1)',
          location: 'https://acme.zoom.us/j/444',
        }),
      ],
      [ME]: [],
      [`${ME}/Family`]: [],
    });
    await syncOne(deps(run), googleCalendar);
    const link = (t: string) => byTitle(t)?.data.joinUrl;
    expect(link('Meet')).toBe('https://meet.google.com/abc-defg-hij');
    expect(link('Zoom conference')).toBe('https://acme.zoom.us/j/111?pwd=x');
    expect(link('Other conference')).toBe('https://video.example.net/r/42');
    expect(link('Zoom in place')).toBe('https://acme.zoom.us/j/222');
    expect(link('Both')).toBe('https://meet.google.com/abc-defg-hij');
    expect(link('Teams in description')).toBeNull();
    // A link in the place that is not a video call, or a meetUrl that is not http(s), is no Join.
    expect(link('Wiki in place')).toBeNull();
    expect(link('Script link')).toBeNull();
    expect(link('Data link')).toBeNull();
    expect(link('Script then place')).toBe('https://acme.zoom.us/j/444');
    // One `list` per calendar, nothing more.
    expect(run.calls.map((c) => c.args[1])).toEqual(['list', 'list', 'list']);
  });

  it('keeps showing one account when the other fails, and says so; fails when every calendar fails, keeping what it had', async () => {
    const calendars: Calendars = {
      [WORK]: [ev('Standup')],
      [ME]: [ev('Dentist')],
      [`${ME}/Family`]: [ev('Birthday')],
    };
    const run = fakeOrca(calendars);
    await syncOne(deps(run), googleCalendar);
    calendars[ME] = 'fail';
    calendars[`${ME}/Family`] = 'fail';
    calendars[WORK] = [ev('Standup'), ev('Review')];
    const out = await syncOne(deps(run), googleCalendar);
    expect(out.ok).toBe(true);
    expect(out.warnings).toEqual([
      `${ME}: orca calendar list failed: ${ME} isn't connected on this computer.; today's events from it are as of its last sync`,
      `${ME} (Family): orca calendar list failed: ${ME} isn't connected on this computer.; today's events from it are as of its last sync`,
    ]);
    // The failing account's events are kept as they were; the other's are new.
    expect(titles()).toEqual(['Birthday', 'Dentist', 'Review', 'Standup']);
    // Every calendar fails: the source fails, and keeps what it had.
    calendars[WORK] = 'fail';
    const all = await syncOne(deps(run), googleCalendar);
    expect(all).toMatchObject({ ok: false });
    expect(all.error).toContain(`${WORK}: orca calendar list failed`);
    expect(titles()).toEqual(['Birthday', 'Dentist', 'Review', 'Standup']);
  });

  it.each([
    ['another calendar', [SETTINGS[0] as CalendarSetting], ['Birthday', 'Dentist', 'Review']],
    ['no calendar', [], ['Birthday', 'Dentist', 'Standup']],
  ])(
    'keeps today’s events of a calendar left out for an error in the settings, with %s read',
    async (_, read, kept) => {
      const calendars: Calendars = {
        [WORK]: [ev('Standup')],
        [ME]: [ev('Dentist')],
        [`${ME}/Family`]: [ev('Birthday')],
      };
      await syncOne(deps(fakeOrca(calendars)), googleCalendar);
      calendars[WORK] = [ev('Review')];
      const out = await syncOne(deps(fakeOrca(calendars), read, ['calendars']), googleCalendar);
      expect(out.ok).toBe(true);
      expect(titles()).toEqual(kept);
    },
  );

  it('never keeps another day’s events, even when a calendar or every calendar fails', async () => {
    const saturday = { start: '2026-11-28T10:00:00-05:00', end: '2026-11-28T11:00:00-05:00' };
    const calendars: Calendars = {
      [WORK]: [ev('Friday work')],
      [ME]: [ev('Friday home')],
      [`${ME}/Family`]: [ev('Friday family')],
    };
    const run = fakeOrca(calendars);
    await syncOne(deps(run), googleCalendar);
    // Saturday: the personal account is signed out.
    clock = new Date('2026-11-28T15:00:00.000Z');
    calendars[WORK] = [ev('Saturday work', saturday)];
    calendars[ME] = 'fail';
    calendars[`${ME}/Family`] = 'fail';
    const out = await syncOne(deps(run), googleCalendar);
    expect(out.ok).toBe(true);
    expect(out.warnings).toHaveLength(2);
    expect(titles()).toEqual(['Saturday work']);
    expect(present().every((r) => r.data.day === '2026-11-28')).toBe(true);
    // Sunday: every calendar fails. The source fails, and Saturday's events still go.
    clock = new Date('2026-11-29T15:00:00.000Z');
    calendars[WORK] = 'fail';
    const sunday = await syncOne(deps(run), googleCalendar);
    expect(sunday).toMatchObject({ ok: false, gone: 1 });
    expect(sunday.error).toContain(`${WORK}: orca calendar list failed`);
    expect(titles()).toEqual([]);
    const state = syncStates(store.sqlite)[0];
    expect(state).toMatchObject({ lastOutcome: 'error', lastError: sunday.error });
    // Its freshness is still that of Saturday's good sync.
    expect(state?.lastSucceededAt).toBe('2026-11-28T15:00:00.000Z');
  });
});

it('blanks an event’s title and video link when it goes, and never logs either', async () => {
  const zoom = 'https://acme.zoom.us/j/9?pwd=private';
  const calendars: Calendars = {
    [WORK]: [ev('standup', { title: 'Private plan', meetUrl: zoom })],
  };
  const run = fakeOrca(calendars);
  const only = [{ account: WORK, calendar: null, kind: 'work' as const }];
  await syncOne(deps(run, only), googleCalendar);
  // Its organiser renames it, then cancels it.
  calendars[WORK] = [ev('standup', { title: 'Private plan moved', meetUrl: zoom })];
  await syncOne(deps(run, only), googleCalendar);
  calendars[WORK] = [];
  await syncOne(deps(run, only), googleCalendar);
  const [gone] = storedItems(store);
  expect(gone).toMatchObject({ title: '', data: { joinUrl: null } });
  expect(gone?.goneAt).not.toBeNull();
  expect(JSON.stringify(store.sqlite.prepare('SELECT * FROM changes').all())).not.toMatch(
    /private|Private/,
  );
});

describe('links', () => {
  it('in free text, only to a video call host', () => {
    const text: [string | null, string | null][] = [
      ['Call: https://acme.zoom.us/j/9, or https://example.com', 'https://acme.zoom.us/j/9'],
      ['https://zoom.us.evil.example/j/9', null],
      ['https://evilzoom.us/j/9', null],
      ['see https://example.com/zoom.us', null],
      [null, null],
    ];
    for (const [free, found] of text) expect(videoUrlIn(free), String(free)).toBe(found);
  });
});
