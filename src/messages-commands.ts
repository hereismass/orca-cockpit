import { type Command, Option } from 'commander';
import { renderTable } from './lib/table.js';
import { ago, parseDuration } from './lib/time.js';
import { printable } from './lib/words.js';
import {
  addMessage,
  finishMessage,
  type JsonMessage,
  listMessages,
  MAX_ATTEMPTS,
  takeMessages,
} from './messages.js';
import type { Store } from './store/db.js';

/** `cockpit messages`: the message box between the owner and their bot. */
export function addMessagesCommands(
  program: Command,
  ctx: {
    store: () => Store;
    now: () => Date;
    width: number;
    out: (text: string) => void;
    json: (v: object) => void;
    /** An error that exits 2, as bad usage. */
    usage: (message: string) => Error;
    positiveInt: (name: string, text: string) => number;
  },
): void {
  const messages = program
    .command('messages')
    .description('Messages to your bot: list them, take the waiting ones, say how each went');

  const printMessages = (list: JsonMessage[]) => {
    if (!list.length) {
      ctx.out('no messages');
      return;
    }
    ctx.out(
      renderTable(
        list,
        [
          { header: 'ID', value: (m) => String(m.id) },
          { header: 'STATE', value: (m) => m.state },
          { header: 'WRITTEN', value: (m) => ago(m.createdAt, ctx.now()) },
          { header: 'TEXT', value: (m) => printable(m.text, { oneLine: true }), flex: true },
          {
            header: 'RESULT',
            value: (m) => printable(m.result ?? m.error ?? '', { oneLine: true }),
          },
        ],
        ctx.width,
      ),
    );
  };

  messages
    .command('list')
    .description('The most recent messages, newest first')
    .option('--waiting', 'only those still waiting for the bot')
    .option('--limit <n>', 'at most this many (default 50)')
    .option('--json', 'machine-readable output')
    .action((opts: { waiting?: boolean; limit?: string; json?: boolean }) => {
      const limit = opts.limit === undefined ? 50 : ctx.positiveInt('--limit', opts.limit);
      const list = listMessages(ctx.store(), { waiting: opts.waiting, limit });
      if (opts.json) {
        ctx.json({ ok: true, generatedAt: ctx.now().toISOString(), messages: list });
        return;
      }
      printMessages(list);
    });

  messages
    .command('take')
    .description(
      'Take the waiting messages, oldest first; no other take gets them. Messages taken long ago and never finished are put back first',
    )
    .option('--by <name>', 'who takes them (the bot)', 'bot')
    .option('--limit <n>', 'take at most this many')
    .addOption(
      new Option(
        '--reclaim-after <duration>',
        'put back messages taken this long ago and never finished',
      ).default('30m'),
    )
    .option('--json', 'machine-readable output')
    .action((opts: { by: string; limit?: string; reclaimAfter: string; json?: boolean }) => {
      const reclaimAfterMs = parseDuration(opts.reclaimAfter);
      if (reclaimAfterMs === null || reclaimAfterMs < 60_000)
        throw ctx.usage(
          `--reclaim-after: expected a duration of at least 1m like 30m, got "${opts.reclaimAfter}"`,
        );
      const r = takeMessages(ctx.store(), {
        by: opts.by,
        now: ctx.now(),
        reclaimAfterMs,
        ...(opts.limit !== undefined ? { limit: ctx.positiveInt('--limit', opts.limit) } : {}),
      });
      if (opts.json) {
        ctx.json({ ok: true, ...r });
        return;
      }
      if (r.gaveUp.length)
        ctx.out(`marked failed after ${MAX_ATTEMPTS} takes: ${r.gaveUp.join(', ')}`);
      if (r.reclaimed.length)
        ctx.out(`put back ${r.reclaimed.length} stale: ${r.reclaimed.join(', ')}`);
      if (!r.messages.length) {
        ctx.out('nothing waiting');
        return;
      }
      for (const m of r.messages) ctx.out(`#${m.id} (${m.createdAt}): ${printable(m.text)}`);
    });

  const finish =
    (state: 'done' | 'failed') =>
    (id: string, opts: { result?: string; reason?: string; json?: boolean }) => {
      const n = ctx.positiveInt('<id>', id);
      const text = (state === 'done' ? opts.result : opts.reason) ?? '';
      const m = finishMessage(ctx.store(), n, { state, text, now: ctx.now() });
      if (opts.json) {
        ctx.json({ ok: true, message: m });
        return;
      }
      ctx.out(`#${m.id} ${m.state}: ${printable(m.result ?? m.error ?? '')}`);
    };

  messages
    .command('done')
    .description('Mark a message handled, with one line saying where it went')
    .argument('<id>', 'the message')
    .requiredOption('--result <line>', 'where it went, in one line (shown in the panel)')
    .option('--json', 'machine-readable output')
    .action(finish('done'));

  messages
    .command('fail')
    .description('Mark a message as not handled, with the reason')
    .argument('<id>', 'the message')
    .requiredOption('--reason <text>', 'why (shown in the panel)')
    .option('--json', 'machine-readable output')
    .action(finish('failed'));

  messages
    .command('add')
    .description('Add a message for the bot (the Orca plugin wakes it if it runs)')
    .argument('<text>', 'the message (after `--` if it starts with -)')
    .option('--json', 'machine-readable output')
    .action((text: string, opts: { json?: boolean }) => {
      const m = addMessage(ctx.store(), text, { via: 'cli', now: ctx.now() });
      if (opts.json) {
        ctx.json({ ok: true, message: m });
        return;
      }
      ctx.out(`#${m.id} waiting`);
    });
}
