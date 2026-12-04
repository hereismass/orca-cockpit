import type { NotionDeps } from '../notion/api.js';
import { STATUS_DIGEST, statusDigest } from '../notion/board-statuses.js';
import { type Moved, TicketChanged, ticketStep } from '../notion/start-work.js';
import { showBody } from '../read.js';
import type { TaskSetting } from '../settings.js';
import { TASK_ID } from '../start-work-rule.js';
import { MOVES, type MoveTo, ticketMove } from '../ticket-move-rule.js';
import type { Store } from './db.js';

/** `by`: which saw the ticket was no longer as the owner saw it, the store or Notion. */
export type MoveAnswer = Moved | { outcome: 'dropped'; reason: string; by: 'store' | 'notion' };

/**
 * A suggested move the owner accepted (`cockpit worker move`, only behind the worker switch).
 * The suggestion is worked out again from the store, never taken from the request: the request
 * names the ticket, where to, and the digest of the status the owner saw, which the store must
 * still say.
 * Notion is then read again before the write (`ticketStep`). A ticket no longer as the owner
 * saw it is `dropped`, with why; anything else that fails throws, and the owner may retry.
 */
export async function moveCommand(
  store: Store,
  id: string,
  to: string,
  from: string,
  boards: TaskSetting[],
  now: Date,
  notion: () => NotionDeps,
): Promise<MoveAnswer> {
  const page = TASK_ID.exec(id)?.[1];
  if (!page || !MOVES.includes(to as MoveTo) || !STATUS_DIGEST.test(from))
    throw new Error('Invalid ticket move');
  const items = showBody(store, 'all', now).items;
  const ticket = items.find((i) => i.id === id);
  const move = ticket && ticketMove(ticket, items);
  const board = boards.find((b) => b.dataSource === ticket?.data.dataSource);
  if (!move || move.to !== to || statusDigest(move.from) !== from || !board)
    return {
      outcome: 'dropped',
      reason: 'The ticket or its pull request changed since the suggestion. Refresh My work.',
      by: 'store',
    };
  const prFields = ticket.data.prFields;
  const known = Array.isArray(prFields)
    ? prFields.flatMap((f) => (typeof f?.id === 'string' ? [f.id] : []))
    : [];
  try {
    return (await ticketStep(notion(), page, board, { move, known })) as Moved;
  } catch (e) {
    if (e instanceof TicketChanged) return { outcome: 'dropped', reason: e.message, by: 'notion' };
    throw e;
  }
}
