import type { JsonItem } from './contract.js';

/**
 * "Personal tasks": the owner's open Todoist tasks (`personal_task` items, docs/json.md), a
 * heading per project in Todoist's sidebar order (the Inbox first), and under it at most
 * `PER_PROJECT` tasks: the closest due date first (overdue ones first of all, then today, and so
 * on; tasks with no due date after every dated one); on one day, or among those with none, by
 * Todoist's priority, p1 first, or, with the settings' `todoist.sortLabels`, the ones with such a
 * label first, in that list's order (any case), and priority not used; then a time of day before
 * none, earlier first. Pure: the clock and the labels are passed in.
 *
 * A task's content is the owner's own words: only ever shown as text.
 */

const PER_PROJECT = 5;

export interface PersonalTask {
  id: string;
  title: string;
  /** Its page in Todoist, checked by `todoistUrl`; null: not a link. */
  url: string | null;
  /** The due date as Todoist gave it, sent back with Tick done; null: none. */
  due: string | null;
  /** `today`, `tomorrow 18:00`, `Fri`, `5 Dec`; null: no due date. */
  dueWords: string | null;
  overdue: boolean;
  /** Every label, as Todoist orders them; `urgent` is drawn in red. */
  labels: { name: string; urgent: boolean }[];
}

export interface PersonalProject {
  /** Its place in the sidebar and its name: two projects may share a name. */
  key: string;
  name: string;
  tasks: PersonalTask[];
}

/** A task's page in Todoist's web app as cockpit builds it from the id, else null. */
function todoistUrl(value: unknown): string | null {
  return typeof value === 'string' &&
    /^https:\/\/app\.todoist\.com\/app\/task\/[A-Za-z0-9]{1,64}$/.test(value)
    ? value
    : null;
}

const DAY_MS = 86_400_000;
const DATE = /^(\d{4})-(\d{2})-(\d{2})(T.*)?$/;

/** The due date in the Mac's local time: its day (a count of days) and its moment, if timed. */
function dueAt(due: string): { day: number; at: Date | null } | null {
  const m = DATE.exec(due);
  if (!m) return null;
  // A floating time (no `Z`) is local; a fixed one is UTC: `Date` reads both so.
  const at = m[4] ? new Date(due) : null;
  if (at && Number.isNaN(at.getTime())) return null;
  const d = at ?? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return { day: dayNumber(d), at };
}

/** Local days since the epoch, so that two dates compare by their day alone. */
const dayNumber = (d: Date) =>
  Math.round(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / DAY_MS);

function words(due: { day: number; at: Date | null }, now: Date): string {
  const diff = due.day - dayNumber(now);
  const date = new Date(due.day * DAY_MS);
  const fmt = (o: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', ...o }).format(date);
  const day =
    diff === 0
      ? 'today'
      : diff === 1
        ? 'tomorrow'
        : diff === -1
          ? 'yesterday'
          : diff > 1 && diff < 7
            ? fmt({ weekday: 'short' })
            : fmt({
                day: 'numeric',
                month: 'short',
                ...(date.getUTCFullYear() !== now.getFullYear() ? { year: 'numeric' } : {}),
              });
  const time = due.at
    ? new Intl.DateTimeFormat(undefined, { timeStyle: 'short' }).format(due.at)
    : null;
  return time ? `${day} ${time}` : day;
}

export function personalTasks(
  items: JsonItem[],
  now: Date,
  sortLabels: string[],
): PersonalProject[] {
  const sorted = sortLabels.map((l) => l.toLowerCase());
  const rows = items
    .filter((i) => i.kind === 'personal_task' && i.goneAt === null)
    .map((i) => {
      const d = i.data;
      const due = typeof d.due === 'string' ? d.due : null;
      const at = due ? dueAt(due) : null;
      const labels = (Array.isArray(d.labels) ? d.labels : []).filter(
        (l): l is string => typeof l === 'string' && l !== '',
      );
      const lower = new Set(labels.map((l) => l.toLowerCase()));
      const labelRank = sorted.findIndex((l) => lower.has(l));
      const task: PersonalTask = {
        id: i.id,
        title: i.title,
        url: todoistUrl(i.url),
        due,
        dueWords: at ? words(at, now) : null,
        overdue: at
          ? at.day < dayNumber(now) || (at.at !== null && at.at.getTime() < now.getTime())
          : false,
        labels: labels.map((name) => ({ name, urgent: name.toLowerCase() === 'urgent' })),
      };
      return {
        task,
        at,
        labelRank: labelRank === -1 ? sorted.length : labelRank,
        // 1 is p1; none known sorts after p4. With sort labels, the owner's labels replace it.
        priority: sorted.length === 0 && typeof d.priority === 'number' ? d.priority : 5,
        project: typeof d.project === 'string' && d.project ? d.project : '(no project)',
        order: typeof d.projectOrder === 'number' ? d.projectOrder : Number.MAX_SAFE_INTEGER,
      };
    });
  const day = (r: (typeof rows)[number]) => r.at?.day ?? Number.POSITIVE_INFINITY;
  const time = (r: (typeof rows)[number]) => r.at?.at?.getTime() ?? Number.POSITIVE_INFINITY;
  rows.sort(
    (a, b) =>
      day(a) - day(b) ||
      a.labelRank - b.labelRank ||
      a.priority - b.priority ||
      (time(a) === time(b) ? 0 : time(a) < time(b) ? -1 : 1) ||
      a.task.title.localeCompare(b.task.title) ||
      a.task.id.localeCompare(b.task.id),
  );
  // By its place in the sidebar too: two projects may share a name.
  const projects = new Map<
    string,
    { key: string; name: string; order: number; tasks: PersonalTask[] }
  >();
  for (const r of rows) {
    const key = `${r.order}:${r.project}`;
    const p = projects.get(key) ?? { key, name: r.project, order: r.order, tasks: [] };
    if (p.tasks.length < PER_PROJECT) p.tasks.push(r.task);
    projects.set(key, p);
  }
  return [...projects.values()]
    .sort((a, b) => a.order - b.order || a.name.localeCompare(b.name))
    .map(({ key, name, tasks }) => ({ key, name, tasks }));
}
