import { ITEM_ID, KIND } from '../collectors/todoist-tasks.js';
import type { Runner } from '../lib/exec.js';
import { callOrca } from '../lib/orca.js';
import type { JsonItem } from '../output.js';
import type { Settings } from '../settings.js';
import { done, type Refusal, refusal } from './answer.js';
import type { StoreAccess } from './store.js';

/**
 * Chat on a personal task's row: one request in the store (`cockpit worker task-chat add`, which
 * checks the task is listed and keeps its Todoist id alone), then `orca automations run <id>` for the
 * bot's task-chat automation from the settings, which runs in the bot's Home Chat and takes the
 * request (`cockpit task-chat take`). The panel sends the row's id, nothing else. No undo: a chat only
 * reads and proposes.
 */
export async function chatAboutTask(
  o: {
    store: StoreAccess;
    run: Runner;
    env: NodeJS.ProcessEnv;
    chat: Settings['todoist']['chat'];
    /** A refusal when the rate of task chats is spent, else null. */
    limited: () => Refusal | null;
    items: () => Promise<JsonItem[]>;
  },
  input: Record<string, unknown>,
): Promise<object> {
  const { id } = input;
  if (Object.keys(input).some((k) => k !== 'id') || typeof id !== 'string' || !ITEM_ID.test(id))
    return refusal('usage', 'send { "id": "<personal task id>" }');
  const { chat } = o;
  if (!chat)
    return refusal('off', 'no task-chat bot in the settings: `cockpit setup bot --task-chat <id>`');
  const limit = o.limited();
  if (limit) return limit;
  const listed = (await o.items()).some((i) => i.id === id && i.kind === KIND && i.goneAt === null);
  if (!listed) return refusal('not_found', 'this task is no longer in the list');
  const request = await o.store.addTaskChat(id);
  const r = await callOrca(o.run, o.env, ['automations', 'run', chat.automation, '--json']);
  if (r.ok) return done({ chat: { bot: chat.bot } });
  // Timed out: Orca may still run it, which takes the request (the newest); else it expires.
  if (!r.timedOut) await o.store.dropTaskChat(request.id).catch(() => undefined);
  return refusal('chat_failed', `Orca did not run ${chat.bot}'s task chat: ${r.message}`);
}
