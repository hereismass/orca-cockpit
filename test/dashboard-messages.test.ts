import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DashboardOptions } from '../src/dashboard/dashboard.js';
import type { Settings } from '../src/settings.js';
import { openStore } from '../src/store/db.js';
import { settingsWith, type TestDashboard, testDashboard } from './dashboard-harness.js';
import { fakeRunner, tempStore } from './helpers.js';

/**
 * The message box, as the plugin's worker answers it: the message saved in the store (through
 * the real `cockpit` command, on a temporary store), the bot woken by the settings' command
 * with the same limits, and what the panel is told. Time is Vitest's fake clock; the intervals
 * are the real ones.
 */

let db: string;
let cleanup: () => void;
let app: TestDashboard | undefined;
beforeEach(() => {
  vi.useFakeTimers();
  const t = tempStore();
  db = t.path;
  cleanup = t.cleanup;
});
afterEach(async () => {
  vi.useRealTimers();
  await app?.close();
  app = undefined;
  cleanup();
});

/** Lets the fake clock run `ms`, with every promise settled on the way. */
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
/** How often `cockpit watch` looks at the store. */
const WATCH = 2_000;

/** A fake wake command: answers as told and records each run. Never the real `orca`. */
function wakeRunner(
  answer: () =>
    | { code: number; stderr?: string }
    | Promise<{ code: number; stderr?: string }> = () => ({
    code: 0,
  }),
) {
  return fakeRunner(async (command) => {
    if (command !== 'fake-wake') throw new Error(`unexpected command in test: ${command}`);
    const a = await answer();
    return { stdout: '', stderr: a.stderr ?? '', code: a.code };
  });
}

function settings(over: Partial<Settings['bot']> = {}): Settings {
  const s = settingsWith();
  s.bot = { ...s.bot, name: 'Helper', wake: ['fake-wake', 'run', 'abc'], ...over };
  return s;
}

const noCollectorRuns = fakeRunner(() => {
  throw new Error('no collector should run in these tests');
});

function start(opts: Partial<DashboardOptions> & { watch?: boolean } = {}) {
  app = testDashboard(db, noCollectorRuns, {
    wakeRun: wakeRunner(),
    settings: settings(),
    ...opts,
  });
  return app;
}

type Answer = Record<string, unknown> & {
  error?: { code: string; message: string };
  wake?: { state: string };
  retryAfterMs?: number;
};

const send = (a: TestDashboard, text: unknown = 'hello') =>
  a.handle('messages.send', { text }) as Promise<Answer>;
const wakes = (a: TestDashboard) => a.posts.filter((p) => p.event === 'wake').map((p) => p.payload);

function _storedCount(): number {
  const s = openStore(db);
  try {
    return (s.sqlite.prepare('SELECT count(*) AS n FROM messages').get() as { n: number }).n;
  } finally {
    s.close();
  }
}

/** Another program writes the store (a sync, say). */
function otherWrite(): void {
  const other = openStore(db);
  other.sqlite
    .prepare(`INSERT INTO notes (author, kind, body, created_at) VALUES ('x', 'y', '', ?)`)
    .run(new Date().toISOString());
  other.close();
}

describe('the store as the worker reads it', () => {
  it('reads its own change once, and one made by another program when the watch tells it', async () => {
    const a = start({ watch: true });
    await pass(WATCH);
    const reads = () => a.cockpitCalls.filter((c) => c[0] === 'status').length;
    const changedPosts = () => a.posts.filter((p) => p.event === 'changed').length;
    const before = { reads: reads(), posts: changedPosts() };
    await send(a);
    // The watch sees the same write 2 s later: not read, nor told, again.
    await pass(3 * WATCH);
    expect({ reads: reads() - before.reads, posts: changedPosts() - before.posts }).toEqual({
      reads: 1,
      posts: 1,
    });
    otherWrite();
    await pass(WATCH + 500);
    expect({ reads: reads() - before.reads, posts: changedPosts() - before.posts }).toEqual({
      reads: 2,
      posts: 2,
    });
  });

  it('reads a change after the store version went backwards (the store made again), then stops', async () => {
    const versionSet = (n: number) => {
      const other = openStore(db);
      other.sqlite.prepare('UPDATE store_version SET n = ?').run(n);
      other.close();
      otherWrite();
    };
    const a = start({ watch: true });
    await pass(WATCH);
    versionSet(100);
    await pass(WATCH + 500);
    const reads = () => a.cockpitCalls.filter((c) => c[0] === 'status').length;
    const before = reads();
    versionSet(0);
    await pass(WATCH + 500);
    expect(reads() - before).toBe(1);
    // The worker's own change: read once (and perhaps once more for the watch), never on a loop.
    await send(a);
    await pass(10 * WATCH);
    expect(reads() - before).toBeLessThanOrEqual(3);
  });
});

describe('a message from the message box', () => {
  it('is saved as written (a dash first included), from the page, answered at once without waiting for the wake, which is told as an event', async () => {
    const run = wakeRunner(async () => {
      await new Promise((r) => setTimeout(r, 10_000));
      return { code: 0 };
    });
    const a = start({ wakeRun: run });
    const r = await send(a, '--file the receipt in Taxes');
    expect(r).toMatchObject({
      version: 3,
      ok: true,
      message: { id: 1, text: '--file the receipt in Taxes', via: 'page', state: 'waiting' },
      wake: { state: 'waking', error: null },
    });
    expect(wakes(a)).toEqual([]);
    await pass(10_000);
    expect(wakes(a)).toEqual([expect.objectContaining({ state: 'woken', error: null })]);
    expect(run.calls.map((c) => [c.command, ...c.args])).toEqual([['fake-wake', 'run', 'abc']]);
    expect(a.posts.some((p) => p.event === 'changed')).toBe(true);
    expect(await a.load()).toMatchObject({ messages: [{ id: 1, state: 'waiting' }] });
    // Saved through the worker's own way into the command, with `--` before the text.
    expect(a.cockpitCalls).toContainEqual([
      'worker',
      'message',
      '--json',
      '--',
      '--file the receipt in Taxes',
    ]);
  });
});
