/**
 * `pnpm preview`: the built panel with invented data, in a plain browser, to look at it or change
 * its look without Orca, GitHub or the real store. It fills a throwaway store with invented
 * data, runs the plugin's worker core on it (through the real `cockpit` command code, in this
 * process, with stand-ins for `orca`, `gh` and the wake command), and writes what the panel
 * loads into dist/preview/, next to a copy of the built panel and a stand-in for Orca's frame
 * API. Open dist/preview/index.html through any static server; `#light` shows Orca's light
 * theme. `pnpm preview --problems` also shows a failed source and a warning. `--sources` names
 * the sources a person has (`preview-flags.ts`), to see the panel without the others:
 * `--sources github,orca` for GitHub and Orca alone. `--browser` serves it instead as the browser
 * page, with the worker's real server on http://127.0.0.1:4290 and actions that only pretend, and
 * prints a pairing link; Ctrl-C stops it.
 *
 * Every name, title and number here is made up. Run `pnpm build` first.
 */
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { main } from '../src/cli.js';
import type { Collector } from '../src/collectors/types.js';
import type { BrowserPage } from '../src/dashboard/browser-page.js';
import { startDashboard } from '../src/dashboard/dashboard.js';
import { panelId } from '../src/dashboard/panel-view.js';
import { cockpitStore } from '../src/dashboard/store.js';
import type { Runner } from '../src/lib/exec.js';
import { addMessage, finishMessage, takeMessages } from '../src/messages.js';
import { defaultSettings } from '../src/settings.js';
import { openStore } from '../src/store/db.js';
import { syncAll } from '../src/sync/engine.js';
import { previewBrowserPage } from './preview-browser.js';
import {
  at,
  DAY,
  EVENTS,
  eventItem,
  githubRepo,
  HOUR,
  headRefOf,
  MAIL,
  MENTIONS,
  MINE,
  mailItem,
  type Pr,
  prItem,
  READY,
  REVIEWED,
  readyItem,
  reviewWs,
  TASKS,
  TO_REVIEW,
  taskItem,
  WORKSPACES,
  type Ws,
  workspaceItem,
} from './preview-data.js';
import { previewFlags } from './preview-flags.js';
import { personalItems } from './preview-personal.js';
import { linkedItems } from './preview-work.js';

/** Without a source, the preview's settings and syncs leave it out, as a real setup does. */
const { problems, browser: asBrowser, has } = previewFlags(process.argv.slice(2));
/** Not cockpit's own default port, so a preview never takes the Mac's browser page's place. */
const PREVIEW_BROWSER_PORT = 4290;

/** Workspaces the stand-in `orca worktree rm` removed. */
const removed = new Set<string>();
const present = () =>
  WORKSPACES.filter((w) => !removed.has(`repo-demo::/demo/${w.project}/${w.name}`));

/**
 * The demo's runner: answers every command with success (the stand-in wake command too), and
 * `orca worktree rm --worktree id:<id>` by forgetting that invented workspace after a few
 * seconds, or by refusing one with changes unless `--force`, as git does. Nothing real runs.
 */
async function demoRun(command: string, args: string[]) {
  const json = (body: unknown) => ({ stdout: JSON.stringify(body), stderr: '', code: 0 });
  const flag = (name: string) =>
    args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? '';
  if (command === 'orca' && args[1] === 'rm') {
    const id = (args[args.indexOf('--worktree') + 1] ?? '').replace(/^id:/, '');
    await new Promise((r) => setTimeout(r, 4_000));
    const w = WORKSPACES.find((x) => `repo-demo::/demo/${x.project}/${x.name}` === id);
    if (w?.dirty && !args.includes('--force')) {
      // As Orca 1.4 words git's refusal: the folder, then git's status lines.
      const message = `Failed to delete worktree at ${id.split('::')[1]}. M src/import.ts\n?? notes.txt`;
      return { ...json({ ok: false, error: { code: 'runtime_error', message } }), code: 1 };
    }
    removed.add(id);
    return json({ ok: true, result: { removed: true } });
  }
  // The Review action: GitHub's answer about the pull request, Orca's projects and workspaces,
  // and a stand-in `orca worktree create` that adds an invented review workspace.
  if (command === 'gh' && args[0] === 'api') {
    const m = /^repos\/(.+)\/pulls\/(\d+)$/.exec(args[1] ?? '');
    const p = TO_REVIEW.find((x) => m && x.repo === m[1] && x.number === Number(m[2]));
    if (!m || !p) return { stdout: '{"message":"Not Found"}', stderr: '', code: 1 };
    const repo = { full_name: p.repo };
    return json({
      state: 'open',
      merged: false,
      head: { ref: headRefOf(p), sha: 'f'.repeat(40), repo },
      base: { ref: 'main', repo },
    });
  }
  if (command === 'orca' && args[0] === 'repo') {
    return json({
      ok: true,
      result: {
        repos: ['atlas', 'ledger', 'tools'].map((name) => ({
          id: `repo-${name}`,
          path: `/demo/${name}`,
          kind: 'git',
          displayName: name,
          gitRemoteIdentity: {
            canonicalKey: `github.com/${githubRepo(name)}`,
            remoteName: 'origin',
          },
        })),
      },
    });
  }
  // Local servers: Storybook and the app in one workspace, an agent's own page (never a chip).
  if (command === 'orca' && args[0] === 'ports') {
    const at = (port: number, name: string, processName: string, url?: string) => ({
      bindHost: '127.0.0.1',
      connectHost: '127.0.0.1',
      port,
      processName,
      kind: 'workspace',
      owner: { worktreeId: `repo-demo::/demo/${name}` },
      ...(url ? { advertisedUrl: url } : {}),
    });
    return json({
      ok: true,
      result: {
        ports: [
          at(6006, 'atlas/zoom-shortcuts', 'node', 'http://localhost:6006/'),
          at(5173, 'atlas/zoom-shortcuts', 'node'),
          at(4096, 'atlas/zoom-shortcuts', 'claude'),
          at(3000, 'ledger/import-progress', 'node', 'http://localhost:3000/'),
        ],
      },
    });
  }
  if (command === 'orca' && args[1] === 'ps') {
    return json({
      ok: true,
      result: {
        worktrees: present().map((w) => ({
          worktreeId: `repo-demo::/demo/${w.project}/${w.name}`,
          repoId: `repo-${w.project}`,
          displayName: w.name,
          branch: `refs/heads/${w.branch ?? (w.main ? 'main' : `demo/${w.name}`)}`,
          isMainWorktree: w.main === true,
          workspaceKind: w.botHome ? 'folder-workspace' : 'git',
          linkedPR: w.pr ? { number: w.pr.number } : null,
          // Review looks for its agent here after the launch.
          agents: w.agent ? [{ paneKey: `pane-${w.name}`, agentType: w.agent.type }] : [],
        })),
      },
    });
  }
  if (command === 'orca' && args[1] === 'create') {
    const project = flag('repo').replace(/^id:repo-/, '');
    const number = Number(flag('pr'));
    const w = reviewWs(`northwind/${project}`, number, {
      type: flag('agent'),
      working: true,
      idle: 0,
    });
    WORKSPACES.unshift(w);
    return json({
      ok: true,
      result: {
        worktree: {
          id: `repo-demo::/demo/${w.project}/${w.name}`,
          branch: `refs/heads/${w.branch}`,
          head: 'f'.repeat(40),
          displayName: w.name,
        },
        launch: { outcome: { kind: 'terminal', handle: `term_${w.name}` } },
      },
    });
  }
  if (command === 'git') return { stdout: '', stderr: '', code: 1 };
  return { stdout: '', stderr: '', code: 0 };
}

/** Demo collectors: at a given time they return what had been "seen" by then. */
function collectors(clock: () => number, final: boolean): Collector[] {
  const seenBy = (p: Pr) => p.seen >= Date.now() - clock() - 60_000;
  return [
    {
      name: 'github-prs',
      kinds: [
        'pr_to_review',
        'pr_waiting',
        'pr_reviewed',
        'workspace_pr',
        'linked_pr',
        'release',
        'mention',
      ],
      async sync() {
        return {
          items: [
            ...TO_REVIEW.filter(seenBy).map((p) => prItem('pr_to_review', p)),
            ...MINE.filter(seenBy).map((p) => prItem('pr_waiting', p)),
            ...REVIEWED.filter(seenBy).map((p) => prItem('pr_reviewed', p)),
            ...MENTIONS,
            // The pull requests the tickets link to: none without Notion.
            ...(has('notion') ? linkedItems() : []),
            {
              id: 'github-prs:release:acme/widgets',
              kind: 'release',
              title: 'v4.12.3',
              url: 'https://github.com/acme/widgets/releases/tag/v4.12.3',
              sourceCreatedAt: at(2 * DAY),
              sourceUpdatedAt: at(2 * DAY),
              data: { repo: 'acme/widgets', branch: 'main', mergedSince: 9 },
            },
          ],
          warnings:
            final && problems
              ? [
                  'GitHub refused access to pull requests of northwind-labs ("Resource protected by organization SAML enforcement."): those it did not return were kept as last seen, not marked gone; the others were refreshed.',
                ]
              : [],
        };
      },
      handles: () => false,
      refresh: async () => ({ items: [], gone: [] }),
    },
    {
      name: 'orca-workspaces',
      kinds: ['workspace'],
      async sync() {
        if (final && problems) throw new Error('command not found: orca');
        return { items: present().map(workspaceItem) };
      },
      // Clean up reads a workspace again by its id (`cockpit sync orca-workspaces --item`).
      handles: (ref) => ref.startsWith('orca-workspaces:') || ref.includes('::'),
      // Clean up reads a workspace again through this before and after it acts.
      refresh: async (_ctx, ref) => {
        const found = present()
          .map(workspaceItem)
          .find((i) => i.id === ref || i.data.worktreeId === ref);
        return found ? { items: [found], gone: [] } : { items: [], gone: [{ id: ref }] };
      },
    },
    {
      name: 'google-calendar',
      kinds: ['event'],
      async sync() {
        return { items: has('google') ? EVENTS.map(eventItem) : [] };
      },
      handles: () => false,
      refresh: async () => ({ items: [], gone: [] }),
    },
    {
      name: 'gmail',
      kinds: ['mail'],
      async sync() {
        return { items: has('google') ? MAIL.map(mailItem) : [] };
      },
      handles: () => false,
      refresh: async () => ({ items: [], gone: [] }),
    },
    {
      name: 'todoist-tasks',
      kinds: ['personal_task'],
      async sync() {
        return { items: has('todoist') ? personalItems() : [] };
      },
      handles: () => false,
      refresh: async () => ({ items: [], gone: [] }),
    },
    {
      name: 'notion-tasks',
      kinds: ['task'],
      async sync() {
        return {
          items: has('notion') ? [...TASKS.map(taskItem), ...READY.map(readyItem)] : [],
        };
      },
      handles: () => false,
      refresh: async () => ({ items: [], gone: [] }),
    },
  ];
}

const dir = mkdtempSync(join(tmpdir(), 'cockpit-preview-'));
const storePath = join(dir, 'cockpit.db');
const store = openStore(storePath);
// Syncs at past times, so first sightings (and so "asked 2 days ago") differ.
for (const ago of [30 * DAY, 5 * DAY, 2 * DAY, 3 * HOUR, 2 * HOUR, 20 * 60_000]) {
  const time = Date.now() - ago;
  await syncAll(
    {
      db: store.sqlite,
      run: async () => ({ stdout: '', stderr: '', code: 0 }),
      env: {},
      now: () => new Date(time),
    },
    collectors(() => time, false),
  );
}

// Messages to the bot, one in each state; the panel shows none without a bot's wake.
const msgAt = (ms: number) => new Date(Date.now() - ms);
const MIN = 60_000;
addMessage(store, 'Keep the invoice from the print shop with this month’s receipts', {
  via: 'page',
  now: msgAt(50 * MIN),
});
addMessage(store, 'Remind me on Thursday to send the venue the final head count', {
  via: 'page',
  now: msgAt(40 * MIN),
});
takeMessages(store, { by: 'helper', now: msgAt(39 * MIN) });
finishMessage(store, 1, {
  state: 'done',
  text: 'Filed under Receipts › November in Documents',
  now: msgAt(38 * MIN),
});
finishMessage(store, 2, {
  state: 'failed',
  text: 'No calendar is connected; nothing was scheduled',
  now: msgAt(38 * MIN),
});
addMessage(store, 'Draft a short thank-you note\nfor the workshop speakers', {
  via: 'page',
  now: msgAt(3 * MIN),
});
takeMessages(store, { by: 'helper', now: msgAt(2 * MIN) });
addMessage(store, 'Add oat milk and lemons to the shopping list', { via: 'page', now: msgAt(0) });
store.close();

const settings = { ...defaultSettings(), syncEveryMs: 0 };
if (has('bot')) settings.bot = { ...settings.bot, name: 'Helper', wake: ['demo-wake'] };
if (has('bot') && has('todoist'))
  settings.todoist = {
    ...settings.todoist,
    chat: { bot: 'Helper', automation: '00000000-0000-4000-8000-0000000c4a75' },
  };
if (has('google')) {
  settings.calendars = [{ account: 'demo@example.com', calendar: null, kind: 'work' }];
  settings.mail = [
    { account: 'work@example.com', kind: 'work', rule: 'primary' },
    { account: 'me@example.com', kind: 'personal', rule: 'primary' },
  ];
}
if (has('notion'))
  settings.tasks = [
    { dataSource: '00000000-0000-4000-8000-00000000da7a', label: 'Atlas', kind: 'work' },
    {
      dataSource: '00000000-0000-4000-8000-00000000da7b',
      label: 'Ledger',
      kind: 'work',
      repository: 'northwind/ledger',
    },
  ];
settings.actions = [
  {
    kind: 'agent',
    label: 'Widgets weekly update',
    project: 'widgets',
    prompt: 'Do this week’s update.',
    model: null,
  },
  {
    kind: 'workflow',
    label: 'Widgets release',
    repository: 'acme/widgets',
    workflow: 'release.yml',
    ref: 'main',
    inputs: { bump: 'patch' },
    hold: 10,
    showRelease: true,
  },
  { kind: 'link', label: 'Widgets status', url: 'https://status.example.com/widgets' },
];

/** `cockpit`, as the worker runs it: the real command's code, on the throwaway store. */
const cockpit: Runner = async (_command, args, opts) => {
  let stdout = '';
  let stderr = '';
  const code = await main(args, {
    stdout: (t) => {
      stdout += t;
    },
    stderr: (t) => {
      stderr += t;
    },
    // With the worker's switch the store's writes need (the browser page's message box).
    env: { ...opts?.env, COCKPIT_DB: storePath },
    run: demoRun,
    collectors: collectors(() => Date.now(), true),
  });
  return { stdout, stderr, code };
};

let page: BrowserPage | null = null;
const dashboard = startDashboard({
  store: cockpitStore(cockpit, { env: {} }),
  run: demoRun,
  env: {},
  settings,
  post: (event, payload) => page?.post(event, payload),
  // The panel in Orca shows Open in browser; with `--problems`, the port taken instead.
  browser: () =>
    page?.state() ?? {
      port: PREVIEW_BROWSER_PORT,
      error: problems
        ? `The browser page is off: port ${PREVIEW_BROWSER_PORT} on 127.0.0.1 is taken by another program. Free it, or choose another port (cockpit setup browser on --port <n>), then restart the plugin (orca plugin restart local.cockpit).`
        : null,
    },
  log: () => undefined,
  wakeRun: async () => ({ stdout: '', stderr: '', code: 0 }),
  // The invented folders are "on disk" while their workspace is listed.
  pathExists: (path) => present().some((w) => `/demo/${w.project}/${w.name}` === path),
  probe: async (url) => ({
    title: url.includes(':6006') ? 'Atlas - Storybook' : url.includes(':3000') ? 'Ledger' : null,
  }),
});
if (problems) await dashboard.sync();

// Three Clean ups, to show their rows: two git refuses (Remove anyway; one of them a second
// workspace on its pull request's row), one still running.
const wsId = (name: string) => {
  const w = WORKSPACES.find((x) => x.name === name) as Ws;
  return panelId(`orca-workspaces:workspace:repo-demo::/demo/${w.project}/${w.name}`);
};
await dashboard.handle('cleanup.remove', { id: wsId('scratch') });
await dashboard.removalsIdle();
await dashboard.handle('cleanup.remove', { id: wsId('import-progress-retry') });
await dashboard.removalsIdle();
await dashboard.handle('cleanup.remove', { id: wsId('legend-refactor') });

if (asBrowser) {
  page = await previewBrowserPage({ dashboard, dir, port: PREVIEW_BROWSER_PORT });
  // It serves until Ctrl-C (`preview-browser.ts`).
  await new Promise(() => undefined);
}

const snapshot = await dashboard.handle('dashboard.load', {});
const envs = await dashboard.handle('envs.scan', {});
if (snapshot.ok !== true) throw new Error(`could not load: ${JSON.stringify(snapshot)}`);

const out = fileURLToPath(new URL('../dist/preview/', import.meta.url));
const panel = fileURLToPath(new URL('../dist/plugin/panel/', import.meta.url));
rmSync(out, { recursive: true, force: true });
cpSync(panel, out, { recursive: true });
writeFileSync(
  join(out, 'preview-data.js'),
  `window.PREVIEW = ${JSON.stringify(snapshot)};\nwindow.PREVIEW_ENVS = ${JSON.stringify(envs)};\n`,
);
cpSync(fileURLToPath(new URL('./preview-orca.js', import.meta.url)), join(out, 'preview-orca.js'));
const html = readFileSync(join(out, 'index.html'), 'utf8');
writeFileSync(
  join(out, 'index.html'),
  html.replace(
    '<head>',
    '<head>\n    <script src="./preview-data.js"></script>\n    <script src="./preview-orca.js"></script>',
  ),
);
console.log(`cockpit preview: ${out}index.html (serve the folder, e.g. python3 -m http.server)`);

await dashboard.close();
rmSync(dir, { recursive: true, force: true });
process.exit(0);
