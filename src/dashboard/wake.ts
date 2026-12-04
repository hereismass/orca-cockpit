import { spawn } from 'node:child_process';
import {
  CommandNotFoundError,
  firstLine,
  messageOf,
  type Runner,
  type RunResult,
} from '../lib/exec.js';

/**
 * Wakes the bot after a message is saved, by running one configured command (on the owner's
 * Mac, `orca automations run <id>`): with an argument array, never through a shell, and with a
 * hard time limit. The message is in the store before the command runs, so a missing, failing
 * or slow command loses nothing: it waits for the bot's next run.
 *
 * One run of the bot takes every waiting message (and takes again until nothing is left), so:
 * - after a wake that worked, the bot is not woken again until a `take` has happened since,
 *   or 3 minutes have passed without one (the run never started, say);
 * - the command never runs more often than once per 5 seconds, and never twice at once;
 * - a wake that failed (the bot already running, say) is tried once more after
 *   a minute, if a message still waits then.
 */

/**
 * In the answer to a new message: `waking`: the command was started for it, and its outcome
 * comes as a `wake` event. `queued`: the bot was woken moments ago (or is being woken) and has
 * not taken yet; it takes this message in that run, or is woken again. `off`: no command.
 * In `wake` events: `woken` (it ran and exited 0) or `failed` (with `error`).
 */
export type WakeState = 'waking' | 'queued' | 'off' | 'woken' | 'failed';

export interface WakeResult {
  state: WakeState;
  at: string;
  /** With `failed`: why. */
  error: string | null;
  /**
   * In a `wake` event: true when the worker stopped waking the bot because it was woken
   * `MAX_UNANSWERED_WAKES` times in a row and never took (until the next message).
   */
  stopped?: boolean;
}

/** Successful wakes in a row with no `take` since, after which the worker stops waking the bot. */
export const MAX_UNANSWERED_WAKES = 2;

/** The command runs at most once per this long; one run of the bot takes every message. */
const GAP_MS = 5_000;
/** How long a wake that worked may go without a `take` before the bot is woken again. */
const TAKE_WAIT_MS = 3 * 60_000;
/** When a wake failed, it is tried once more this much later. */
const RETRY_AFTER_MS = 60_000;

export interface WakerOptions {
  command: readonly string[] | null;
  run: Runner;
  timeoutMs: number;
  now: () => Date;
  /** True while a message is waiting. */
  needed: () => boolean;
  /** When the bot last took messages (the newest `taken_at`), or null. */
  lastTakenAt: () => string | null;
  /** Every wake that ran: `woken` or `failed`. */
  onResult?: (result: WakeResult) => void;
  /** Called when what `memory()` gives changed, so the worker keeps it across a restart. */
  onMemory?: (memory: WakeMemory) => void;
}

/**
 * What a worker must remember across a restart so that the limits hold over restarts too: when
 * the bot was last woken and how that went, how many wakes it has not answered, and whether
 * waking stopped.
 */
export interface WakeMemory {
  /** The wake command these were for: another command starts afresh. */
  command: string[] | null;
  lastStartAt: string | null;
  lastOutcome: 'woken' | 'failed' | null;
  retried: boolean;
  unanswered: number;
  stalled: string | null;
}

type Trigger = 'message' | 'later';

export class Waker {
  private lastStart = Number.NEGATIVE_INFINITY;
  /** Wall-clock time of the last start, compared with the bot's `taken_at`. */
  private lastStartAt = '';
  private lastOutcome: 'woken' | 'failed' | null = null;
  /** The one retry after a failure was used; a new message clears it. */
  private retried = false;
  /** Successful wakes since the bot last took; a take or a new message clears it. */
  private unanswered = 0;
  /** Why waking stopped (the bot never took), until the next message or take; else null. */
  stalled: string | null = null;
  private inFlight: Promise<WakeResult> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private timerAt = Number.POSITIVE_INFINITY;
  private closed = false;
  /** How many times the command was started. */
  runs = 0;

  constructor(private readonly opts: WakerOptions) {}

  /** A monotonic clock, in milliseconds. */
  private clock(): number {
    return performance.now();
  }

  /** What a later worker needs to go on where this one stopped. */
  memory(): WakeMemory {
    return {
      command: this.opts.command ? [...this.opts.command] : null,
      lastStartAt: this.lastStartAt || null,
      lastOutcome: this.lastOutcome,
      retried: this.retried,
      unanswered: this.unanswered,
      stalled: this.stalled,
    };
  }

  /**
   * Goes on from what an earlier worker remembered (before anything else happens), if it was
   * for the same wake command: a command fixed since (or changed) starts afresh, so messages
   * that wait are woken for at the next change.
   */
  restore(m: WakeMemory): void {
    if (JSON.stringify(m.command ?? null) !== JSON.stringify(this.opts.command ?? null)) return;
    if (m.lastStartAt) {
      const ago = this.opts.now().getTime() - Date.parse(m.lastStartAt);
      if (Number.isFinite(ago)) {
        this.lastStart = this.clock() - Math.max(0, ago);
        this.lastStartAt = m.lastStartAt;
      }
    }
    this.lastOutcome =
      m.lastOutcome === 'woken' || m.lastOutcome === 'failed' ? m.lastOutcome : null;
    this.retried = m.retried === true;
    this.unanswered = Number.isInteger(m.unanswered) ? m.unanswered : 0;
    this.stalled = typeof m.stalled === 'string' ? m.stalled : null;
  }

  private remember(): void {
    this.opts.onMemory?.(this.memory());
  }

  get configured(): boolean {
    return this.opts.command !== null && this.opts.command.length > 0;
  }

  /** A message was saved: wake the bot now if that is useful, or arrange it. Never waits. */
  request(): WakeResult {
    const at = this.opts.now().toISOString();
    if (!this.configured) return { state: 'off', at, error: null };
    this.retried = false;
    this.unanswered = 0;
    this.stalled = null;
    return { state: this.plan('message') ? 'waking' : 'queued', at, error: null };
  }

  /** Something else wrote the store (the bot took messages, say): look again. */
  poke(): void {
    if (this.configured) this.plan('later');
  }

  /** Waits for a running wake (it ends within its time limit); cancels a planned one. */
  async close(): Promise<void> {
    this.closed = true;
    this.clearTimer();
    await this.inFlight;
  }

  /** Starts the command now, or plans a later look. Returns whether it started. */
  private plan(trigger: Trigger): boolean {
    const started = this.decide(trigger);
    this.remember();
    return started;
  }

  private decide(trigger: Trigger): boolean {
    if (this.closed || this.inFlight || !this.opts.needed()) return false;
    const t = this.clock();
    let when = this.lastStart + GAP_MS;
    const taken = this.takenSinceWake();
    if (taken) {
      this.unanswered = 0;
      this.stalled = null;
    }
    if (this.lastOutcome === 'woken' && !taken) {
      if (this.unanswered >= MAX_UNANSWERED_WAKES) {
        // Woken twice and it never took: its runs do not reach this store (another
        // COCKPIT_DB, a run that fails early, a prompt without the recipe). Stop until the
        // next message rather than start a run every few minutes for ever.
        if (!this.stalled) {
          this.stalled = `the bot was woken ${MAX_UNANSWERED_WAKES} times and took no message; it is not woken again until the next message. Check that its run uses \`cockpit messages take\` on this store.`;
          this.opts.onResult?.({
            state: 'failed',
            at: this.opts.now().toISOString(),
            error: this.stalled,
            stopped: true,
          });
        }
        return false;
      }
      // The run just woken has not taken yet: it will get this message. If it never takes,
      // wake again later; a take before then brings us back here through poke().
      when = Math.max(when, this.lastStart + TAKE_WAIT_MS);
    } else if (this.lastOutcome === 'failed' && trigger === 'later') {
      if (this.retried) return false;
      when = Math.max(when, this.lastStart + RETRY_AFTER_MS);
      if (t >= when) this.retried = true;
    }
    if (t < when) {
      this.scheduleAt(when);
      return false;
    }
    this.start();
    return true;
  }

  private takenSinceWake(): boolean {
    const taken = this.opts.lastTakenAt();
    // Strictly after: a take in the same millisecond as the wake was not that run's.
    return taken !== null && taken > this.lastStartAt;
  }

  private scheduleAt(when: number): void {
    if (this.closed || (this.timer && this.timerAt <= when)) return;
    this.clearTimer();
    this.timerAt = when;
    this.timer = setTimeout(
      () => {
        this.timer = null;
        this.timerAt = Number.POSITIVE_INFINITY;
        this.plan('later');
      },
      Math.max(0, when - this.clock()),
    );
    this.timer.unref?.();
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.timerAt = Number.POSITIVE_INFINITY;
  }

  private start(): void {
    this.clearTimer();
    const [command, ...args] = this.opts.command as string[];
    this.lastStart = this.clock();
    this.lastStartAt = this.opts.now().toISOString();
    this.runs++;
    const done = (state: 'woken' | 'failed', error: string | null): WakeResult => ({
      state,
      at: this.opts.now().toISOString(),
      error,
    });
    this.inFlight = this.opts
      .run(command as string, args, { timeoutMs: this.opts.timeoutMs })
      .then(
        (r) => {
          if (r.code === 0) return done('woken', null);
          const why = firstLine(r.stderr || r.stdout);
          return done('failed', `${command} exited with code ${r.code}${why ? `: ${why}` : ''}`);
        },
        (err: unknown) => done('failed', messageOf(err)),
      )
      .then((result) => {
        this.inFlight = null;
        this.lastOutcome = result.state === 'woken' ? 'woken' : 'failed';
        if (result.state === 'woken') this.unanswered++;
        this.opts.onResult?.(result);
        this.plan('later');
        return result;
      });
  }
}

/** Only the start of the wake command's output is kept; only its first line is ever used. */
const KEEP_OUTPUT_BYTES = 4096;
/** After the time limit, SIGTERM; this much later, SIGKILL. */
const KILL_AFTER_MS = 2000;

/**
 * Runs the wake command in its own process group, so its time limit is a hard limit: at the
 * limit the whole group gets SIGTERM, and SIGKILL two seconds later (a command that ignores
 * SIGTERM, or one that started children, ends too). Only the first 4 KB of its output are
 * kept. It answers when the command exits; a child it left holding the output does not delay it.
 */
export function createWakeRunner(env: NodeJS.ProcessEnv = process.env): Runner {
  return (command, args, opts) =>
    new Promise<RunResult>((resolve, reject) => {
      const timeoutMs = opts?.timeoutMs ?? 30_000;
      const child = spawn(command, args, {
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: opts?.env ?? env,
      });
      const out = { stdout: '', stderr: '' };
      const keep = (which: 'stdout' | 'stderr') => (chunk: Buffer) => {
        if (out[which].length < KEEP_OUTPUT_BYTES)
          out[which] += chunk.toString('utf8').slice(0, KEEP_OUTPUT_BYTES - out[which].length);
      };
      child.stdout.on('data', keep('stdout'));
      child.stderr.on('data', keep('stderr'));
      let timedOut = false;
      const killGroup = (signal: NodeJS.Signals) => {
        try {
          if (child.pid !== undefined) process.kill(-child.pid, signal);
        } catch {
          // already gone
        }
      };
      const term = setTimeout(() => {
        timedOut = true;
        killGroup('SIGTERM');
      }, timeoutMs);
      const kill = setTimeout(() => killGroup('SIGKILL'), timeoutMs + KILL_AFTER_MS);
      const finish = () => {
        clearTimeout(term);
        // Leave the SIGKILL armed only for a command that timed out: its group must end.
        if (!timedOut) clearTimeout(kill);
        child.stdout.destroy();
        child.stderr.destroy();
      };
      child.once('error', (err: NodeJS.ErrnoException) => {
        finish();
        clearTimeout(kill);
        reject(err.code === 'ENOENT' ? new CommandNotFoundError(command) : err);
      });
      child.once('exit', (code, signal) => {
        finish();
        if (timedOut) {
          reject(
            new Error(
              `${command} timed out after ${Math.round(timeoutMs / 1000)} s and was stopped`,
            ),
          );
          return;
        }
        resolve({ ...out, code: code ?? (signal ? 128 : 1) });
      });
    });
}
