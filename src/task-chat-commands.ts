import type { Command } from 'commander';
import type { Store } from './store/db.js';
import { TASK_CHAT_EXPIRES_MS, takeTaskChat } from './task-chats.js';

/** `cockpit task-chat`: what a bot's run about a personal task, in its Home Chat, runs first. */
export function addTaskChatCommands(
  program: Command,
  ctx: {
    store: () => Store;
    now: () => Date;
    out: (text: string) => void;
    json: (v: object) => void;
  },
): void {
  const chat = program
    .command('task-chat')
    .description("Chats about a personal task, asked from the panel's Chat button");
  chat
    .command('take')
    .description(
      `Take the newest request for a chat about a task (its Todoist id); no other take gets it. Requests not taken within ${TASK_CHAT_EXPIRES_MS / 60_000} minutes are dropped`,
    )
    .option('--json', 'machine-readable output')
    .action((opts: { json?: boolean }) => {
      const r = takeTaskChat(ctx.store(), ctx.now());
      if (opts.json) {
        ctx.json({ ok: true, ...r });
        return;
      }
      if (r.expired) ctx.out(`dropped ${r.expired} not taken in time`);
      ctx.out(r.request ? `task ${r.request.taskId}` : 'nothing waiting');
    });
}
