import { startableTicket, ticketWithNoWork, type WorkLink } from '../../../src/start-work-rule.js';
import { type TicketMove, ticketMove } from '../../../src/ticket-move-rule.js';
import type { JsonItem } from './contract.js';
import { notionUrl, type PrView } from './view.js';

/**
 * Notion tasks (`task`, from `notion-tasks`) as the panel shows them, and the ones each "To
 * review" row shows. Pure: no clock, no browser.
 */

/** A Notion task as the panel shows it. Its title and status are someone else's words: text. */
export interface TaskView {
  /** Once Start work has finished, none: its workspace on the row says so. */
  workAction?: 'Start work' | 'Check launch' | 'Retry Notion';
  startWork?: WorkLink;
  /** What Add ticket tied it to: a workspace's id, a pull request's key. */
  tie: { workspace: string | null; pr: string | null } | null;
  /** The board's In progress status Start work and Add ticket move a To-do ticket to. */
  startedStatus: string | null;
  /** The move cockpit suggests (`src/ticket-move-rule.ts`); null: none. */
  move: TicketMove | null;
  id: string;
  title: string;
  /** The status's own name ("In review"); its group says where it stands. */
  status: string;
  group: 'to_do' | 'in_progress' | 'complete';
  /**
   * The owner's own open task; false: someone else's, or a completed one, listed only because it
   * is linked to a pull request to review. Rows stored before it existed are the owner's.
   */
  mine: boolean;
  /** The database's short name from the settings file ("Atlas"). */
  label: string;
  kind: 'work' | 'personal' | null;
  /** The database's unique ID for it ("ATL-12"), when it has one. */
  taskId: string | null;
  /** Its page in Notion, checked (`notionUrl`); null: shown as text. */
  url: string | null;
  /** The pull requests Notion links it to, `owner/name#12` lower-cased. */
  prs: string[];
  /** Its last edit in Notion. */
  updatedAt: string | null;
}

export const text = (v: unknown, max: number): string | null =>
  typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null;
const rec = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

export const prKey = (repo: string, number: number | null) => `${repo.toLowerCase()}#${number}`;
/** `owner/name#12` lower-cased from a `{ repo, number }`, else null. */
export const keyOf = (v: unknown): string | null => {
  const { repo, number } = rec(v);
  return typeof repo === 'string' && repo && typeof number === 'number'
    ? prKey(repo, number)
    : null;
};

const GROUP_NAME = { to_do: 'To-do', in_progress: 'In progress', complete: 'Complete' } as const;

export function taskView(item: JsonItem, items: JsonItem[] = []): TaskView {
  const d = item.data;
  const group =
    item.state === 'in_progress' || item.state === 'complete' ? item.state : ('to_do' as const);
  const prs = Array.isArray(d.prs) ? d.prs : [];
  const startWork = d.startWork as WorkLink | undefined;
  return {
    workAction: !startableTicket(item)
      ? undefined
      : startWork
        ? (
            {
              checking: 'Check launch',
              notion: 'Retry Notion',
              done: undefined,
              taken: undefined,
            } as const
          )[startWork.phase]
        : ticketWithNoWork(item)
          ? 'Start work'
          : undefined,
    startWork,
    tie: d.tie ? { workspace: text(rec(d.tie).workspace, 300), pr: keyOf(rec(d.tie).pr) } : null,
    startedStatus: text(d.startedStatus, 60),
    move: ticketMove(item, items),
    id: item.id,
    title: item.title || '(untitled)',
    status: text(d.status, 60) ?? GROUP_NAME[group],
    group,
    mine: d.mine !== false,
    label: text(d.database, 20) ?? 'Notion',
    kind: d.kind === 'work' || d.kind === 'personal' ? d.kind : null,
    taskId: text(d.taskId, 40),
    url: notionUrl(item.url),
    prs: prs.flatMap((p) => keyOf(p) ?? []),
    updatedAt: item.updatedAt,
  };
}

/** The live tasks, the most recently edited first. */
export function tasksOf(items: JsonItem[]): TaskView[] {
  return items
    .filter((i) => i.kind === 'task' && i.goneAt === null)
    .map((i) => taskView(i, items))
    .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
}

/**
 * The tasks on each "To review" row, by its pull request's id: every live task Notion links to
 * it, the owner's or not; a task linked to several, on the first it names that is listed.
 */
export function reviewTasks(reviews: PrView[], items: JsonItem[]): Map<string, TaskView[]> {
  const byKey = new Map<string, PrView>();
  for (const p of reviews) if (p.number !== null) byKey.set(prKey(p.repo, p.number), p);
  const out = new Map<string, TaskView[]>();
  for (const t of tasksOf(items)) {
    const pr = t.prs.map((k) => byKey.get(k)).find((p) => p !== undefined);
    if (pr) out.set(pr.id, [...(out.get(pr.id) ?? []), t]);
  }
  return out;
}
