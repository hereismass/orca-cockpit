import { parseJsonOutput } from '../lib/exec.js';
import { arr, type Json, obj, str, truncate } from '../lib/json.js';
import { orcaCommand, orcaEnv } from '../lib/orca.js';
import { httpUrl } from '../link-rule.js';
import type { CalendarSetting } from '../settings.js';
import type { Collector, CollectorContext, ItemInput } from './types.js';

/**
 * Today's events from the Google calendars named in the settings file (`calendars`), read
 * through Orca: `orca calendar list --account <email> [--calendar <id|name>] --json`, one call
 * per calendar (more only past 20 events), for the Mac's local day. Read only: it never creates,
 * changes or answers an event.
 *
 * The store holds today's events alone: every sync marks another day's events gone, even when
 * a calendar (or every calendar) fails. Declined and cancelled events are left out, and an event
 * on two of the calendars is kept once. Event text is someone else's words; it is stored as text
 * and never acted on, and blanked once the event goes.
 *
 * Google Calendar's working location ("Home", "Office") is listed as an all-day event, and Orca
 * gives no event type to tell it apart: on a work calendar, an all-day event with no attendees
 * titled exactly one of `WORKING_LOCATIONS` is left out (`isWorkingLocation`).
 *
 * The video link is what `list` gives: Orca's `meetUrl` (Google Meet, or the Zoom, Teams or
 * other call the event carries as its conference), else a video call link in the event's place.
 * The description is not read (only `orca calendar get` has it): a link only there is not shown.
 */

export const SOURCE = 'google-calendar';
export const KIND_EVENT = 'event';

/** `orca calendar list` gives 20 events a page; past this many pages, the day is cut short. */
const MAX_PAGES = 10;
const TITLE_MAX = 500;
const CALL_TIMEOUT_MS = 60_000;

/**
 * Hosts of video call links found in an event's place, which is free text anyone can write.
 * `meetUrl` is not limited to them: Google sets it from the event's conference (Meet, or a
 * conferencing add-on such as Zoom, Teams or Webex, any of which may use its own domain), and
 * Google's own Join button opens the same link; it is still kept only when it is http(s).
 */
const VIDEO_HOSTS = [
  /(^|\.)zoom\.us$/,
  /(^|\.)zoom\.com$/,
  /^meet\.google\.com$/,
  /^teams\.microsoft\.com$/,
  /^teams\.live\.com$/,
  /(^|\.)webex\.com$/,
  /^whereby\.com$/,
];

/**
 * Titles Google gives a working location, compared trimmed and in any case. A real all-day event
 * on a work calendar titled exactly one of these, with no guests, is left out too.
 */
const WORKING_LOCATIONS = new Set(['home', 'office']);

/**
 * Google Calendar's working location, as Orca lists it: on a work calendar, all-day, no
 * attendees, titled "Home" or "Office". Orca gives no event type; repeating or not does not
 * matter (a one-day change of location is one too).
 */
export function isWorkingLocation(e: Json, kind: CalendarSetting['kind']): boolean {
  return (
    kind === 'work' &&
    e.allDay === true &&
    arr(e.attendees).length === 0 &&
    WORKING_LOCATIONS.has(str(e.title)?.trim().toLowerCase() ?? '')
  );
}

/** The Mac's local day around `now`: its date and its first and next midnight. */
export function localDay(now: Date): { day: string; start: Date; end: Date } {
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  return { day: dateOf(start), start, end };
}

/** `2026-11-27`, in local time. */
export function dateOf(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** Local time with its offset, as `orca calendar list --from/--to` take it. */
export function withOffset(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const abs = Math.abs(off);
  const time = `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  return `${dateOf(d)}T${time}${sign}${p(Math.floor(abs / 60))}:${p(abs % 60)}`;
}

/**
 * An event's start or end as stored: for an all-day event its date (`2026-11-27`); else the
 * Mac's local time with its offset (`2026-11-27T09:30:00+01:00`), whatever the calendar's zone.
 */
function when(value: unknown, allDay: boolean): string | null {
  const v = str(value);
  if (v === null) return null;
  if (allDay) return v.slice(0, 10);
  const t = new Date(v);
  return Number.isNaN(t.getTime()) ? null : withOffset(t);
}

/** The first video call link (Zoom, Meet, Teams, Webex, Whereby) in free text, or null. */
export function videoUrlIn(text: unknown): string | null {
  if (typeof text !== 'string') return null;
  for (const m of text.matchAll(/https?:\/\/[^\s<>"'()[\]{}]+/gi)) {
    const url = httpUrl(m[0].replace(/[.,;:!?]+$/, ''));
    if (url && VIDEO_HOSTS.some((h) => h.test(new URL(url).hostname))) return url;
  }
  return null;
}

/** The link to join: Orca's `meetUrl` if it is http(s), else a video call link in the place. */
export function joinUrl(e: Json): string | null {
  return httpUrl(e.meetUrl) ?? videoUrlIn(e.location);
}

/** Which configured calendar a row came from. */
function entryKey(account: unknown, calendar: unknown): string {
  return `${String(account).toLowerCase()}\u0000${String(calendar ?? '').toLowerCase()}`;
}

function label(c: CalendarSetting): string {
  return c.calendar ? `${c.account} (${c.calendar})` : c.account;
}

export function itemId(account: string, ref: string): string {
  return `${SOURCE}:${KIND_EVENT}:${account.toLowerCase()}:${ref}`;
}

/** Runs `orca calendar <args> --json` and returns its `result`, or throws Orca's reason. */
async function orca(ctx: CollectorContext, args: string[]): Promise<Json> {
  const command = orcaCommand(ctx.env);
  const what = `${command} calendar ${args[0]}`;
  const result = await ctx.run(command, ['calendar', ...args, '--json'], {
    timeoutMs: CALL_TIMEOUT_MS,
    env: orcaEnv(ctx.env),
  });
  const body = obj(parseJsonOutput(what, result));
  if (!body) throw new Error(`${what}: output is not a JSON object`);
  if (body.ok === false) {
    const e = obj(body.error);
    throw new Error(`${what} failed: ${str(e?.message) ?? str(e?.code) ?? 'unknown error'}`);
  }
  if (result.code !== 0) throw new Error(`${what} exited with code ${result.code}`);
  const res = obj(body.result);
  if (!res) throw new Error(`${what}: no "result" in the output (has the format changed?)`);
  return res;
}

function calendarArgs(c: CalendarSetting): string[] {
  // `--name=value`: a value can never be read as a flag.
  return [`--account=${c.account}`, ...(c.calendar ? [`--calendar=${c.calendar}`] : [])];
}

/** The day's events on one calendar, every page; `complete` is false past `MAX_PAGES`. */
async function listDay(
  ctx: CollectorContext,
  c: CalendarSetting,
  day: { start: Date; end: Date },
): Promise<{ events: Json[]; complete: boolean }> {
  const events: Json[] = [];
  let page: string | null = null;
  for (let n = 0; n < MAX_PAGES; n++) {
    const res = await orca(ctx, [
      'list',
      ...calendarArgs(c),
      `--from=${withOffset(day.start)}`,
      `--to=${withOffset(day.end)}`,
      ...(page ? [`--page=${page}`] : []),
    ]);
    if (!Array.isArray(res.events)) {
      throw new Error(
        'orca calendar list: no "events" list in the output (has the format changed?)',
      );
    }
    for (const e of arr(res.events)) {
      const ev = obj(e);
      if (ev) events.push(ev);
    }
    page = str(res.nextPageToken);
    if (!page) return { events, complete: true };
  }
  return { events, complete: false };
}

/** Whether the event falls on `day` (local): all-day by date, timed by overlap. */
function onDay(e: Json, day: { day: string; start: Date; end: Date }): boolean {
  const start = str(e.start);
  if (!start) return false;
  if (e.allDay === true) {
    const end = str(e.end) ?? start;
    // An all-day event's end date is the day after its last.
    return start.slice(0, 10) <= day.day && (end.slice(0, 10) > day.day || end === start);
  }
  const s = new Date(start).getTime();
  const end = new Date(str(e.end) ?? start).getTime();
  if (Number.isNaN(s)) return false;
  const finish = Number.isNaN(end) ? s : end;
  return s < day.end.getTime() && (finish > day.start.getTime() || s >= day.start.getTime());
}

/**
 * The owner declined it: their own attendee entry says so. Orca marks it `self`; the account's
 * address is the fallback for output without that mark.
 */
function declined(e: Json, account: string): boolean {
  return arr(e.attendees).some((a) => {
    const at = obj(a);
    if (!at || str(at.response) !== 'declined') return false;
    return at.self === true || str(at.email)?.toLowerCase() === account.toLowerCase();
  });
}

/** Google's id of the event, the same on every calendar it is on (the end of Orca's ref, in an item id). */
function eventKey(ref: string): string {
  const at = ref.lastIndexOf(':event:');
  return at >= 0 ? ref.slice(at + ':event:'.length) : ref;
}

/** One calendar's events for the day, as items. */
async function calendarItems(
  ctx: CollectorContext,
  c: CalendarSetting,
  day: { day: string; start: Date; end: Date },
): Promise<{ items: ItemInput[]; complete: boolean }> {
  const listed = await listDay(ctx, c, day);
  const out: ItemInput[] = [];
  for (const e of listed.events) {
    const ref = str(e.ref);
    if (!ref || str(e.status) === 'cancelled') continue;
    if (declined(e, c.account) || !onDay(e, day) || isWorkingLocation(e, c.kind)) continue;
    out.push({
      id: itemId(c.account, ref),
      kind: KIND_EVENT,
      title: truncate(str(e.title)?.trim() || null, TITLE_MAX) ?? '(no title)',
      url: null,
      state: str(e.status),
      data: {
        account: c.account,
        calendar: c.calendar,
        kind: c.kind,
        day: day.day,
        start: when(e.start, e.allDay === true),
        end: when(e.end, e.allDay === true),
        allDay: e.allDay === true,
        joinUrl: joinUrl(e),
      },
    });
  }
  return { items: out, complete: listed.complete };
}

export const googleCalendar: Collector = {
  name: SOURCE,
  kinds: [KIND_EVENT],
  // Other people's words, and a link that may carry a meeting's password: blanked when the event
  // goes, and never in the change log, as mail's are.
  volatileFields: [/^title$/, /^data\.joinUrl$/],
  forget: (row) => ({ title: '', data: { ...row.data, joinUrl: null } }),

  async sync(ctx) {
    const { calendars, ignored } = ctx.settings();
    const day = localDay(ctx.now);
    // Another day's events go whatever happens: today's list never holds them.
    const otherDay = (row: { data: Record<string, unknown> }) => row.data.day !== day.day;
    // A calendar left out for an error in the settings keeps today's rows, as a failed one does.
    const held = ignored.includes('calendars');
    const read = new Set(calendars.map((c) => entryKey(c.account, c.calendar)));
    // Nothing configured: no call, and any events stored before are marked gone.
    if (calendars.length === 0) return held ? { items: [], covers: otherDay } : { items: [] };
    const answers = await Promise.all(
      calendars.map((c) =>
        calendarItems(ctx, c, day).then(
          (r) => ({ c, ...r, error: null as string | null }),
          (err: unknown) => ({
            c,
            items: [] as ItemInput[],
            complete: false,
            error: err instanceof Error ? err.message : String(err),
          }),
        ),
      ),
    );
    const failed = answers.filter((a) => a.error !== null);
    if (failed.length === calendars.length) {
      return {
        items: [],
        covers: otherDay,
        error: failed.map((a) => `${label(a.c)}: ${a.error}`).join('; '),
      };
    }
    const partial = new Set(
      answers.filter((a) => !a.complete).map((a) => entryKey(a.c.account, a.c.calendar)),
    );
    const warnings = answers.flatMap((a) =>
      a.error !== null
        ? [`${label(a.c)}: ${a.error}; today's events from it are as of its last sync`]
        : a.complete
          ? []
          : [`${label(a.c)}: more than ${MAX_PAGES * 20} events today; the rest are not shown`],
    );
    // An event on two calendars (invited on both accounts) is kept once, from the first in the
    // settings.
    const seen = new Set<string>();
    const items = answers
      .flatMap((a) => a.items)
      .filter((i) => {
        const key = eventKey(i.id);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    return {
      items,
      // A calendar that did not answer in full keeps today's rows; one no longer configured
      // keeps none.
      covers: (row) => {
        const key = entryKey(row.data.account, row.data.calendar);
        return otherDay(row) || (!partial.has(key) && (!held || read.has(key)));
      },
      ...(warnings.length ? { warnings } : {}),
    };
  },

  // Events are read a day at a time: there is no single-event refresh.
  handles: () => false,
  async refresh() {
    throw new Error(`${SOURCE} has no single-item refresh; run \`cockpit sync ${SOURCE}\``);
  },
};
