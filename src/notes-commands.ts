import type { Command } from 'commander';
import { listNotes } from './notes.js';
import type { Store } from './store/db.js';

/** `cockpit notes`: the notes about items, read only. */
export function addNotesCommands(
  program: Command,
  ctx: {
    store: () => Store;
    now: () => Date;
    out: (text: string) => void;
    json: (v: object) => void;
    positiveInt: (name: string, text: string) => number;
  },
): void {
  const notesCmd = program
    .command('notes')
    .description('Notes about items (so far only the Orca plugin writes any): list them');

  notesCmd
    .command('list')
    .description('The newest notes first')
    .option('--author <name>', 'only notes by this author')
    .option('--kind <kind>', 'only notes of this kind')
    .option('--item <id>', 'only notes about this item')
    .option('--limit <n>', 'at most this many (default 100)')
    .option('--json', 'machine-readable output')
    .action(
      (opts: { author?: string; kind?: string; item?: string; limit?: string; json?: boolean }) => {
        const list = listNotes(ctx.store(), {
          ...(opts.author !== undefined ? { author: opts.author } : {}),
          ...(opts.kind !== undefined ? { kind: opts.kind } : {}),
          ...(opts.item !== undefined ? { itemId: opts.item } : {}),
          limit: opts.limit === undefined ? 100 : ctx.positiveInt('--limit', opts.limit),
        });
        if (opts.json) {
          ctx.json({ ok: true, generatedAt: ctx.now().toISOString(), notes: list });
          return;
        }
        if (!list.length) {
          ctx.out('no notes');
          return;
        }
        for (const n of list) {
          ctx.out(`#${n.id} ${n.createdAt} ${n.author}/${n.kind} ${n.itemId ?? '-'}: ${n.body}`);
        }
      },
    );
}
