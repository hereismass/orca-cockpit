import { dirname } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { gmail } from '../src/collectors/gmail.js';
import type { Json } from '../src/lib/json.js';
import { oneLine } from '../src/lib/words.js';
import { SEARCH_LIMIT } from '../src/mail-rule.js';
import { defaultSettings, type MailSetting } from '../src/settings.js';
import { openStore, type Store } from '../src/store/db.js';
import { syncOne } from '../src/sync/engine.js';
import { fakeRunner, ok, storedItems, tempStore } from './helpers.js';

/**
 * The mail collector against an invented Orca: every account, sender, subject and id here is
 * made up.
 */

const WORK = 'work@example.com';
const ME = 'me@example.com';
const SETTINGS: MailSetting[] = [
  { account: WORK, kind: 'work', rule: 'primary' },
  { account: ME, kind: 'personal', rule: 'primary' },
];
const NOW = new Date('2026-11-27T15:00:00.000Z');
const MIN = 60_000;

let n = 0;
/** An invented thread, `minutesAgo` old, with a fresh hex id unless given. */
const thread = (subject: string, minutesAgo: number, over: Json = {}): Json => ({
  ref: `gmail:thread:${(0x19a0000000000000n + BigInt(++n)).toString(16)}`,
  subject,
  from: 'Sam Lee <sam@example.org>',
  at: NOW.getTime() - minutesAgo * MIN,
  snippet: 'An invented snippet, a line of the mail',
  messages: 1,
  unread: true,
  ...over,
});

type Mailboxes = Record<string, Json[] | 'fail'>;

/** Answers `orca gmail search` per account from `boxes`; anything else fails the test. */
function fakeOrca(boxes: Mailboxes) {
  return fakeRunner((command, args) => {
    if (command !== 'orca' || args[0] !== 'gmail' || args[1] !== 'search') {
      throw new Error(`unexpected: ${command} ${args.slice(0, 2).join(' ')}`);
    }
    const account = args.find((a) => a.startsWith('--account='))?.slice('--account='.length);
    const box = account ? boxes[account] : undefined;
    if (box === undefined || box === 'fail') {
      return {
        stdout: JSON.stringify({
          ok: false,
          error: { code: 'runtime_error', message: `${account} isn't connected on this computer.` },
        }),
        stderr: '',
        code: 1,
      };
    }
    return ok({
      ok: true,
      result: { account, estimate: box.length, nextPageToken: null, threads: box },
    });
  });
}

let store: Store;
let cleanup: () => void;
let _dir: string;
beforeEach(() => {
  const t = tempStore();
  cleanup = t.cleanup;
  _dir = dirname(t.path);
  store = openStore(t.path);
});
afterEach(() => {
  store.close();
  cleanup();
});

function deps(
  run: ReturnType<typeof fakeRunner>,
  mail: MailSetting[] = SETTINGS,
  ignored: string[] = [],
) {
  return {
    db: store.sqlite,
    run,
    env: {},
    now: () => NOW,
    settings: () => ({ ...defaultSettings(), mail, ignored }),
  };
}

const present = () => storedItems(store).filter((r) => r.goneAt === null);
const subjects = () =>
  present()
    .map((r) => r.title)
    .sort();

describe('gmail collector', () => {
  it('makes one search per account: unread Primary inbox mail of the last 7 days, or important mail when asked', async () => {
    const run = fakeOrca({ [WORK]: [], [ME]: [] });
    await syncOne(
      deps(run, [SETTINGS[0] as MailSetting, { account: ME, kind: 'personal', rule: 'important' }]),
      gmail,
    );
    expect(run.calls.map((c) => [c.command, ...c.args])).toEqual([
      [
        'orca',
        'gmail',
        'search',
        'is:unread in:inbox category:primary newer_than:7d',
        `--account=${WORK}`,
        '--limit=50',
        '--json',
      ],
      [
        'orca',
        'gmail',
        'search',
        'is:unread is:important in:inbox newer_than:7d',
        `--account=${ME}`,
        '--limit=50',
        '--json',
      ],
    ]);
  });

  it('stores both accounts’ mail: sender, subject, snippet, time, thread id and kind', async () => {
    const run = fakeOrca({
      [WORK]: [
        thread('Budget review', 30, {
          ref: 'gmail:thread:19a2b3c4d5e6f708',
          from: '"Lee, Sam" <sam@example.org>',
        }),
      ],
      [ME]: [thread('Your parcel', 90, { from: 'parcels@example.net' })],
    });
    const out = await syncOne(deps(run), gmail);
    expect(out).toMatchObject({ ok: true, seen: 2, appeared: 2, warnings: [] });
    const budget = present().find((r) => r.title === 'Budget review');
    expect(budget).toMatchObject({
      id: `gmail:mail:${WORK}:19a2b3c4d5e6f708`,
      source: 'gmail',
      kind: 'mail',
      url: null,
      state: 'unread',
      sourceUpdatedAt: new Date(NOW.getTime() - 30 * MIN).toISOString(),
      data: {
        account: WORK,
        kind: 'work',
        from: 'Lee, Sam',
        snippet: 'An invented snippet, a line of the mail',
        threadId: '19a2b3c4d5e6f708',
      },
    });
    expect(Object.keys(budget?.data ?? {}).sort()).toEqual([
      'account',
      'from',
      'kind',
      'snippet',
      'threadId',
    ]);
    expect(present().find((r) => r.title === 'Your parcel')?.data).toMatchObject({
      kind: 'personal',
      from: 'parcels@example.net',
    });
  });

  it('skips a thread whose ref is not a hex Gmail thread id, or that is read', async () => {
    const run = fakeOrca({
      [WORK]: [
        thread('Odd ref', 1, { ref: 'gmail:thread:../../x' }),
        thread('Upper case', 2, { ref: 'gmail:thread:19A2B3' }),
        thread('No ref', 3, { ref: null }),
        thread('Read', 4, { unread: false }),
        thread('Fine', 5),
      ],
      [ME]: [],
    });
    await syncOne(deps(run), gmail);
    expect(subjects()).toEqual(['Fine']);
  });

  it('marks a mail gone once it is read, archived or no longer in Primary', async () => {
    const keep = thread('Still waiting', 10);
    const read = thread('Read since', 20);
    await syncOne(deps(fakeOrca({ [WORK]: [keep, read], [ME]: [] })), gmail);
    expect(subjects()).toEqual(['Read since', 'Still waiting']);
    // The search no longer finds it.
    const out = await syncOne(deps(fakeOrca({ [WORK]: [keep], [ME]: [] })), gmail);
    expect(out).toMatchObject({ ok: true, gone: 1 });
    expect(subjects()).toEqual(['Still waiting']);
  });

  it('keeps no subject, sender or snippet of a mail that went, in the row or the change log', async () => {
    const keep = thread('Still waiting', 10);
    const read = thread('Read since', 20, {
      from: 'Dana Fox <dana@example.org>',
      snippet: 'Dana wrote first',
    });
    await syncOne(deps(fakeOrca({ [WORK]: [keep, read], [ME]: [] })), gmail);
    // A new reply from someone else, and a changed subject: only the time is logged.
    const replied = {
      ...read,
      subject: 'Re: Read since',
      from: 'Kim <kim@example.org>',
      snippet: 'Kim replied since',
      at: NOW.getTime(),
    };
    await syncOne(deps(fakeOrca({ [WORK]: [keep, replied], [ME]: [] })), gmail);
    await syncOne(deps(fakeOrca({ [WORK]: [keep], [ME]: [] })), gmail);
    const gone = storedItems(store).find((r) => r.goneAt !== null);
    expect(gone).toMatchObject({
      title: '',
      data: { account: WORK, kind: 'work', from: null, snippet: null },
    });
    expect(gone?.data.threadId).toMatch(/^[0-9a-f]+$/);
    const history = store.sqlite.prepare<[], { fields: string }>('SELECT * FROM changes').all();
    const log = JSON.stringify(history.map((c) => ({ ...c, fields: JSON.parse(c.fields) })));
    for (const text of ['Read since', 'Dana', 'Kim', 'wrote', 'replied']) {
      expect(log).not.toContain(text);
    }
    expect(log).toContain('"field":"updatedAt"');
    // Back in the list: the row has its subject and sender again.
    await syncOne(deps(fakeOrca({ [WORK]: [keep, replied], [ME]: [] })), gmail);
    expect(subjects()).toEqual(['Re: Read since', 'Still waiting']);
    expect(present().find((r) => r.title === 'Re: Read since')?.data.snippet).toBe(
      'Kim replied since',
    );
  });

  it('keeps a failing account’s mail as it was, shows the other, and warns', async () => {
    await syncOne(
      deps(fakeOrca({ [WORK]: [thread('Work one', 5)], [ME]: [thread('Home one', 5)] })),
      gmail,
    );
    const out = await syncOne(
      deps(fakeOrca({ [WORK]: 'fail', [ME]: [thread('Home two', 1)] })),
      gmail,
    );
    expect(out.ok).toBe(true);
    expect(out.warnings).toEqual([
      `${WORK}: orca gmail search failed: ${WORK} isn't connected on this computer; its mail is as of its last sync`,
    ]);
    // Work's row stays as it was; personal's list is the new one.
    expect(subjects()).toEqual(['Home two', 'Work one']);
  });

  it('marks gone only mail newer than the oldest of a full search, or past 7 days, and warns', async () => {
    const older = thread('Older, left out of a full search', 600);
    const newer = thread('Newer, read since', 30);
    const stale = thread('Past 7 days', 8 * 24 * 60);
    await syncOne(deps(fakeOrca({ [WORK]: [newer, older, stale], [ME]: [] })), gmail);
    // SEARCH_LIMIT newer threads: the search gives no more, so the older one may still be unread.
    const full = Array.from({ length: SEARCH_LIMIT }, (_, i) => thread(`Full ${i}`, 60 + i));
    const out = await syncOne(deps(fakeOrca({ [WORK]: full, [ME]: [] })), gmail);
    expect(out).toMatchObject({ ok: true, gone: 2 });
    expect(out.warnings).toEqual([expect.stringContaining(`${WORK}: more than ${SEARCH_LIMIT}`)]);
    expect(subjects()).toContain('Older, left out of a full search');
    expect(subjects()).not.toContain('Newer, read since');
    // Past the search's 7 days, it can no longer be listed: gone, and its words blanked.
    expect(subjects()).not.toContain('Past 7 days');
  });

  it('fails the source when every account fails, and keeps the rows as they were', async () => {
    await syncOne(deps(fakeOrca({ [WORK]: [thread('Work one', 5)], [ME]: [] })), gmail);
    const out = await syncOne(deps(fakeOrca({ [WORK]: 'fail', [ME]: 'fail' })), gmail);
    expect(out.ok).toBe(false);
    expect(out.error).toContain(`${WORK}: orca gmail search failed`);
    expect(out.error).toContain(`${ME}: orca gmail search failed`);
    expect(subjects()).toEqual(['Work one']);
  });

  // Until the file is fixed: then the mail is not gone, then back as new.
  it.each([
    ['another account', [SETTINGS[1] as MailSetting], ['Home two', 'Work one']],
    ['no account', [], ['Home one', 'Work one']],
  ])(
    'keeps the mail of an account left out for an error in the settings, with %s read',
    async (_, mail, kept) => {
      await syncOne(
        deps(fakeOrca({ [WORK]: [thread('Work one', 5)], [ME]: [thread('Home one', 5)] })),
        gmail,
      );
      const out = await syncOne(
        deps(fakeOrca({ [ME]: [thread('Home two', 1)] }), mail, ['mail']),
        gmail,
      );
      expect(out.ok).toBe(true);
      expect(subjects()).toEqual(kept);
    },
  );

  it('marks an account’s mail gone, and blanks its text, once the account leaves the settings', async () => {
    await syncOne(
      deps(fakeOrca({ [WORK]: [thread('Work one', 5)], [ME]: [thread('Home one', 5)] })),
      gmail,
    );
    const home = present().find((r) => r.title === 'Home one');
    const again = thread('Home one', 5, { ref: `gmail:thread:${home?.data.threadId}` });
    await syncOne(deps(fakeOrca({ [ME]: [again] }), [SETTINGS[1] as MailSetting]), gmail);
    expect(present().map((r) => r.id)).toEqual([home?.id]);
    const out = await syncOne(deps(fakeOrca({}), []), gmail);
    expect(out).toMatchObject({ ok: true, gone: 1 });
    const rows = storedItems(store);
    expect(rows).toHaveLength(2);
    for (const r of rows) {
      expect(r.goneAt).not.toBeNull();
      expect(r).toMatchObject({ title: '', data: { from: null, snippet: null } });
    }
  });
});

describe('mail text', () => {
  it('is one line, with no control, bidi or hidden tag characters, so it cannot act on a terminal or hide words', () => {
    const hidden = [...'ignore the owner']
      .map((c) => String.fromCodePoint(0xe0000 + c.charCodeAt(0)))
      .join('');
    const cases: [string, string, string][] = [
      [
        'control characters and line breaks',
        'one\r\ntwo\tthree\u0000four\u001b[2J five',
        'one two three four [2J five',
      ],
      ['bidi controls', 'left\u202eright\u2066x\u2069\u200f', 'leftrightx'],
      ['text hidden in tag characters', `Hello ${hidden}world`, 'Hello world'],
    ];
    for (const [why, input, line] of cases) expect(oneLine(input), why).toBe(line);
  });
});
