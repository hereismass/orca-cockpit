import { addNote, listNotes, NoteError } from '../notes.js';
import type { NotionDeps } from '../notion/api.js';
import { createTicket } from '../notion/create-ticket.js';
import { TicketChanged, ticketStep } from '../notion/start-work.js';
import type { JsonItem } from '../output.js';
import { showBody } from '../read.js';
import { holdsPr } from '../review-rule.js';
import type { TaskSetting } from '../settings.js';
import {
  openOwnedTicket,
  readyTicket,
  TASK_ID,
  ticketWithNoWork,
  verifiedEmptyPrFields,
} from '../start-work-rule.js';
import { prKey } from '../ticket-move-rule.js';
import { boardOfRepo, type TicketTie, tieRequest } from '../ticket-tie-rule.js';
import type { Store } from './db.js';

export const TIE_NOTE = 'task_tie';

/** What `cockpit worker tie` answers. `tied` false: a ticket made, but no tie (and why). */
export interface TieAnswer {
  ticket: string;
  tied: boolean;
  note: string | null;
  /** A created ticket's ID as Notion gave it, which the store may not show yet; null for a link. */
  taskId: string | null;
}

/** Refused before anything was written: the owner may change the request and try again. A
 * tie is a note, so `cockpit` answers it as bad usage, as it does a note it refuses. */
export class TieRefused extends NoteError {
  constructor(message: string) {
    super(message, 'usage');
  }
}

/**
 * Add ticket (`cockpit worker tie`, only behind the worker switch): a ticket for a block of My
 * work that has none, then the tie recorded as a `task_tie` note on the ticket (its block's
 * workspace and pull request), as Start work records its workspace. The block is checked against
 * the store, never taken on trust: a live workspace of the owner's that is not a main checkout or
 * a bot's home, and only the owner's own open pull request, the workspace being on it (or a
 * workspace on no pull request);
 * its repository must be a board's `repository` in the settings; and no ticket of the
 * owner's may already be on it.
 *
 * `link`: a ticket Start work accepts that has no work yet (`ticketWithNoWork`), checked in Notion as
 * Start work checks one before launching (it must be assigned to the owner already), then
 * moved as its finish does when asked (`ticketStep`). `create`: one new page on the chosen board (`createTicket`), then the Notion
 * tasks synced (`syncTasks`) so the store holds it before the tie. The note is never deleted, as
 * Start work's is not; it counts only while its ticket is listed.
 */
export async function tieCommand(
  store: Store,
  raw: unknown,
  boards: TaskSetting[],
  now: Date,
  notion: () => NotionDeps,
  syncTasks: () => Promise<{ ok: boolean; error: string | null }>,
): Promise<TieAnswer> {
  const req = tieRequest(raw);
  if (typeof req === 'string') throw new TieRefused(req);
  const items = showBody(store, 'all', now).items;
  const live = items.filter((i) => i.goneAt === null);
  const ws = req.workspace ? live.find((i) => i.id === req.workspace) : undefined;
  if (
    req.workspace &&
    (ws?.kind !== 'workspace' ||
      ws.data.workspaceKind !== 'git' ||
      ws.data.isMain !== false ||
      ws.data.botHome === true)
  )
    throw new TieRefused('This workspace is no longer listed as one of yours. Refresh My work.');
  const pr = blockPr(live, req.pr, ws);
  if (pr === undefined)
    throw new TieRefused(
      'Add ticket takes only your own open pull request, and a workspace on it or on none. Refresh My work.',
    );
  const repo = pr?.repo ?? (typeof ws?.data.repository === 'string' ? ws.data.repository : null);
  if (!boardOfRepo(repo, boards))
    throw new TieRefused('This repository has no board in the settings. Refresh My work.');
  if (ticketOn(live, req.workspace, req.pr))
    throw new TieRefused('This work already has a ticket. Refresh My work.');
  const prUrl = pr ? `https://github.com/${pr.repo}/pull/${pr.number}` : null;
  const tie: TicketTie = { workspace: req.workspace, pr };

  if (req.mode === 'link') {
    const id = req.ticket as string;
    const ticket = live.find((i) => i.id === id && ticketWithNoWork(i));
    const board = boards.find((b) => b.dataSource === ticket?.data.dataSource);
    const fields = ticket && verifiedEmptyPrFields(ticket.data);
    if (!ticket || !board || !fields)
      throw new TieRefused(
        'This ticket is no longer yours or ready for dev, with no work yet, on a configured board. Refresh My work.',
      );
    // One ready for dev is taken, as Start work takes it: assigned to the owner alone and moved
    // to In progress, never left unassigned.
    const ready = readyTicket(ticket);
    if (ready && !req.start)
      throw new TieRefused(
        'A ticket ready for dev is linked by taking it: it moves to In progress.',
      );
    try {
      await ticketStep(notion(), TASK_ID.exec(id)?.[1] as string, board, {
        preflight: fields,
        ready,
        finish: { start: req.start, pr: prUrl },
      });
    } catch (e) {
      if (e instanceof TicketChanged) throw new TieRefused(e.message);
      throw e;
    }
    record(store, id, board.dataSource, tie, now);
    return { ticket: id, tied: true, note: null, taskId: null };
  }

  const board = boards.find((b) => b.label === req.board);
  if (!board) throw new TieRefused('This board is no longer in the settings. Reopen Add ticket.');
  const { page, taskId } = await createTicket(notion(), board, {
    title: req.title as string,
    assign: req.assign,
    start: req.start,
    pr: prUrl,
  });
  const id = `notion-tasks:task:${page}`;
  const synced = await syncTasks();
  const ticket = showBody(store, 'task', now).items.find((i) => i.id === id && i.goneAt === null);
  if (!ticket || !openOwnedTicket(ticket))
    return {
      ticket: id,
      tied: false,
      note: !synced.ok
        ? `Created in Notion, but the Notion sync failed (${synced.error ?? 'no answer'}), so it is not tied to this work yet. Once My work lists it, add it with Link existing.`
        : !req.assign
          ? 'Created in Notion. It is not assigned to you, so My work does not list it, and it is not tied to this work.'
          : 'Created in Notion, but Notion does not list it yet, so it is not tied to this work. Once My work lists it, add it with Link existing.',
      taskId,
    };
  record(store, id, board.dataSource, tie, now);
  return { ticket: id, tied: true, note: null, taskId };
}

/**
 * The block's pull request: only one of the owner's open ones (`pr_waiting`), never one GitHub
 * merely says the workspace is on (a review workspace, a colleague's branch). A workspace sent
 * with it must be on it, by the rule My work groups them with (`holdsPr`); a workspace sent
 * alone must be on no pull request at all.
 */
function blockPr(live: JsonItem[], key: string | null, ws: JsonItem | undefined) {
  const open = key ? live.find((i) => i.kind === 'pr_waiting' && prKey(i.data) === key) : null;
  if (!open) return ws && !onAnyPr(ws) && !key ? null : undefined;
  const { repo, number, headRef } = open.data as {
    repo: string;
    number: number;
    headRef?: unknown;
  };
  const target = { repo, number, headRef: typeof headRef === 'string' ? headRef : null };
  return !ws || holdsPr(target, ws.data) ? { repo, number } : undefined;
}

/** GitHub's answer or Orca's link names a pull request for this workspace. */
const onAnyPr = (ws: JsonItem) =>
  prKey(ws.data.pr) !== null ||
  typeof (ws.data.linkedPr as { number?: unknown } | null)?.number === 'number';

/** A ticket of the owner's already on this workspace or pull request, by any link My work
 * follows (Notion's PR field, Start work, a tie). */
function ticketOn(live: JsonItem[], workspace: string | null, pr: string | null) {
  return live.some((t) => {
    if (t.kind !== 'task') return false;
    // A tie counts whoever's the ticket is: one just taken from Ready for dev is not the
    // owner's in the store until the Notion tasks are read again.
    const mine = t.data.mine === true;
    const work = (mine ? (t.data.startWork ?? {}) : {}) as { workspace?: unknown };
    const tie = (t.data.tie ?? {}) as Partial<TicketTie>;
    const prs = mine && Array.isArray(t.data.prs) ? t.data.prs.map(prKey) : [];
    return (
      (workspace !== null && (work.workspace === workspace || tie.workspace === workspace)) ||
      (pr !== null && (prs.includes(pr) || prKey(tie.pr) === pr))
    );
  });
}

function record(store: Store, id: string, source: string, tie: TicketTie, now: Date) {
  store.sqlite
    .transaction(() => {
      if (listNotes(store, { author: 'cockpit', kind: TIE_NOTE, itemId: id, limit: 1 }).length)
        throw new Error('This ticket is already tied to other work. Refresh My work.');
      addNote(store, {
        itemId: id,
        author: 'cockpit',
        kind: TIE_NOTE,
        data: { source, ...tie },
        now,
      });
    })
    .immediate();
}
