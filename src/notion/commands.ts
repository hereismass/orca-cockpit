import { dirname, join } from 'node:path';
import type { Command } from 'commander';
import { clean } from '../lib/table.js';
import type { TaskSetting } from '../settings.js';
import { storePath } from '../store/path.js';
import { CALLBACK_PORT, type Fetch, type NotionDeps, NotionError, revokeToken } from './api.js';
import {
  askHidden,
  CONNECT_TIMEOUT_MS,
  type ConnectDeps,
  connect,
  openInBrowser,
  quoted,
} from './connect.js';
import { connectInternal } from './connect-internal.js';
import { countDatabases, describeDataSources } from './data-sources.js';
import { describeBoards } from './describe-boards.js';
import { type Keychain, securityKeychain } from './keychain.js';
import { pageIdFrom, readPage } from './page.js';
import { readConnection } from './token.js';

/** What `cockpit notion` needs from outside; tests replace each part. */
export interface NotionIo {
  keychain: Keychain;
  fetch: Fetch;
  ask: ConnectDeps['ask'];
  openBrowser: ConnectDeps['openBrowser'];
  port: number;
  timeoutMs: number;
  /**
   * A signal aborted by Ctrl-C while `connect` runs; `stop` gives Ctrl-C back to its default.
   * Safe to call twice.
   */
  interrupt: () => { signal: AbortSignal; stop: () => void };
  sleep: (ms: number) => Promise<void>;
}

export function defaultNotionIo(write: (text: string) => void, env: NodeJS.ProcessEnv): NotionIo {
  return {
    keychain: securityKeychain({ env }),
    fetch: (url, init) => fetch(url, init),
    ask: (q) => askHidden(q, write),
    openBrowser: (url) => openInBrowser(url),
    port: CALLBACK_PORT,
    timeoutMs: CONNECT_TIMEOUT_MS,
    interrupt: interruptOnSigint,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  };
}

/**
 * A signal Ctrl-C aborts instead of ending the process, until `stop` gives Ctrl-C back to its
 * default. `cockpit slack connect` uses it too.
 */
export function interruptOnSigint(): { signal: AbortSignal; stop: () => void } {
  const ac = new AbortController();
  const onSigint = () => ac.abort();
  process.on('SIGINT', onSigint);
  return { signal: ac.signal, stop: () => process.off('SIGINT', onSigint) };
}

/** What a call to Notion needs, from `cockpit`'s own parts (the collector uses it too). */
export function notionDeps(io: NotionIo, env: NodeJS.ProcessEnv, now: () => Date): NotionDeps {
  return {
    fetch: io.fetch,
    keychain: io.keychain,
    // Beside the store: the plugin's worker and the terminal share it.
    lockPath: join(dirname(storePath(env)), 'notion-token.lock'),
    now,
    sleep: io.sleep,
  };
}

export function addNotionCommands(
  program: Command,
  ctx: {
    io: () => NotionIo;
    env: NodeJS.ProcessEnv;
    now: () => Date;
    out: (text: string) => void;
    json: (v: object) => void;
    /** An error that exits 2, as bad usage. */
    usage: (message: string) => Error;
    /** The settings' task databases; throws when the settings file is bad. */
    boards: () => TaskSetting[];
    /**
     * Runs the Notion tasks' sync once the Keychain item is gone: not connected, it marks every
     * stored task gone and forgets its title. Answers how many went, or null when it could not run.
     */
    forgetTasks?: () => Promise<number | null>;
  },
): void {
  const deps = (): NotionDeps => notionDeps(ctx.io(), ctx.env, ctx.now);

  const notion = program
    .command('notion')
    .description(
      "Connect to Notion through your own OAuth connection or an internal integration's token, and see what it can read",
    );

  notion
    .command('connect')
    .description(
      'Sign in to Notion in your browser (asks for the client ID and secret, hidden); with --internal, store an internal integration token instead',
    )
    .option(
      '--internal',
      "use an internal integration's token (asked for, hidden), and your Notion email to find your tasks",
    )
    .action(async (opts: { internal?: boolean }) => {
      const io = ctx.io();
      const stop = io.interrupt();
      try {
        await (opts.internal ? connectInternal : connect)({
          ...deps(),
          ask: io.ask,
          openBrowser: io.openBrowser,
          say: ctx.out,
          port: io.port,
          timeoutMs: io.timeoutMs,
          signal: stop.signal,
          stored: stop.stop,
        });
      } finally {
        stop.stop();
      }
    });

  notion
    .command('status')
    .description('Connected or not, the workspace, and since when (no secrets)')
    .option('--json', 'machine-readable output')
    .action(async (opts: { json?: boolean }) => {
      const c = await readConnection(ctx.io().keychain);
      if (opts.json) {
        ctx.json({
          ok: true,
          connected: c !== null,
          kind: c?.kind ?? null,
          workspace: c ? { name: c.workspaceName } : null,
          connectedAt: c?.connectedAt ?? null,
        });
        return;
      }
      ctx.out(
        c
          ? `connected to the Notion workspace ${quoted(c.workspaceName)} ${c.kind === 'internal' ? "with an internal integration's token" : 'through your OAuth connection'} since ${c.connectedAt}`
          : 'not connected to Notion (run `cockpit notion connect`)',
      );
    });

  notion
    .command('describe')
    .description(
      'Each database the connection can see: its title, ids, and its properties (no rows); then, for each board in the settings, the names cockpit found on it',
    )
    .option('--json', 'machine-readable output')
    .action(async (opts: { json?: boolean }) => {
      const d = deps();
      const boards = ctx.boards();
      const list = await describeDataSources(d);
      const reports = await describeBoards(d, boards);
      const c = await readConnection(d.keychain);
      if (opts.json) {
        ctx.json({
          ok: true,
          generatedAt: ctx.now().toISOString(),
          workspace: { name: c?.workspaceName ?? null },
          dataSources: list,
          boards: reports,
        });
        return;
      }
      if (!list.length) {
        ctx.out(
          "The connection sees no database. Share one with it in Notion (the database's ••• menu, Connections), or disconnect and connect again to pick it.",
        );
        return;
      }
      const n = countDatabases(list);
      ctx.out(`${n} database${n === 1 ? '' : 's'} in ${quoted(c?.workspaceName ?? null)}:`);
      for (const ds of list) {
        ctx.out('');
        ctx.out(`${clean(ds.title)}`);
        ctx.out(`  database ${ds.databaseId ?? '-'}, data source ${ds.dataSourceId}`);
        for (const p of ds.properties) {
          const opt = p.groups?.length
            ? ` ${p.groups.map((g) => `${clean(g.name)}: ${g.options.map(clean).join(', ') || '-'}`).join('; ')}`
            : p.options?.length
              ? ` ${p.options.map(clean).join(', ')}`
              : '';
          ctx.out(`  - ${clean(p.name)} (${clean(p.type)})${opt}`);
        }
      }
      ctx.out('');
      if (!reports.length) {
        ctx.out('No board in your settings yet: put a data source id above under "tasks".');
        return;
      }
      ctx.out(
        "Your boards in the settings. Each name is found as cockpit finds it by default, or as the key of that name in the board's tasks entry says:",
      );
      for (const r of reports) {
        ctx.out('');
        ctx.out(`${clean(r.label)}, data source ${r.dataSource}`);
        if (r.error) ctx.out(`  ${r.error}`);
        for (const n of r.names)
          ctx.out(
            `  ${n.key.padEnd(10)}  ${n.found ? clean(n.found) : n.missing ? `missing: ${clean(n.missing)}` : 'none: its tasks entry says the board has no pull request link'}`,
          );
      }
    });

  notion
    .command('page')
    .description(
      'One page by its link or id: its title, properties and content as plain text; prints JSON',
    )
    .argument('<link-or-id>', 'a notion.so or notion.site link, or the page id')
    .option('--json', 'accepted; it always prints JSON')
    .action(async (input: string) => {
      const id = pageIdFrom(input);
      if (!id)
        throw ctx.usage(
          'notion page: expected a page id (32 hex digits) or a https link to a page on notion.so or a notion.site',
        );
      const page = await readPage(deps(), id);
      ctx.json({ ok: true, generatedAt: ctx.now().toISOString(), page });
    });

  notion
    .command('disconnect')
    .description("Revoke cockpit's Notion tokens (OAuth) and remove its Keychain item")
    .action(async () => {
      const d = deps();
      // Each token on its own: an access token that is already dead must not stop the refresh
      // token from being revoked, and one failure must not hide the other's success.
      const results: string[] = [];
      const c = await readConnection(d.keychain).catch(() => {
        results.push(
          "cockpit could not read its Keychain item, so no token was revoked; to end them, remove the connection on Notion's side (below)",
        );
        return null;
      });
      // An internal integration's token has no revoke endpoint: Notion keeps it valid until its
      // secret is refreshed in the integration's settings.
      if (c?.kind === 'internal')
        results.push(
          "An internal integration's token is not revoked from here; to end it, refresh its secret in Notion's integration settings, or delete the integration",
        );
      if (c?.kind === 'oauth') {
        const tokens: [string, string | null][] = [
          ['access token', c.accessToken],
          ['refresh token', c.refreshToken],
        ];
        for (const [what, token] of tokens) {
          if (!token) continue;
          try {
            await revokeToken(d, c, token);
            results.push(`Notion revoked the ${what}`);
          } catch (e) {
            results.push(
              `Notion did not revoke the ${what} (${e instanceof NotionError ? e.message : 'error'})`,
            );
          }
        }
      }
      const removed = await d.keychain.remove();
      ctx.out(
        removed
          ? `Removed cockpit's Notion item from the Keychain.`
          : 'cockpit had no Notion item in the Keychain.',
      );
      for (const r of results) ctx.out(`${r}.`);
      const forgot = await ctx.forgetTasks?.().catch(() => null);
      if (forgot === null || forgot === undefined)
        ctx.out('Its Notion tasks stored in cockpit are forgotten at the next sync.');
      else if (forgot > 0)
        ctx.out(`Forgot the ${forgot} Notion task${forgot === 1 ? '' : 's'} cockpit had stored.`);
      ctx.out(
        "You can also remove the connection on Notion's side: Settings, Connections, then its ••• menu, Disconnect.",
      );
    });
}
