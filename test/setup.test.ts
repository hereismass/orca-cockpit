import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BrowserKeys, browserKeysPath } from '../src/browser-keys.js';
import { main } from '../src/cli.js';
import type { RunResult } from '../src/lib/exec.js';
import { type Keychain, securityKeychain } from '../src/notion/keychain.js';
import { defaultSettings } from '../src/settings.js';
import type { Check } from '../src/setup/check.js';
import { editSettings } from '../src/setup/settings-file.js';
import { type Facts, nextStep, type StepId, setupSteps } from '../src/setup/steps.js';
import { fakeRunner, NO_TODOIST, ok, tempStore } from './helpers.js';
import {
  DS_A,
  DS_B,
  fakeNotion,
  keychain,
  NOW,
  type NotionFake,
  readyBoard,
} from './notion-fake.js';

const WORK = 'you@example.com';
const HOME = 'me@example.com';
const WAKE_ID = 'a1b2c3d4-0000-4000-8000-000000000001';
const CHAT_ID = 'a1b2c3d4-0000-4000-8000-000000000002';

let tmp: ReturnType<typeof tempStore>;
let settings: string;
let notion: NotionFake;
let notionKeychain: Keychain;
let todoistKeychain: Keychain;
/** Each run a millisecond later, as separate runs are: each backup gets its own name. */
let tick = 0;

beforeEach(() => {
  tmp = tempStore();
  settings = join(dirname(tmp.path), 'settings.json');
  notion = fakeNotion({ [DS_A]: { schema: readyBoard(), tasks: [] } });
  notionKeychain = { ...NO_TODOIST.keychain } as Keychain;
  todoistKeychain = { ...NO_TODOIST.keychain } as Keychain;
});
afterEach(() => tmp.cleanup());

/** A Keychain item that is there, whose value setup must never read. */
const present: Keychain = {
  read: async () => {
    throw new Error('setup status read a token');
  },
  exists: async () => true,
  write: async () => {},
  remove: async () => false,
};

/** Orca, gh and git as a Mac with everything installed answers; `orca` per its arguments. */
function world() {
  const answers: Record<string, RunResult> = {
    git: ok({}),
    gh: ok({}),
    'plugin list': ok({
      ok: true,
      result: { plugins: [{ pluginKey: 'local.cockpit', status: 'running' }] },
    }),
    'google status': ok({
      ok: true,
      result: {
        accounts: [
          { email: WORK, status: 'connected', services: [{ service: 'calendar', state: 'ready' }] },
          { email: HOME, status: 'connected', services: [] },
        ],
      },
    }),
    'calendar list': ok({
      ok: true,
      result: { calendars: [{ id: WORK, name: 'Work', primary: true, access: 'owner' }] },
    }),
    'agent installed': ok({ ok: true, result: { agents: [{ id: 'claude', default: true }] } }),
    'bot list': ok({
      ok: true,
      result: {
        bots: [
          { id: 'b1', name: 'Robo' },
          { id: 'b2', name: 'Other' },
        ],
      },
    }),
    'automations list': ok({
      ok: true,
      result: {
        automations: [
          { id: WAKE_ID, bot: { botId: 'b1', runsIn: 'chat' }, precheck: { command: 'x.sh' } },
          {
            id: CHAT_ID,
            bot: { botId: 'b1', runsIn: 'chat' },
            precheck: { command: '/usr/bin/false' },
          },
          { id: 'a4', bot: { botId: 'b1', runsIn: 'chat' }, precheck: null },
          { id: 'a5', bot: { botId: 'b1', runsIn: 'chat' }, precheck: { command: 'true' } },
          {
            id: 'a6',
            bot: { botId: 'b1', runsIn: 'new' },
            precheck: { command: '/usr/bin/false' },
          },
          { id: 'a2', bot: { botId: 'b2' } },
          { id: 'a3', bot: null },
        ],
      },
    }),
  };
  return fakeRunner((command, args) => {
    const a = answers[command === 'orca' ? args.slice(0, 2).join(' ') : command];
    if (a === undefined) throw new Error(`unexpected command in test: ${command} ${args}`);
    return a;
  });
}

async function cli(args: string[]) {
  let stdout = '';
  let stderr = '';
  const run = world();
  const at = new Date(NOW.getTime() + tick++);
  const code = await main(args, {
    stdout: (t) => {
      stdout += t;
    },
    stderr: (t) => {
      stderr += t;
    },
    env: { COCKPIT_DB: tmp.path },
    run,
    now: () => at,
    platform: 'darwin',
    node: '26.13.1',
    notion: { keychain: notionKeychain, fetch: notion.fetch, sleep: async () => {} },
    todoist: { ...NO_TODOIST, keychain: todoistKeychain },
  });
  return { code, stdout, stderr, json: () => JSON.parse(stdout), run };
}

const backups = () => readdirSync(dirname(settings)).filter((f) => f.includes('.backup-'));
const file = () => JSON.parse(readFileSync(settings, 'utf8'));

describe('cockpit setup writes', () => {
  it('makes a new file for a person who never ran setup, and writes nothing when run again', async () => {
    const args = [
      'setup',
      'google',
      '--calendar',
      `work:${WORK}`,
      '--mail',
      `personal:${HOME}:important`,
    ];
    expect((await cli(args)).json()).toMatchObject({ changed: true, backup: null });
    expect(file()).toEqual({
      calendars: [{ account: WORK, kind: 'work' }],
      mail: [{ account: HOME, kind: 'personal', rule: 'important' }],
    });
    expect((await cli(args)).json()).toMatchObject({ changed: false, backup: null, restart: null });
    expect(backups()).toEqual([]);

    // Chrome's tab reuse alone, on then off (the default, so no key), the lists left as they are.
    await cli(['setup', 'google', '--reuse-chrome-tabs', 'on']);
    expect(file()).toMatchObject({ calendars: [{ account: WORK }], reuseChromeTabs: true });
    await cli(['setup', 'google', '--reuse-chrome-tabs', 'off']);
    expect(file()).not.toHaveProperty('reuseChromeTabs');
    expect(file().mail).toHaveLength(1);
  });

  it('keeps the keys it does not manage as they are, and backs the file up once before writing', async () => {
    const before = {
      bot: { name: 'Robo', wake: ['orca', 'automations', 'run', 'a1'] },
      launch: { models: ['gpt-6.2-sol'] },
      tasks: [{ dataSource: DS_B, label: 'Beacon', kind: 'work', review: 'Peer review' }],
    };
    writeFileSync(settings, JSON.stringify(before));
    expect((await cli(['setup', 'launch', '--command', 'my-launcher new'])).code).toBe(0);
    expect(backups()).toHaveLength(1);
    expect(readFileSync(join(dirname(settings), backups()[0] as string), 'utf8')).toBe(
      JSON.stringify(before),
    );
    expect(file()).toEqual({
      ...before,
      launch: { models: ['gpt-6.2-sol'], command: ['my-launcher', 'new'] },
    });

    // A board changed by --add keeps its own names; one removed goes, alone.
    await cli([
      'setup',
      'notion',
      '--add',
      DS_B,
      '--repository',
      'acme/widgets',
      '--name',
      'prLink=false',
    ]);
    await cli(['setup', 'notion', '--add', DS_A, '--label', 'Atlas', '--kind', 'work']);
    await cli(['setup', 'notion', '--remove', DS_A]);
    expect(file().tasks).toEqual([
      { ...before.tasks[0], repository: 'acme/widgets', prLink: false },
    ]);
  });

  it('finds a board written without dashes, and refuses to remove one that is not there', async () => {
    writeFileSync(
      settings,
      JSON.stringify({ tasks: [{ dataSource: DS_B.replace(/-/g, ''), label: 'B', kind: 'work' }] }),
    );
    const missing = await cli(['setup', 'notion', '--remove', DS_A, '--json']);
    expect(missing.code).toBe(2);
    expect(missing.json().error.message).toMatch(/no board/);
    expect((await cli(['setup', 'notion', '--remove', DS_B])).json()).toMatchObject({
      changed: true,
    });
    expect(file()).toEqual({});
  });

  it.each([
    ['an account that is not an address', ['setup', 'google', '--calendar', 'work:not-an-address']],
    ['a launcher word a shell would read', ['setup', 'launch', '--command', 'acme $(rm)']],
    ['a model that is not an id', ['setup', 'launch', '--model', "gpt'; rm"]],
    [
      'a repository that is not owner/name',
      ['setup', 'notion', '--add', DS_A, '--label', 'A', '--kind', 'work', '--repository', 'x'],
    ],
    [
      'a link that is not https',
      ['setup', 'action', '--add', 'link', '--label', 'A', '--url', 'http://a.example'],
    ],
    [
      'an agent action’s model not in launch.models',
      [
        'setup',
        'action',
        '--add',
        'agent',
        '--label',
        'A',
        '--project',
        'w',
        '--prompt',
        'x',
        '--model',
        'gpt-x',
      ],
    ],
    [
      'a label with a control character',
      ['setup', 'notion', '--add', DS_A, '--label', 'A\u001b[31m', '--kind', 'work'],
    ],
  ])('refuses %s with the parser’s message, writing nothing', async (_, args) => {
    writeFileSync(settings, JSON.stringify({ syncEvery: '5m' }));
    const r = await cli([...args, '--json']);
    expect(r.code).not.toBe(0);
    expect(r.json().error.message).toMatch(/settings file .*nothing was written/);
    expect(readFileSync(settings, 'utf8')).toBe(JSON.stringify({ syncEvery: '5m' }));
    expect(backups()).toEqual([]);
  });

  it('adds and removes a work action, each kind with its own flags, and never replaces one', async () => {
    writeFileSync(settings, JSON.stringify({ launch: { models: ['gpt-6.2-sol'] } }));
    const add = (...args: string[]) => cli(['setup', 'action', '--add', ...args, '--json']);
    await add(
      'agent',
      '--label',
      'Weekly',
      '--project',
      'widgets',
      '--prompt',
      'Do it.',
      '--model',
      'gpt-6.2-sol',
    );
    await add(
      'workflow',
      '--label',
      'Release',
      '--repository',
      'acme/widgets',
      '--workflow',
      'release.yml',
      '--ref',
      'main',
      '--input',
      'notes=Ship it, today',
      // A name that is also a key every plain object has.
      '--input',
      'constructor=x',
      '--hold',
      '0',
      '--show-release',
    );
    await add('link', '--label', 'Status', '--url', 'https://status.example.com/');
    // A second --add on a label would drop the keys its flags did not name: refused.
    const again = await add('link', '--label', 'weekly', '--url', 'https://example.com/weekly');
    expect(again.code).toBe(2);
    expect(again.json().error.message).toMatch(/--remove "weekly" first/);
    expect(file().actions).toEqual([
      {
        kind: 'agent',
        label: 'Weekly',
        project: 'widgets',
        prompt: 'Do it.',
        model: 'gpt-6.2-sol',
      },
      {
        kind: 'workflow',
        label: 'Release',
        repository: 'acme/widgets',
        workflow: 'release.yml',
        ref: 'main',
        hold: 0,
        showRelease: true,
        inputs: { notes: 'Ship it, today', constructor: 'x' },
      },
      { kind: 'link', label: 'Status', url: 'https://status.example.com/' },
    ]);
    expect((await cli(['setup', 'action', '--remove', 'status'])).json()).toMatchObject({
      changed: true,
    });
    expect((await cli(['setup', 'action'])).json().actions).toHaveLength(2);
  });

  it.each([
    [
      'a flag of another kind',
      ['--add', 'link', '--label', 'A', '--url', 'https://a.example', '--prompt', 'x'],
    ],
    ['a kind that runs a command', ['--add', 'command', '--label', 'A']],
    ['a label no action has', ['--remove', 'Nope']],
    ['a kind flag without --add', ['--url', 'https://a.example']],
  ])('refuses %s as a usage error, writing nothing', async (_, args) => {
    writeFileSync(settings, '{}');
    const r = await cli(['setup', 'action', ...args, '--json']);
    expect(r.code).toBe(2);
    expect(readFileSync(settings, 'utf8')).toBe('{}');
  });

  it('links the bot to its own wake automation, keeping its other keys', async () => {
    writeFileSync(settings, JSON.stringify({ bot: { wakeTimeout: '1m' } }));
    await cli(['setup', 'bot', '--name', 'Robo', '--automation', WAKE_ID]);
    expect(file()).toEqual({
      bot: { wakeTimeout: '1m', name: 'Robo', wake: ['orca', 'automations', 'run', WAKE_ID] },
    });
  });

  it("links Personal tasks' Chat to the bot's own automation, leaving the message box's bot", async () => {
    writeFileSync(
      settings,
      JSON.stringify({ bot: { name: 'Other' }, todoist: { sortLabels: ['urgent'] } }),
    );
    await cli(['setup', 'bot', '--name', 'Robo', '--task-chat', CHAT_ID]);
    expect(file()).toEqual({
      bot: { name: 'Other' },
      todoist: { sortLabels: ['urgent'], chat: { bot: 'Robo', automation: CHAT_ID } },
    });
  });

  it.each([
    ['one that starts a new chat on each run', 'a6', /Home Chat/],
    ['one without a precheck', 'a4', /precheck/],
    ['one whose precheck can pass', 'a5', /precheck/],
  ])('refuses as the task-chat automation %s, writing nothing', async (_, id, why) => {
    writeFileSync(settings, '{}');
    const r = await cli(['setup', 'bot', '--name', 'Robo', '--task-chat', id, '--json']);
    expect(r.code).toBe(1);
    expect(r.json().error.message).toMatch(why);
    expect(readFileSync(settings, 'utf8')).toBe('{}');
  });

  it.each([
    ['an automation Orca does not list', 'a1b2c3d4-0000-4000-8000-00000000000f', 1],
    ['another bot’s automation', 'a2', 1],
    ['a project’s automation', 'a3', 1],
    ['an id that is not an id', 'x;rm -rf ~', 2],
  ])('refuses %s, writing nothing', async (_, id, code) => {
    writeFileSync(settings, '{}');
    for (const flag of ['--automation', '--task-chat']) {
      const r = await cli(['setup', 'bot', '--name', 'Robo', flag, id, '--json']);
      expect(r.code).toBe(code);
      expect(r.json().error.message).toMatch(/automation/);
      expect(readFileSync(settings, 'utf8')).toBe('{}');
    }
  });

  it('turns the browser page on and off, and forgets every paired browser without a restart', async () => {
    writeFileSync(settings, JSON.stringify({ syncEvery: '5m' }));
    expect((await cli(['setup', 'browser'])).json()).toMatchObject({ browser: null, paired: 0 });
    expect((await cli(['setup', 'browser', 'on'])).json()).toMatchObject({
      changed: true,
      restart: 'orca plugin restart local.cockpit',
      url: 'http://127.0.0.1:4280/',
    });
    await cli(['setup', 'browser', 'on', '--port', '4281']);
    expect(file()).toEqual({ syncEvery: '5m', browser: { port: 4281 } });
    for (const port of ['80', '4281x', '70000']) {
      const r = await cli(['setup', 'browser', 'on', '--port', port, '--json']);
      expect(r.code, port).toBe(2);
    }
    expect(file().browser).toEqual({ port: 4281 });

    const keys = new BrowserKeys(browserKeysPath({ COCKPIT_DB: tmp.path }));
    keys.add();
    // A keys file that pairs nobody says why, not a bare 0.
    chmodSync(keys.path, 0o644);
    expect((await cli(['setup', 'browser'])).json()).toMatchObject({
      paired: 0,
      keysProblem: expect.stringMatching(/0600/),
    });
    expect((await cli(['setup', 'browser', '--forget'])).json()).toMatchObject({
      forgotten: true,
      paired: 0,
      restart: null,
    });
    expect(keys.count()).toBe(0);
    await cli(['setup', 'browser', 'off']);
    expect(file()).toEqual({ syncEvery: '5m' });
  });

  it('changes nothing in a file it cannot read as JSON', async () => {
    writeFileSync(settings, '{ "calendars": [');
    expect((await cli(['setup', 'google', '--clear-calendars'])).code).toBe(1);
    expect(readFileSync(settings, 'utf8')).toBe('{ "calendars": [');
    expect(backups()).toEqual([]);
  });

  it('writes through a symlinked file, which stays a link, keeping its mode', async () => {
    const real = join(dirname(settings), 'dotfiles', 'cockpit.json');
    mkdirSync(dirname(real));
    writeFileSync(real, '{}');
    chmodSync(real, 0o600);
    symlinkSync(real, settings);
    await cli(['setup', 'launch', '--model', 'gpt-6.2-sol']);
    expect(lstatSync(settings).isSymbolicLink()).toBe(true);
    expect(statSync(real).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(real, 'utf8'))).toEqual({ launch: { models: ['gpt-6.2-sol'] } });
  });

  it('keeps a change another setup wrote meanwhile, and writes nothing', () => {
    writeFileSync(settings, '{}');
    const other = JSON.stringify({ launch: { models: ['gpt-6.2-sol'] } });
    expect(() =>
      editSettings(settings, NOW, (raw) => {
        writeFileSync(settings, other);
        raw.syncEvery = '5m';
      }),
    ).toThrow(/changed while setup ran/);
    expect(readFileSync(settings, 'utf8')).toBe(other);
    expect(backups()).toEqual([]);
  });
});

describe('cockpit setup reads', () => {
  it('status only looks whether the Keychain items are there, never reading a token', async () => {
    notionKeychain = present;
    todoistKeychain = present;
    writeFileSync(
      settings,
      JSON.stringify({
        calendars: [{ account: WORK, kind: 'work' }],
        tasks: [{ dataSource: DS_A, label: 'Atlas', kind: 'work' }],
        bot: { wake: ['orca', 'automations', 'run', WAKE_ID] },
      }),
    );
    const r = await cli(['setup', 'status', '--json']);
    expect(r.code).toBe(0);
    expect(r.json()).toMatchObject({ complete: true, next: null });
    expect(notion.calls).toEqual([]);
    // Orca's last check of Google, not a new one.
    expect(r.run.calls.map((c) => c.args)).toContainEqual(['google', 'status', '--json']);
  });

  it('looks for a Keychain item without -w, so security never prints its value', async () => {
    const asked: string[][] = [];
    const k = securityKeychain({
      run: async (args) => {
        asked.push(args);
        return { code: 0, stdout: '' };
      },
    });
    expect(await k.exists()).toBe(true);
    expect(asked[0]).not.toContain('-w');
  });

  it('lists each account’s calendars with the address as one --account= argument', async () => {
    const r = await cli(['setup', 'google']);
    expect(r.json().accounts[0]).toMatchObject({
      account: WORK,
      calendars: [{ id: WORK, primary: true }],
    });
    expect(r.run.calls.filter((c) => c.args[0] === 'calendar').map((c) => c.args)).toEqual([
      ['calendar', 'list', '--calendars', `--account=${WORK}`, '--json'],
      ['calendar', 'list', '--calendars', `--account=${HOME}`, '--json'],
    ]);
  });

  it('notion lists each database by id and title only, and says to connect without asking Notion', async () => {
    const off = await cli(['setup', 'notion', '--json']);
    expect(off.code).toBe(1);
    expect(off.json().error.message).toMatch(/cockpit notion connect/);
    expect(notion.calls).toEqual([]);

    notionKeychain = keychain();
    notion.results = [
      { object: 'data_source', id: DS_A, title: [{ plain_text: 'Atlas' }], properties: {} },
    ];
    expect((await cli(['setup', 'notion'])).json().dataSources).toEqual([
      { dataSourceId: DS_A, title: 'Atlas' },
    ]);
  });
});

describe('the setup steps', () => {
  const met: Check[] = [{ id: 'node', ok: true, detail: '', fix: null }];
  const facts = (over: Partial<Facts> = {}): Facts => ({
    checks: met,
    accounts: [{ account: WORK, status: 'connected', calendar: 'ready', gmail: 'ready' }],
    settings: defaultSettings(),
    notion: false,
    todoist: false,
    defaultAgent: 'claude',
    ...over,
  });
  const boards = {
    ...defaultSettings(),
    tasks: [{ dataSource: DS_A, label: 'A', kind: 'work' as const }],
  };
  const mail = {
    ...defaultSettings(),
    mail: [{ account: WORK, kind: 'work' as const, rule: 'primary' as const }],
  };

  it.each<[string, Partial<Facts>, StepId[], ReturnType<typeof nextStep>]>([
    [
      'a missing requirement first, for the person',
      { checks: [{ id: 'node', ok: false, detail: '', fix: 'install Node 26' }] },
      [],
      { step: 'requirements', command: 'install Node 26', by: 'person' },
    ],
    [
      'Google to configure, by the agent',
      {},
      [],
      { step: 'google', command: 'cockpit setup google', by: 'agent' },
    ],
    [
      'no Google account: the person signs in',
      { accounts: [] },
      [],
      { step: 'google', command: 'orca google connect', by: 'person' },
    ],
    [
      'a revoked Notion ahead of an optional Google',
      { settings: boards },
      [],
      { step: 'notion-connection', command: 'cockpit notion connect', by: 'person' },
    ],
    [
      'past optional steps the person declined',
      {},
      ['google', 'notion-connection'],
      { step: 'todoist', command: 'cockpit todoist connect', by: 'person' },
    ],
    [
      'never past a missing step',
      { settings: boards },
      ['notion-connection'],
      { step: 'notion-connection', command: 'cockpit notion connect', by: 'person' },
    ],
    [
      'a locked Keychain: missing, for the person',
      { settings: mail, notion: null },
      [],
      { step: 'notion-connection', command: 'cockpit notion status', by: 'person' },
    ],
    [
      'the boards once Notion is connected',
      { settings: mail, notion: true },
      [],
      { step: 'notion-boards', command: 'cockpit setup notion', by: 'agent' },
    ],
    [
      'the bot, optional, last',
      { settings: mail, notion: true, todoist: true },
      ['notion-boards'],
      { step: 'bot', command: 'cockpit setup bot --name <bot> --automation <id>', by: 'agent' },
    ],
    [
      'nothing once every step is done',
      {
        settings: { ...boards, mail: mail.mail, bot: { ...boards.bot, wake: ['wake'] } },
        notion: true,
        todoist: true,
      },
      [],
      null,
    ],
  ])('next: %s', (_, over, skip, next) => {
    expect(nextStep(setupSteps(facts(over)), skip)).toEqual(next);
  });
});
