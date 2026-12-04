#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Command, CommanderError, Option } from 'commander';
import { allKinds, COLLECTORS, findCollector } from './collectors/index.js';
import type { Collector } from './collectors/types.js';
import { createRunner, type Runner } from './lib/exec.js';
import { redactSecrets } from './lib/redact.js';
import { renderTable } from './lib/table.js';
import { ago, parseSince } from './lib/time.js';
import { MessageError } from './messages.js';
import { addMessagesCommands } from './messages-commands.js';
import { NoteError } from './notes.js';
import { addNotesCommands } from './notes-commands.js';
import { NotConnectedError, StoppedError } from './notion/api.js';
import {
  addNotionCommands,
  defaultNotionIo,
  type NotionIo,
  notionDeps,
} from './notion/commands.js';
import { itemColumns, JSON_VERSION } from './output.js';
import { readChanges, readItems, showBody, statusBody } from './read.js';
import { readSettings, SettingsError, settingsPath } from './settings.js';
import { addSetupCommands } from './setup/commands.js';
import { addSlackCommands, defaultSlackIo, type SlackIo } from './slack/commands.js';
import { openStore, type Store, storePath } from './store/db.js';
import { type CollectorOutcome, refreshItem, syncAll, syncOne } from './sync/engine.js';
import { addTaskChatCommands } from './task-chat-commands.js';
import { addTodoistCommands, defaultTodoistIo, type TodoistIo } from './todoist/commands.js';
import { update } from './update.js';
import { watchStore } from './watch.js';
import { addWorkerCommands } from './worker-commands.js';
import { WORKER_SWITCH } from './worker-switch.js';

export interface Io {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  env: NodeJS.ProcessEnv;
  run: Runner;
  now: () => Date;
  collectors: readonly Collector[];
  width: number;
  /**
   * Resolves when a long-running command (`watch`) should stop: Ctrl-C, SIGTERM, or its
   * standard input closing (the program that started it went away) by default.
   */
  untilStopped: () => Promise<void>;
  /** `cockpit notion`: the Keychain, Notion, the prompt and the browser. Tests replace them. */
  notion?: Partial<NotionIo>;
  /** `cockpit slack`: the Keychain, Slack and the prompt. Tests replace them. */
  slack?: Partial<SlackIo>;
  /** `cockpit todoist`: the Keychain, Todoist and the prompt. Tests replace them. */
  todoist?: Partial<TodoistIo>;
  /** All of standard input, for `cockpit worker tie`; tests give it. */
  stdin?: () => Promise<string>;
  /** The system and the Node version `cockpit setup status` checks; tests give them. */
  platform: string;
  node: string;
}

/**
 * Exit codes: 0 ok, 1 a collector failed (or the store could not be used), 2 bad usage or a
 * `--item` that names nothing, 3 `cockpit update` waits on the person's approval in Orca. With
 * `--json`, failures also print a JSON error object.
 */
export async function main(argv: string[], partial: Partial<Io> = {}): Promise<number> {
  const io: Io = {
    stdout: (t) => process.stdout.write(t),
    stderr: (t) => process.stderr.write(t),
    env: process.env,
    run: partial.run ?? createRunner({ env: partial.env ?? process.env }),
    now: () => new Date(),
    collectors: COLLECTORS,
    width: process.stdout.columns || 120,
    platform: process.platform,
    node: process.versions.node,
    untilStopped: () =>
      new Promise((resolve) => {
        process.once('SIGINT', () => resolve());
        process.once('SIGTERM', () => resolve());
        // Started by the plugin's worker with a pipe: when the worker goes, so does this.
        if (!process.stdin.isTTY) {
          process.stdin.once('end', () => resolve());
          process.stdin.once('close', () => resolve());
          process.stdin.resume();
        }
      }),
    ...partial,
  };
  const out = (t: string) => io.stdout(t.endsWith('\n') ? t : `${t}\n`);
  const json = (v: object) => out(JSON.stringify({ version: JSON_VERSION, ...v }, null, 2));
  const wantsJson = argv.includes('--json');
  let exitCode = 0;
  let store: Store | undefined;
  const getStore = () => {
    store ??= openStore(storePath(io.env));
    return store;
  };

  /** What a sync needs: the store, the runner, the settings file read at each call, Notion. */
  const syncDeps = () => ({
    db: getStore().sqlite,
    run: io.run,
    env: io.env,
    now: io.now,
    settings: () => readSettings(settingsPath(io.env)),
    notion: () => notionDeps(notion(), io.env, io.now),
    todoist,
  });

  /** The settings file as a sync reads it: the parts it ignores, or why it reads none of it. */
  const settingsState = () => {
    try {
      return { settingsError: null, settingsWarnings: readSettings(settingsPath(io.env)).warnings };
    } catch (err) {
      if (!(err instanceof SettingsError)) throw err;
      return { settingsError: err.message, settingsWarnings: [] as string[] };
    }
  };

  let todoistIo: TodoistIo | undefined;
  const todoist = () => {
    todoistIo ??= { ...defaultTodoistIo(io.stdout, io.env), ...io.todoist };
    return todoistIo;
  };

  let notionIo: NotionIo | undefined;
  const notion = () => {
    notionIo ??= { ...defaultNotionIo(io.stdout, io.env), ...io.notion };
    return notionIo;
  };

  const program = new Command('cockpit')
    .description('Collect your day into one local store, and read it back.')
    .exitOverride()
    // Commander's own errors repeat the argument they refuse: never a secret-shaped one.
    .configureOutput({ writeOut: io.stdout, writeErr: (t) => io.stderr(redactSecrets(t)) })
    .showHelpAfterError();

  program
    .command('sync')
    .description('Run every collector, one collector, or refresh one item')
    .argument('[collector]', `one of: ${io.collectors.map((c) => c.name).join(', ')}`)
    .option('--item <ref>', 'refresh one item: an item id, a pull request URL, or a workspace path')
    .option('--json', 'machine-readable output')
    .action(async (name: string | undefined, opts: { item?: string; json?: boolean }) => {
      let selected = [...io.collectors];
      if (name) {
        const c = findCollector(name, io.collectors);
        if (!c)
          throw usage(
            `unknown collector "${name}"; expected one of: ${io.collectors.map((x) => x.name).join(', ')}`,
          );
        selected = [c];
      }
      const deps = syncDeps();
      let results: (CollectorOutcome & { itemIds?: string[] })[];
      if (opts.item) {
        const c = selected.find((x) => x.handles(opts.item as string));
        if (!c) throw usage(`no collector recognises "${opts.item}"`);
        results = [await refreshItem(deps, c, opts.item)];
      } else {
        results = await syncAll(deps, selected);
      }
      const ok = results.every((r) => r.ok);
      if (results.some((r) => r.notFound)) exitCode = 2;
      else if (!ok) exitCode = 1;
      const { settingsWarnings } = settingsState();
      if (opts.json) {
        json({ ok, results, settingsWarnings });
        return;
      }
      for (const r of results) {
        if (r.ok) {
          const what = opts.item
            ? `refreshed ${r.itemIds?.join(', ') || 'nothing'}`
            : `${r.seen} items`;
          const stale = r.stale ? `, ${r.stale} skipped as older than stored data` : '';
          out(
            `${r.collector}: ok, ${what} (${r.appeared} appeared, ${r.changed} changed, ${r.gone} gone${stale}) in ${(r.durationMs / 1000).toFixed(1)}s`,
          );
          for (const w of r.warnings) out(`  warning: ${w}`);
        } else if (r.notFound) {
          io.stderr(`${r.collector}: not found: ${r.error}\n`);
        } else {
          io.stderr(`${r.collector}: FAILED: ${r.error}\n`);
        }
      }
      for (const w of settingsWarnings) out(`settings file: ignored: ${w}`);
    });

  program
    .command('show')
    .description('List items of one kind, or all')
    .argument('<kind>', `all, or one of: ${allKinds(io.collectors).join(', ')}`)
    .option('--json', 'machine-readable output')
    .option('--include-gone', 'include items no longer at their source')
    .action((kind: string, opts: { json?: boolean; includeGone?: boolean }) => {
      const kinds = allKinds(io.collectors);
      if (kind !== 'all' && !kinds.includes(kind))
        throw usage(`unknown kind "${kind}"; expected all or one of: ${kinds.join(', ')}`);
      if (opts.json) {
        json({ ...showBody(getStore(), kind, io.now(), { includeGone: opts.includeGone }) });
        return;
      }
      const rows = readItems(getStore(), kind, { includeGone: opts.includeGone });
      const shown = kind === 'all' ? kinds : [kind];
      const blocks = shown.map((k) => {
        const of = rows.filter((r) => r.kind === k);
        const head = `${k} (${of.length})`;
        return of.length
          ? `${head}\n${renderTable(of, itemColumns(io.now()), io.width)}`
          : `${head}\n  none`;
      });
      out(blocks.join('\n\n'));
    });

  program
    .command('status')
    .description("How fresh each collector's data is, and its last error")
    .option('--json', 'machine-readable output')
    .action((opts: { json?: boolean }) => {
      const now = io.now();
      const body = statusBody(getStore(), io.collectors, now);
      const { settingsError, settingsWarnings } = settingsState();
      if (opts.json) {
        json({ ...body, settingsError, settingsWarnings });
        return;
      }
      const list = body.collectors;
      for (const c of list) {
        const n = Object.entries(c.items)
          .map(([k, v]) => `${v} ${k}`)
          .join(', ');
        const fresh = c.lastSucceededAt
          ? `last success ${ago(c.lastSucceededAt, now)} (${c.lastSucceededAt})`
          : 'never succeeded';
        out(`${c.name}: ${c.status}${c.inProgress ? ' (running)' : ''}, ${fresh}; ${n}`);
        for (const w of c.warnings) out(`  warning: ${w}`);
        if (c.superseded.count > 0 || c.stale.count > 0) {
          out(
            `  overlapping runs: ${c.superseded.count} syncs superseded (last ${ago(c.superseded.lastAt, now)}), ${c.stale.count} stale items skipped (last ${ago(c.stale.lastAt, now)})`,
          );
        }
        if (c.lastError) out(`  last error ${ago(c.lastErrorAt, now)}: ${c.lastError}`);
      }
      out(`store: ${getStore().path}`);
      if (settingsError) out(settingsError);
      for (const w of settingsWarnings) out(`settings file: ignored: ${w}`);
    });

  program
    .command('changes')
    .description('What appeared, changed or went away')
    .addOption(
      new Option(
        '--since <when>',
        'a duration (30m, 12h, 7d, 2w) or a date/time; without a zone it is local time',
      ).default('24h'),
    )
    .option('--json', 'machine-readable output')
    .action((opts: { since: string; json?: boolean }) => {
      let since: Date;
      try {
        since = parseSince(opts.since, io.now());
      } catch (e) {
        throw usage((e as Error).message);
      }
      const list = readChanges(getStore(), since.toISOString());
      if (opts.json) {
        json({
          ok: true,
          generatedAt: io.now().toISOString(),
          since: since.toISOString(),
          changes: list,
        });
        return;
      }
      if (!list.length) {
        out(`no changes since ${since.toISOString()}`);
        return;
      }
      out(
        renderTable(
          list,
          [
            { header: 'WHEN', value: (c) => ago(c.at, io.now()) },
            { header: 'CHANGE', value: (c) => c.change },
            { header: 'KIND', value: (c) => c.kind },
            { header: 'TITLE', value: (c) => c.title ?? c.itemId, flex: true },
            {
              header: 'FIELDS',
              value: (c) =>
                c.fields
                  .map(
                    (f) => `${f.field.replace(/^data\./, '')}: ${f.from ?? '∅'} → ${f.to ?? '∅'}`,
                  )
                  .join('; '),
            },
          ],
          io.width,
        ),
      );
    });

  addMessagesCommands(program, {
    store: getStore,
    now: io.now,
    width: io.width,
    out,
    json,
    usage,
    positiveInt,
  });

  addNotesCommands(program, { store: getStore, now: io.now, out, json, positiveInt });

  addTaskChatCommands(program, { store: getStore, now: io.now, out, json });

  // The plugin's worker's own way in: not for bots, not part of the --json contract, hidden
  // from the help, and refused unless the worker's environment switch is set. It writes as the
  // message box (`via: page`) and as cockpit itself (notes by `cockpit`). Any program that can
  // set the switch, or write the store file, could do the same: `via` and a note's author say
  // what wrote a row, they do not prove it (docs/json.md).
  if (io.env[WORKER_SWITCH] === '1')
    addWorkerCommands(program, {
      store: getStore,
      now: io.now,
      json,
      usage,
      syncDeps,
      todoist,
      collectors: io.collectors,
      stdin: io.stdin ?? readStdin,
    });

  addNotionCommands(program, {
    io: notion,
    env: io.env,
    now: io.now,
    out,
    json,
    usage,
    boards: () => readSettings(settingsPath(io.env)).tasks,
    forgetTasks: async () => {
      const tasks = findCollector('notion-tasks', io.collectors);
      if (!tasks) return null;
      const r = await syncOne(syncDeps(), tasks);
      // Not connected any more is what it should find; any other failure forgot nothing.
      return r.ok || r.error === new NotConnectedError().message ? r.gone : null;
    },
  });

  addSlackCommands(program, {
    io: () => ({ ...defaultSlackIo(io.stdout, io.env), ...io.slack }),
    now: io.now,
    out,
    json,
    usage,
  });

  addTodoistCommands(program, {
    io: todoist,
    now: io.now,
    out,
    json,
    forgetTasks: async () => {
      const tasks = findCollector('todoist-tasks', io.collectors);
      if (!tasks) return null;
      const r = await syncOne(syncDeps(), tasks);
      return r.ok ? r.gone : null;
    },
  });

  addSetupCommands(program, {
    run: io.run,
    env: io.env,
    now: io.now,
    platform: io.platform,
    node: io.node,
    out,
    json,
    usage,
    notion: () => notionDeps(notion(), io.env, io.now),
    todoist: () => todoist().keychain,
  });

  program
    .command('update')
    .description(
      "Pull this clone (fast-forward only), install and build under this Node, and update Orca's plugin; a new approval stays the person's",
    )
    .action(async () => {
      exitCode = await update({
        run: io.run,
        env: io.env,
        out,
        // The clone whose dist/cli.js runs: the one the wrapper names.
        clone: dirname(dirname(fileURLToPath(import.meta.url))),
        node: process.execPath,
      });
    });

  program
    .command('watch')
    .description(
      'Print a line now and each time the store changes, until stopped (the Orca plugin runs it)',
    )
    .option('--json', 'one JSON object per line')
    .action(async (opts: { json?: boolean }) => {
      const store = getStore();
      const w = watchStore(
        store,
        (line) => {
          if (opts.json)
            io.stdout(`${JSON.stringify({ version: JSON_VERSION, ok: true, ...line })}\n`);
          else out(`${line.at} changed: ${line.waiting} message(s) waiting`);
        },
        io.now,
      );
      await io.untilStopped();
      w.stop();
    });

  try {
    await program.parseAsync(argv, { from: 'user' });
  } catch (e) {
    let code: 'usage' | 'failed' = 'usage';
    // Never an argument that looks like a secret, in text or in --json (`redactSecrets`).
    const message = redactSecrets(
      e instanceof CommanderError
        ? e.message.replace(/^error: /, '')
        : e instanceof Error
          ? e.message
          : String(e),
    );
    if (e instanceof CommanderError) {
      // --help and --version also land here, with exit code 0. Commander has printed the text.
      exitCode = e.exitCode === 0 ? 0 : 2;
    } else if (e instanceof StoppedError) {
      // Ctrl-C: the code a shell gives a command ended by SIGINT.
      exitCode = 130;
      code = 'failed';
    } else if (e instanceof UsageError || e instanceof MessageError || e instanceof NoteError) {
      exitCode = 2;
    } else {
      exitCode = 1;
      code = 'failed';
    }
    if (!(e instanceof CommanderError)) io.stderr(`cockpit: ${message}\n`);
    if (wantsJson && exitCode !== 0) json({ ok: false, error: { code, message } });
  } finally {
    store?.close();
  }
  return exitCode;
}

class UsageError extends Error {}

async function readStdin(): Promise<string> {
  let text = '';
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

function positiveInt(name: string, text: string): number {
  if (!/^\d+$/.test(text.trim()) || Number(text) < 1)
    throw usage(`${name}: expected a positive whole number, got "${text}"`);
  return Number(text);
}

function usage(message: string): UsageError {
  return new UsageError(message);
}

function isEntryPoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
