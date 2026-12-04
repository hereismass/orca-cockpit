import type { Command } from 'commander';
import { type Fetch, StoppedError } from '../notion/api.js';
import { interruptOnSigint } from '../notion/commands.js';
import { askHidden } from '../notion/connect.js';
import { type Keychain, securityKeychain } from '../notion/keychain.js';
import {
  call,
  KEYCHAIN_ACCOUNT,
  KEYCHAIN_SERVICE,
  readConnection,
  serializeConnection,
  TodoistError,
  tokenShape,
} from './api.js';

/** What `cockpit todoist` needs from outside; tests replace each part. */
export interface TodoistIo {
  keychain: Keychain;
  fetch: Fetch;
  /** Asks a question at a prompt that does not show what is typed. */
  ask: (question: string) => Promise<string>;
  /** As `NotionIo.interrupt`: Ctrl-C aborts `connect` instead of ending the process. */
  interrupt: () => { signal: AbortSignal; stop: () => void };
}

export function defaultTodoistIo(write: (text: string) => void, env: NodeJS.ProcessEnv): TodoistIo {
  return {
    keychain: securityKeychain({
      service: KEYCHAIN_SERVICE,
      account: KEYCHAIN_ACCOUNT,
      disconnect: 'cockpit todoist disconnect',
      env,
    }),
    fetch: (url, init) => fetch(url, init),
    ask: (q) => askHidden(q, write),
    interrupt: interruptOnSigint,
  };
}

const WHERE =
  'Todoist: Settings, Integrations, Developer (https://app.todoist.com/app/settings/integrations/developer)';

export function addTodoistCommands(
  program: Command,
  ctx: {
    io: () => TodoistIo;
    now: () => Date;
    out: (text: string) => void;
    json: (v: object) => void;
    /** Syncs the tasks at once, so a disconnect forgets them; their count, or null when it failed. */
    forgetTasks: () => Promise<number | null>;
  },
): void {
  const todoist = program
    .command('todoist')
    .description('Connect to Todoist with your personal API token, for your personal tasks');

  todoist
    .command('connect')
    .description('Store your Todoist API token (asked at a hidden prompt) in the Keychain')
    .action(async () => {
      const io = ctx.io();
      const token = (await io.ask('Todoist API token (not shown): ')).trim();
      if (!tokenShape(token))
        throw new TodoistError(
          `Todoist: cockpit expected an API token of 40 letters a-f and digits, as found in ${WHERE}, and refused this one; nothing was stored. That shape is cockpit's guess (Todoist does not document it): if your token there is another shape, say so`,
        );
      const stop = io.interrupt();
      try {
        // One read, to be sure Todoist takes the token before it is kept: a page of one project.
        await call(io, token, 'GET', '/projects', { limit: '1' });
        if (stop.signal.aborted) throw new StoppedError();
        await io.keychain.write(
          serializeConnection({ token, connectedAt: ctx.now().toISOString() }),
        );
        // Ctrl-C while `security` wrote: take the item out again, as `slack connect` does.
        if (stop.signal.aborted) {
          await io.keychain.remove();
          throw new StoppedError();
        }
        ctx.out(
          'Connected to Todoist. Personal tasks shows in the panel after the next sync (Refresh, or within 10 minutes).',
        );
      } finally {
        stop.stop();
      }
    });

  todoist
    .command('status')
    .description('Connected or not, and since when (no secrets)')
    .option('--json', 'machine-readable output')
    .action(async (opts: { json?: boolean }) => {
      const c = await readConnection(ctx.io().keychain);
      if (opts.json) {
        ctx.json({ ok: true, connected: c !== null, connectedAt: c?.connectedAt ?? null });
        return;
      }
      ctx.out(
        c
          ? `connected to Todoist since ${c.connectedAt}`
          : 'not connected to Todoist (run `cockpit todoist connect`)',
      );
    });

  todoist
    .command('disconnect')
    .description("Remove cockpit's Todoist token from the Keychain and forget its tasks")
    .action(async () => {
      const removed = await ctx.io().keychain.remove();
      ctx.out(
        removed
          ? "Removed cockpit's Todoist item from the Keychain."
          : 'cockpit had no Todoist item in the Keychain.',
      );
      const forgot = await ctx.forgetTasks().catch(() => null);
      if (forgot === null)
        ctx.out('Its Todoist tasks stored in cockpit are forgotten at the next sync.');
      else if (forgot > 0)
        ctx.out(`Forgot the ${forgot} Todoist task${forgot === 1 ? '' : 's'} cockpit had stored.`);
      // Todoist has no call that revokes a personal token: only a new one ends the old.
      ctx.out(`The token itself still works until you issue a new one in ${WHERE}.`);
    });
}
