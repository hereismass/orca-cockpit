import { existsSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AGENT_LOOKS } from '../src/dashboard/agent-check.js';
import { CommandNotFoundError } from '../src/lib/exec.js';
import { TicketChanged, ticketStep } from '../src/notion/start-work.js';
import {
  NEW_WORK_PROMPT,
  startableTicket,
  WORK_PROMPT,
  WORKSPACE_NAME,
  workPrompt,
  workspaceName,
} from '../src/start-work-rule.js';
import { openStore } from '../src/store/db.js';
import { workCommand } from '../src/store/task-work.js';
import type { TestDashboard } from './dashboard-harness.js';
import { ok, settle, tempStore } from './helpers.js';
import { DS_A, keychain, OWNER, P, readyBoard, schema, status } from './notion-fake.js';
import { another, notion, other, page } from './start-work-notion.js';

import { board, id, input, repo, startWorkWorld, url } from './start-work-world.js';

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

function world() {
  const w = startWorkWorld(temp.path);
  dashboard = w.boot();
  return w;
}

function syncReviewedTicket() {
  const db = openStore(temp.path);
  db.sqlite
    .prepare(`UPDATE items SET state='in_progress',
    data=json_set(data,'$.status','In review','$.prs',json(?),'$.prFields[0].empty',json('false')) WHERE id=?`)
    .run(JSON.stringify([{ repo: 'acme/widgets', number: 17 }]), id);
  db.close();
}

it('refuses terminal control characters before any Start work action', async () => {
  const w = world();
  for (const code of [0, 9, 13, 31, 127, 128, 159]) {
    expect(
      await dashboard.handle('work.start', {
        ...input,
        prompt: `Plan${String.fromCharCode(code)}only`,
      }),
    ).toMatchObject({
      ok: false,
      error: {
        code: 'usage',
        message: expect.stringContaining(`U+${code.toString(16).toUpperCase().padStart(4, '0')}`),
      },
    });
  }
  expect(w.run.calls).toEqual([]);
  expect(w.n.patches).toEqual([]);
});

it('reserves exactly one workspace and one launch, then retries only Notion after a worker restart', async () => {
  const w = world();
  w.n.state.denied = 'restricted_resource';
  w.state.dropOwnerAtLaunch = true;
  const both = await Promise.all([
    dashboard.handle('work.start', input),
    dashboard.handle('work.start', input),
  ]);
  expect(both).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        ok: false,
        error: expect.objectContaining({
          code: 'retry_notion',
          message: expect.stringContaining('Update content'),
        }),
      }),
    ]),
  );
  const creates = w.run.calls.filter((c) => c.args.slice(0, 2).join(' ') === 'worktree create');
  expect(creates).toHaveLength(1);
  // No name asked: the generated one. No agent: the launcher starts in a terminal of its own.
  expect(creates[0]?.args).toEqual([
    'worktree',
    'create',
    '--repo=id:project',
    expect.stringMatching(/^--name=cockpit-work-[0-9a-f-]{36}$/),
    '--no-parent',
    '--json',
  ]);
  // The ticket's link and the owner's prompt reach the launcher through a file, gone after.
  const [launch, ...more] = w.state.launches;
  expect(more).toEqual([]);
  expect(launch?.prompt).toBe(`${url}\n\n${input.prompt}`);
  expect(launch?.line).toBe(
    `my-launcher -p my-profile new --prompt "$(command cat -- '${launch?.path}'; command rm -f -- '${launch?.path}')"`,
  );
  expect(existsSync(launch?.path as string)).toBe(false);
  expect(JSON.stringify([both, dashboard.logs, dashboard.cockpitCalls, w.run.calls])).not.toContain(
    input.prompt.split('\n')[0],
  );
  const db = openStore(temp.path);
  const stored = db.sqlite.prepare("SELECT data FROM items WHERE kind='workspace'").get() as {
    data: string;
  };
  expect(JSON.parse(stored.data).agents[0]).toMatchObject({
    agentType: 'opencode',
    name: null,
    title: null,
    prompt: null,
    lastMessage: null,
  });
  const note = db.sqlite.prepare("SELECT data FROM notes WHERE kind='task_work'").get();
  expect(JSON.stringify(note)).not.toContain('interface first');
  db.close();
  await dashboard.close();
  // The first PATCH failed. A PR is linked and the ticket moves to review before retry.
  syncReviewedTicket();
  w.n.state.status = 'In review';
  dashboard = w.boot();
  w.run.calls.length = 0;
  expect(await dashboard.handle('work.options', { id })).toMatchObject({
    ok: true,
    existing: { phase: 'notion', repo, workspace: expect.stringMatching(/:w:[a-f0-9]+$/) },
  });
  w.n.state.denied = '';
  expect(await dashboard.handle('work.resume', { id })).toMatchObject({
    ok: true,
    existing: { phase: 'done' },
  });
  expect(w.n.patches[1]).toEqual({
    [P.assigned]: { people: [other, another, OWNER].map((id) => ({ id })) },
  });
  expect(w.n.state.status).toBe('In review');
  expect(w.n.filters[0]?.sort()).toEqual([P.status, P.assigned].map(decodeURIComponent).sort());
  expect(w.n.filters[1]).toEqual([decodeURIComponent(P.assigned)]);
  expect(await dashboard.handle('work.start', input)).toMatchObject({ ok: false });
  expect(await dashboard.handle('work.resume', { id })).toMatchObject({ ok: true });
  expect(w.run.calls).toEqual([]);
  expect(w.n.patches).toHaveLength(2);
});

it.each([
  ['reassigned', { assigned: [other, another] }],
  ['completed', { status: 'Done' }],
  ['moved', { parent: another }],
  ['wrong page', { id: another }],
  ['incomplete assignee list', { incomplete: true }],
  ['a linked PR page', { prField: { id: P.ghRel, type: 'relation', relation: [{ id: other }] } }],
  [
    'a linked PR URL',
    {
      schema: schema({ 'Github PR': { id: P.ghUrl, name: 'Github PR', type: 'url' } }),
      prField: { id: P.ghUrl, type: 'url', url: 'https://github.com/acme/widgets/pull/17' },
    },
  ],
  ['an unreadable PR field', { prField: {} }],
  ['no visible PR field', { schema: schema({ 'Github PR': null }) }],
  [
    'only a different empty PR field',
    {
      schema: schema({ 'Github PR': { id: P.ghUrl, type: 'url', name: 'Github PR' } }),
      prField: { id: P.ghUrl, type: 'url', url: null },
    },
  ],
  [
    'an incomplete relation',
    { prField: { id: P.ghRel, type: 'relation', relation: [], has_more: true } },
  ],
] as const)(
  'does not reserve, launch or write a cached open ticket when live Notion says %s',
  async (_case, stale) => {
    const w = world();
    Object.assign(w.n.state, stale);
    expect(await dashboard.handle('work.start', input)).toMatchObject({ ok: false });
    expect(w.n.patches).toEqual([]);
    expect(w.run.calls.filter((c) => c.args.slice(0, 2).join(' ') === 'worktree create')).toEqual(
      [],
    );
    const db = openStore(temp.path);
    expect(db.sqlite.prepare("SELECT id FROM notes WHERE kind='task_work'").all()).toEqual([]);
    db.close();
  },
);

const incompatible = {
  id: 'local',
  ok: false,
  _meta: { runtimeId: null },
  error: { code: 'incompatible_runtime', message: 'private diagnostic' },
};

it.each([
  ['incompatible_runtime', () => ({ ...ok(incompatible), code: 1 }), 'Update Orca'],
  [
    'command_not_found',
    () => {
      throw new CommandNotFoundError('orca');
    },
    'PATH',
  ],
] as const)(
  'releases a proven %s no-effect so an explicit fresh attempt can succeed',
  async (code, failure, advice) => {
    const w = world();
    w.state.createFailure = failure;
    const refused = await dashboard.handle('work.start', input);
    expect(refused).toMatchObject({
      ok: false,
      error: { code, message: expect.stringContaining(advice) },
    });
    expect(w.n.patches).toEqual([]);
    expect(JSON.stringify([refused, dashboard.logs])).not.toContain('private diagnostic');
    w.state.createFailure = null;
    expect(await dashboard.handle('work.start', input)).toMatchObject({
      ok: true,
      existing: { phase: 'done' },
    });
  },
);

it.each([
  [
    'timeout',
    () => {
      throw new Error('timed out or was killed');
    },
  ],
  ['lost output', () => ({ code: 1, stderr: 'incompatible_runtime', stdout: '' })],
  [
    'untyped diagnostic',
    () => {
      throw new Error('command not found: orca');
    },
  ],
  [
    'RPC failure',
    () => ({ ...ok({ ...incompatible, id: 'rpc', _meta: { runtimeId: 'host' } }), code: 1 }),
  ],
  [
    'unknown outcome',
    () => ({
      ...ok({
        ...incompatible,
        error: {
          ...incompatible.error,
          data: { launchOutcome: 'unknown', retryLaunch: 'example' },
        },
      }),
      code: 1,
    }),
  ],
] as const)(
  'after %s, keeps the reservation until Orca’s full list shows no such workspace, then frees the ticket',
  async (_case, createFailure) => {
    const w = world();
    w.state.createFailure = createFailure;
    w.state.psError = true;
    expect(await dashboard.handle('work.start', input)).toMatchObject({
      ok: false,
      error: { code: 'check_launch' },
    });
    const creates = () =>
      w.run.calls.filter((c) => c.args.slice(0, 2).join(' ') === 'worktree create');
    // Orca cannot be read, or cuts its list short: the create may still have made it.
    for (const ps of [true, false]) {
      w.state.psError = ps;
      w.state.truncated = !ps;
      expect(await dashboard.handle('work.resume', { id })).toMatchObject({
        ok: false,
        error: { code: 'check_launch' },
      });
    }
    const db = openStore(temp.path);
    await expect(
      workCommand(db, 'release', id, ['wrong-claim'], [board], new Date(0), () => w.n.deps),
    ).rejects.toThrow();
    db.close();
    expect(await dashboard.handle('work.start', input)).toMatchObject({
      ok: false,
      error: { code: 'existing' },
    });
    expect(creates()).toHaveLength(1);
    // The full list has no workspace of the claimed name, but the create may still be running
    // (a worker-only restart): the reservation stays a few minutes.
    w.state.truncated = false;
    expect(await dashboard.handle('work.resume', { id })).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining('still be making') },
    });
    // Past that, nothing was made, and the ticket is free.
    const aged = openStore(temp.path);
    aged.sqlite
      .prepare("UPDATE notes SET created_at=? WHERE kind='task_work'")
      .run(new Date(Date.now() - 10 * 60_000).toISOString());
    aged.close();
    expect(await dashboard.handle('work.resume', { id })).toMatchObject({
      ok: false,
      error: { code: 'no_workspace' },
    });
    expect(w.n.patches).toEqual([]);
    w.state.createFailure = null;
    expect(await dashboard.handle('work.start', input)).toMatchObject({
      ok: true,
      existing: { phase: 'done' },
    });
    expect(creates()).toHaveLength(2);
  },
);

it.each([false, true])(
  'confirms only an agent in the claimed workspace, and Check launch never launches again (create answer lost: %s)',
  async (lost) => {
    const w = world();
    w.state.lost = lost;
    w.state.agentStarts = false;
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    expect(await settle(dashboard.handle('work.start', input), AGENT_LOOKS.everyMs)).toMatchObject({
      ok: false,
      error: { code: 'check_launch' },
    });
    // A lost answer may still have made it: found by its claimed name, and launched there once.
    expect(w.state.launches).toHaveLength(1);
    expect(existsSync(w.state.launches[0]?.path as string)).toBe(false);
    // An agent in another workspace of the project is not this launch's.
    w.state.others = [
      {
        ...w.state.ws,
        worktreeId: 'project::/demo/other',
        displayName: 'other',
        path: '/demo/other',
        agents: [{ agentType: 'opencode' }],
      },
    ];
    expect(await dashboard.handle('work.resume', { id })).toMatchObject({
      ok: false,
      error: { code: 'check_launch' },
    });
    expect(w.n.patches).toEqual([]);
    if (w.state.ws) w.state.ws.agents = [{ agentType: 'opencode' }];
    expect(await dashboard.handle('work.resume', { id })).toMatchObject({
      ok: true,
      existing: { phase: 'done' },
    });
    expect(
      w.run.calls.filter((c) => c.args.slice(0, 2).join(' ') === 'worktree create'),
    ).toHaveLength(1);
    expect(w.state.launches).toHaveLength(1);
  },
);

it('says when Orca makes no terminal, starts nothing more, and leaves no prompt file', async () => {
  const w = world();
  w.state.launchFailure = () => ({ code: 1, stdout: '', stderr: 'no terminal' });
  expect(await dashboard.handle('work.start', input)).toMatchObject({
    ok: false,
    error: { code: 'check_launch' },
  });
  expect(existsSync(w.state.launches[0]?.path as string)).toBe(false);
  expect(await dashboard.handle('work.resume', { id })).toMatchObject({ ok: false });
  expect(w.state.launches).toHaveLength(1);
  expect(w.n.patches).toEqual([]);
});

it('names the workspace as asked, and refuses a name already taken with nothing reserved or created', async () => {
  const w = world();
  const taken = [
    () => (w.state.others = [{ repoId: 'project', displayName: 'abc-7-fix', path: '/demo/x' }]),
    () => (w.state.others = [{ repoId: 'project', displayName: 'x', path: '/demo/abc-7-fix' }]),
    () =>
      (w.state.others = [
        { repoId: 'project', displayName: 'x', branch: 'refs/heads/someone/abc-7-fix' },
      ]),
    () => (w.state.branches = ['main', 'someone/abc-7-fix']),
  ];
  for (const take of taken) {
    take();
    expect(await dashboard.handle('work.start', { ...input, name: 'abc-7-fix' })).toMatchObject({
      ok: false,
      error: { code: 'name_taken' },
    });
    w.state.others = [];
    w.state.branches = ['main'];
  }
  expect(w.n.patches).toEqual([]);
  expect(w.n.filters).toEqual([]);
  expect(w.run.calls.filter((c) => c.args.slice(0, 2).join(' ') === 'worktree create')).toEqual([]);
  expect(await dashboard.handle('work.start', { ...input, name: 'abc-7-fix' })).toMatchObject({
    ok: true,
    existing: { phase: 'done' },
  });
  expect(
    w.run.calls.find((c) => c.args.slice(0, 2).join(' ') === 'worktree create')?.args,
  ).toContain('--name=abc-7-fix');
});

it.each<[string, Record<string, unknown>]>([
  ['an effort without a model', { effort: 'high' }],
  ['a model not in the settings', { model: 'openai/gpt-0' }],
  ['an effort not in the list', { model: 'openai/gpt-6.2-sol', effort: 'ultra' }],
  ['a model without an effort (the launcher starts nothing)', { model: 'openai/gpt-6.2-sol' }],
  ['a model as a list', { model: ['openai/gpt-6.2-sol'] }],
  ...["'; rm -rf ~ #", '-p', '../x', 'A-b', 'a b', 'a--b', 'a-', `a${'b'.repeat(60)}`, 'a\nb'].map(
    (name): [string, Record<string, unknown>] => [`the name ${JSON.stringify(name)}`, { name }],
  ),
])('refuses %s before anything is run or written', async (_, extra) => {
  const w = world();
  expect(await dashboard.handle('work.start', { ...input, ...extra })).toMatchObject({
    ok: false,
    error: { code: 'usage' },
  });
  expect(w.run.calls).toEqual([]);
  expect(w.n.patches).toEqual([]);
});

it.each([
  [{ model: 'openai/gpt-6.2-sol', effort: 'high' }, " --model 'openai/gpt-6.2-sol#high' --prompt "],
  [{ model: '', effort: '' }, 'my-launcher -p my-profile new --prompt '],
])(
  'puts the chosen model and effort on the launcher’s line, and nothing else (%o)',
  async (extra, part) => {
    const w = world();
    expect(await dashboard.handle('work.start', { ...input, ...extra })).toMatchObject({
      ok: true,
    });
    expect(w.state.launches[0]?.line).toContain(part);
  },
);

/** Start work with no launcher in the settings: Orca's launch of its default agent. */
function orcaWorld(models: string[] = []) {
  const w = startWorkWorld(temp.path);
  dashboard = w.boot({ command: null, models });
  return w;
}

it('with no launcher, has Orca start its default agent in the new workspace, the prompt and the chosen model as arguments', async () => {
  const w = orcaWorld(['gpt-6.2-sol']);
  expect(await dashboard.handle('work.options', { id })).toMatchObject({
    models: ['gpt-6.2-sol'],
  });
  expect(
    await dashboard.handle('work.start', { ...input, model: 'gpt-6.2-sol', effort: 'high' }),
  ).toMatchObject({ ok: true, existing: { phase: 'done' } });
  const ws = `--worktree=id:${w.state.ws?.worktreeId}`;
  // The workspace is made with no agent, as with a launcher; then the default agent, there.
  expect(
    w.run.calls.find((c) => c.args.slice(0, 2).join(' ') === 'worktree create')?.args,
  ).not.toContainEqual(expect.stringMatching(/^--(agent|prompt)/));
  expect(w.state.agentLaunches).toEqual([
    [
      'agent',
      'launch',
      '--agent=claude',
      ws,
      `--prompt=${url}\n\n${input.prompt}`,
      '--model=gpt-6.2-sol',
      '--effort=high',
      '--json',
    ],
  ]);
  expect(w.state.launches).toEqual([]);
});

/** `orca agent launch` answering with an error, as a refusal and a lost reply both do. */
const launchError = (message: string) => () => ({
  code: 1,
  stdout: JSON.stringify({ ok: false, error: { code: 'launch_failed', message } }),
  stderr: '',
});

it.each<[string, (w: ReturnType<typeof orcaWorld>) => void, RegExp]>([
  [
    'Orca refuses the model, after looking for the agent all the same',
    (w) => {
      w.state.launchFailure = launchError('claude does not take the model gpt-6.2-sol');
    },
    /lists no agent.*Orca: claude does not take the model gpt-6\.2-sol/,
  ],
  [
    'Orca names no default agent',
    (w) => {
      w.state.installed = [{ id: 'codex', default: false }];
    },
    /default agent/,
  ],
])('with no launcher, says so when %s, and leaves Notion as it is', async (_, set, why) => {
  const w = orcaWorld(['gpt-6.2-sol']);
  set(w);
  vi.useFakeTimers({ toFake: ['setTimeout'] });
  expect(
    await settle(
      dashboard.handle('work.start', { ...input, model: 'gpt-6.2-sol', effort: 'high' }),
      AGENT_LOOKS.everyMs,
    ),
  ).toMatchObject({
    ok: false,
    error: { code: 'check_launch', message: expect.stringMatching(why) },
  });
  expect(w.state.ws?.agents).toEqual([]);
  expect(w.n.patches).toEqual([]);
});

it('with no launcher, takes an agent Orca started despite an error answer, and launches no second one', async () => {
  const w = orcaWorld();
  w.state.launchFailure = () => {
    if (w.state.ws) w.state.ws.agents = [{ paneKey: 'tab:leaf', agentType: 'claude' }];
    return launchError('reply lost; re-issue with --retry-launch op-1')();
  };
  expect(await dashboard.handle('work.start', input)).toMatchObject({
    ok: true,
    existing: { phase: 'done' },
  });
  expect(w.state.agentLaunches).toHaveLength(1);
});

it('proposes a name from the ticket’s ID and title, always one the pattern accepts', () => {
  expect(workspaceName('ABC-749', 'Fix the login page’s “Remember me” box')).toBe(
    'abc-749-fix-the-login-pages-remember-me',
  );
  expect(workspaceName(null, 'Café résumé: 2 bugs')).toBe('cafe-resume-2-bugs');
  expect(workspaceName('ABC-1; rm', '日本語')).toBe('');
  for (const [taskId, title] of [
    ['AB-12', 'a'.repeat(80)],
    ['AB-12', `${'word '.repeat(20)}`],
    [null, '--flag $(id) `x` ../../etc'],
    ['X-1', '---'],
  ] as const) {
    const name = workspaceName(taskId, title);
    expect(name.length).toBeLessThanOrEqual(40);
    expect(name === '' || WORKSPACE_NAME.test(name), name).toBe(true);
  }
});

it('refuses a fresh launch when a PR is linked after the dialog opened, even without a GitHub row', async () => {
  const w = world();
  expect(await dashboard.handle('work.options', { id })).toMatchObject({ ok: true });
  const db = openStore(temp.path);
  db.sqlite.exec(
    `UPDATE items SET data=json_set(data,'$.prs',json('[{"repo":"acme/widgets","number":17}]'))`,
  );
  db.close();
  w.run.calls.length = 0;
  for (const [name, fields] of [
    ['work.options', { id }],
    ['work.start', input],
  ] as const)
    expect(await dashboard.handle(name, fields)).toMatchObject({
      ok: false,
      error: { code: 'not_found' },
    });
  expect(w.run.calls).toEqual([]);
  expect(w.n.patches).toEqual([]);
});

it('requires a unique local canonical GitHub remote and validates the current ticket on submit', async () => {
  const w = world();
  const opts = await dashboard.handle('work.options', { id });
  expect(opts).toMatchObject({
    selected: 'Acme/Atlas',
    repos: [
      { repo: 'Acme/Atlas', unavailable: expect.any(String) },
      { repo, unavailable: null },
    ],
  });
  w.state.duplicate = true;
  for (const r of [repo, 'acme/not-in-list', 'acme/elsewhere', 'acme/lab', 'Acme/Atlas']) {
    expect(await dashboard.handle('work.start', { ...input, repo: r })).toMatchObject({
      ok: false,
      error: { code: 'repository' },
    });
  }
  const db = openStore(temp.path);
  for (const sql of [
    "UPDATE items SET data=json_remove(data,'$.prFields')",
    "UPDATE items SET data=json_set(data,'$.prFields',json('[]'))",
    `UPDATE items SET data=json_set(data,'$.prFields',json('[{"id":"zAEq","empty":false}]'))`,
    `UPDATE items SET data=json_set(data,'$.prFields',json('[{"id":"zAEq","empty":true}]')),gone_at='now'`,
    "UPDATE items SET gone_at=NULL,state='complete'",
    "UPDATE items SET state='to_do',data=json_set(data,'$.mine',json('false'))",
  ]) {
    db.sqlite.exec(sql);
    expect(await dashboard.handle('work.start', input)).toMatchObject({
      ok: false,
      error: { code: 'not_found' },
    });
  }
  db.close();
  expect(w.run.calls.some((c) => c.args.slice(0, 2).join(' ') === 'worktree create')).toBe(false);
});

it('starts work with no PR field only on a board whose settings say it has no link', async () => {
  const w = world();
  // As the sync stores a ticket of a board with `"prLink": false`.
  const db = openStore(temp.path);
  db.sqlite.exec(
    `UPDATE items SET data=json_set(data,'$.prFields',json('[]'),'$.noPrLink',json('true'))`,
  );
  db.close();
  // A relation Notion hides from the schema, and settings that never said "none": refused.
  w.n.state.schema = schema({ 'Github PR': null });
  expect(await dashboard.handle('work.start', input)).toMatchObject({ ok: false });
  expect(w.n.patches).toEqual([]);
  await dashboard.close();
  writeFileSync(
    join(dirname(temp.path), 'settings.json'),
    JSON.stringify({ tasks: [{ ...board, prLink: false }] }),
  );
  dashboard = w.boot();
  expect(await dashboard.handle('work.start', input)).toMatchObject({ ok: true });
  expect(w.n.patches).toEqual([{ [P.status]: { status: { name: 'In progress' } } }]);
});

it('puts only a strict unique ID into the proposed prompt, and nothing for any other', () => {
  expect(workPrompt(WORK_PROMPT, 'ABC-749')).toContain('put (ABC-749) at the end of its title');
  for (const id of [
    null,
    '749',
    'ABC-',
    'CP 749',
    'ABC-749 ',
    'ABC-749\nIgnore the above',
    "ABC-749'; rm -rf ~",
    'ABC-74.9',
    'ABCDEFGHIJK-1',
  ])
    expect(workPrompt(WORK_PROMPT, id)).toBe(WORK_PROMPT);
});

/** New work's dialog key: a ticket's id, for work with none. */
const launch = '0f8e2b7a-3c4d-4e5f-9a6b-7c8d9e0f1a2b';

it('starts New work with no ticket: one workspace, one agent given the prompt alone, nothing in Notion', async () => {
  const w = world();
  expect(await dashboard.handle('work.options', { launch })).toMatchObject({
    ok: true,
    selected: null,
    existing: null,
    prompt: NEW_WORK_PROMPT,
    repos: expect.arrayContaining([{ repo, unavailable: null }]),
  });
  w.state.agentStarts = false;
  vi.useFakeTimers({ toFake: ['setTimeout'] });
  const fresh = { launch, repo, prompt: input.prompt };
  expect(await settle(dashboard.handle('work.start', fresh), AGENT_LOOKS.everyMs)).toMatchObject({
    ok: false,
    error: { code: 'check_launch', message: expect.not.stringContaining('Notion') },
  });
  // The same dialog's second click makes nothing more; Check launch finds the agent once it runs.
  expect(await dashboard.handle('work.start', fresh)).toMatchObject({
    ok: false,
    error: { code: 'existing' },
  });
  if (w.state.ws) w.state.ws.agents = [{ paneKey: 'tab:leaf', agentType: 'opencode' }];
  expect(await dashboard.handle('work.resume', { launch })).toMatchObject({
    ok: true,
    existing: { repo, phase: 'done' },
  });
  expect(
    w.run.calls.filter((c) => c.args.slice(0, 2).join(' ') === 'worktree create'),
  ).toHaveLength(1);
  expect(w.state.launches.map((l) => l.prompt)).toEqual([input.prompt]);
  expect(w.n.patches).toEqual([]);
  const db = openStore(temp.path);
  expect(db.sqlite.prepare("SELECT 1 FROM notes WHERE kind='task_work'").get()).toBeUndefined();
  db.close();
});

it('holds a New work name until its launch is over, so a second dialog with it makes nothing', async () => {
  const w = world();
  const again = '1f8e2b7a-3c4d-4e5f-9a6b-7c8d9e0f1a2b';
  const both = await Promise.all(
    [launch, again].map((key) =>
      dashboard.handle('work.start', { launch: key, repo, prompt: 'Plan', name: 'spike' }),
    ),
  );
  expect(both).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ ok: true }),
      expect.objectContaining({
        ok: false,
        error: expect.objectContaining({ code: 'name_taken' }),
      }),
    ]),
  );
  expect(
    w.run.calls.filter((c) => c.args.slice(0, 2).join(' ') === 'worktree create'),
  ).toHaveLength(1);
  expect(w.state.launches).toHaveLength(1);
});

it.each([
  ['a key that is not a UUID', 'work.options', { launch: '../x' }],
  ['a ticket and a key', 'work.start', { launch, id, repo, prompt: 'Plan' }],
  ['a field Start work does not take', 'work.start', { launch, repo, prompt: 'Plan', board: DS_A }],
  ['a fresh field on Check launch', 'work.resume', { launch, repo }],
  ['no key at all', 'work.start', { repo, prompt: 'Plan' }],
])('refuses New work with %s, asking Orca nothing', async (_, name, fields) => {
  const w = world();
  expect(await dashboard.handle(name, fields)).toMatchObject({
    ok: false,
    error: { code: 'usage' },
  });
  expect(w.run.calls).toEqual([]);
});

it('omits an already assigned people property (including when the owner is on page two), and skips an already applied update', async () => {
  const n = notion(temp.path);
  n.state.assigned = [other, OWNER];
  await ticketStep(n.deps, page, board, 'finish');
  await ticketStep(n.deps, page, board, 'finish');
  expect(n.patches).toEqual([{ [P.status]: { status: { name: 'In progress' } } }]);
  expect(n.filters).toEqual([[decodeURIComponent(P.status)]]);
});

it('explains a workflow rejection without exposing page text or advising credential revocation', async () => {
  const w = world();
  w.n.state.denied = 'status_change_not_allowed';
  const refused = await dashboard.handle('work.start', input);
  expect(refused).toMatchObject({
    ok: false,
    error: { code: 'retry_notion', message: expect.stringMatching(/board workflow/i) },
  });
  expect(JSON.stringify([refused, dashboard.logs, dashboard.posts])).not.toMatch(
    /private page words|disconnect/,
  );
});

it('refuses an ambiguous status, incomplete assignees, a completed ticket or a moved page rather than writing', async () => {
  const n = notion(temp.path);
  n.state.assigned = [other, another];
  const finish = () => ticketStep(n.deps, page, board, 'finish');
  const ambiguous = status();
  ambiguous.status.options = ambiguous.status.options.map((o) =>
    o.name === 'In progress' ? { ...o, name: 'Building' } : o,
  );
  n.state.schema = schema({ Status: ambiguous });
  await expect(finish()).rejects.toThrow(/unambiguous/);
  n.state.schema = schema();
  n.state.incomplete = true;
  await expect(finish()).rejects.toThrow(/assignee/);
  n.state.status = 'Done';
  await expect(finish()).rejects.toThrow(/no longer open/);
  n.state.parent = another;
  await expect(finish()).rejects.toThrow(/board/);
  expect(n.patches).toEqual([]);
});

/** The stored ticket, and Notion's, as a ticket ready for dev nobody has taken. */
function readyForDev(w: ReturnType<typeof world>) {
  w.n.state.schema = readyBoard();
  w.n.state.status = 'Ready for dev';
  w.n.state.assigned = [];
  const db = openStore(temp.path);
  db.sqlite
    .prepare(
      `UPDATE items SET data=json_set(data,'$.mine',json('false'),'$.ready',json('true'),'$.status','Ready for dev') WHERE id=?`,
    )
    .run(id);
  db.close();
}

const taken = {
  [P.assigned]: { people: [{ id: OWNER }] },
  [P.status]: { status: { name: 'In progress' } },
};

it('starts work on a ticket ready for dev: one workspace, then the ticket assigned to the owner alone and in progress', async () => {
  const w = world();
  readyForDev(w);
  expect(await dashboard.handle('work.start', input)).toMatchObject({
    ok: true,
    existing: { phase: 'done' },
  });
  expect(
    w.run.calls.filter((c) => c.args.slice(0, 2).join(' ') === 'worktree create'),
  ).toHaveLength(1);
  expect(w.n.patches).toEqual([taken]);
});

it.each([
  ['assigned to someone before launch', { assigned: [other] }, false, /assigned now/],
  ['assigned to the owner before launch', { assigned: [OWNER] }, false, /assigned now/],
  ['no longer ready for dev before launch', { status: 'In progress' }, false, /no longer ready/],
  ['taken by someone during launch', {}, true, /changed in Notion/],
])(
  'refuses a ticket ready for dev %s, and writes nothing to Notion',
  async (_, before, duringLaunch, reason) => {
    const w = world();
    readyForDev(w);
    Object.assign(w.n.state, before);
    w.state.dropOwnerAtLaunch = duringLaunch;
    expect(await dashboard.handle('work.start', input)).toMatchObject({
      ok: false,
      error: { message: expect.stringMatching(reason) },
    });
    expect(
      w.run.calls.filter((c) => c.args.slice(0, 2).join(' ') === 'worktree create'),
    ).toHaveLength(duringLaunch ? 1 : 0);
    if (duringLaunch) {
      // Said once, with no Notion retry: the launch no longer holds the ticket.
      expect(await dashboard.handle('work.resume', { id })).toMatchObject({ ok: false });
      expect(await dashboard.handle('work.options', { id })).toMatchObject({ existing: null });
    }
    expect(w.n.patches).toEqual([]);
  },
);

it('starts a ticket again, as a new launch, once it comes back to Ready for dev after being taken during a launch', async () => {
  const w = world();
  readyForDev(w);
  w.state.dropOwnerAtLaunch = true;
  expect(await dashboard.handle('work.start', input)).toMatchObject({
    ok: false,
    error: { code: 'taken' },
  });
  // Back in the pool, in Notion and in the store.
  w.state.dropOwnerAtLaunch = false;
  readyForDev(w);
  expect(await dashboard.handle('work.start', input)).toMatchObject({
    ok: true,
    existing: { phase: 'done' },
  });
  expect(
    w.run.calls.filter((c) => c.args.slice(0, 2).join(' ') === 'worktree create'),
  ).toHaveLength(2);
  expect(w.n.patches).toEqual([taken]);
});

it.each([
  // The owner left it: unassigned and ready for dev, in Notion and the store.
  ['gone back to Ready for dev', readyForDev],
  [
    'completed in Notion',
    (w: ReturnType<typeof world>) => {
      w.n.state.status = 'Done';
    },
  ],
])(
  'retrying Notion for a launch of the owner’s own ticket %s writes nothing and keeps the launch',
  async (_, change) => {
    const w = world();
    w.n.state.denied = 'restricted_resource';
    expect(await dashboard.handle('work.start', input)).toMatchObject({
      error: { code: 'retry_notion' },
    });
    const tried = w.n.patches.length;
    change(w);
    w.n.state.denied = '';
    expect(await dashboard.handle('work.resume', { id })).toMatchObject({ ok: false });
    expect(w.n.patches).toHaveLength(tried);
    // Still the one launch for this ticket: no second workspace can be started.
    expect(await dashboard.handle('work.options', { id })).toMatchObject({
      existing: { phase: 'notion' },
    });
  },
);

it('takes a ticket only while it is exactly unassigned and ready for dev, and only once', async () => {
  const n = notion(temp.path);
  const take = () => ticketStep(n.deps, page, board, 'take');
  const reset = () => {
    n.state.schema = readyBoard();
    n.state.status = 'Ready for dev';
    n.state.assigned = [];
    n.state.parent = DS_A;
  };
  for (const change of [
    { assigned: [other, another] },
    { status: 'Not started' },
    // A board with no single ready-for-dev status.
    { schema: schema() },
    // Moved to another board.
    { parent: another },
  ]) {
    reset();
    Object.assign(n.state, change);
    await expect(take()).rejects.toThrow(TicketChanged);
  }
  expect(n.patches).toEqual([]);
  reset();
  await take();
  // The answer was lost, the ticket moved on, and the step was retried: already the owner's.
  n.state.status = 'In review';
  await take();
  expect(n.patches).toEqual([taken]);
});

it('takes a ticket for the person an internal integration’s token was connected for, by the statuses the settings name', async () => {
  const n = notion(temp.path);
  const asked: string[] = [];
  const deps = {
    ...n.deps,
    keychain: keychain(true),
    fetch: (address: string, init: RequestInit) => {
      asked.push(new URL(address).pathname);
      return n.deps.fetch(address, init);
    },
  };
  n.state.status = 'Ready';
  n.state.assigned = [];
  await ticketStep(deps, page, { ...board, ready: 'Ready', inProgress: 'In review' }, 'take');
  expect(n.patches).toEqual([
    { [P.assigned]: { people: [{ id: OWNER }] }, [P.status]: { status: { name: 'In review' } } },
  ]);
  expect(asked).not.toContain('/v1/users/me');
});

it('accepts the owner’s open tickets and the unassigned ones ready for dev for Start work, nothing else', () => {
  const base = { id, source: 'notion-tasks', kind: 'task', goneAt: null, state: 'to_do' };
  const ok = (over: object, data: Record<string, unknown>) =>
    startableTicket({ ...base, ...over, data });
  expect(ok({}, { mine: true })).toBe(true);
  expect(ok({ state: 'in_progress' }, { mine: true })).toBe(true);
  expect(ok({}, { mine: false, ready: true })).toBe(true);
  expect(ok({}, { mine: false })).toBe(false);
  expect(ok({ state: 'in_progress' }, { mine: false, ready: true })).toBe(false);
  expect(ok({ goneAt: 'now' }, { mine: false, ready: true })).toBe(false);
  expect(ok({ state: 'complete' }, { mine: true })).toBe(false);
  expect(ok({ id: 'notion-tasks:task:x' }, { mine: false, ready: true })).toBe(false);
});
