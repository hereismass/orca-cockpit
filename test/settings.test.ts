import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { COLLECTORS } from '../src/collectors/index.js';
import {
  DEFAULT_BOT_NAME,
  DEFAULT_REVIEW_PROMPT,
  DEFAULT_SYNC_EVERY_MS,
  defaultSettings,
  parseSettings,
  readSettings,
  SYNC_FLOOR_MS,
  settingsPath,
} from '../src/settings.js';
import { WORK_PROMPT } from '../src/start-work-rule.js';
import { controlCharacter } from '../src/terminal-prompt-rule.js';
import { tempStore } from './helpers.js';

let db: string;
let cleanup: () => void;
beforeEach(() => {
  const t = tempStore();
  db = t.path;
  cleanup = t.cleanup;
});
afterEach(() => cleanup());

/** A list with a bad entry, or not a list: that entry is left out, and the warnings say why. */
function dropped(key: 'calendars' | 'mail' | 'tasks', value: unknown): string {
  const s = parseSettings(JSON.stringify({ [key]: value }), 's.json');
  expect(s[key].length, JSON.stringify(value)).toBeLessThan(
    Array.isArray(value) ? value.length : 1,
  );
  return s.warnings.join('\n');
}

/** The warnings of a file whose parts are all bad: every one of them left at its default. */
function ignored(text: string): string {
  const { warnings, ignored: _, ...s } = parseSettings(text, 's.json');
  const { warnings: _w, ignored: _i, ...defaults } = defaultSettings();
  expect(s, text).toEqual({ ...defaults, path: 's.json' });
  return warnings.join('\n');
}

describe('the settings file', () => {
  it('lives next to the store, or at $COCKPIT_SETTINGS', () => {
    expect(settingsPath({ COCKPIT_DB: '/scratch/x/cockpit.db' })).toBe('/scratch/x/settings.json');
    expect(settingsPath({ COCKPIT_DB: '/a/b.db', COCKPIT_SETTINGS: '/c/s.json' })).toBe(
      '/c/s.json',
    );
  });

  it('is optional, with a neutral bot name and no wake command', () => {
    const s = readSettings(join(dirname(db), 'settings.json'));
    expect(s).toMatchObject({ path: null, syncEveryMs: 10 * 60_000 });
    expect(s.bot).toEqual({ name: DEFAULT_BOT_NAME, wake: null, wakeTimeoutMs: 30_000 });
    // Chrome is controlled only when the owner opts in; no port is listened on until asked.
    expect(s.reuseChromeTabs).toBe(false);
    expect(s.browser).toBeNull();
    expect(parseSettings('{"browser": {"port": 4280}}', 'x.json').browser).toEqual({ port: 4280 });
  });

  it('reads the sync interval, the bot’s name and its wake command', () => {
    const s = parseSettings(
      JSON.stringify({
        syncEvery: '5m',
        bot: { name: ' Helper ', wake: ['orca', 'automations', 'run', 'abc'], wakeTimeout: '10s' },
      }),
      'x.json',
    );
    expect(s).toMatchObject({ path: 'x.json', syncEveryMs: 5 * 60_000 });
    expect(parseSettings('{"syncEvery": "0"}', 'x.json').syncEveryMs).toBe(0);
    expect(s.sync).toEqual({});
    const sync = '{"sync": {"orca-workspaces": "30s", "notion-tasks": "15m"}}';
    expect(parseSettings(sync, 'x.json').sync).toEqual({
      'orca-workspaces': 30_000,
      'notion-tasks': 15 * 60_000,
    });
    // Every source cockpit syncs can be given its timing, by the name it syncs under.
    expect(Object.keys(SYNC_FLOOR_MS).sort()).toEqual(COLLECTORS.map((c) => c.name).sort());
    expect(s.workingHours).toBeNull();
    const hours = { days: ['mon', 'tue', 'wed', 'thu', 'fri'], start: '8:00', end: '19:00' };
    expect(parseSettings(JSON.stringify({ workingHours: hours }), 'x.json').workingHours).toEqual({
      days: [1, 2, 3, 4, 5],
      start: 8 * 60,
      end: 19 * 60,
    });
    expect(s.todoist.sortLabels).toEqual([]);
    const labels = '{"todoist": {"sortLabels": [" urgent ", "short"]}}';
    expect(parseSettings(labels, 'x.json').todoist.sortLabels).toEqual(['urgent', 'short']);
    expect(s.bot).toEqual({
      name: 'Helper',
      wake: ['orca', 'automations', 'run', 'abc'],
      wakeTimeoutMs: 10_000,
    });
  });

  it('launches through Orca with no model list by default, or as the file says', () => {
    const defaults = readSettings(join(dirname(db), 'settings.json'));
    expect(defaults.review).toEqual({ prompt: DEFAULT_REVIEW_PROMPT });
    expect(defaults.launch).toEqual({ command: null, models: [] });
    const s = parseSettings(
      JSON.stringify({
        review: { prompt: 'Look at {url}.' },
        start: { prompt: 'Plan the ticket.' },
        launch: { command: ['/Users/example/bin/my-launcher', '--profile', 'p.1_x'], models: [] },
      }),
      'x.json',
    );
    expect(s.review).toEqual({ prompt: 'Look at {url}.' });
    expect(s.start).toEqual({ prompt: 'Plan the ticket.' });
    expect(defaults.start).toEqual({ prompt: WORK_PROMPT });
    expect(s.launch).toEqual({
      command: ['/Users/example/bin/my-launcher', '--profile', 'p.1_x'],
      models: [],
    });
    expect(parseSettings('{"launch": {"models": ["a/b", "gpt-6"]}}', 'x.json').launch).toEqual({
      command: null,
      models: ['a/b', 'gpt-6'],
    });
    // Kept as written: it reaches the agent through a file, never a command line.
    const awkward = `Line one, {url}?\n  it's "x" $(id) \`id\` !! \\ ; | & < > ( ) ^`;
    expect(
      parseSettings(JSON.stringify({ review: { prompt: awkward } }), 'x.json').review.prompt,
    ).toBe(awkward);
    expect(controlCharacter(DEFAULT_REVIEW_PROMPT)).toBeNull();
  });

  // The worker then runs on the defaults, and refuses messages and reviews (`dashboard.ts`).
  it.each([
    ['{', /not valid JSON/],
    ['[]', /JSON object/],
  ])('refuses a file that is not a JSON object: %s', (text, why) => {
    expect(() => parseSettings(text, 's.json')).toThrow(why);
  });

  it('ignores a bad key at its default, saying why', () => {
    const bad: [string, RegExp][] = [
      ['{"syncEvery": "5s"}', /"syncEvery".*at least 10s/],
      ['{"syncEvery": 600}', /"syncEvery"/],
      ['{"syncEvery": "soon"}', /"syncEvery"/],
      ['{"sync": "10m"}', /"sync" must be an object/],
      ['{"sync": {"github": "10m"}}', /unknown setting "sync.github"/],
      ['{"sync": {"github-prs": "30s"}}', /"sync.github-prs".*"60s"/],
      ['{"sync": {"orca-workspaces": "10s"}}', /"sync.orca-workspaces".*"30s"/],
      ['{"sync": {"gmail": "25h"}}', /"sync.gmail"/],
      ['{"sync": {"notion-tasks": 600}}', /"sync.notion-tasks"/],
      ['{"bot": {"wake": "orca automations run abc"}}', /array of strings.*without a shell/],
      ['{"bot": {"wake": []}}', /"bot.wake"/],
      ['{"bot": {"wake": [1]}}', /"bot.wake"/],
      ['{"bot": {"name": ""}}', /"bot.name"/],
      [`{"bot": {"name": "${'x'.repeat(41)}"}}`, /longer than 40/],
      ['{"bot": {"wakeTimeout": "1h"}}', /"bot.wakeTimeout"/],
      ['{"review": "opencode"}', /"review" must be an object/],
      // The launcher's words go on a shell line: none a shell reads as more than itself.
      ...[
        '[]',
        '"my-launcher new"',
        '["my-launcher new"]',
        '["-p", "x"]',
        '["x", "$(id)"]',
        '["x", "a;b"]',
        '["x", "~/bin"]',
        '["x", "\'q\'"]',
        '["x", "*"]',
        '["x", "=y"]',
        '["x", ""]',
        `[${'"x",'.repeat(20)}"x"]`,
      ].map((c): [string, RegExp] => [`{"launch": {"command": ${c}}}`, /"launch.command"/]),
      ...[
        '"openai/gpt-6"',
        '["openai/gpt-6#high"]',
        '["openai/gpt 6"]',
        '["-p/x"]',
        '["openai/\'x"]',
        '["a/b", "a/b"]',
      ].map((m): [string, RegExp] => [`{"launch": {"models": ${m}}}`, /"launch.models"/]),
      ['{"launch": {"agent": "x"}}', /unknown setting "launch.agent"/],
      ['{"review": {"prompt": "  "}}', /"review.prompt"/],
      [`{"review": {"prompt": "${'x'.repeat(8001)}"}}`, /longer than 8000/],
      ['{"review": {"model": "x"}}', /unknown setting "review.model"/],
      // Control characters, named (N2): the agent shows the prompt; only a new line is fine.
      ['{"review": {"prompt": "a\\u001b[2J b"}}', /control character U\+001B/],
      ['{"review": {"prompt": "a\\tb"}}', /control character U\+0009 \(a tab\)/],
      ['{"review": {"prompt": "a\\rb"}}', /control character U\+000D/],
      ['{"review": {"prompt": "a\\u0003b"}}', /control character U\+0003/],
      ['{"review": {"prompt": "a\\u0015b"}}', /control character U\+0015/],
      ['{"review": {"prompt": "a\\u007fb"}}', /control character U\+007F/],
      [`{"start": {"prompt": "${'x'.repeat(3801)}"}}`, /"start.prompt" is longer than 3800/],
      [
        '{"start": {"prompt": "a\\u001b[2J b"}}',
        /"start.prompt" holds the control character U\+001B/,
      ],
      ['{"bot": {"wakeCommand": ["x"]}}', /unknown setting "bot.wakeCommand"/],
      ['{"prot": 1}', /unknown setting "prot"/],
      ['{"workingHours": "8-19"}', /"workingHours" must be an object/],
      [
        '{"workingHours": {"days": ["monday"], "start": "08:00", "end": "19:00"}}',
        /"workingHours.days"/,
      ],
      [
        '{"workingHours": {"days": ["mon"], "start": "08:00", "end": "24:00"}}',
        /"workingHours.end"/,
      ],
      ['{"workingHours": {"days": ["mon"], "start": "08:00", "end": "08:00"}}', /must differ/],
      ['{"reuseChromeTabs": "yes"}', /"reuseChromeTabs" must be true or false/],
      ...['"urgent"', '[""]', '[7]', '["a\\u001bb"]', `["${'x'.repeat(61)}"]`].map(
        (l): [string, RegExp] => [`{"todoist": {"sortLabels": ${l}}}`, /"todoist.sortLabels"/],
      ),
      ['{"todoist": {"labels": ["urgent"]}}', /unknown setting "todoist.labels"/],
      // The automation id becomes an argument of `orca automations run`: never an option or a command.
      ...['"--help"', '"x;rm -rf ~"', '"a b"', '7'].map((id): [string, RegExp] => [
        `{"todoist": {"chat": {"bot": "Helper", "automation": ${id}}}}`,
        /"todoist.chat.automation"/,
      ]),
      ['{"todoist": {"chat": {"automation": "a1"}}}', /"todoist.chat.bot"/],
      ...['80', '"4280"', '4280.5', '70000', 'null'].map((p): [string, RegExp] => [
        `{"browser": {"port": ${p}}}`,
        /"browser.port"/,
      ]),
      ['{"browser": true}', /"browser" must be an object/],
      ['{"browser": {"port": 4280, "host": "0.0.0.0"}}', /unknown setting "browser.host"/],
    ];
    for (const [text, why] of bad) expect(ignored(text), text).toMatch(why);
  });
});

describe('a bad part of the file', () => {
  const ID = 'aaaaaaaa-0000-4000-8000-00000000000a';
  const good = {
    syncEvery: '5m',
    bot: { name: 'Helper', wake: ['orca', 'automations', 'run', 'abc'] },
    launch: { command: ['my-launcher', 'new'], models: ['gpt-6'] },
    calendars: [{ account: 'work@example.com', kind: 'work' }],
    mail: [{ account: 'work@example.com', kind: 'work' }],
    tasks: [{ dataSource: ID, label: 'Atlas', kind: 'work' }],
    actions: [{ kind: 'link', label: 'Status', url: 'https://status.example.com/' }],
  };
  const whole = parseSettings(JSON.stringify(good), 's.json');
  const defaults = defaultSettings();

  // Off, never wider: no `bot.wake` is no message box; `ignored` stops launches (`dashboard.ts`)
  // and keeps the rows of an entry left out (the collectors).
  it.each<[string, object, RegExp, Partial<typeof whole>]>([
    [
      'an entry of calendars',
      { calendars: [...good.calendars, { account: 'x', kind: 'work' }] },
      /"calendars\[1\]\.account"/,
      { ignored: ['calendars'] },
    ],
    [
      'an entry of mail',
      { mail: [{ account: 'me@example.com', kind: 'home' }, ...good.mail] },
      /"mail\[0\]\.kind"/,
      { ignored: ['mail'] },
    ],
    [
      'an entry of tasks',
      { tasks: [...good.tasks, { dataSource: 'x', label: 'Home', kind: 'personal' }] },
      /^"tasks\[1\]\.dataSource"/,
      { ignored: ['tasks'] },
    ],
    [
      'an entry of actions',
      {
        actions: [
          ...good.actions,
          { kind: 'link', label: 'Docs', url: 'http://docs.example.com/' },
        ],
      },
      /^"actions\[1\]\.url"/,
      { ignored: ['actions'] },
    ],
    [
      'an action whose model launch no longer lists',
      {
        launch: { command: ['my-launcher', '$(id)'], models: ['gpt-6'] },
        actions: [
          ...good.actions,
          { kind: 'agent', label: 'Weekly', project: 'widgets', prompt: 'Go.', model: 'gpt-6' },
        ],
      },
      /"launch\.command"[^\n]*\n"actions\[1\]\.model"/,
      { launch: defaults.launch, ignored: ['launch', 'actions'] },
    ],
    [
      'syncEvery',
      { syncEvery: 'soon' },
      /"syncEvery"/,
      { syncEveryMs: DEFAULT_SYNC_EVERY_MS, ignored: ['syncEvery'] },
    ],
    [
      'a source of sync',
      { sync: { 'orca-workspaces': '1m', gmail: '10s' } },
      /"sync\.gmail"/,
      { sync: { 'orca-workspaces': 60_000 }, ignored: ['sync'] },
    ],
    [
      'bot',
      { bot: { ...good.bot, wakeTimeout: '1h' } },
      /"bot\.wakeTimeout"/,
      { bot: defaults.bot, ignored: ['bot'] },
    ],
    // Cut: a token pasted as a key is not printed whole on every status.
    ['an unknown key', { ['x'.repeat(100)]: 1 }, /unknown setting "x{40}…";/, {}],
  ])('turns off only itself: %s', (_, change, why, off) => {
    const { warnings, ...s } = parseSettings(JSON.stringify({ ...good, ...change }), 's.json');
    expect(warnings.join('\n')).toMatch(why);
    expect({ ...s, warnings: [] }).toEqual({ ...whole, ...off });
  });
});

describe('the calendars setting', () => {
  const parse = (calendars: unknown) =>
    parseSettings(JSON.stringify({ calendars }), 's.json').calendars;

  it('takes an account, an optional calendar, and work or personal', () => {
    // Empty by default.
    expect(parseSettings('{}', 's.json').calendars).toEqual([]);
    expect(parse(null)).toEqual([]);
    expect(
      parse([
        { account: 'work@example.com', kind: 'work' },
        { account: ' me@example.com ', kind: 'personal' },
        { account: 'me@example.com', calendar: 'Family', kind: 'personal' },
      ]),
    ).toEqual([
      { account: 'work@example.com', calendar: null, kind: 'work' },
      { account: 'me@example.com', calendar: null, kind: 'personal' },
      { account: 'me@example.com', calendar: 'Family', kind: 'personal' },
    ]);
  });

  it('leaves out what it cannot use, saying why', () => {
    const cases: [unknown, RegExp][] = [
      [{ account: 'work@example.com', kind: 'work' }, /must be a list/],
      [[{ account: 'work@example.com' }], /kind" must be "work" or "personal"/],
      [[{ account: 'work@example.com', kind: 'Work' }], /kind" must be "work" or "personal"/],
      [[{ account: 'not an address', kind: 'work' }], /account" must be a Google account/],
      [[{ account: '--help@example.com', kind: 'work' }], /account" must be a Google account/],
      [[{ account: 'work@example.com', calendar: '', kind: 'work' }], /calendar" must be/],
      [[{ account: 'work@example.com', calendar: '--all', kind: 'work' }], /calendar" must be/],
      [[{ account: 'work@example.com', kind: 'work', color: 'red' }], /"calendars\[0\]\.color"/],
      [
        [
          { account: 'work@example.com', kind: 'work' },
          { account: 'WORK@example.com', kind: 'personal' },
        ],
        /calendars\[1\]" names the same calendar/,
      ],
      [
        Array.from({ length: 11 }, (_, i) => ({ account: `a${i}@example.com`, kind: 'work' })),
        /more than 10/,
      ],
    ];
    for (const [value, why] of cases) {
      expect(dropped('calendars', value), JSON.stringify(value)).toMatch(why);
    }
  });
});

describe('the mail setting', () => {
  const parse = (mail: unknown) => parseSettings(JSON.stringify({ mail }), 's.json').mail;

  it('takes an account, work or personal, and Primary unless "important" is asked', () => {
    // Empty by default.
    expect(parseSettings('{}', 's.json').mail).toEqual([]);
    expect(parse(null)).toEqual([]);
    expect(
      parse([
        { account: 'work@example.com', kind: 'work', rule: 'important' },
        { account: ' me@example.com ', kind: 'personal' },
        { account: 'other@example.com', kind: 'personal', rule: 'primary' },
        { account: 'null@example.com', kind: 'personal', rule: null },
      ]),
    ).toEqual([
      { account: 'work@example.com', kind: 'work', rule: 'important' },
      { account: 'me@example.com', kind: 'personal', rule: 'primary' },
      { account: 'other@example.com', kind: 'personal', rule: 'primary' },
      { account: 'null@example.com', kind: 'personal', rule: 'primary' },
    ]);
  });

  it('leaves out what it cannot use, saying why', () => {
    const cases: [unknown, RegExp][] = [
      [{ account: 'work@example.com', kind: 'work' }, /"mail" must be a list/],
      [[{ account: 'work@example.com' }], /mail\[0\]\.kind" must be "work" or "personal"/],
      [[{ account: 'not an address', kind: 'work' }], /account" must be a Google account/],
      [[{ account: '-x@example.com', kind: 'work' }], /account" must be a Google account/],
      [[{ account: 'work@example.com', kind: 'work', label: 'Inbox' }], /"mail\[0\]\.label"/],
      [
        [{ account: 'work@example.com', kind: 'work', rule: 'Important' }],
        /mail\[0\]\.rule" must be "primary" or "important"/,
      ],
      [[{ account: 'work@example.com', kind: 'work', rule: 'is:starred' }], /mail\[0\]\.rule"/],
      [[{ account: 'work@example.com', kind: 'work', rule: 3 }], /mail\[0\]\.rule"/],
      [
        [
          { account: 'me@example.com', kind: 'work' },
          { account: 'ME@example.com', kind: 'personal' },
        ],
        /mail\[1\]" names the same account/,
      ],
      [
        Array.from({ length: 6 }, (_, i) => ({ account: `a${i}@example.com`, kind: 'work' })),
        /more than 5/,
      ],
    ];
    for (const [value, why] of cases) {
      expect(dropped('mail', value), JSON.stringify(value)).toMatch(why);
    }
  });
});

describe('the tasks setting', () => {
  const ID = 'aaaaaaaa-0000-4000-8000-00000000000a';
  const parse = (tasks: unknown) => parseSettings(JSON.stringify({ tasks }), 's.json').tasks;

  const names = {
    assignee: 'Owner',
    prLink: 'Pull request',
    prNumber: 'Number',
    project: 'Epic',
    ready: 'Todo',
    inProgress: 'Doing',
    review: 'Waiting',
    done: 'Shipped',
  };

  it('takes a data source id (with or without dashes, any case), a label, a mark and the board’s names', () => {
    // Empty by default.
    expect(parseSettings('{}', 's.json').tasks).toEqual([]);
    expect(
      parse([{ dataSource: ID, label: 'Atlas', kind: 'work', prLink: false }])[0]?.prLink,
    ).toBe(false);
    expect(parse(null)).toEqual([]);
    expect(
      parse([
        { dataSource: ID, label: ' Atlas ', kind: 'work', repository: 'acme/widgets', ...names },
        { dataSource: 'BBBBBBBB000040008000' + '00000000000B', label: 'Home', kind: 'personal' },
      ]),
    ).toEqual([
      { dataSource: ID, label: 'Atlas', kind: 'work', repository: 'acme/widgets', ...names },
      { dataSource: 'bbbbbbbb-0000-4000-8000-00000000000b', label: 'Home', kind: 'personal' },
    ]);
  });

  it('leaves out what it cannot use, saying why', () => {
    const cases: [unknown, RegExp][] = [
      [{ dataSource: ID, label: 'Atlas', kind: 'work' }, /"tasks" must be a list/],
      [[{ dataSource: 'Atlas', label: 'Atlas', kind: 'work' }], /tasks\[0\]\.dataSource" must be/],
      [[{ dataSource: ID, kind: 'work' }], /tasks\[0\]\.label" must be a short name/],
      [[{ dataSource: ID, label: 'A'.repeat(21), kind: 'work' }], /at most 20/],
      [[{ dataSource: ID, label: 'A\u001b[31m', kind: 'work' }], /no control characters/],
      [[{ dataSource: ID, label: 'Atlas' }], /tasks\[0\]\.kind" must be "work" or "personal"/],
      [[{ dataSource: ID, label: 'Atlas', kind: 'work', status: 'x' }], /"tasks\[0\]\.status"/],
      // `false` says a board has no pull request link; no other key takes it, and nothing else.
      [
        [{ dataSource: ID, label: 'Atlas', kind: 'work', prLink: true }],
        /tasks\[0\]\.prLink" must be/,
      ],
      [
        [{ dataSource: ID, label: 'Atlas', kind: 'work', assignee: false }],
        /tasks\[0\]\.assignee" must be/,
      ],
      ...[' ', 7, 'A\u001b[31m', 'A'.repeat(101)].map((bad): [unknown, RegExp] => [
        [{ dataSource: ID, label: 'Atlas', kind: 'work', assignee: bad }],
        /tasks\[0\]\.assignee" must be/,
      ]),
      // Only `owner/name` on GitHub: it is matched against the repositories Orca and GitHub name.
      ...['widgets', 'github.com/acme/widgets', '-R/x', 'acme/wid gets', 'acme/a/b', 'acme/'].map(
        (repository): [unknown, RegExp] => [
          [{ dataSource: ID, label: 'Atlas', kind: 'work', repository }],
          /tasks\[0\]\.repository" must be/,
        ],
      ),
      [
        [
          { dataSource: ID, label: 'Atlas', kind: 'work' },
          { dataSource: ID.toUpperCase().replace(/-/g, ''), label: 'Again', kind: 'work' },
        ],
        /tasks\[1\]" names the same data source/,
      ],
      [
        Array.from({ length: 11 }, (_, i) => ({
          dataSource: `aaaaaaaa-0000-4000-8000-0000000000${String(i).padStart(2, '0')}`,
          label: `L${i}`,
          kind: 'work',
        })),
        /more than 10/,
      ],
    ];
    for (const [value, why] of cases) {
      expect(dropped('tasks', value), JSON.stringify(value)).toMatch(why);
    }
  });
});
