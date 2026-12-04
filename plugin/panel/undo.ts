import { useEffect, useReducer, useRef } from 'react';

/**
 * The panel's 5-second undo (Clean up, a suggested move, a workflow action, Tick done). A click
 * is not sent at once: the row counts down for `UNDO_MS` with an Undo, and only then is the
 * action asked of the worker. The countdown lives in this panel only (never in storage), so
 * closing or reloading the panel during it cancels it: nothing was sent.
 */

export const UNDO_MS = 5_000;

interface Timers {
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
}

interface Pending {
  force: boolean;
  /** When the removal will be sent, on `clock`'s scale. */
  dueAt: number;
}

/**
 * The rows counting down. `send` is called once per row, after `delayMs`, unless `undo` or
 * `dispose` came first.
 */
export class UndoQueue {
  private pending = new Map<string, Pending & { handle: unknown }>();
  private readonly timers: Timers;
  private readonly clock: () => number;
  private readonly delayMs: number;

  constructor(
    private readonly send: (id: string, force: boolean) => void,
    private readonly changed: () => void,
    opts: { timers?: Timers; clock?: () => number; delayMs?: number } = {},
  ) {
    this.timers = opts.timers ?? {
      setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
      clearTimeout: (h) => globalThis.clearTimeout(h as ReturnType<typeof setTimeout>),
    };
    this.clock = opts.clock ?? (() => Date.now());
    this.delayMs = opts.delayMs ?? UNDO_MS;
  }

  /** Starts the countdown for a row; a row already counting starts again. */
  schedule(id: string, force: boolean): void {
    this.drop(id);
    const handle = this.timers.setTimeout(() => {
      if (!this.pending.has(id)) return;
      this.pending.delete(id);
      this.changed();
      this.send(id, force);
    }, this.delayMs);
    this.pending.set(id, { force, dueAt: this.clock() + this.delayMs, handle });
    this.changed();
  }

  /** Cancels a row's countdown: nothing is sent. */
  undo(id: string): void {
    if (this.drop(id)) this.changed();
  }

  get(id: string): Pending | undefined {
    const p = this.pending.get(id);
    return p ? { force: p.force, dueAt: p.dueAt } : undefined;
  }

  get size(): number {
    return this.pending.size;
  }

  /** Whole seconds left before a row's removal is sent (at least 1 while it counts). */
  secondsLeft(id: string): number | null {
    const p = this.pending.get(id);
    return p ? Math.max(1, Math.ceil((p.dueAt - this.clock()) / 1000)) : null;
  }

  /** The panel goes away (closed, reloaded): nothing is sent. */
  dispose(): void {
    for (const id of [...this.pending.keys()]) this.drop(id);
  }

  private drop(id: string): boolean {
    const p = this.pending.get(id);
    if (!p) return false;
    this.timers.clearTimeout(p.handle);
    this.pending.delete(id);
    return true;
  }
}

/**
 * A 5-second undo queue for a panel's actions (Clean up, a suggested move): `send` is called
 * once per id when its countdown ends. Leaving the panel (closed, reloaded) cancels every
 * countdown, so nothing is sent; the panel draws again while one counts down.
 */
export function useUndoQueue(send: (id: string, force: boolean) => void): UndoQueue {
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  // The queue outlives renders: it calls the latest `send`, never the first render's.
  const latest = useRef(send);
  latest.current = send;
  const queue = useRef<UndoQueue | null>(null);
  queue.current ??= new UndoQueue((id, force) => latest.current(id, force), rerender);
  useEffect(() => {
    const q = queue.current;
    const leave = () => q?.dispose();
    window.addEventListener('pagehide', leave);
    return () => {
      window.removeEventListener('pagehide', leave);
      leave();
    };
  }, []);
  // The countdown's seconds.
  const counting = queue.current.size > 0;
  useEffect(() => {
    if (!counting) return;
    const t = setInterval(rerender, 250);
    return () => clearInterval(t);
  }, [counting]);
  return queue.current;
}
