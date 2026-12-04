import { messageOf } from '../lib/exec.js';
import { type PauseState, RUNNING } from './pause.js';
import type { StoreAccess } from './store.js';
import type { WakeMemory } from './wake.js';
import type { Dispatch } from './work-actions.js';

/**
 * What the worker keeps in the store across a restart (a `worker_state` note, written with
 * `cockpit worker note`): the bot's wakes, so that the limit on wakes it does not answer holds
 * over restarts, the pull requests Orca may still be making a review workspace for, whether
 * the timers' syncing is paused, the workflow dispatches still holding their button, and the
 * listed mail already sent to the bot for Todoist (its message's id, by mail item id), so a
 * second click sends nothing.
 */
export interface WorkerMemory {
  wake: WakeMemory | null;
  reviews: Record<string, string>;
  pause: PauseState;
  dispatches: Record<string, Dispatch>;
  toTodoist: Record<string, number>;
}

/**
 * The worker's memory: the earlier worker's read back first (`restore` hands it out and answers
 * the whole memory as it now is), then each change kept in the store.
 */
export function keepMemory(o: {
  store: StoreAccess;
  log: (line: string) => void;
  closed: () => boolean;
  restore: (earlier: Partial<WorkerMemory> | null) => WorkerMemory;
}) {
  let memory: WorkerMemory = {
    wake: null,
    reviews: {},
    pause: RUNNING,
    dispatches: {},
    toTodoist: {},
  };
  let saved = '';
  let saving: Promise<void> = Promise.resolve();
  let restored = false;
  /** Keeps what changed in the store, once the earlier worker's memory is back. */
  function remember(part: Partial<WorkerMemory>): void {
    if (!restored) return;
    Object.assign(memory, part);
    const text = JSON.stringify(memory);
    if (text === saved || o.closed()) return;
    saved = text;
    saving = saving
      .then(() =>
        o.store.addNote({
          kind: 'worker_state',
          body: '',
          data: JSON.parse(text),
        }),
      )
      .then(() => undefined)
      .catch((err: unknown) => o.log(`could not keep the worker's state: ${messageOf(err)}`));
  }
  /** The earlier worker's memory: read before anything may wake the bot or make a review. */
  const ready: Promise<void> = o.store
    .notes({ kind: 'worker_state', limit: 1 })
    .then((notes) => {
      memory = o.restore((notes[0]?.data ?? null) as Partial<WorkerMemory> | null);
      saved = JSON.stringify(memory);
    })
    .catch((err: unknown) => o.log(`could not read the worker's state: ${messageOf(err)}`))
    .finally(() => {
      restored = true;
    });
  return {
    remember,
    ready,
    /** The pause as remembered, once `ready`. */
    pause: (): PauseState => memory.pause,
    /** Resolves when what was remembered so far is kept. */
    saved: () => saving,
  };
}
