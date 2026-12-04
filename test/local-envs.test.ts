import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { EnvScan } from '../src/dashboard/local-envs.js';
import { workspaceListeners } from '../src/dashboard/local-envs.js';
import { panelId } from '../src/dashboard/panel-view.js';
import type { Json } from '../src/lib/json.js';
import type { JsonItem } from '../src/output.js';
import { settingsWith, type TestDashboard, testDashboard } from './dashboard-harness.js';
import { answerSearch, fakeRunner, fixture, ok, tempStore } from './helpers.js';

/**
 * A workspace's local servers: which of Orca's listeners become chips, and that a chip opens
 * only what the scan found, in its own workspace's browser. Every port and title is invented.
 */

const RETRY = 'repo-aaaa::/Users/example/workspaces/widgets/retry';
const TOOLS = 'repo-bbbb::/Users/example/code/tools';
const NOTES = 'folder-cccc::/Users/example/notes';

const listener = (
  port: number,
  owner: string | null,
  more: Record<string, unknown> = {},
): Json => ({
  id: `127.0.0.1:${port}:1${port}`,
  bindHost: '127.0.0.1',
  connectHost: '127.0.0.1',
  port,
  pid: 10_000 + port,
  processName: 'node',
  protocol: 'unknown',
  kind: owner ? 'workspace' : 'external',
  ...(owner ? { owner: { worktreeId: owner, displayName: 'x', confidence: 'cwd' } } : {}),
  ...more,
});

/** `orca ports --all --json` on an invented Mac. */
const PORTS = {
  ok: true,
  result: {
    platform: 'darwin',
    scannedAt: 1,
    executionHostId: 'local',
    ports: [
      listener(6006, RETRY, { advertisedUrl: 'http://localhost:6006/', protocol: 'http' }),
      // The same server on IPv6: one chip.
      listener(6006, RETRY, { id: '::1:6006:16006', bindHost: '::1', connectHost: '::1' }),
      // An agent's own page: Orca lists an opencode agent on this Mac.
      listener(49693, RETRY, { processName: 'opencode' }),
      // Printed text naming another host, or another port, is not what opens.
      listener(3000, TOOLS, { advertisedUrl: 'https://widgets.example/' }),
      listener(3001, TOOLS, { advertisedUrl: 'http://localhost:9999/' }),
      // Answers no HTTP (a database, say).
      listener(5432, TOOLS, { processName: 'postgres' }),
      // A workspace the store does not list, and a process of no workspace.
      listener(4000, 'repo-zzzz::/Users/example/gone'),
      listener(8080, null, { processName: 'Python' }),
      // Not an address of this Mac.
      listener(8000, TOOLS, { connectHost: 'example.com' }),
    ],
  },
};

const PAGES: Record<string, { title: string | null }> = {
  'http://127.0.0.1:6006/': { title: 'Widgets - Storybook' },
  'http://[::1]:6006/': { title: 'Widgets - Storybook' },
  'http://127.0.0.1:3000/': { title: null },
  'http://127.0.0.1:49693/': { title: 'OpenCode' },
};

function world(ports: () => unknown = () => PORTS) {
  return fakeRunner(async (command, args) => {
    if (command === 'gh') return answerSearch(args, fixture('github-search.json'));
    if (args[0] === 'worktree') return ok(fixture('orca-ps.json'));
    if (args[0] === 'ports') return ok(ports());
    if (args[0] === 'tab' && args[1] === 'create') return ok({ ok: true, result: {} });
    throw new Error(`unexpected ${command} ${args.join(' ')}`);
  });
}

describe('workspaceListeners', () => {
  const workspaces = fixture<{ result: { worktrees: Json[] } }>('orca-ps.json')
    .result.worktrees.map((w) => ({
      id: `orca-workspaces:workspace:${w.worktreeId}`,
      data: { worktreeId: w.worktreeId, agents: w.agents },
    }))
    .filter((w) => w.data.worktreeId !== NOTES) as unknown as JsonItem[];

  it('keeps one listener per workspace and port, of a listed workspace, on this Mac, no agent', () => {
    // The opencode agent is listed on a workspace that is not given here: still an agent.
    const withAgent = [
      ...workspaces,
      {
        id: `orca-workspaces:workspace:${NOTES}`,
        data: { worktreeId: NOTES, agents: [{ agentType: 'opencode' }] },
      } as unknown as JsonItem,
    ];
    expect(
      workspaceListeners(PORTS, withAgent).map((l) => [l.worktreeId, l.port, l.advertised]),
    ).toEqual([
      [RETRY, 6006, 'http://localhost:6006/'],
      [TOOLS, 3000, null],
      [TOOLS, 3001, null],
      [TOOLS, 5432, null],
    ]);
  });

  it('lists nothing when Orca cannot see the host’s ports', () => {
    const unavailable = {
      ok: true,
      result: { ...PORTS.result, unavailableReason: 'No ports here' },
    };
    expect(workspaceListeners(unavailable, workspaces)).toEqual([]);
  });
});

describe('envs.scan and envs.open', () => {
  let db: string;
  let cleanup: () => void;
  let app: TestDashboard | undefined;
  let clock: number;
  beforeEach(() => {
    const t = tempStore();
    db = t.path;
    cleanup = t.cleanup;
    clock = Date.parse('2026-12-04T10:00:00Z');
  });
  afterEach(async () => {
    await app?.close();
    app = undefined;
    cleanup();
  });

  function start(run: ReturnType<typeof world>) {
    const probed: string[] = [];
    app = testDashboard(db, run, {
      settings: settingsWith(),
      now: () => new Date(clock),
      probe: async (url) => {
        probed.push(url);
        return PAGES[url] ?? null;
      },
    });
    return { a: app, probed };
  }

  it('lists each workspace’s web servers and opens one in a tab of that workspace', async () => {
    const run = world();
    const { a, probed } = start(run);
    await a.sync();
    const scan = (await a.handle('envs.scan', {})) as unknown as EnvScan & { ok: boolean };
    const retry = panelId(`orca-workspaces:workspace:${RETRY}`);
    const tools = panelId(`orca-workspaces:workspace:${TOOLS}`);
    expect(scan).toMatchObject({
      ok: true,
      error: null,
      envs: {
        [retry]: [
          {
            port: 6006,
            url: 'http://localhost:6006/',
            title: 'Widgets - Storybook',
            process: 'node',
          },
        ],
        [tools]: [{ port: 3000, url: 'http://127.0.0.1:3000/', title: null, process: 'node' }],
      },
    });
    expect(Object.keys(scan.envs)).toHaveLength(2);
    // No agent's page, and nothing off this Mac, is ever asked for.
    expect(probed.sort()).toEqual([
      'http://127.0.0.1:3000/',
      'http://127.0.0.1:3001/',
      'http://127.0.0.1:5432/',
      'http://127.0.0.1:6006/',
    ]);
    // `orca ports` is given a workspace of this Mac: outside one, Orca knows no host to scan.
    expect(run.calls.find((c) => c.args[0] === 'ports')?.args).toEqual([
      'ports',
      '--all',
      '--json',
      '--worktree',
      `id:${RETRY}`,
    ]);

    expect(await a.handle('envs.open', { id: retry, port: 6006 })).toMatchObject({ ok: true });
    const tabs = run.calls.filter((c) => c.args[0] === 'tab');
    expect(tabs.map((c) => c.args)).toEqual([
      [
        'tab',
        'create',
        '--url',
        'http://localhost:6006/',
        '--worktree',
        `id:${RETRY}`,
        '--focus',
        '--json',
      ],
    ]);
    // A port the scan did not list there (one that answers no HTTP, another workspace's) opens
    // nothing.
    for (const [id, port] of [
      [tools, 5432],
      [tools, 6006],
      [retry, 49693],
    ] as const) {
      expect(await a.handle('envs.open', { id, port })).toMatchObject({
        ok: false,
        error: { code: 'not_found' },
      });
    }
    expect(run.calls.filter((c) => c.args[0] === 'tab')).toHaveLength(1);
  });

  it('says Orca failed, keeping the servers it last listed', async () => {
    let fail = false;
    const run = world(() =>
      fail ? { ok: false, error: { code: 'runtime_error', message: 'scan timed out' } } : PORTS,
    );
    const { a } = start(run);
    await a.sync();
    await a.handle('envs.scan', {});
    fail = true;
    // A scan of the last few seconds is answered again, without asking Orca.
    const ports = () => run.calls.filter((c) => c.args[0] === 'ports').length;
    await a.handle('envs.scan', {});
    expect(ports()).toBe(1);
    clock += 60_000;
    const scan = (await a.handle('envs.scan', {})) as unknown as EnvScan;
    expect(scan.error).toMatch(/Orca.*scan timed out/);
    expect(Object.keys(scan.envs)).toHaveLength(2);
  });
});
