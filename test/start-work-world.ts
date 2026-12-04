import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Json } from '../src/lib/json.js';
import { openStore } from '../src/store/db.js';
import { LAUNCHER, settingsWith, testDashboard } from './dashboard-harness.js';
import { fakeRunner, ok } from './helpers.js';
import { DS_A, P } from './notion-fake.js';
import { another, notion, other, page } from './start-work-notion.js';

export const id = `notion-tasks:task:${page}`;
export const repo = 'acme/demo';
export const board = {
  dataSource: DS_A,
  label: 'Atlas',
  kind: 'work' as const,
  repository: 'acme/atlas',
};
export const url = `https://www.notion.so/${page}`;
export const input = { id, repo, prompt: "--a='b'\nInspect the interface first." };

export function startWorkWorld(path: string) {
  const n = notion(path);
  const db = openStore(path);
  db.sqlite
    .prepare(
      'INSERT INTO items (id,kind,source,title,url,state,first_seen_at,fetched_at,changed_at,data) VALUES (?,?,?,?,?,?,?,?,?,?)',
    )
    .run(
      id,
      'task',
      'notion-tasks',
      'Never run these ticket words',
      'https://example.org/tainted',
      'to_do',
      'now',
      'now',
      'now',
      JSON.stringify({
        dataSource: DS_A,
        mine: true,
        database: board.label,
        prs: [],
        prFields: [{ id: P.ghRel, empty: true }],
      }),
    );
  db.close();
  writeFileSync(join(dirname(path), 'settings.json'), JSON.stringify({ tasks: [board] }));
  const state = {
    /** The launcher's agent reports itself once its terminal is made. */
    agentStarts: true,
    launchFailure: null as (() => ReturnType<typeof ok>) | null,
    /** Each terminal made: the line Orca types, and the prompt file it names, read then. */
    launches: [] as { line: string; path: string; prompt: string }[],
    /** With no launcher: the agents Orca lists here, and each `orca agent launch`. */
    installed: [
      { id: 'codex', default: false },
      { id: 'claude', default: true },
    ] as Json[],
    agentLaunches: [] as string[][],
    createFailure: null as (() => ReturnType<typeof ok>) | null,
    dropOwnerAtLaunch: false,
    lost: false,
    psError: false,
    truncated: false,
    duplicate: false,
    ws: null as Json | null,
    /** Other workspaces Orca lists, and the clone's local branches. */
    others: [] as Json[],
    branches: ['main'],
  };
  const remote = {
    kind: 'git',
    id: 'project',
    path: '/demo/main',
    gitRemoteIdentity: { canonicalKey: `github.com/${repo}` },
  };
  const agent = {
    paneKey: 'tab:leaf',
    agentType: 'opencode',
    prompt: `${url} ${input.prompt}`,
    displayName: input.prompt,
    taskTitle: input.prompt,
  };
  const run = fakeRunner((cmd, args) => {
    if (cmd === 'git' && args.slice(0, 3).join(' ') === '-C /demo/main for-each-ref')
      return { code: 0, stdout: state.branches.join('\n'), stderr: '' };
    if (cmd !== 'orca') throw new Error('Unexpected command');
    if (args[0] === 'repo')
      return ok({
        result: {
          repos: [
            remote,
            ...(state.duplicate ? [{ ...remote, id: 'duplicate' }] : []),
            // Not offered: on another host, not on GitHub, not git, an unsafe name.
            {
              ...remote,
              id: 'remote',
              connectionId: 'ssh',
              gitRemoteIdentity: { canonicalKey: 'github.com/acme/elsewhere' },
            },
            { ...remote, id: 'lab', gitRemoteIdentity: { canonicalKey: 'gitlab.com/acme/lab' } },
            { ...remote, id: 'none', gitRemoteIdentity: null },
            { ...remote, id: 'folder', kind: 'folder' },
            { ...remote, id: 'flag', gitRemoteIdentity: { canonicalKey: 'github.com/-x/y' } },
            // Two clones of the board's repository: offered, never usable.
            ...['a', 'b'].map((n) => ({
              ...remote,
              id: `atlas-${n}`,
              path: `/atlas-${n}`,
              gitRemoteIdentity: { canonicalKey: 'github.com/Acme/Atlas' },
            })),
          ],
        },
      });
    if (args[0] === 'worktree' && args[1] === 'create') {
      if (state.createFailure) return state.createFailure();
      const name = args.find((a) => a.startsWith('--name='))?.slice(7);
      state.ws = {
        repoId: 'project',
        worktreeId: `project::/demo/${name}`,
        hostId: 'local',
        workspaceKind: 'git',
        isMainWorktree: false,
        displayName: name,
        path: `/demo/${name}`,
        agents: [],
      };
      if (state.lost) return { code: 1, stdout: '', stderr: input.prompt };
      if (state.dropOwnerAtLaunch) n.state.assigned = [other, another];
      return ok({ result: { worktree: { id: state.ws.worktreeId } } });
    }
    if (args[0] === 'terminal' && args[1] === 'create') {
      const line = args.find((a) => a.startsWith('--command='))?.slice(10) ?? '';
      const path = /'(\/[^']+)'\)"$/.exec(line)?.[1] as string;
      state.launches.push({ line, path, prompt: readFileSync(path, 'utf8') });
      if (state.launchFailure) return state.launchFailure();
      if (state.agentStarts && state.ws && args[2] === `--worktree=id:${state.ws.worktreeId}`)
        state.ws.agents = [agent];
      return ok({ result: { terminal: { handle: 'term_demo' } } });
    }
    if (args[0] === 'agent' && args[1] === 'installed')
      return ok({ result: { agents: state.installed } });
    if (args[0] === 'agent' && args[1] === 'launch') {
      state.agentLaunches.push(args);
      if (state.launchFailure) return state.launchFailure();
      if (state.agentStarts && state.ws && args.includes(`--worktree=id:${state.ws.worktreeId}`))
        state.ws.agents = [agent];
      return ok({ result: { outcome: { kind: 'structured' } } });
    }
    if (args[1] === 'ps' && !state.psError)
      return ok({
        result: {
          worktrees: [...state.others, ...(state.ws ? [state.ws] : [])],
          truncated: state.truncated,
        },
      });
    throw new Error('Orca unavailable');
  });
  const boot = (launch = LAUNCHER) =>
    testDashboard(path, run, {
      settings: settingsWith({ tasks: [board], launch }),
      notion: n.deps,
    });
  return { run, boot, state, n };
}
