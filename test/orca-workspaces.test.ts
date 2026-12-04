import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { orcaWorkspaces } from '../src/collectors/orca-workspaces.js';
import type { Json } from '../src/lib/json.js';
import { openStore, type Store } from '../src/store/db.js';
import { syncStates } from '../src/store/rows.js';
import { refreshItem, syncOne } from '../src/sync/engine.js';
import { clone, fakeRunner, fixture, ok, storedItems, tempStore } from './helpers.js';

type Ps = { ok: boolean; result: Json & { worktrees: Json[] } };

let store: Store;
let cleanup: () => void;
let clock = new Date('2026-11-25T08:00:00.000Z');
beforeEach(() => {
  const t = tempStore();
  cleanup = t.cleanup;
  store = openStore(t.path);
  clock = new Date('2026-11-25T08:00:00.000Z');
});
afterEach(() => {
  store.close();
  cleanup();
});

const deps = (run: ReturnType<typeof fakeRunner>, env: NodeJS.ProcessEnv = {}) => ({
  db: store.sqlite,
  run,
  env,
  now: () => clock,
});
const psRunner = (body: unknown) => fakeRunner(() => ok(body));
const rows = () => storedItems(store);
const byId = (id: string) => rows().find((r) => r.id === id);

const RETRY = 'orca-workspaces:workspace:repo-aaaa::/Users/example/workspaces/widgets/retry';
const TOOLS = 'orca-workspaces:workspace:repo-bbbb::/Users/example/code/tools';
const NOTES = 'orca-workspaces:workspace:folder-cccc::/Users/example/notes';

describe('orca-workspaces collector', () => {
  it('runs `orca worktree ps --json`, or $ORCA_CLI_COMMAND when set, without Orca’s session variables', async () => {
    const run = psRunner(fixture('orca-ps.json'));
    await syncOne(deps(run), orcaWorkspaces);
    // As from a terminal of an Orca workspace paired with a remote Orca.
    const session = { ORCA_ENVIRONMENT: 'paired-1', ORCA_TERMINAL_HANDLE: 'term-1' };
    await syncOne(
      deps(run, { ORCA_CLI_COMMAND: '/opt/orca/bin/orca', ...session }),
      orcaWorkspaces,
    );
    // Besides local git reads of the workspace folders.
    const orca = run.calls.filter((c) => c.command !== 'git');
    expect(orca.map((c) => c.command)).toEqual(['orca', '/opt/orca/bin/orca']);
    expect(orca[0]?.args.slice(0, 3)).toEqual(['worktree', 'ps', '--json']);
    expect(orca[1]?.opts?.env).toEqual({ ORCA_CLI_COMMAND: '/opt/orca/bin/orca' });
  });

  it("keeps Orca's bot home marker", async () => {
    const ps = clone(fixture<Ps>('orca-ps.json'));
    const [first, second] = ps.result.worktrees;
    Object.assign(first as Json, { bot: 'HelperBot', botHome: true });
    Object.assign(second as Json, { bot: 'HelperBot' });
    await syncOne(deps(psRunner(ps)), orcaWorkspaces);
    expect(byId(RETRY)?.data).toMatchObject({ bot: 'HelperBot', botHome: true });
    expect(byId(TOOLS)?.data).toMatchObject({ bot: 'HelperBot', botHome: null });
    expect(byId(NOTES)?.data).toMatchObject({ bot: null, botHome: null });
  });

  it('redacts only claimed local workspaces, before a receipt and after a rename', async () => {
    const name = 'cockpit-work-10000000-0000-4000-8000-000000000001';
    const owned = {
      repoId: 'project',
      hostId: 'local',
      displayName: name,
      branch: name,
      path: `/demo/${name}`,
      worktreeId: `project::/demo/${name}`,
      workspaceKind: 'git',
      isMainWorktree: false,
      agents: [
        {
          paneKey: 'tab:leaf',
          agentType: 'opencode',
          prompt: 'private plan',
          displayName: 'private title',
          taskTitle: 'private task',
          lastAssistantMessage: 'private result',
        },
      ],
    };
    const ws = `orca-workspaces:workspace:${owned.worktreeId}`;
    const unrelated = {
      ...owned,
      repoId: 'clone',
      worktreeId: `clone::/clone/${name}`,
      agents: [{ ...owned.agents[0], prompt: 'clone plan' }],
    };
    const sameBranch = {
      ...unrelated,
      repoId: 'project',
      worktreeId: 'project::/demo/other',
      path: '/demo/other',
      displayName: undefined,
    };
    const gate = (worktrees: Json[]) => deps(psRunner({ result: { worktrees } }));
    store.sqlite
      .prepare(
        "INSERT INTO notes(author,kind,body,data,created_at) VALUES('cockpit','task_work','',?,'now')",
      )
      .run(JSON.stringify({ project: 'project', name, workspace: null }));
    expect(
      await syncOne(gate([{ ...owned, hostId: undefined }, unrelated, sameBranch]), orcaWorkspaces),
    ).toMatchObject({
      ok: true,
      seen: 3,
    });
    const hidden = [{ id: 'tab:leaf', name: null, title: null, prompt: null, lastMessage: null }];
    expect(byId(ws)?.data.agents).toMatchObject(hidden);
    expect(byId(`orca-workspaces:workspace:${unrelated.worktreeId}`)?.data.agents).toMatchObject([
      { prompt: 'clone plan', name: 'private title' },
    ]);
    expect(byId(`orca-workspaces:workspace:${sameBranch.worktreeId}`)?.data.agents).toMatchObject([
      { prompt: 'clone plan' },
    ]);
    store.sqlite
      .prepare("UPDATE notes SET data=json_set(data,'$.workspace',?) WHERE kind='task_work'")
      .run(ws);
    const renamed = { ...owned, displayName: 'renamed', branch: 'renamed', path: '/demo/renamed' };
    const impostor = { ...owned, worktreeId: 'project::/demo/other', agents: unrelated.agents };
    expect(
      await syncOne(gate([{ ...renamed, agents: [] }, impostor]), orcaWorkspaces),
    ).toMatchObject({ ok: true });
    expect(byId(`orca-workspaces:workspace:${impostor.worktreeId}`)?.data.agents).toMatchObject([
      { prompt: 'clone plan' },
    ]);
    // The pane first appears under the renamed checkout on a partial row: no host
    // or project field, only the exact worktree id connecting it to the saved receipt.
    expect(
      await refreshItem(
        gate([{ ...renamed, hostId: undefined, repoId: undefined }]),
        orcaWorkspaces,
        ws,
      ),
    ).toMatchObject({ ok: true });
    expect(byId(ws)?.data).toMatchObject({ hostId: null, agents: hidden });
    expect(
      JSON.stringify(store.sqlite.prepare('SELECT * FROM changes WHERE item_id=?').all(ws)),
    ).not.toContain('private');
  });

  it('keeps an agent’s name, title and prompt out of the change log', async () => {
    const ps = clone(fixture<Ps>('orca-ps.json'));
    await syncOne(deps(psRunner(ps)), orcaWorkspaces);
    const agent = (ps.result.worktrees[0] as { agents: Json[] }).agents[0] as Json;
    Object.assign(agent, {
      prompt: 'private plan',
      taskTitle: 'private title',
      displayName: 'private name',
    });
    await syncOne(deps(psRunner(ps)), orcaWorkspaces);
    expect(byId(RETRY)?.data.agents).toMatchObject([{ prompt: 'private plan' }]);
    const log = JSON.stringify(store.sqlite.prepare('SELECT * FROM changes').all());
    expect(log).not.toContain('private');
    expect(log).not.toContain('Add retry with backoff');
  });

  it('maps workspaces with their PR, agents and unread state', async () => {
    const out = await syncOne(deps(psRunner(fixture('orca-ps.json'))), orcaWorkspaces);
    expect(out).toMatchObject({ ok: true, seen: 3, appeared: 3 });
    expect(byId(RETRY)).toMatchObject({
      title: 'retry',
      state: 'active',
      sourceUpdatedAt: '2026-11-25T09:46:40.000Z',
      data: expect.objectContaining({
        path: '/Users/example/workspaces/widgets/retry',
        branch: 'example/retry',
        isMain: false,
        agentUnread: true,
        hasUnread: true,
        linkedPr: expect.objectContaining({
          number: 101,
          state: 'merged',
          checks: expect.objectContaining({ state: 'success' }),
        }),
        agents: [
          expect.objectContaining({
            id: 'pane-1',
            agentType: 'claude',
            state: 'done',
            outcome: 'success',
            unread: true,
          }),
        ],
      }),
    });
    expect(byId(TOOLS)?.data).toMatchObject({
      isMain: true,
      agents: [],
      hasUnread: false,
      linkedPr: null,
    });
    expect(byId(NOTES)?.data).toMatchObject({
      workspaceKind: 'folder-workspace',
      // Orca's workspace unread marker is set although no agent has unread activity.
      unread: true,
      agentUnread: false,
      hasUnread: true,
      // A linked PR without a URL borrows it from the linked items.
      linkedPr: {
        number: 9,
        state: 'unknown',
        url: 'https://github.com/acme/notes/pull/9',
        checks: null,
      },
      agents: [expect.objectContaining({ activityStatus: 'interrupted', outcome: 'cancellation' })],
    });
  });

  it('treats an empty answer as not covering the store, with a warning', async () => {
    await syncOne(deps(psRunner(fixture('orca-ps.json'))), orcaWorkspaces);
    const empty = { ok: true, result: { worktrees: [], truncated: false } };
    const out = await syncOne(deps(psRunner(empty)), orcaWorkspaces);
    expect(out).toMatchObject({ ok: true, gone: 0 });
    expect(out.warnings).toEqual([
      'Orca listed no workspaces while the store holds 3; none were marked gone',
    ]);
    expect(rows().every((r) => r.goneAt === null)).toBe(true);
    // With nothing stored yet, an empty answer is simply empty.
    store.sqlite.exec('DELETE FROM changes; DELETE FROM items');
    expect((await syncOne(deps(psRunner(empty)), orcaWorkspaces)).warnings).toEqual([]);
  });

  it('marks a removed workspace gone, unless the answer was truncated or skipped its host', async () => {
    await syncOne(deps(psRunner(fixture('orca-ps.json'))), orcaWorkspaces);

    const truncated = clone(fixture<Ps>('orca-ps.json'));
    truncated.result.worktrees = truncated.result.worktrees.slice(0, 1);
    truncated.result.truncated = true;
    expect(await syncOne(deps(psRunner(truncated)), orcaWorkspaces)).toMatchObject({
      ok: true,
      gone: 0,
    });

    const otherHost = clone(fixture<Ps>('orca-ps.json'));
    otherHost.result.worktrees = [];
    otherHost.result.hostScope = { hostIds: ['ssh:devbox'], omittedHostIds: ['local'] };
    expect(await syncOne(deps(psRunner(otherHost)), orcaWorkspaces)).toMatchObject({
      ok: true,
      gone: 0,
    });

    const removed = clone(fixture<Ps>('orca-ps.json'));
    removed.result.worktrees = removed.result.worktrees.slice(0, 2);
    expect(await syncOne(deps(psRunner(removed)), orcaWorkspaces)).toMatchObject({
      ok: true,
      gone: 1,
    });
    expect(byId(NOTES)?.goneAt).not.toBeNull();
  });

  it('fails cleanly on errors and unexpected shapes', async () => {
    await syncOne(deps(psRunner(fixture('orca-ps.json'))), orcaWorkspaces);
    const before = rows();
    const cases = [
      fakeRunner(() => ({
        stdout: JSON.stringify({
          ok: false,
          error: { code: 'unavailable', message: 'Orca is not running' },
        }),
        stderr: '',
        code: 1,
      })),
      psRunner({ ok: true, result: { items: [] } }),
      fakeRunner(() => ({ stdout: 'not json', stderr: '', code: 0 })),
      fakeRunner(() => {
        throw new Error('command not found: orca');
      }),
    ];
    const errors: (string | null)[] = [];
    for (const run of cases) {
      const out = await syncOne(deps(run), orcaWorkspaces);
      expect(out.ok).toBe(false);
      errors.push(out.error);
    }
    expect(errors[0]).toContain('Orca is not running');
    expect(errors[1]).toContain('no "worktrees" list');
    expect(rows()).toEqual(before);
  });

  it('refreshes one workspace by id or path', async () => {
    await syncOne(deps(psRunner(fixture('orca-ps.json'))), orcaWorkspaces);
    expect(orcaWorkspaces.handles(RETRY)).toBe(true);
    expect(orcaWorkspaces.handles('/Users/example/notes')).toBe(true);
    expect(orcaWorkspaces.handles('https://github.com/acme/widgets/pull/1')).toBe(false);

    const next = clone(fixture<Ps>('orca-ps.json'));
    (next.result.worktrees[0] as Json).displayName = 'retry-v2';
    (next.result.worktrees[1] as Json).displayName = 'tools-renamed';
    next.result.worktrees.splice(2, 1);
    clock = new Date('2026-11-25T09:00:00.000Z');

    const out = await refreshItem(deps(psRunner(next)), orcaWorkspaces, RETRY);
    expect(out).toMatchObject({ ok: true, changed: 1, itemIds: [RETRY] });
    expect(byId(RETRY)?.title).toBe('retry-v2');
    expect(byId(TOOLS)?.title).toBe('tools');

    const gone = await refreshItem(deps(psRunner(next)), orcaWorkspaces, '/Users/example/notes');
    expect(gone).toMatchObject({ ok: true, gone: 1, itemIds: [NOTES] });

    const missing = await refreshItem(deps(psRunner(next)), orcaWorkspaces, '/nowhere');
    expect(missing).toMatchObject({ ok: false, notFound: true });
    // A reference that names nothing is not the collector's error.
    expect(syncStates(store.sqlite)[0]?.lastError ?? null).toBeNull();
  });
});
