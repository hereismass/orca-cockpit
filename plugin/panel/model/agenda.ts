import { httpUrl } from '../../../src/link-rule.js';
import type { JsonItem } from './contract.js';

/**
 * Today's events (`google-calendar` items, docs/json.md) as the Agenda shows them. Pure: the
 * clock is passed in. "Today" is the local day, so at midnight yesterday's events leave the
 * list at once, before the worker has read the new day's; likewise an event leaves it once it
 * has ended (an all-day one stays all day), without waiting for a sync.
 *
 * An event's title is someone else's words: it is only ever shown as text, and a link is kept
 * only when it is a plain http(s) URL.
 */

export interface AgendaRow {
  id: string;
  title: string;
  /** `09:30–10:00`, `All day`, `until 11:00` for an event that began before today. */
  time: string;
  allDay: boolean;
  kind: 'work' | 'personal' | null;
  /** The video call link, when the event has one and it is an http(s) URL. */
  joinUrl: string | null;
}

/** `2026-11-27`, the local date. */
function localDate(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// The Mac's locale, with its 12- or 24-hour clock.
const clock = new Intl.DateTimeFormat(undefined, { timeStyle: 'short' });

const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const ms = (v: unknown): number => {
  const t = typeof v === 'string' ? new Date(v).getTime() : Number.NaN;
  return Number.isNaN(t) ? Number.NaN : t;
};

/** Today's events not yet ended: all-day ones first, then by start time. */
export function agenda(items: JsonItem[], now: Date): AgendaRow[] {
  const today = localDate(now);
  const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const dayEnd = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime();
  const rows = items
    .filter((i) => i.kind === 'event' && i.goneAt === null && i.data.day === today)
    .flatMap((i) => {
      const d = i.data;
      const start = ms(d.start);
      const end = Number.isNaN(ms(d.end)) ? start : ms(d.end);
      const kind = d.kind === 'work' || d.kind === 'personal' ? d.kind : null;
      // An event that runs through the whole day reads as one.
      const allDay = d.allDay === true || (start <= dayStart && end >= dayEnd);
      if (!allDay && end <= now.getTime()) return [];
      let time = 'All day';
      if (!allDay && !Number.isNaN(start)) {
        time =
          start < dayStart
            ? `until ${clock.format(end)}`
            : end > start
              ? `${clock.format(start)}–${end >= dayEnd ? '…' : clock.format(end)}`
              : clock.format(start);
      }
      const row: AgendaRow = {
        id: i.id,
        title: i.title,
        time,
        allDay,
        kind,
        joinUrl: httpUrl(d.joinUrl),
      };
      return [
        { row, start: Number.isNaN(start) ? dayStart : start, sortTitle: str(i.title) ?? '' },
      ];
    });
  rows.sort(
    (a, b) =>
      Number(b.row.allDay) - Number(a.row.allDay) ||
      (a.row.allDay ? 0 : a.start - b.start) ||
      a.sortTitle.localeCompare(b.sortTitle),
  );
  return rows.map((r) => r.row);
}
