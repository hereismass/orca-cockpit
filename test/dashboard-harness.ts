import { main } from '../src/cli.js';
import { COLLECTORS } from '../src/collectors/index.js';
import {
  type Dashboard,
  type DashboardOptions,
  startDashboard,
} from '../src/dashboard/dashboard.js';
import { cockpitStore } from '../src/dashboard/store.js';
import type { Runner, RunOptions } from '../src/lib/exec.js';
import type { NotionIo } from '../src/notion/commands.js';
import { defaultSettings, type Settings } from '../src/settings.js';
import { openStore } from '../src/store/db.js';
import type { TodoistIo } from '../src/todoist/commands.js';
import { watchStore } from '../src/watch.js';
import { WORKER_SWITCH } from '../src/worker-switch.js';
import { NO_TODOIST } from './helpers.js';

/**
 * The plugin's worker core (`startDashboard`) as the tests run it: `cockpit` is the real
 * command-line tool, run in this process on the test's temporary store, and everything else
 * (`orca`, `gh`, `git`) goes to the test's fake runner. Nothing here runs a real command.
 */

/** A runner whose `cockpit` is the real command-line tool on `db`; the rest goes to `run`. */
/** Notion as the tests give it by default: refused, so no test ever reaches the real Keychain. */
const NO_NOTION: Partial<NotionIo> = {
  keychain: {
    read: async () => null,
    exists: async () => false,
    write: async () => {
      throw new Error('tests never write the Keychain');
    },
    remove: async () => false,
  },
  fetch: async () => {
    throw new Error('tests never reach Notion');
  },
  sleep: async () => {},
};

export function withCockpit(
  db: string,
  run: Runner,
  opts: { now?: () => Date; notion?: Partial<NotionIo>; todoist?: Partial<TodoistIo> } = {},
): Runner & { cockpitCalls: string[][] } {
  const cockpitCalls: string[][] = [];
  const r = (async (command: string, args: string[], runOpts?: RunOptions) => {
    if (command !== 'cockpit') return run(command, args, runOpts);
    cockpitCalls.push(args);
    let stdout = '';
    let stderr = '';
    const code = await main(args, {
      stdout: (t) => {
        stdout += t;
      },
      stderr: (t) => {
        stderr += t;
      },
      // The worker's own switch passes through, as it does to a real `cockpit`.
      env: { COCKPIT_DB: db, ...(runOpts?.env?.[WORKER_SWITCH] ? { [WORKER_SWITCH]: '1' } : {}) },
      run,
      stdin: async () => runOpts?.input ?? '',
      collectors: COLLECTORS,
      // Each part a test does not give is refused, never the real one.
      notion: { ...NO_NOTION, ...opts.notion },
      todoist: { ...NO_TODOIST, ...opts.todoist },
      ...(opts.now ? { now: opts.now } : {}),
    });
    return { stdout, stderr, code };
  }) as Runner & { cockpitCalls: string[][] };
  r.cockpitCalls = cockpitCalls;
  return r;
}

export interface Posted {
  event: string;
  payload: Record<string, unknown>;
}

export interface TestDashboard extends Dashboard {
  /** What the worker posted to the panel, in order. */
  posts: Posted[];
  /** What it logged. */
  logs: string[];
  /** The cockpit commands it ran. */
  cockpitCalls: string[][];
  /** `dashboard.load`. */
  load(): Promise<Record<string, unknown>>;
}

/** A launcher in the settings (`launch.command`), with models to offer: a placeholder. */
export const LAUNCHER: Settings['launch'] = {
  command: ['my-launcher', '-p', 'my-profile', 'new'],
  models: ['openai/gpt-6.2-sol', 'openai/gpt-6.2-astra'],
};

export function settingsWith(s: Partial<Settings> = {}): Settings {
  return { ...defaultSettings(), syncEveryMs: 0, ...s };
}

/**
 * A worker core on the test's store and fake Mac; no timed sync unless the settings ask. With
 * `watch`, what `cockpit watch` does runs in this process and feeds the worker its lines, as the
 * plugin does with the command's output.
 */
export function testDashboard(
  db: string,
  run: Runner,
  opts: Partial<DashboardOptions> & {
    watch?: boolean;
  } & Parameters<typeof withCockpit>[2] = {},
): TestDashboard {
  const posts: Posted[] = [];
  const logs: string[] = [];
  const { notion, todoist, watch, ...rest } = opts;
  const cockpit = withCockpit(db, run, { now: opts.now, notion, todoist });
  const d = startDashboard({
    store: cockpitStore(cockpit, { env: {} }),
    run,
    env: {},
    settings: settingsWith(),
    post: (event, payload) => posts.push({ event, payload: payload as Record<string, unknown> }),
    log: (line) => logs.push(line),
    ...rest,
  });
  let stopWatch: () => void = () => undefined;
  if (watch) {
    const store = openStore(db);
    const w = watchStore(store, (line) => d.watched(line));
    stopWatch = () => {
      w.stop();
      store.close();
    };
  }
  const close = d.close;
  return Object.assign(d, {
    posts,
    logs,
    cockpitCalls: cockpit.cockpitCalls,
    load: () => d.handle('dashboard.load', {}) as Promise<Record<string, unknown>>,
    close: async () => {
      stopWatch();
      await close();
    },
  });
}
