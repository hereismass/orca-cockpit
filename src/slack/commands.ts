import type { Command } from 'commander';
import { type Fetch, StoppedError } from '../notion/api.js';
import { interruptOnSigint } from '../notion/commands.js';
import { askHidden, quoted } from '../notion/connect.js';
import { type Keychain, securityKeychain } from '../notion/keychain.js';
import {
  type Connection,
  identity,
  KEYCHAIN_ACCOUNT,
  KEYCHAIN_SERVICE,
  readConnection,
  revoke,
  SCOPES,
  type SlackDeps,
  SlackError,
  serializeConnection,
  tokenKind,
} from './api.js';
import { listUsers, SEARCH_LIMIT, SEARCH_MAX, searchMessages } from './read.js';

/** What `cockpit slack` needs from outside; tests replace each part. */
export interface SlackIo {
  keychain: Keychain;
  fetch: Fetch;
  /** Asks a question at a prompt that does not show what is typed. */
  ask: (question: string) => Promise<string>;
  sleep: (ms: number) => Promise<void>;
  /** As `NotionIo.interrupt`: Ctrl-C aborts `connect` instead of ending the process. */
  interrupt: () => { signal: AbortSignal; stop: () => void };
}

export function defaultSlackIo(write: (text: string) => void, env: NodeJS.ProcessEnv): SlackIo {
  return {
    keychain: securityKeychain({
      service: KEYCHAIN_SERVICE,
      account: KEYCHAIN_ACCOUNT,
      disconnect: 'cockpit slack disconnect',
      env,
    }),
    fetch: (url, init) => fetch(url, init),
    ask: (q) => askHidden(q, write),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    interrupt: interruptOnSigint,
  };
}

const REFUSED: Record<string, string> = {
  bot: "this is a bot token (xoxb-). cockpit reads Slack as you: paste the User OAuth Token (xoxp-) from your app's OAuth & Permissions page",
  app: "this is an app-level token (xapp-), which cockpit does not use: paste the User OAuth Token (xoxp-) from your app's OAuth & Permissions page",
  rotating:
    "this token rotates and expires in 12 hours, which cockpit does not handle: turn token rotation off in your app's OAuth & Permissions page, reinstall the app, and paste the new User OAuth Token (xoxp-)",
  unknown:
    "this is not a Slack user token: paste the User OAuth Token, which starts with xoxp-, from your app's OAuth & Permissions page",
};

export function addSlackCommands(
  program: Command,
  ctx: {
    io: () => SlackIo;
    now: () => Date;
    out: (text: string) => void;
    json: (v: object) => void;
    /** An error that exits 2, as bad usage. */
    usage: (message: string) => Error;
  },
): void {
  const deps = (): SlackDeps => ctx.io();

  const slack = program
    .command('slack')
    .description('Connect to Slack with your own read-only user token, and search it');

  slack
    .command('connect')
    .description('Store your Slack user token (asked at a hidden prompt) in the Keychain')
    .action(async () => {
      const io = ctx.io();
      const token = (await io.ask('Slack User OAuth Token (xoxp-…, not shown): ')).trim();
      const kind = tokenKind(token);
      if (kind !== 'user') throw new SlackError(`Slack: ${REFUSED[kind]}; nothing was stored`);
      const stop = io.interrupt();
      try {
        const me = await identity({ ...io, signal: stop.signal }, token);
        if (stop.signal.aborted) throw new StoppedError();
        await io.keychain.write(
          serializeConnection({
            token,
            workspaceName: me.workspaceName,
            connectedAt: ctx.now().toISOString(),
          }),
        );
        // Ctrl-C while `security` wrote: it was not stopped (its own process group, see
        // `runSecurity`), so the item is whole; take it out again, as `notion connect` does.
        if (stop.signal.aborted) {
          await io.keychain.remove();
          throw new StoppedError();
        }
        ctx.out(`Connected to the Slack workspace ${quoted(me.workspaceName)}.`);
        const missing = SCOPES.filter((s) => !me.scopes.includes(s));
        if (missing.length)
          ctx.out(
            `The token lacks ${missing.join(', ')}; add them in the app's settings and reinstall it.`,
          );
      } finally {
        stop.stop();
      }
    });

  slack
    .command('status')
    .description('Connected or not, the workspace, and since when (no secrets)')
    .option('--json', 'machine-readable output')
    .action(async (opts: { json?: boolean }) => {
      const c = await readConnection(ctx.io().keychain);
      if (opts.json) {
        ctx.json({
          ok: true,
          connected: c !== null,
          workspace: c ? { name: c.workspaceName } : null,
          connectedAt: c?.connectedAt ?? null,
        });
        return;
      }
      ctx.out(
        c
          ? `connected to the Slack workspace ${quoted(c.workspaceName)} since ${c.connectedAt}`
          : 'not connected to Slack (run `cockpit slack connect`)',
      );
    });

  slack
    .command('search')
    .description(
      "Search Slack as you, with Slack's own syntax (from:, in:, after:, quotes), newest first; prints JSON",
    )
    .argument('<query>', 'passed to Slack as it is')
    .option('--limit <n>', `messages at most (${SEARCH_LIMIT} by default, at most ${SEARCH_MAX})`)
    .option('--json', 'accepted; it always prints JSON')
    .action(async (query: string, opts: { limit?: string }) => {
      if (!query.trim()) throw ctx.usage('slack search: the query is empty');
      const limit =
        opts.limit === undefined
          ? SEARCH_LIMIT
          : /^\d{1,3}$/.test(opts.limit)
            ? Number(opts.limit)
            : 0;
      if (limit < 1 || limit > SEARCH_MAX)
        throw ctx.usage(`slack search: --limit takes a whole number from 1 to ${SEARCH_MAX}`);
      const r = await searchMessages(deps(), query, limit);
      ctx.json({ ok: true, generatedAt: ctx.now().toISOString(), ...r });
    });

  slack
    .command('users')
    .description("The workspace's members: ids, names and titles; prints JSON")
    .option('--json', 'accepted; it always prints JSON')
    .action(async () => {
      const r = await listUsers(deps());
      ctx.json({ ok: true, generatedAt: ctx.now().toISOString(), ...r });
    });

  slack
    .command('disconnect')
    .description("Revoke cockpit's Slack token and remove its Keychain item")
    .action(async () => {
      const io = ctx.io();
      const unsure = (why: string) =>
        `cockpit could not confirm that Slack revoked the token (${why}). To be sure it no longer works, uninstall the app at https://api.slack.com/apps.`;
      const REVOKED = 'Slack revoked the token.';
      let revoked: string | null = null;
      let c: Connection | null = null;
      try {
        c = await readConnection(io.keychain);
      } catch {
        revoked = unsure('cockpit could not read the token from its Keychain item');
      }
      if (c) {
        try {
          revoked = (await revoke(io, c.token)) ? REVOKED : unsure('Slack did not say it was');
        } catch (e) {
          revoked = unsure(e instanceof SlackError ? e.message : 'error');
        }
      }
      if (revoked) ctx.out(revoked);
      const removed = await io.keychain.remove();
      ctx.out(
        removed
          ? "Removed cockpit's Slack item from the Keychain."
          : 'cockpit had no Slack item in the Keychain.',
      );
      if (revoked === REVOKED)
        ctx.out('You can also uninstall or delete the app at https://api.slack.com/apps.');
    });
}
