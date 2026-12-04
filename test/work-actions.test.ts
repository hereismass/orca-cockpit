import { existsSync, readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentAction, LinkAction, WorkAction, WorkflowAction } from '../src/action-rule.js';
import type { Json } from '../src/lib/json.js';
import { parseSettings } from '../src/settings.js';
import { LAUNCHER, settingsWith, type TestDashboard, testDashboard } from './dashboard-harness.js';
import { fakeRunner, ok, settle, tempStore } from './helpers.js';

const HOLD_MS = 10 * 60_000;
const release: WorkflowAction = {
  kind: 'workflow',
  label: 'Widgets release',
  repository: 'acme/widgets',
  workflow: 'release.yml',
  ref: 'main',
  inputs: { bump: 'patch', notes: '@/etc/passwd; $(touch pwned) -F x=y' },
  hold: 10,
  showRelease: false,
};
const weekly: AgentAction = {
  kind: 'agent',
  label: 'Weekly update',
  project: 'widgets',
  prompt: "Do this week's update.\n$(touch pwned) --model x",
  model: null,
};
const status: LinkAction = { kind: 'link', label: 'Status', url: 'https://status.example.com/' };

describe('the actions setting', () => {
  const parse = (actions: unknown) => parseSettings(JSON.stringify({ actions }), 's.json').actions;

  it('takes agent, workflow and link actions, a workflow held 10 minutes unless it says', () => {
    const { hold: _, ...unheld } = release;
    expect(parse([weekly, unheld, status])).toEqual([weekly, release, status]);
  });

  it('gives an agent action a model of launch.models, with the default effort', () => {
    const s = parseSettings(
      JSON.stringify({
        launch: { models: ['gpt-6.2-sol'] },
        actions: [{ ...weekly, model: 'gpt-6.2-sol' }],
      }),
      's.json',
    );
    expect(s.actions[0]).toMatchObject({ model: { id: 'gpt-6.2-sol', effort: 'high' } });
  });

  // Each value ends up an argument of `gh` or a match against Orca's list: nothing else passes.
  it.each<[string, WorkAction, Record<string, unknown>]>([
    ['kind', release, { kind: 'shell' }],
    ['kind', release, { kind: 'command' }],
    ['label', release, { label: 'x'.repeat(31) }],
    ['actions[0]', release, { repository: '-R/x' }],
    ['actions[0]', release, { workflow: '../release.yml' }],
    ['actions[0]', release, { ref: '--ref=x' }],
    ['inputs', release, { inputs: { bump: 'a\nb' } }],
    ['inputs', release, { inputs: { bump: 'a\u202eb' } }],
    ['inputs', release, { inputs: { bump: 'x'.repeat(201) } }],
    ['inputs', release, { inputs: { bump: true } }],
    ['inputs', release, { inputs: { '-F': 'x' } }],
    ['hold', release, { hold: 61 }],
    ['hold', release, { hold: 1.5 }],
    ['showRelease', release, { showRelease: 'yes' }],
    ['unknown setting', release, { shell: true }],
    ['unknown setting', release, { command: ['rm'] }],
    ['project', weekly, { project: '-x' }],
    ['prompt', weekly, { prompt: 'a\u001b[2Jb' }],
    ['model', weekly, { model: 'gpt-6.2-sol' }],
    ['effort', weekly, { model: undefined, effort: 'high' }],
    ['url', status, { url: 'http://status.example.com/' }],
    ['url', status, { url: 'javascript:alert(1)' }],
    ['url', status, { url: 'https://you:secret@status.example.com/' }],
  ])('leaves out a bad %s, saying why', (key, action, change) => {
    const s = parseSettings(JSON.stringify({ actions: [{ ...action, ...change }] }), 's.json');
    expect(s.actions).toEqual([]);
    expect(s.warnings.join('\n')).toContain(key);
  });

  it('leaves out the second of two actions with one label', () => {
    const actions = [release, { ...weekly, label: 'widgets RELEASE' }];
    const s = parseSettings(JSON.stringify({ actions }), 's.json');
    expect(s.actions).toEqual([release]);
    expect(s.warnings.join('\n')).toMatch(/same label/);
  });
});

let temp: ReturnType<typeof tempStore>;
let dashboard: TestDashboard;
beforeEach(() => {
  temp = tempStore();
});
afterEach(async () => {
  await dashboard?.close();
  vi.useRealTimers();
  temp.cleanup();
});

describe('a workflow action', () => {
  function world(
    gh: () => ReturnType<typeof ok> = () => ({ code: 0, stdout: '', stderr: '' }),
    hold = release.hold,
  ) {
    let at = Date.parse('2026-12-01T10:00:00Z');
    const run = fakeRunner((cmd) => {
      if (cmd === 'gh') return gh();
      throw new Error(`unexpected ${cmd}`);
    });
    dashboard = testDashboard(temp.path, run, {
      settings: settingsWith({ actions: [{ ...release, hold }] }),
      now: () => new Date(at),
    });
    return {
      run,
      later: (ms: number) => {
        at += ms;
      },
      dispatches: () => run.calls.filter((c) => c.command === 'gh'),
    };
  }

  it('dispatches once with the fixed inputs, without a shell, then refuses for 10 minutes', async () => {
    const w = world();
    expect(await dashboard.handle('action.run', { label: release.label })).toMatchObject({
      ok: true,
      kind: 'workflow',
      dispatched: {
        url: 'https://github.com/acme/widgets/actions/workflows/release.yml',
        sure: true,
      },
    });
    expect(w.dispatches().map((c) => [c.command, c.args])).toEqual([
      [
        'gh',
        [
          'workflow',
          'run',
          'release.yml',
          '-R',
          'acme/widgets',
          '--ref',
          'main',
          '-f',
          'bump=patch',
          '-f',
          'notes=@/etc/passwd; $(touch pwned) -F x=y',
        ],
      ],
    ]);
    // A reloaded panel is told the button is held.
    const session = (await dashboard.load()).session as { actions: Json[] };
    expect(session.actions[0]).toMatchObject({
      label: release.label,
      dispatched: { sure: true, until: '2026-12-01T10:10:00.000Z' },
    });
    w.later(HOLD_MS - 1000);
    expect(await dashboard.handle('action.run', { label: release.label })).toMatchObject({
      ok: false,
      error: { code: 'dispatched' },
    });
    expect(w.dispatches()).toHaveLength(1);
    w.later(1000);
    expect(await dashboard.handle('action.run', { label: release.label })).toMatchObject({
      ok: true,
    });
    expect(w.dispatches()).toHaveLength(2);
  });

  it('holds the button for the action’s own hold, and not at all with 0', async () => {
    const w = world(undefined, 0);
    await dashboard.handle('action.run', { label: release.label });
    expect(await dashboard.handle('action.run', { label: release.label })).toMatchObject({
      ok: true,
    });
    expect(w.dispatches()).toHaveLength(2);
  });

  it('starts one dispatch for two clicks at once', async () => {
    const w = world();
    const both = await Promise.all([
      dashboard.handle('action.run', { label: release.label }),
      dashboard.handle('action.run', { label: release.label }),
    ]);
    expect(both.filter((b) => b.ok === true)).toHaveLength(1);
    expect(w.dispatches()).toHaveLength(1);
  });

  // The workflow may queue runs: only GitHub's definite refusal leaves the button live.
  it.each<[string, () => ReturnType<typeof ok>, string]>([
    [
      'GitHub refused it',
      () => ({ code: 1, stdout: '', stderr: 'HTTP 403: Must have admin rights.\n' }),
      'github',
    ],
    [
      'the connection dropped',
      () => ({ code: 1, stdout: '', stderr: 'Post "https://api.github.com/x": EOF\n' }),
      'maybe',
    ],
    [
      'gh timed out',
      () => {
        throw new Error('gh timed out or was killed');
      },
      'maybe',
    ],
  ])('holds the button unless GitHub refused it: %s', async (_, gh, code) => {
    const w = world(gh);
    expect(await dashboard.handle('action.run', { label: release.label })).toMatchObject({
      ok: false,
      error: { code },
    });
    await dashboard.handle('action.run', { label: release.label });
    expect(w.dispatches()).toHaveLength(code === 'github' ? 2 : 1);
  });

  it('keeps the hold across a worker restart', async () => {
    const w = world();
    await dashboard.handle('action.run', { label: release.label });
    await dashboard.close();
    dashboard = testDashboard(temp.path, w.run, {
      settings: settingsWith({ actions: [release] }),
      now: () => new Date(Date.parse('2026-12-01T10:05:00Z')),
    });
    expect(await dashboard.handle('action.run', { label: release.label })).toMatchObject({
      ok: false,
      error: { code: 'dispatched' },
    });
    const session = (await dashboard.load()).session as { actions: Json[] };
    expect(session.actions[0]).toMatchObject({ dispatched: { sure: true } });
    expect(w.dispatches()).toHaveLength(1);
  });

  it('checks every value again where it builds the command, and runs nothing it refuses', async () => {
    const run = fakeRunner(() => {
      throw new Error('nothing may run');
    });
    dashboard = testDashboard(temp.path, run, {
      settings: settingsWith({ actions: [{ ...release, inputs: { bump: 'a\u001b[2Jb' } }] }),
    });
    expect(await dashboard.handle('action.run', { label: release.label })).toMatchObject({
      ok: false,
      error: { code: 'settings' },
    });
    expect(run.calls).toEqual([]);
  });
});

describe('an agent action', () => {
  function world(o: { agentStarts?: boolean; mains?: number; model?: AgentAction['model'] } = {}) {
    const main = (repoId: string, agents: Json[] = []): Json => ({
      repoId,
      repo: 'widgets',
      worktreeId: `${repoId}::/demo/widgets`,
      hostId: 'local',
      workspaceKind: 'git',
      isMainWorktree: true,
      agents,
    });
    const owner = main('project', [{ paneKey: 'old:pane', agentType: 'opencode' }]);
    const worktrees: Json[] = [
      // A workspace of the project, and another project's main checkout: never chosen.
      { ...main('project'), worktreeId: 'project::/demo/widgets-feature', isMainWorktree: false },
      { ...main('other'), repo: 'gadgets' },
      ...(o.mains === 0 ? [] : [owner]),
      ...(o.mains === 2 ? [main('copy')] : []),
    ];
    const launches: { args: string[]; prompt: string; path: string }[] = [];
    const run = fakeRunner((cmd, args) => {
      if (cmd !== 'orca') throw new Error(`unexpected ${cmd}`);
      if (args[0] === 'worktree' && args[1] === 'ps') return ok({ result: { worktrees } });
      if (args[0] === 'terminal' && args[1] === 'create') {
        const line = args.find((a) => a.startsWith('--command='))?.slice(10) ?? '';
        const path = /'(\/[^']+)'\)"$/.exec(line)?.[1] as string;
        launches.push({ args, path, prompt: readFileSync(path, 'utf8') });
        if (o.agentStarts !== false)
          owner.agents = [...(owner.agents as Json[]), { paneKey: 'new:pane' }];
        return ok({ result: { terminal: { handle: 'term_demo' } } });
      }
      throw new Error('Orca unavailable');
    });
    dashboard = testDashboard(temp.path, run, {
      settings: settingsWith({
        actions: [{ ...weekly, model: o.model ?? null }],
        launch: LAUNCHER,
      }),
    });
    return { run, launches };
  }

  it('starts the launcher in the project’s main checkout, its model and the prompt in a file, and sees its agent', async () => {
    const w = world({ model: { id: 'openai/gpt-6.2-sol', effort: 'xhigh' } });
    expect(await dashboard.handle('action.run', { label: weekly.label })).toMatchObject({
      ok: true,
      kind: 'agent',
      agent: 'seen',
      workspace: expect.stringMatching(/^orca-workspaces:workspace:w:[0-9a-f]{16}$/),
    });
    const [launch, ...more] = w.launches;
    expect(more).toEqual([]);
    expect(launch?.args.slice(0, 3)).toEqual([
      'terminal',
      'create',
      '--worktree=id:project::/demo/widgets',
    ]);
    expect(launch?.args).toContain('--keep-open');
    expect(launch?.args.join(' ')).toContain("--model 'openai/gpt-6.2-sol#xhigh' --prompt");
    expect(launch?.prompt).toBe(weekly.prompt);
    expect(launch?.args.join(' ')).not.toContain('pwned');
    expect(existsSync(launch?.path as string)).toBe(false);
  });

  it('does not take an agent that was already there for the new one, and starts one launch for two clicks', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const w = world({ agentStarts: false });
    const both = await settle(
      Promise.all([
        dashboard.handle('action.run', { label: weekly.label }),
        dashboard.handle('action.run', { label: weekly.label }),
      ]),
      3_000,
    );
    expect(both).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ ok: true, agent: 'not_seen' }),
        expect.objectContaining({ ok: false, error: expect.objectContaining({ code: 'busy' }) }),
      ]),
    );
    expect(w.launches).toHaveLength(1);
  });

  it.each([0, 2])(
    'starts nothing when Orca lists %i main checkouts of the project',
    async (mains) => {
      const w = world({ mains });
      expect(await dashboard.handle('action.run', { label: weekly.label })).toMatchObject({
        ok: false,
        error: { code: 'not_found' },
      });
      expect(w.launches).toEqual([]);
    },
  );
});

// The owner's launcher may be their sandbox or profile: Orca's default agent never stands in.
describe('an ignored launch setting', () => {
  it.each<[string, Record<string, unknown>]>([
    ['action.run', { label: weekly.label }],
    ['work.options', { id: 'notion-tasks:task:0123456789abcdef0123456789abcdef' }],
    ['work.start', { id: 'notion-tasks:task:0123456789abcdef0123456789abcdef' }],
    ['work.start', {}],
    ['work.resume', { id: 'notion-tasks:task:0123456789abcdef0123456789abcdef' }],
    ['review.start', { id: 'github-prs:pr_to_review:acme/widgets#101' }],
  ])('refuses %s %j, starting nothing', async (name, input) => {
    const run = fakeRunner(() => ({ code: 0, stdout: '', stderr: '' }));
    dashboard = testDashboard(temp.path, run, {
      settings: settingsWith({ actions: [weekly, release], ignored: ['launch'] }),
    });
    const answer = (await dashboard.handle(name, input)) as { error?: { message: string } };
    expect(answer.error?.message).toMatch(/"launch"/);
    expect(run.calls).toEqual([]);
  });

  it('still runs a workflow action', async () => {
    const run = fakeRunner(() => ({ code: 0, stdout: '', stderr: '' }));
    dashboard = testDashboard(temp.path, run, {
      settings: settingsWith({ actions: [weekly, release], ignored: ['launch'] }),
    });
    expect(await dashboard.handle('action.run', { label: release.label })).toMatchObject({
      ok: true,
    });
  });
});
