import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createWakeRunner,
  type WakeResult,
  Waker,
  type WakerOptions,
} from '../src/dashboard/wake.js';
import { createRunner } from '../src/lib/exec.js';
import { RateLimit } from '../src/lib/rate-limit.js';
import { fakeRunner } from './helpers.js';

/** Fake wake commands: small scripts in a temp folder. Never the real `orca`. */
let bin: string;
beforeEach(() => {
  bin = mkdtempSync(join(tmpdir(), 'cockpit-wake-'));
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(bin, { recursive: true, force: true });
});

function script(name: string, body: string): string {
  const file = join(bin, name);
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
  return file;
}

// The real clock, kept before any test fakes it: the scripts' processes run on it.
const realSetTimeout = globalThis.setTimeout;
const sleep = (ms: number) => new Promise((r) => realSetTimeout(r, ms));
/** Waits for a real process to get somewhere, failing after 10 s rather than hanging. */
async function until(what: string, ok: () => boolean) {
  const deadline = performance.now() + 10_000;
  while (!ok()) {
    if (performance.now() > deadline) throw new Error(`gave up waiting: ${what}`);
    await sleep(25);
  }
}
/** The pid a script wrote to `file`, once it has written all of it. */
const pidIn = (file: string) => {
  const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
  return /^\d+\n$/.test(text) ? Number(text) : null;
};
/** Waits for a script to write a pid to `file`, and gives it. */
async function pidWritten(what: string, file: string): Promise<number> {
  await until(what, () => pidIn(file) !== null);
  return pidIn(file) as number;
}
/**
 * The limit's timers on Vitest's clock, so a limit passes only once the script is ready, however
 * busy the machine (on the real clock, a loaded run could time out before the shell started).
 */
const fakeLimit = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe('the wake command runner', () => {
  const run = createWakeRunner();

  it('runs the command with its arguments, without a shell', async () => {
    const log = join(bin, 'log');
    const cmd = script('wake', `printf '%s|' "$@" >> '${log}'`);
    const r = await run(cmd, ['automations', 'run', 'id with spaces; $(touch nope)'], {
      timeoutMs: 2000,
    });
    expect(r.code).toBe(0);
    expect(readFileSync(log, 'utf8')).toBe('automations|run|id with spaces; $(touch nope)|');
    expect(existsSync('nope')).toBe(false);
  });

  it('runs every other command without a shell too (createRunner)', async () => {
    const log = join(bin, 'log2');
    const cmd = script('any', `printf '%s|' "$@" >> '${log}'`);
    const r = await createRunner()(cmd, ['a; touch nope2', '$(touch nope3)'], { timeoutMs: 2000 });
    expect(r.code).toBe(0);
    expect(readFileSync(log, 'utf8')).toBe('a; touch nope2|$(touch nope3)|');
    expect([existsSync('nope2'), existsSync('nope3')]).toEqual([false, false]);
  });

  it('says clearly when the command does not exist', async () => {
    await expect(run(join(bin, 'no-such-command'), [], { timeoutMs: 1000 })).rejects.toThrow(
      'command not found',
    );
  });

  it('gives the exit code and output of a failing command', async () => {
    const cmd = script('busy', `echo 'automation is already running' >&2; exit 3`);
    expect(await run(cmd, [], { timeoutMs: 2000 })).toMatchObject({
      code: 3,
      stderr: 'automation is already running\n',
    });
  });

  it('stops a slow command at its limit, its children too', async () => {
    fakeLimit();
    const pidFile = join(bin, 'child.pid');
    const cmd = script('slow', `sleep 60 & echo $! > '${pidFile}'; wait`);
    const result = run(cmd, [], { timeoutMs: 1000 });
    const child = await pidWritten('the child started', pidFile);
    vi.advanceTimersByTime(1000);
    await expect(result).rejects.toThrow(/timed out/);
    // The child gets SIGTERM with its group at once, and is gone once the system reaps it.
    await until('the child stopped', () => !alive(child));
  });

  it('kills a command that ignores SIGTERM, two seconds after the limit', async () => {
    fakeLimit();
    const pidFile = join(bin, 'stubborn.pid');
    const cmd = script(
      'stubborn',
      `trap '' TERM; echo $$ > '${pidFile}'; while :; do sleep 0.1; done`,
    );
    let settled = false;
    const result = run(cmd, [], { timeoutMs: 1000 }).finally(() => {
      settled = true;
    });
    result.catch(() => undefined);
    const shell = await pidWritten('the trap set', pidFile);
    // At the limit, SIGTERM, which it ignores: still running a moment later.
    vi.advanceTimersByTime(1000);
    await sleep(300);
    expect([settled, alive(shell)]).toEqual([false, true]);
    // Two seconds after the limit, SIGKILL.
    vi.advanceTimersByTime(2000);
    await expect(result).rejects.toThrow(/timed out/);
    await until('the shell killed', () => !alive(shell));
  });

  it('answers when the command exits, even if a child it left holds the output', async () => {
    // No limit ever passes here: waiting for the child's 30 s would run past the test's timeout.
    fakeLimit();
    const pidFile = join(bin, 'bg.pid');
    const cmd = script('detach', `sleep 30 & echo $! > '${pidFile}'; exit 0`);
    expect((await run(cmd, [], { timeoutMs: 5000 })).code).toBe(0);
    process.kill(await pidWritten('the child started', pidFile), 'SIGKILL');
  });

  it('keeps only the start of a large output', async () => {
    const cmd = script('chatty', `head -c 20000000 /dev/zero | tr '\\0' 'x'; echo done >&2`);
    const r = await run(cmd, [], { timeoutMs: 10_000 });
    expect(r.code).toBe(0);
    expect(r.stdout.length).toBe(4096);
    expect(r.stderr).toBe('done\n');
  });

  it('leaves no process of these commands behind', () => {
    // Every command above ended, with every child it started (the detached one was killed).
    const leftovers = execFileSync('ps', ['-axo', 'command'], { encoding: 'utf8' })
      .split('\n')
      .filter((l) => l.includes(bin));
    expect(leftovers).toEqual([]);
  });
});

/** A waker with a fake command and a store stand-in, on Vitest's fake clock. */
function waker(over: Partial<WakerOptions> = {}) {
  const store = { waiting: true, takenAt: null as string | null };
  const results: WakeResult[] = [];
  const run = fakeRunner(() => ({ stdout: '', stderr: '', code: 0 }));
  const w = new Waker({
    command: ['wake'],
    run,
    timeoutMs: 2000,
    now: () => new Date(),
    needed: () => store.waiting,
    lastTakenAt: () => store.takenAt,
    onResult: (r) => results.push(r),
    ...over,
  });
  /** The bot's run takes everything. */
  const take = () => {
    store.takenAt = new Date().toISOString();
    store.waiting = false;
  };
  return { w, store, results, run: (over.run as typeof run | undefined) ?? run, take };
}

/** Lets the fake clock run `ms`, with every promise settled on the way. */
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const MIN = 60_000;
const HOUR = 60 * MIN;

describe('the waker', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('says off when no command is set, and runs nothing', () => {
    const run = fakeRunner(() => ({ stdout: '', stderr: '', code: 0 }));
    const { w } = waker({ command: null, run });
    expect(w.request().state).toBe('off');
    expect(w.configured).toBe(false);
    expect(run.calls).toEqual([]);
  });

  it('answers at once with waking, and reports the outcome', async () => {
    const run = fakeRunner(async () => {
      await new Promise((r) => setTimeout(r, 200));
      return { stdout: '', stderr: '', code: 0 };
    });
    const { w, results } = waker({ run });
    expect(w.request().state).toBe('waking');
    expect(results).toEqual([]);
    await pass(200);
    expect(results).toEqual([{ state: 'woken', at: expect.any(String), error: null }]);
  });

  it('does not wake a second run before the first has taken; wakes again once it has, once', async () => {
    const { w, run, take, store } = waker();
    w.request();
    await pass(0);
    // More messages while the woken run is starting: no second run.
    for (let i = 0; i < 5; i++) expect(w.request().state).toBe('queued');
    await pass(MIN);
    expect(run.calls).toHaveLength(1);
    // The run takes them all: nothing is woken until a message needs it.
    take();
    w.poke();
    await pass(MIN);
    expect(run.calls).toHaveLength(1);
    store.waiting = true;
    expect(w.request().state).toBe('waking');
    expect(run.calls).toHaveLength(2);
    // It takes some, but one came after its take: woken again, once.
    await pass(MIN);
    store.takenAt = new Date().toISOString();
    w.poke();
    await pass(0);
    expect(run.calls).toHaveLength(3);
    await pass(MIN);
    w.poke();
    expect(run.calls).toHaveLength(3);
    await w.close();
  });

  it('wakes again 3 minutes after a woken run that never takes, stops after two, says so once, and starts again on a new message or a take', async () => {
    const { w, run, results, take, store } = waker();
    w.request();
    await pass(3 * MIN - 1);
    expect(run.calls).toHaveLength(1);
    await pass(1);
    expect(run.calls).toHaveLength(2);
    // The second wake also went unanswered: no third, however long it waits or is poked.
    await pass(HOUR);
    w.poke();
    await pass(0);
    expect(run.calls).toHaveLength(2);
    expect(results.filter((r) => r.stopped)).toEqual([
      {
        state: 'failed',
        at: expect.any(String),
        error: expect.stringContaining('woken 2 times and took no message'),
        stopped: true,
      },
    ]);
    expect(w.stalled).not.toBeNull();
    // A new message: woken again (and again stopped after two unanswered wakes).
    expect(w.request().state).toBe('waking');
    expect(w.stalled).toBeNull();
    await pass(HOUR);
    expect(run.calls).toHaveLength(4);
    // A take resets the count: the bot is answering again.
    take();
    store.waiting = true;
    w.poke();
    await pass(0);
    expect(run.calls).toHaveLength(5);
    await w.close();
  });

  it('never runs more often than once in 5 seconds', async () => {
    const { w, run, take, store } = waker();
    w.request();
    await pass(10);
    take();
    store.waiting = true;
    expect(w.request().state).toBe('queued');
    await pass(4_989);
    expect(run.calls).toHaveLength(1);
    await pass(1);
    expect(run.calls).toHaveLength(2);
    await w.close();
  });

  it('retries a failed wake once, a minute later, only if a message still waits', async () => {
    const run = fakeRunner(() => ({ stdout: '', stderr: 'already running', code: 1 }));
    const { w, results, store } = waker({ run });
    w.request();
    await pass(0);
    expect(results[0]?.state).toBe('failed');
    // Other writes to the store do not make it retry early.
    w.poke();
    await pass(MIN - 1);
    expect(run.calls).toHaveLength(1);
    await pass(1);
    expect(run.calls).toHaveLength(2);
    // Once only: the retry failed too, and nothing else is tried until a new message.
    await pass(HOUR);
    expect(run.calls).toHaveLength(2);
    expect(w.request().state).toBe('waking');
    expect(run.calls).toHaveLength(3);
    // Nothing waits any more: no retry.
    store.waiting = false;
    await pass(HOUR);
    expect(run.calls).toHaveLength(3);
    await w.close();
  });

  it('never runs two at once', async () => {
    let active = 0;
    let most = 0;
    const run = fakeRunner(async () => {
      active++;
      most = Math.max(most, active);
      await new Promise((r) => setTimeout(r, 150));
      active--;
      return { stdout: '', stderr: '', code: 1 };
    });
    const { w } = waker({ run });
    w.request();
    await pass(20);
    expect(w.request().state).toBe('queued');
    await pass(2 * MIN);
    expect(run.calls).toHaveLength(2);
    expect(most).toBe(1);
    await w.close();
  });

  it('cancels a planned wake on close', async () => {
    const { w, run } = waker();
    w.request();
    await pass(0);
    w.request();
    await w.close();
    await pass(HOUR);
    expect(run.calls).toHaveLength(1);
  });
});

describe('RateLimit', () => {
  it('allows max per window, then says how long to wait', () => {
    let t = 0;
    const r = new RateLimit(3, 1000, () => t);
    expect(r.take().ok).toBe(true);
    t = 100;
    expect(r.take().ok).toBe(true);
    expect(r.take().ok).toBe(true);
    expect(r.take()).toEqual({ ok: false, retryAfterMs: 900 });
    t = 1000;
    expect(r.take().ok).toBe(true);
    expect(r.take().ok).toBe(false);
  });
});
