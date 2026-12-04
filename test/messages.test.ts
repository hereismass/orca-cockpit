import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { main } from '../src/cli.js';
import { printable } from '../src/lib/words.js';
import {
  addMessage,
  finishMessage,
  listMessages,
  MAX_ATTEMPTS,
  MAX_MESSAGE_LENGTH,
  MAX_RESULT_LENGTH,
  takeMessages,
} from '../src/messages.js';
import { openStore, type Store } from '../src/store/db.js';
import { tempStore } from './helpers.js';

const T0 = new Date('2026-11-25T12:00:00.000Z');
const later = (ms: number) => new Date(T0.getTime() + ms);
const MIN = 60_000;

let path: string;
let cleanup: () => void;
let store: Store;
beforeEach(() => {
  const t = tempStore();
  path = t.path;
  cleanup = t.cleanup;
  store = openStore(path);
});
afterEach(() => {
  store.close();
  cleanup();
});

async function cli(args: string[], now = T0) {
  let stdout = '';
  let stderr = '';
  const code = await main(args, {
    stdout: (t) => {
      stdout += t;
    },
    stderr: (t) => {
      stderr += t;
    },
    env: { COCKPIT_DB: path },
    now: () => now,
    width: 120,
  });
  return { code, stdout, stderr, json: () => JSON.parse(stdout) };
}

describe('messages in the store', () => {
  it('adds a message as waiting, trimmed, and lists the newest first', () => {
    const a = addMessage(store, '  file this under taxes \n', { via: 'page', now: T0 });
    const b = addMessage(store, 'second', { via: 'cli', now: later(1000) });
    expect(a).toEqual({
      id: 1,
      text: 'file this under taxes',
      via: 'page',
      createdAt: T0.toISOString(),
      state: 'waiting',
      takenBy: null,
      takenAt: null,
      attempts: 0,
      finishedAt: null,
      result: null,
      error: null,
    });
    expect(listMessages(store).map((m) => m.id)).toEqual([b.id, a.id]);
    expect(listMessages(store, { limit: 1 }).map((m) => m.id)).toEqual([b.id]);
  });

  it('refuses an empty message and one over the limit, and stores nothing', () => {
    expect(() => addMessage(store, '  \n ', { via: 'page', now: T0 })).toThrow(/empty/);
    expect(() =>
      addMessage(store, 'x'.repeat(MAX_MESSAGE_LENGTH + 1), { via: 'page', now: T0 }),
    ).toThrow(/too long/);
    // Counted in characters, not bytes or UTF-16 units.
    expect(addMessage(store, '😀'.repeat(MAX_MESSAGE_LENGTH), { via: 'page', now: T0 }).id).toBe(1);
    expect(listMessages(store)).toHaveLength(1);
  });

  it('takes every waiting message once, oldest first, at most --limit, and records who and when', () => {
    addMessage(store, 'one', { via: 'page', now: T0 });
    addMessage(store, 'two', { via: 'page', now: later(1000) });
    const first = takeMessages(store, { by: 'helper', now: later(MIN) });
    expect(first.messages.map((m) => m.text)).toEqual(['one', 'two']);
    expect(first.messages[0]).toMatchObject({
      state: 'taken',
      takenBy: 'helper',
      takenAt: later(MIN).toISOString(),
      attempts: 1,
    });
    expect(takeMessages(store, { by: 'helper', now: later(2 * MIN) }).messages).toEqual([]);
    expect(listMessages(store, { waiting: true })).toEqual([]);
    // At most --limit, oldest first.
    for (let i = 0; i < 3; i++) addMessage(store, `m${i}`, { via: 'cli', now: later(3 * MIN + i) });
    const r = takeMessages(store, { by: 'b', now: later(4 * MIN), limit: 2 });
    expect(r.messages.map((m) => m.text)).toEqual(['m0', 'm1']);
    expect(listMessages(store, { waiting: true }).map((m) => m.text)).toEqual(['m2']);
  });

  it('puts a message taken long ago and never finished back, and takes it again; never a finished one', () => {
    addMessage(store, 'lost in a run that died', { via: 'page', now: T0 });
    takeMessages(store, { by: 'run-1', now: T0 });
    // Not yet stale: the next run does not get it.
    const soon = takeMessages(store, { by: 'run-2', now: later(29 * MIN) });
    expect(soon).toMatchObject({ reclaimed: [], messages: [] });
    const r = takeMessages(store, { by: 'run-3', now: later(30 * MIN) });
    expect(r.reclaimed).toEqual([1]);
    expect(r.messages).toMatchObject([{ id: 1, takenBy: 'run-3', attempts: 2 }]);
    // With a shorter limit of our own.
    const r2 = takeMessages(store, { by: 'run-4', now: later(35 * MIN), reclaimAfterMs: 5 * MIN });
    expect(r2.messages).toMatchObject([{ id: 1, takenBy: 'run-4', attempts: 3 }]);
    // Never a finished one.
    finishMessage(store, 1, { state: 'done', text: 'Filed in Taxes 2026', now: later(36 * MIN) });
    expect(takeMessages(store, { by: 'b', now: later(24 * 60 * MIN) })).toMatchObject({
      reclaimed: [],
      messages: [],
    });
    expect(listMessages(store)[0]).toMatchObject({ state: 'done', result: 'Filed in Taxes 2026' });
  });

  it('finishes a message once: done with its line (cut when very long), or failed with the reason', () => {
    addMessage(store, 'a', { via: 'page', now: T0 });
    addMessage(store, 'b', { via: 'page', now: T0 });
    takeMessages(store, { by: 'b', now: T0 });
    const done = finishMessage(store, 1, { state: 'done', text: 'Sent to Notes', now: later(1) });
    expect(done).toMatchObject({
      state: 'done',
      result: 'Sent to Notes',
      error: null,
      finishedAt: later(1).toISOString(),
    });
    const failed = finishMessage(store, 2, {
      state: 'failed',
      text: 'No such list',
      now: later(2),
    });
    expect(failed).toMatchObject({ state: 'failed', result: null, error: 'No such list' });
    expect(() => finishMessage(store, 1, { state: 'failed', text: 'x', now: T0 })).toThrow(
      /already done/,
    );
    expect(() => finishMessage(store, 99, { state: 'done', text: 'x', now: T0 })).toThrow(
      /no message 99/,
    );
    expect(() => finishMessage(store, 2, { state: 'done', text: ' ', now: T0 })).toThrow();
    // A very long result line is cut.
    addMessage(store, 'c', { via: 'page', now: T0 });
    const long = finishMessage(store, 3, {
      state: 'done',
      text: 'y'.repeat(MAX_RESULT_LENGTH + 50),
      now: T0,
    });
    expect(long.result).toBe(`${'y'.repeat(MAX_RESULT_LENGTH)}…`);
  });
});

describe('two takes at once', () => {
  it('gives all waiting messages to exactly one of two takes started together', async () => {
    for (let i = 0; i < 20; i++) addMessage(store, `m${i}`, { via: 'cli', now: later(i) });
    const [a, b] = await Promise.all([
      cli(['messages', 'take', '--by', 'one', '--json'], later(MIN)),
      cli(['messages', 'take', '--by', 'two', '--json'], later(MIN)),
    ]);
    const counts = [a.json().messages.length, b.json().messages.length].sort();
    expect(counts).toEqual([0, 20]);
  });
});

describe('cockpit messages', () => {
  it('adds, lists, takes, finishes, with --json', async () => {
    const add = await cli(['messages', 'add', 'Book the dentist', '--json']);
    expect(add.code).toBe(0);
    expect(add.json()).toMatchObject({
      version: 3,
      ok: true,
      message: { id: 1, text: 'Book the dentist', via: 'cli', state: 'waiting' },
    });
    await cli(['messages', 'add', 'Call the bank']);
    const waiting = await cli(['messages', 'list', '--waiting', '--json']);
    expect(waiting.json()).toMatchObject({
      version: 3,
      ok: true,
      generatedAt: T0.toISOString(),
      messages: [{ id: 2 }, { id: 1 }],
    });
    const take = await cli(['messages', 'take', '--by', 'helper', '--json'], later(MIN));
    expect(take.json()).toMatchObject({
      version: 3,
      ok: true,
      takenBy: 'helper',
      takenAt: later(MIN).toISOString(),
      reclaimed: [],
      messages: [
        { id: 1, state: 'taken' },
        { id: 2, state: 'taken' },
      ],
    });
    const done = await cli([
      'messages',
      'done',
      '1',
      '--result',
      'Added to Calendar, Tuesday',
      '--json',
    ]);
    expect(done.json()).toMatchObject({
      ok: true,
      message: { id: 1, state: 'done', result: 'Added to Calendar, Tuesday' },
    });
    const fail = await cli(['messages', 'fail', '2', '--reason', 'No bank on file', '--json']);
    expect(fail.json()).toMatchObject({
      message: { id: 2, state: 'failed', error: 'No bank on file' },
    });
    const list = await cli(['messages', 'list']);
    expect(list.stdout).toContain('Added to Calendar, Tuesday');
    expect(list.stdout).toContain('No bank on file');
  });

  it('answers bad usage with exit 2 and a JSON error', async () => {
    for (const args of [
      ['messages', 'add', '   ', '--json'],
      ['messages', 'done', '7', '--result', 'x', '--json'],
      ['messages', 'done', 'abc', '--result', 'x', '--json'],
      ['messages', 'take', '--reclaim-after', 'soon', '--json'],
      ['messages', 'list', '--limit', '0', '--json'],
    ]) {
      const r = await cli(args);
      expect(r.code, args.join(' ')).toBe(2);
      expect(r.json(), args.join(' ')).toMatchObject({ ok: false, error: { code: 'usage' } });
    }
    const missing = await cli(['messages', 'done', '1', '--json']);
    expect(missing.code).toBe(2);
    const twice = await cli(['messages', 'add', 'x']);
    expect(twice.code).toBe(0);
    await cli(['messages', 'done', '1', '--result', 'ok']);
    const again = await cli(['messages', 'fail', '1', '--reason', 'late', '--json']);
    expect(again.code).toBe(2);
    expect(again.json().error.message).toContain('already done');
  });
});

describe('a message the bot never finishes', () => {
  it('is put back twice, then marked failed after its third take, saying why', () => {
    addMessage(store, 'makes the bot crash', { via: 'page', now: T0 });
    let t = T0.getTime();
    const at = () => new Date(t);
    takeMessages(store, { by: 'run-1', now: at() });
    for (const attempt of [2, 3]) {
      t += 31 * MIN;
      const r = takeMessages(store, { by: `run-${attempt}`, now: at() });
      expect(r).toMatchObject({
        reclaimed: [1],
        gaveUp: [],
        messages: [{ id: 1, attempts: attempt }],
      });
    }
    t += 31 * MIN;
    const last = takeMessages(store, { by: 'run-4', now: at() });
    expect(last).toMatchObject({ reclaimed: [], gaveUp: [1], messages: [] });
    expect(listMessages(store)[0]).toMatchObject({
      state: 'failed',
      attempts: 3,
      finishedAt: at().toISOString(),
      error: `taken ${MAX_ATTEMPTS} times and never finished: the bot's runs may be failing on this message`,
    });
    // It stays failed.
    t += 24 * 60 * MIN;
    expect(takeMessages(store, { by: 'run-5', now: at() })).toMatchObject({
      gaveUp: [],
      messages: [],
    });
  });

  it('says so in the take command’s output', async () => {
    addMessage(store, 'x', { via: 'cli', now: T0 });
    for (let i = 0; i < 3; i++) takeMessages(store, { by: 'b', now: later(i * 31 * MIN) });
    const r = await cli(['messages', 'take', '--json'], later(3 * 31 * MIN));
    expect(r.json()).toMatchObject({ gaveUp: [1], messages: [] });
    const text = await cli(['messages', 'take'], later(3 * 31 * MIN));
    expect(text.stdout).toContain('nothing waiting');
  });
});

describe('control characters', () => {
  const ESC = '\u001b';
  it('are dropped from stored text (line breaks and tabs stay) and results (one line), bidi controls too', () => {
    const m = addMessage(store, `a${ESC}[31mred${ESC}[0m\r\nnext\tline\u0007\u009b`, {
      via: 'page',
      now: T0,
    });
    expect(m.text).toBe('a[31mred[0m\nnext\tline');
    const done = finishMessage(store, m.id, {
      state: 'done',
      text: `Filed${ESC}]0;title\u0007 in\n\nNotes`,
      now: T0,
    });
    expect(done.result).toBe('Filed]0;title in Notes');
    expect(printable(`x${ESC}y\nz`, { oneLine: true })).toBe('xy z');
    // Bidirectional controls too, so they cannot reorder what a terminal shows.
    expect(
      addMessage(store, 'pay \u202eevil\u202c \u2066x\u2069 \u200fy\u061c', { via: 'cli', now: T0 })
        .text,
    ).toBe('pay evil x y');
    expect(printable('a\u202eb\u2067c')).toBe('abc');
  });

  it('never reach the terminal from the command', async () => {
    // Written straight into the store, as an older version or another program could have.
    store.sqlite
      .prepare(
        `INSERT INTO messages (text, via, created_at, state, result) VALUES (?, 'cli', ?, 'done', ?)`,
      )
      .run(`evil${ESC}[2J`, T0.toISOString(), `res${ESC}]8;;http://x\u0007`);
    store.sqlite
      .prepare(
        `INSERT INTO messages (text, via, created_at, state) VALUES (?, 'cli', ?, 'waiting')`,
      )
      .run(`wait${ESC}[1A`, T0.toISOString());
    const list = await cli(['messages', 'list']);
    const take = await cli(['messages', 'take']);
    for (const out of [list.stdout, take.stdout]) expect(out).not.toContain(ESC);
    expect(list.stdout).toContain('evil[2J');
    // --json keeps the stored value, escaped by JSON.
    expect((await cli(['messages', 'list', '--json'])).stdout).toContain('\\u001b');
  });
});
