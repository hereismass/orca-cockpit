import { ticketWithNoWork } from '../../../src/start-work-rule.js';
import { type BoardRepository, boardOfRepo, titleWithId } from '../../../src/ticket-tie-rule.js';
import type { JsonItem } from './contract';
import { type TaskView, taskView } from './tasks';
import type { WorkRow } from './work';

/**
 * Add ticket in My work (`src/ticket-tie-rule.ts`): which block offers it, the tickets it can
 * link, and what its modal proposes. Pure: no clock, no browser.
 */

/** A block of My work with no ticket, in a repository with a board in the settings. */
export interface AddTarget {
  /** Stable while the block is: its pull request's key, else its workspace's id. */
  key: string;
  workspace: string | null;
  pr: string | null;
  /** The board whose repository (`tasks[].repository`) this is: the new ticket's, at first. */
  board: string;
  /** A new ticket's title, at first: the pull request's, else the workspace's name. */
  title: string;
  /** The title of the owner's open pull request, for the title box; null: no box. */
  prTitle: string | null;
}

/**
 * Add ticket's block on a row with no ticket line: a row with no ticket has one block, a pull
 * request (with its workspaces) or a workspace. Its first workspace is tied with it unless it is
 * a main checkout, a bot's home or a folder; its pull request always, and only when it is the
 * owner's open one. Under "To review" nothing is ever offered: those rows are not My work's.
 */
export function addTarget(row: WorkRow, boards: readonly BoardRepository[]): AddTarget | null {
  const part = row.parts.length === 1 && !row.tasks.length ? row.parts[0] : undefined;
  if (!part) return null;
  const first = part.workspaces[0];
  const ws = first && first.noCleanUp === null ? first : null;
  const pr = part.pr;
  // Only the owner's own open pull request (in My work, one followed as open is the owner's),
  // or a workspace on none: never a workspace on someone else's, or on a merged one.
  if (pr ? !pr.open : !ws || ws.pr) return null;
  const board = boardOfRepo(pr?.repo ?? ws?.repository ?? null, boards);
  if (!board) return null;
  return {
    key: pr?.key ?? (ws?.id as string),
    workspace: ws?.id ?? null,
    pr: pr?.key ?? null,
    board,
    title: pr?.title ?? ws?.title ?? '',
    // In My work, a pull request followed as open is one of the owner's.
    prTitle: pr?.open && pr.title !== null ? pr.title : null,
  };
}

/** The tickets Link existing lists: those Start work accepts that have no work yet, newest
 * edit first. */
export function linkableTickets(items: JsonItem[]): TaskView[] {
  return items
    .filter((i) => i.kind === 'task' && ticketWithNoWork(i))
    .map((i) => taskView(i, items))
    .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
}

/** Link existing's filter: in a ticket's ID or title, any case. */
export function matchesFilter(t: TaskView, filter: string): boolean {
  const f = filter.trim().toLowerCase();
  return !f || `${t.taskId ?? ''} ${t.title}`.toLowerCase().includes(f);
}

/** Whether the title box is offered: the owner's open pull request, and an ID of the strict
 * shape not in its title yet; `new` for a ticket not made yet, whose ID Notion will give. */
export function offersTitle(prTitle: string | null, id: string | null): boolean {
  return prTitle !== null && (id === 'new' || (id !== null && titleWithId(prTitle, id) !== null));
}

/** The In progress status a board's tickets name, for the modal's wording; null: not known. */
export function boardStarted(items: JsonItem[], board: string): string | null {
  const t = items.find(
    (i) =>
      i.kind === 'task' && i.data.database === board && typeof i.data.startedStatus === 'string',
  );
  return t ? String(t.data.startedStatus) : null;
}
