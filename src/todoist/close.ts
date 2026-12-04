import { DUE, ITEM_ID, KIND, NO_DUE } from '../collectors/todoist-tasks.js';
import { obj, str } from '../lib/json.js';
import { showBody } from '../read.js';
import type { Store } from '../store/db.js';
import { call, type TodoistDeps, token } from './api.js';

export type CloseAnswer = { outcome: 'closed' } | { outcome: 'dropped'; reason: string };

const NOT_OPEN: CloseAnswer = {
  outcome: 'dropped',
  reason: 'Todoist no longer has it open (done or deleted elsewhere); nothing was closed.',
};

/**
 * Tick done, after the owner's click and its 5 seconds to undo (`cockpit worker todoist-close`,
 * only behind the worker switch). The request names the task and the due date the owner saw; the
 * store must still list it with that date. Todoist is then read again (`GET /tasks/{id}`): the
 * task must still be open with that date, or nothing is closed. That read is what keeps a
 * repeating task from being closed twice: done once (here or elsewhere), it moves to its next
 * date, and a second close (a retry, two clicks) would skip that one too. Then one close
 * (`POST /tasks/{id}/close`) of that task, which completes its subtasks too, as Todoist's own tick
 * does. A task no longer as the owner saw it is
 * `dropped`, with why; anything else that fails throws, and the owner may retry.
 */
export async function closeTask(
  store: Store,
  id: string,
  due: string,
  deps: TodoistDeps,
  now: Date,
): Promise<CloseAnswer> {
  const taskId = ITEM_ID.exec(id)?.[1];
  if (!taskId || (due !== NO_DUE && !DUE.test(due))) throw new Error('Invalid task to close');
  const item = showBody(store, KIND, now).items.find((i) => i.id === id);
  if (!item || (str(item.data.due) ?? NO_DUE) !== due)
    return {
      outcome: 'dropped',
      reason: 'The task changed in cockpit since you ticked it; nothing was closed.',
    };
  const secret = await token(deps.keychain);
  const task = await call(deps, secret, 'GET', `/tasks/${taskId}`);
  if (!task || task.checked === true || task.is_deleted === true) return NOT_OPEN;
  if ((str(obj(task.due)?.date) ?? NO_DUE) !== due)
    return {
      outcome: 'dropped',
      reason:
        'Its due date changed in Todoist (done elsewhere, if it repeats); nothing was closed.',
    };
  // Gone between the read and the close (done elsewhere that second): nothing to close.
  return (await call(deps, secret, 'POST', `/tasks/${taskId}/close`))
    ? { outcome: 'closed' }
    : NOT_OPEN;
}
