import { type ChildProcess, spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BrowserKeys, browserKeysPath } from '../src/browser-keys.js';
import { refusal } from '../src/dashboard/answer.js';
import { type BrowserPage, startBrowserPage } from '../src/dashboard/browser-page.js';
import { openCockpitTab } from '../src/dashboard/cockpit-tab.js';
import { REQUESTS, startDashboard } from '../src/dashboard/dashboard.js';
import { cockpitStore } from '../src/dashboard/store.js';
import { createRunner } from '../src/lib/exec.js';
import { defaultSettings, readSettings, settingsPath } from '../src/settings.js';
import type { WatchLine } from '../src/watch.js';
import type { OrcaWorkerApi } from './orca-worker-api';
import { statusBarError, statusBarOf } from './status-bar';

/**
 * The plugin's worker: Orca runs it in its own Node process for as long as the plugin is
 * enabled (its status bar item keeps it running). It is a thin adapter: everything it does is
 * the repository's own code (`src/dashboard/`), bundled in. It reaches the store only through
 * the `cockpit` command, and runs `orca`, `gh` and `git` itself. No Orca capability is needed
 * for any of it. Its one palette command opens the same page as an editor tab (`cockpit-tab.ts`).
 */

/** The PATH commands run with: Orca's (the login shell's), plus the usual folders it may lack. */
function runPath(orcaPath: string, home: string): string {
  const dirs = orcaPath.split(delimiter).filter(Boolean);
  for (const d of [
    join(home, '.local/bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/Applications/Orca.app/Contents/Resources/bin',
  ]) {
    if (!dirs.includes(d)) dirs.push(d);
  }
  return dirs.join(delimiter);
}

/** `cockpit watch --json`, started again after a pause if it stops. */
function watchStore(
  env: NodeJS.ProcessEnv,
  onLine: (line: WatchLine) => void,
  log: (line: string) => void,
): { stop: () => void } {
  let child: ChildProcess | null = null;
  let stopped = false;
  let pause = 2_000;
  let timer: NodeJS.Timeout | null = null;
  const start = () => {
    if (stopped) return;
    const started = Date.now();
    const c = spawn('cockpit', ['watch', '--json'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    child = c;
    let buffer = '';
    let errors = '';
    c.stdout?.setEncoding('utf8');
    c.stdout?.on('data', (chunk: string) => {
      buffer += chunk;
      for (let i = buffer.indexOf('\n'); i >= 0; i = buffer.indexOf('\n')) {
        const text = buffer.slice(0, i).trim();
        buffer = buffer.slice(i + 1);
        if (!text) continue;
        try {
          const body = JSON.parse(text) as WatchLine & { ok?: boolean };
          // A line without a whole store version (an older `cockpit watch`) is not taken as one.
          if (body.ok === true && Number.isSafeInteger(body.storeVersion)) onLine(body);
          else if (body.ok === true) log(`watch: no store version: ${text.slice(0, 200)}`);
        } catch {
          log(`watch: not JSON: ${text.slice(0, 200)}`);
        }
      }
    });
    c.stderr?.setEncoding('utf8');
    c.stderr?.on('data', (chunk: string) => {
      errors = (errors + chunk).slice(-2000);
    });
    const again = (why: string) => {
      if (child !== c) return;
      child = null;
      if (stopped) return;
      // A watch that ran a while was fine: start again soon. One that stops at once waits longer.
      pause = Date.now() - started > 60_000 ? 2_000 : Math.min(pause * 2, 5 * 60_000);
      log(`watch stopped (${why}); again in ${Math.round(pause / 1000)} s`);
      timer = setTimeout(start, pause);
    };
    c.on('error', (err) => again(err.message));
    c.on('exit', (code) =>
      again(`exit ${code}${errors ? `: ${errors.trim().split('\n')[0]}` : ''}`),
    );
  };
  start();
  return {
    stop: () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      child?.stdin?.end();
      child?.kill('SIGTERM');
    },
  };
}

let stop: (() => Promise<void>) | null = null;

export default function activate(orca: OrcaWorkerApi): void {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: runPath(process.env.PATH ?? '', homedir()),
  };
  const log = (line: string) => orca.log(line);
  const run = createRunner({ env });

  let settings = defaultSettings();
  let settingsError: string | null = null;
  try {
    settings = readSettings(settingsPath(env));
    for (const w of settings.warnings) log(`settings file ${settings.path}: ignored: ${w}`);
  } catch (err) {
    settingsError = (err as Error).message;
    log(settingsError);
  }

  const statusBar = (update: Parameters<OrcaWorkerApi['host']['call']>[1]) =>
    orca.host.call('statusBar.update', update).catch((err: unknown) => {
      log(`status bar: ${(err as Error).message}`);
    });

  // The browser page, only when the settings have it: the worker's posts go to its pages too.
  const browser: BrowserPage | null = settings.browser
    ? startBrowserPage({
        port: settings.browser.port,
        root: fileURLToPath(new URL('./panel/', import.meta.url)),
        keys: new BrowserKeys(browserKeysPath(env)),
        handle: (name, input) => dashboard.handle(name, input),
        run,
        log,
        changed: () => orca.panels.post('changed', { at: new Date().toISOString() }),
      })
    : null;

  const dashboard = startDashboard({
    store: cockpitStore(run, { env }),
    run,
    env,
    settings,
    settingsError,
    post: (event, payload) => {
      orca.panels.post(event, payload);
      browser?.post(event, payload);
    },
    log,
    onRead: (view, error) => {
      void statusBar(view ? statusBarOf(view.status, view.show) : statusBarError(error ?? '?'));
    },
    ...(browser ? { browser: () => browser.state() } : {}),
  });

  // Every action is taken on at once and answered by a post when done: `plugin.request` waits
  // two minutes at most, and making a review workspace can take Orca longer.
  let tickets = 0;
  for (const name of REQUESTS) {
    orca.panels.handle(name, (input) => {
      if (name === 'dashboard.load') return dashboard.handle(name, input);
      const ticket = `${Date.now().toString(36)}.${++tickets}`;
      void dashboard
        .handle(name, input)
        .then((body) => orca.panels.post('answer', { ticket, body }));
      // Which worker took it: a panel that loads from another knows it will not be answered.
      return { pending: ticket, worker: dashboard.worker };
    });
  }

  // "Open in browser", from the panel in Orca only: a pairing code, and the page opened with it.
  orca.panels.handle('browser.open', () =>
    browser
      ? browser.open()
      : refusal('browser_off', 'the browser page is off: cockpit setup browser on turns it on'),
  );

  // "Open cockpit in a tab", from Orca's palette: the same page, as an editor tab.
  orca.commands.register('openTab', async () => {
    try {
      await openCockpitTab(run, env);
    } catch (err) {
      log((err as Error).message);
      throw err;
    }
  });

  const watcher = watchStore(env, (line) => dashboard.watched(line), log);
  log(`started: node ${process.version}; settings: ${settings.path ?? 'none'}`);
  stop = async () => {
    watcher.stop();
    await browser?.close();
    await dashboard.close();
  };
}

export async function deactivate(): Promise<void> {
  await stop?.();
  stop = null;
}
