import { DUE, ITEM_ID, NO_DUE } from '../collectors/todoist-tasks.js';
import type { CloseAnswer } from '../todoist/close.js';
import { CockpitError, type StoreAccess } from './store.js';

/**
 * Tick done on a personal task, after its 5 seconds to undo. The request names the task and the
 * due date the row showed (`none` for none), nothing else; `cockpit worker todoist-close` checks
 * both against the store, then Todoist, before it closes that one task (`src/todoist/close.ts`).
 */
export async function closeTodoistTask(
  store: StoreAccess,
  input: Record<string, unknown>,
  busy: Set<string>,
): Promise<CloseAnswer> {
  const { id, due } = input;
  if (
    Object.keys(input).some((k) => k !== 'id' && k !== 'due') ||
    typeof id !== 'string' ||
    !ITEM_ID.test(id) ||
    typeof due !== 'string' ||
    (due !== NO_DUE && !DUE.test(due))
  )
    throw new CockpitError(
      'usage',
      'send { "id": "<personal task id>", "due": "<its due date as shown>" | "none" }',
    );
  if (busy.has(id)) throw new CockpitError('busy', 'This task is already being closed.');
  busy.add(id);
  try {
    return await store.closeTodoist(id, due);
  } catch (e) {
    throw new CockpitError('close_failed', e instanceof Error ? e.message : String(e));
  } finally {
    busy.delete(id);
  }
}
