import { describe, expect, it } from 'vitest';
import {
  CHROME_APP,
  chromeProfileFor,
  gmailThreadUrl,
  LIST_TABS_SCRIPT,
  NOTE_NO_PROFILE,
  NOTE_REFUSED,
  openInOrca,
  openMail,
  parseTabs,
  pickGmailTab,
  SHOW_TAB_SCRIPT,
} from '../src/dashboard/open.js';
import type { RunResult } from '../src/lib/exec.js';
import { fakeRunner, ok } from './helpers.js';

/**
 * What a click opens, against stand-ins for `osascript`, `open` and `orca`: nothing here runs a
 * real command or reads Chrome. Every account, profile and id is invented.
 */

const WORK = 'work@example.com';
const THREAD = '19a2b3c4d5e6f708';
const URL_ = `https://mail.google.com/mail/?authuser=work%40example.com#all/${THREAD}`;

/** Chrome's `Local State`, with a profile per invented account. */
const LOCAL_STATE = JSON.stringify({
  profile: {
    info_cache: {
      Default: { user_name: 'me@example.com', name: 'Me' },
      'Profile 1': { user_name: 'Work@Example.com', name: 'Work' },
      'Profile 2': { user_name: '' },
    },
  },
});

const script = (r: Partial<RunResult>): RunResult => ({ stdout: '', stderr: '', code: 0, ...r });

const opened = (run: ReturnType<typeof fakeRunner>) =>
  run.calls.filter((c) => c.command === 'open').map((c) => c.args);

describe('a mail thread’s link', () => {
  it('is a fixed Gmail shape, as the account, with a hex thread id only', () => {
    expect(gmailThreadUrl(WORK, THREAD)).toBe(URL_);
    for (const bad of ['', '19A2B3', '19a2"; do shell script "x', '../x', 'g123', '1'.repeat(33)]) {
      expect(gmailThreadUrl(WORK, bad), bad).toBeNull();
    }
  });
});

describe('the Chrome profile of an account', () => {
  it('is found in Local State by its signed-in address, in any case, and never an odd folder name', () => {
    const odd = (folder: string) =>
      JSON.stringify({ profile: { info_cache: { [folder]: { user_name: WORK } } } });
    const cases: [string | null, string, string | null][] = [
      [LOCAL_STATE, WORK, 'Profile 1'],
      [LOCAL_STATE, 'me@example.com', 'Default'],
      [LOCAL_STATE, 'other@example.com', null],
      [null, WORK, null],
      ['not json', WORK, null],
      ['{}', WORK, null],
      [odd('--disable-web-security'), WORK, null],
      [odd('../x'), WORK, null],
    ];
    for (const [state, account, profile] of cases) {
      expect(chromeProfileFor(state, account), `${state} ${account}`).toBe(profile);
    }
  });
});

/** An invented Chrome tab, as `LIST_TABS_SCRIPT` lists it. */
const tab = (
  title: string,
  url = 'https://mail.google.com/mail/u/1/#inbox',
  ids = ['7', '42'],
) => ({
  windowId: ids[0] as string,
  tabId: ids[1] as string,
  url,
  title,
});
const WORK_TAB = tab('Inbox (3) - work@example.com - Gmail');
const HOME_TAB = tab('Inbox - me@example.com - Gmail', 'https://mail.google.com/mail/u/0/#inbox', [
  '7',
  '41',
]);

/** `LIST_TABS_SCRIPT`'s answer for these tabs. */
const listing = (tabs: ReturnType<typeof tab>[]) =>
  `${['tabs', ...tabs.map((t) => [t.windowId, t.tabId, t.url, t.title].join('\u001f'))].join('\u001e')}\n`;

/**
 * Chrome's stand-in: the listing script answers `list` (tabs, `not-running`, or a failure), the
 * showing script `show`; `open` succeeds.
 */
function chrome(
  list: ReturnType<typeof tab>[] | 'not-running' | RunResult | (() => never),
  show: string | RunResult = 'tab\n',
) {
  return fakeRunner((command, args) => {
    if (command === 'open') return script({});
    if (command !== 'osascript') throw new Error(`unexpected command: ${command}`);
    if (args[1] === LIST_TABS_SCRIPT) {
      if (typeof list === 'function') return list();
      if (list === 'not-running') return script({ stdout: 'not-running\n' });
      if (Array.isArray(list)) return script({ stdout: listing(list) });
      return list;
    }
    if (args[1] === SHOW_TAB_SCRIPT)
      return typeof show === 'string' ? script({ stdout: show }) : show;
    throw new Error('unexpected script');
  });
}
const shows = (run: ReturnType<typeof fakeRunner>) =>
  run.calls.filter((c) => c.args[1] === SHOW_TAB_SCRIPT).map((c) => c.args.slice(2));
const PROFILE_TAB = ['-na', CHROME_APP, '--args', '--profile-directory=Profile 1', URL_];

describe('which Gmail tab is reused', () => {
  const pick = (tabs: ReturnType<typeof tab>[]) => pickGmailTab(tabs, WORK, THREAD);

  it('is the account’s Gmail main view, only the part after # changing; never a compose, another page, or one a subject points to', () => {
    expect(pick([HOME_TAB, WORK_TAB])).toEqual({
      tab: WORK_TAB,
      target: `https://mail.google.com/mail/u/1/#all/${THREAD}`,
    });
    const ogbl = tab(
      'Inbox - work@example.com - Northwind Mail',
      'https://mail.google.com/mail/u/0/?ogbl#inbox',
    );
    expect(pick([ogbl])?.target).toBe(`https://mail.google.com/mail/u/0/?ogbl#all/${THREAD}`);
    // The personal tab shows a mail whose subject holds " - work@example.com - ".
    const crafted = tab(
      'Lunch - work@example.com - plans - me@example.com - Gmail',
      'https://mail.google.com/mail/u/0/#inbox/19a0000000000009',
    );
    expect(pick([crafted, WORK_TAB])?.tab).toBe(WORK_TAB);
    const work = 'Inbox - work@example.com - Gmail';
    const cases: [string, string, boolean][] = [
      ['Inbox - WORK@example.com - Gmail', 'https://mail.google.com/mail/#inbox', true],
      [work, 'https://mail.google.com/mail/u/1/#inbox?compose=new', false],
      [work, 'https://mail.google.com/mail/u/1/#inbox?compose=CllgCJZbQx', false],
      [work, 'https://mail.google.com/mail/u/1/#all/19a0000000000001?compose=abc', false],
      [work, 'https://mail.google.com/mail/u/1/?view=cm&fs=1&tf=1', false],
      [work, 'https://mail.google.com/mail/u/1/?ui=2&view=btop&th=19a0000000000001', false],
      [work, 'https://mail.google.com/mail/u/1/popout?ver=1', false],
      [work, 'https://mail.google.com/chat/u/1/#chat/home', false],
      [work, 'https://mail.google.com/mail/u/1/s/?view=att&th=1', false],
      [work, 'http://mail.google.com/mail/u/1/#inbox', false],
      [work, 'https://mail.google.com.evil.example/mail/u/1/#inbox', false],
      [work, 'not a url', false],
      [crafted.title, crafted.url, false],
      ['work@example.com - Gmail', 'https://mail.google.com/mail/u/0/#inbox', false],
      ['Inbox - ann.work@example.com - Gmail', 'https://mail.google.com/mail/u/1/#inbox', false],
    ];
    for (const [title, url, reused] of cases)
      expect(pick([tab(title, url)]) !== null, `${title} ${url}`).toBe(reused);
  });

  it('reads the listing, skipping what it cannot read', () => {
    expect(parseTabs(listing([WORK_TAB, HOME_TAB]))).toEqual([WORK_TAB, HOME_TAB]);
    expect(parseTabs('tabs\n')).toEqual([]);
    expect(parseTabs('not-running\n')).toBeNull();
    // A title holding the separator, or an id that is not a number.
    const odd = `tabs\u001e7\u001f1\u001fhttps://mail.google.com/mail/\u001fa\u001fb\u001ex\u001f1\u001fu\u001ft`;
    expect(parseTabs(odd)).toEqual([]);
  });
});

describe('a click on a mail row', () => {
  const deps = (
    run: ReturnType<typeof fakeRunner>,
    localState: string | null = LOCAL_STATE,
    logs: string[] = [],
  ) => ({ run, env: {}, readLocalState: () => localState, log: (l: string) => logs.push(l) });

  it('shows the thread in the account’s Gmail tab when Chrome has one open', async () => {
    const run = chrome([HOME_TAB, WORK_TAB]);
    expect(await openMail(deps(run), WORK, THREAD, true)).toEqual({ opened: 'tab', note: null });
    // The scripts' text is constant: the listing takes nothing, the showing takes the tab's ids,
    // the address it had, and the new one.
    expect(run.calls.map((c) => c.args)).toEqual([
      ['-e', LIST_TABS_SCRIPT],
      [
        '-e',
        SHOW_TAB_SCRIPT,
        '7',
        '42',
        WORK_TAB.url,
        `https://mail.google.com/mail/u/1/#all/${THREAD}`,
      ],
    ]);
    expect(opened(run)).toEqual([]);
  });

  it('opens a new tab in the account’s profile, else the default browser, when no Gmail tab can be used', async () => {
    const refused = script({
      code: 1,
      stderr:
        '62:200: execution error: Not authorized to send Apple events to Google Chrome. (-1743)',
    });
    const noProfileWindow = fakeRunner((command, args) => {
      if (command === 'osascript') return script({ stdout: 'tabs\n' });
      if (args[0] === '-na') return script({ code: 1, stderr: 'LSOpenURLs failed' });
      return script({});
    });
    const compose = tab(
      'Inbox - work@example.com - Gmail',
      'https://mail.google.com/mail/u/1/#inbox?compose=new',
    );
    const cases: [string, ReturnType<typeof fakeRunner>, string | null, object, string[][]][] = [
      [
        'no Gmail tab of it is open',
        chrome([HOME_TAB]),
        LOCAL_STATE,
        { opened: 'profile', note: null },
        [PROFILE_TAB],
      ],
      [
        'its Gmail tab has a compose open',
        chrome([compose]),
        LOCAL_STATE,
        { opened: 'profile', note: null },
        [PROFILE_TAB],
      ],
      [
        'the tab changed since it was listed',
        chrome([WORK_TAB], 'moved\n'),
        LOCAL_STATE,
        { opened: 'profile', note: null },
        [PROFILE_TAB],
      ],
      [
        'Chrome is not running',
        chrome('not-running'),
        LOCAL_STATE,
        { opened: 'profile', note: null },
        [PROFILE_TAB],
      ],
      [
        'macOS refuses Orca control of Chrome',
        chrome(refused),
        LOCAL_STATE,
        { opened: 'profile', note: NOTE_REFUSED },
        [PROFILE_TAB],
      ],
      [
        'no Chrome profile is signed in to it',
        chrome([]),
        null,
        { opened: 'browser', note: NOTE_NO_PROFILE },
        [[URL_]],
      ],
      [
        'Chrome would not open the profile',
        noProfileWindow,
        LOCAL_STATE,
        { opened: 'browser' },
        [PROFILE_TAB, [URL_]],
      ],
    ];
    for (const [why, run, localState, answer, opens] of cases) {
      expect(await openMail(deps(run, localState), WORK, THREAD, true), why).toMatchObject(answer);
      expect(opened(run), why).toEqual(opens);
      // A tab is shown only after a listing found one, and never one with a compose open.
      expect(shows(run).length, why).toBe(why === 'the tab changed since it was listed' ? 1 : 0);
    }
  });

  it('logs only the error number, never what osascript says', async () => {
    const logs: string[] = [];
    const secret = 'Secret subject - work@example.com - Gmail';
    const run = chrome(
      script({
        code: 1,
        stderr: `140:180: execution error: Can’t get title of tab "${secret}" of window 1. (-1728)`,
      }),
    );
    expect((await openMail(deps(run, LOCAL_STATE, logs), WORK, THREAD, true)).opened).toBe(
      'profile',
    );
    expect(logs).toEqual(["mail: Chrome's tabs not read: osascript error -1728"]);
    const showFailed = chrome(
      [WORK_TAB],
      script({ code: 1, stderr: `error "${secret}" (-10000)` }),
    );
    const more: string[] = [];
    await openMail(deps(showFailed, LOCAL_STATE, more), WORK, THREAD, true);
    expect(more).toEqual(['mail: Gmail tab not used: osascript error -10000']);
    const hung = chrome(() => {
      throw new Error(`osascript timed out: ${secret}`);
    });
    const last: string[] = [];
    await openMail(deps(hung, LOCAL_STATE, last), WORK, THREAD, true);
    expect(last).toEqual(["mail: Chrome's tabs not read: osascript did not answer"]);
    expect([...logs, ...more, ...last].join('\n')).not.toContain('Secret');
  });

  it('opens the default browser and asks Chrome nothing unless the settings opt in', async () => {
    const run = chrome([WORK_TAB]);
    expect(await openMail(deps(run), WORK, THREAD, false)).toEqual({
      opened: 'browser',
      note: null,
    });
    expect(run.calls.map((c) => [c.command, ...c.args])).toEqual([['open', URL_]]);
  });

  it('runs nothing for a thread id that is not hex', async () => {
    const run = chrome([WORK_TAB]);
    await expect(openMail(deps(run), WORK, '1"; quit', true)).rejects.toThrow(
      /not a Gmail thread id/,
    );
    expect(run.calls).toEqual([]);
  });

  it('runs scripts that read only a Gmail tab’s address and title, set only its address, and leave out a tab a subject could forge', () => {
    // What the listing reads of a tab, and only for addresses under https://mail.google.com/.
    expect(new Set([...LIST_TABS_SCRIPT.matchAll(/(\w+) of t\b/g)].map((x) => x[1]))).toEqual(
      new Set(['URL', 'title', 'id']),
    );
    expect(LIST_TABS_SCRIPT).toContain('if u starts with "https://mail.google.com/" then');
    expect(LIST_TABS_SCRIPT).toContain(
      'if application "Google Chrome" is not running then return "not-running"',
    );
    // A title or address holding a separator could add a made-up tab: left out before it is listed.
    for (const field of ['tl', 'u']) {
      for (const c of [30, 31])
        expect(LIST_TABS_SCRIPT).toContain(`${field} contains (character id ${c})`);
    }
    expect(LIST_TABS_SCRIPT).toMatch(/if not \(tl contains[^\n]*\) then\n\s*set out to out &/);
    // Showing sets only the address, of the tab it was given, while it still has the one listed.
    expect([...SHOW_TAB_SCRIPT.matchAll(/set (\w+) of t to/g)].map((x) => x[1])).toEqual(['URL']);
    expect(SHOW_TAB_SCRIPT).toContain('if (URL of t) is not expected then return "moved"');
  });

  it('never builds a script from what it is given', () => {
    expect(LIST_TABS_SCRIPT).not.toContain('argv');
    expect(SHOW_TAB_SCRIPT).toMatch(/^on run argv/);
    expect(LIST_TABS_SCRIPT + SHOW_TAB_SCRIPT).not.toContain(WORK);
  });
});

describe('a click on a pull request', () => {
  const ACTIVE = 'repo-1::/Users/someone/code/atlas';
  /** Orca's stand-in: `worktree ps` lists `worktrees`; `tab create` answers `openUrl`. */
  function orca(worktrees: unknown[], openUrl: RunResult, open: RunResult = script({})) {
    return fakeRunner((command, args) => {
      if (command === 'open') return open;
      if (command !== 'orca') throw new Error(`unexpected command: ${command}`);
      if (args[0] === 'worktree') return ok({ ok: true, result: { worktrees } });
      if (args[0] === 'tab' && args[1] === 'create') return openUrl;
      throw new Error(`unexpected: orca ${args[0]}`);
    });
  }
  const PR = 'https://github.com/northwind/atlas/pull/412';

  it('opens a tab in Orca’s browser, in front, in the workspace on screen', async () => {
    const run = orca(
      [{ worktreeId: 'repo-1::/elsewhere' }, { worktreeId: ACTIVE, isActive: true }],
      ok({ ok: true, result: { browserPageId: 'page-1' } }),
    );
    expect(await openInOrca({ run, env: {} }, PR)).toEqual({ opened: 'orca', note: null });
    expect(run.calls.map((c) => [c.command, ...c.args])).toEqual([
      ['orca', 'worktree', 'ps', '--json', '--limit', '10000'],
      ['orca', 'tab', 'create', '--url', PR, '--worktree', `id:${ACTIVE}`, '--focus', '--json'],
    ]);
  });

  it('opens it in a folder workspace (a bot’s home) too, by its own selector', async () => {
    const run = orca([{ worktreeId: 'folder:4d5e', isActive: true }], ok({ ok: true, result: {} }));
    await openInOrca({ run, env: {} }, PR);
    expect(run.calls[1]?.args.slice(4, 6)).toEqual(['--worktree', 'folder:4d5e']);
  });

  it('opens in the default browser when Orca refuses', async () => {
    const run = orca([{ worktreeId: ACTIVE, isActive: true }], {
      stdout: JSON.stringify({ ok: false, error: { code: 'selector_not_found' } }),
      stderr: '',
      code: 1,
    });
    const logs: string[] = [];
    expect(await openInOrca({ run, env: {}, log: (l) => logs.push(l) }, PR)).toEqual({
      opened: 'browser',
      note: null,
    });
    expect(opened(run)).toEqual([[PR]]);
    expect(logs).toEqual([
      'link: not opened in Orca (selector_not_found); opening it in the default browser',
    ]);
  });

  it('opens in the default browser when no workspace is open, or Orca does not answer', async () => {
    const none = orca([{ worktreeId: ACTIVE }], ok({ ok: true }));
    expect((await openInOrca({ run: none, env: {} }, PR)).opened).toBe('browser');
    expect(none.calls.some((c) => c.args[0] === 'tab')).toBe(false);
    const down = fakeRunner((command) => {
      if (command === 'open') return script({});
      throw new Error('command not found: orca');
    });
    expect((await openInOrca({ run: down, env: {} }, PR)).opened).toBe('browser');
  });

  it('asks for every workspace, and says so when Orca’s list was cut short without it', async () => {
    const run = fakeRunner((command, args) => {
      if (command === 'open') return script({});
      if (args[0] === 'worktree') {
        return ok({ ok: true, result: { truncated: true, worktrees: [{ worktreeId: ACTIVE }] } });
      }
      throw new Error(`unexpected: ${command} ${args[0]}`);
    });
    const logs: string[] = [];
    expect((await openInOrca({ run, env: {}, log: (l) => logs.push(l) }, PR)).opened).toBe(
      'browser',
    );
    expect(logs[0]).toBe("link: Orca's list of workspaces was cut short");
  });

  it('fails when even the default browser does not open it', async () => {
    const run = orca([], ok({}), script({ code: 1, stderr: 'no browser' }));
    await expect(openInOrca({ run, env: {} }, PR)).rejects.toThrow(/did not open it: no browser/);
  });
});
