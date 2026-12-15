import type { Command } from 'commander';
import { findCollector } from './collectors/index.js';
import type { Collector } from './collectors/types.js';
import { addMessage } from './messages.js';
import { addNote, pruneNotes } from './notes.js';
import type { Store } from './store/db.js';
import { dismissMention } from './store/mention-dismiss.js';
import { moveCommand } from './store/task-move.js';
import { tieCommand } from './store/task-tie.js';
import { workCommand } from './store/task-work.js';
import { type EngineDeps, syncOne } from './sync/engine.js';
import { addTaskChat, dropTaskChat, TaskChatError } from './task-chats.js';
import { closeTask } from './todoist/close.js';
import type { TodoistIo } from './todoist/commands.js';
import { WORKER_NOTE_KINDS } from './worker-switch.js';

/**
 * The plugin's worker's own way in: not for bots, not part of the --json contract, hidden
 * from the help, and refused unless the worker's environment switch is set. It writes as the
 * message box (`via: page`) and as cockpit itself (notes by `cockpit`). Any program that can
 * set the switch, or write the store file, could do the same: `via` and a note's author say
 * what wrote a row, they do not prove it (docs/json.md).
 */
export function addWorkerCommands(
  program: Command,
  ctx: {
    store: () => Store;
    now: () => Date;
    json: (v: object) => void;
    /** An error that exits 2, as bad usage. */
    usage: (message: string) => Error;
    syncDeps: () => Required<EngineDeps>;
    todoist: () => TodoistIo;
    collectors: readonly Collector[];
    /** All of standard input. */
    stdin: () => Promise<string>;
  },
): void {
  const worker = program.command('worker', { hidden: true });
  worker
    .command('work <operation> <id> [values...]')
    .option('--json')
    .action(async (op: string, id: string, values: string[]) => {
      const deps = ctx.syncDeps();
      ctx.json({
        ok: true,
        record: await workCommand(
          ctx.store(),
          op,
          id,
          values,
          deps.settings().tasks,
          ctx.now(),
          deps.notion,
        ),
      });
    });
  worker
    .command('move <id> <to> <from>')
    .option('--json')
    .action(async (id: string, to: string, from: string) => {
      const deps = ctx.syncDeps();
      const { tasks } = deps.settings();
      ctx.json({
        ok: true,
        move: await moveCommand(ctx.store(), id, to, from, tasks, ctx.now(), deps.notion),
      });
    });
  worker
    .command('todoist-close <id> <due>')
    .option('--json')
    .action(async (id: string, due: string) => {
      ctx.json({
        ok: true,
        close: await closeTask(ctx.store(), id, due, ctx.todoist(), ctx.now()),
      });
    });
  worker
    .command('tie')
    .option('--json')
    .action(async () => {
      const deps = ctx.syncDeps();
      let request: unknown;
      try {
        request = JSON.parse(await ctx.stdin());
      } catch {
        throw ctx.usage('expected the request as JSON on standard input');
      }
      const tasks = findCollector('notion-tasks', ctx.collectors);
      ctx.json({
        ok: true,
        tie: await tieCommand(
          ctx.store(),
          request,
          deps.settings().tasks,
          ctx.now(),
          deps.notion,
          async () =>
            tasks ? await syncOne(deps, tasks) : { ok: false, error: 'no Notion collector' },
        ),
      });
    });
  worker
    .command('message')
    .argument('<text>')
    .option('--json')
    .action((text: string) => {
      ctx.json({
        ok: true,
        message: addMessage(ctx.store(), text, { via: 'page', now: ctx.now() }),
      });
    });
  worker
    .command('task-chat <operation> <id>')
    .option('--json')
    .action((op: string, id: string) => {
      if (op === 'add') {
        try {
          ctx.json({ ok: true, request: addTaskChat(ctx.store(), id, ctx.now()) });
        } catch (err) {
          throw err instanceof TaskChatError ? ctx.usage(err.message) : err;
        }
      } else if (op === 'drop' && /^\d+$/.test(id)) {
        ctx.json({ ok: true, dropped: dropTaskChat(ctx.store(), Number(id)) });
      } else throw ctx.usage('expected add <personal task id> or drop <request id>');
    });
  worker
    .command('dismiss-mention <id>')
    .option('--json')
    .action((id: string) => {
      if (!dismissMention(ctx.store(), id, ctx.now()))
        throw ctx.usage('this mention is no longer listed');
      ctx.json({ ok: true });
    });
  worker
    .command('note')
    .requiredOption('--kind <kind>')
    .option('--body <text>')
    .option('--data <json>')
    .option('--json')
    .action((opts: { kind: string; body?: string; data?: string }) => {
      if (!WORKER_NOTE_KINDS.includes(opts.kind)) throw ctx.usage(`--kind: not a worker note`);
      let data: unknown;
      try {
        data = opts.data === undefined ? undefined : JSON.parse(opts.data);
      } catch {
        throw ctx.usage('--data: expected JSON');
      }
      const note = addNote(ctx.store(), {
        itemId: null,
        author: 'cockpit',
        kind: opts.kind,
        ...(opts.body !== undefined ? { body: opts.body } : {}),
        ...(data !== undefined ? { data } : {}),
        now: ctx.now(),
      });
      // The worker's state is its last note: the earlier ones are not kept.
      if (opts.kind === 'worker_state') pruneNotes(ctx.store(), 'cockpit', opts.kind, note.id);
      ctx.json({ ok: true, note });
    });
}
