import { statusDigest } from '../notion/board-statuses.js';
import { STATUS_MAX } from '../notion/schema.js';
import { TASK_ID } from '../start-work-rule.js';
import type { MoveAnswer } from '../store/task-move.js';
import { MOVES, type MoveTo } from '../ticket-move-rule.js';
import { CockpitError, type StoreAccess } from './store.js';

/**
 * A suggested move the owner accepted in the panel, after its 5 seconds to undo. The request
 * names the ticket, where to, and the status the panel showed; `cockpit worker move` gets that
 * status as a digest and checks them against the store, then Notion. The status written and the pull request's address come
 * from the store and Notion, never from the request.
 */
export async function moveTicket(
  store: StoreAccess,
  input: Record<string, unknown>,
  busy: Set<string>,
): Promise<MoveAnswer> {
  const { id, to, from } = input;
  if (
    Object.keys(input).some((k) => !['id', 'to', 'from'].includes(k)) ||
    typeof id !== 'string' ||
    !TASK_ID.test(id) ||
    !MOVES.includes(to as MoveTo) ||
    typeof from !== 'string' ||
    !from ||
    // A stored status is cut to STATUS_MAX characters, and an ellipsis.
    from.length > STATUS_MAX + 1
  )
    throw new CockpitError(
      'usage',
      'send { "id": "<task id>", "to": "review" | "done", "from": "<its status>" }',
    );
  if (busy.has(id)) throw new CockpitError('busy', 'This ticket is already being moved.');
  busy.add(id);
  try {
    return await store.move(id, to as MoveTo, statusDigest(from));
  } catch (e) {
    throw new CockpitError('move_failed', e instanceof Error ? e.message : String(e));
  } finally {
    busy.delete(id);
  }
}
