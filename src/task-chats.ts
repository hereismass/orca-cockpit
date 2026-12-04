import { ITEM_ID, KIND } from './collectors/todoist-tasks.js';
import type { Store } from './store/db.js';

/**
 * Chats about a personal task. The panel's Chat button (through the plugin's worker) leaves one
 * request, then runs the bot's task-chat automation, which starts a new chat; that chat takes the
 * newest request with `cockpit task-chat take`, so two quick clicks make two chats, each with its
 * own task, and a request whose chat never took is not handed to a later click's chat. A request
 * holds the Todoist task's id alone: the bot reads the task itself in Todoist, so none of the
 * task's words pass through cockpit. A take removes the request.
 */

/**
 * A request nobody took within this is dropped at the next add or take. A chat starts and takes
 * within a minute; one that never took (its run failed in Orca) is only taken, until then, when no
 * newer request waits.
 */
export const TASK_CHAT_EXPIRES_MS = 10 * 60_000;

export interface JsonTaskChat {
  id: number;
  /** The Todoist task's own id, as its API and its link use it. */
  taskId: string;
  createdAt: string;
}

/** A request that cannot be made: the task is not a listed personal task. */
export class TaskChatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TaskChatError';
  }
}

interface SqlRow {
  id: number;
  task_id: string;
  created_at: string;
}

const fromSql = (r: SqlRow): JsonTaskChat => ({
  id: r.id,
  taskId: r.task_id,
  createdAt: r.created_at,
});

function dropExpired(store: Store, now: Date): number {
  const before = new Date(now.getTime() - TASK_CHAT_EXPIRES_MS).toISOString();
  return store.sqlite.prepare('DELETE FROM task_chats WHERE created_at <= ?').run(before).changes;
}

/**
 * A request for the personal task `itemId` (`todoist-tasks:personal_task:<id>`), which the store
 * must list now. Its Todoist id is the item id's checked tail (`ITEM_ID`).
 */
export function addTaskChat(store: Store, itemId: string, now: Date): JsonTaskChat {
  const taskId = ITEM_ID.exec(itemId)?.[1];
  if (!taskId) throw new TaskChatError(`not a personal task: ${itemId}`);
  const run = store.sqlite.transaction(() => {
    const listed = store.sqlite
      .prepare('SELECT 1 FROM items WHERE id = ? AND kind = ? AND gone_at IS NULL')
      .get(itemId, KIND);
    if (!listed) throw new TaskChatError('this task is no longer in the list');
    dropExpired(store, now);
    return store.sqlite
      .prepare('INSERT INTO task_chats (task_id, created_at) VALUES (?, ?) RETURNING *')
      .get(taskId, now.toISOString()) as SqlRow;
  });
  return fromSql(run.immediate());
}

/**
 * Takes the newest request not expired, and removes it, in one IMMEDIATE transaction: two takes
 * that start together never get the same one. `expired`: requests dropped by this take.
 */
export function takeTaskChat(
  store: Store,
  now: Date,
): { request: JsonTaskChat | null; expired: number } {
  const run = store.sqlite.transaction(() => {
    const expired = dropExpired(store, now);
    const row = store.sqlite
      .prepare(
        `DELETE FROM task_chats
         WHERE id = (SELECT id FROM task_chats ORDER BY created_at DESC, id DESC LIMIT 1)
         RETURNING *`,
      )
      .get() as SqlRow | undefined;
    return { request: row ? fromSql(row) : null, expired };
  });
  return run.immediate();
}

/** Drops a request whose chat did not start (Orca refused the run). Whether it was there. */
export function dropTaskChat(store: Store, id: number): boolean {
  return store.sqlite.prepare('DELETE FROM task_chats WHERE id = ?').run(id).changes > 0;
}
