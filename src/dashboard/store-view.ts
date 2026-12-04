import { messageOf } from '../lib/exec.js';
import type { JsonMessage } from '../messages.js';
import type { ShowBody, StatusBody } from '../read.js';
import type { StoreAccess } from './store.js';

/** How many recent messages the panel is given (it shows 5). */
export const MESSAGES_LOADED = 10;

/** What the store holds, as last read: the full rows (for the worker) and the panel's view. */
export interface StoreView {
  status: StatusBody;
  show: ShowBody;
  messages: JsonMessage[];
}

/**
 * The store as the worker last read it, and when to read it again: at each change, the worker's
 * own or one `cockpit watch` tells.
 */
export function storeView(o: {
  store: StoreAccess;
  now: () => Date;
  post: (event: 'changed', payload: object) => void;
  /** The store was read again (for the status bar), or could not be. */
  onRead?: (view: StoreView | null, error: string | null) => void;
  /** After each read, before it answers (mail sent for Todoist looks at the messages). */
  afterRead: (view: StoreView) => Promise<void>;
  closed: () => boolean;
}) {
  let view: StoreView | null = null;
  /** Moves at each change; `view` is current while it was read at this generation. */
  let generation = 0;
  let viewGeneration = -1;
  let reading: { generation: number; promise: Promise<StoreView> } | null = null;
  /**
   * The store's version `view` holds at least, and one `cockpit watch` told during a read, which
   * looks at it when it ends. Any other version is a change: one lower is the store made again
   * or restored from a backup.
   */
  let viewVersion = -1;
  let toldVersion: number | null = null;

  /** Reads the store again (or joins a read started since the last change). */
  function read(): Promise<StoreView> {
    const gen = generation;
    if (reading && reading.generation === gen) return reading.promise;
    const before = reading?.promise;
    const promise = (async () => {
      // One read at a time: an older one finishes first.
      await before?.catch(() => undefined);
      try {
        // The status first: its store version is then one the rest holds at least.
        const status = await o.store.status();
        const [show, messages] = await Promise.all([
          o.store.show('all'),
          o.store.messages(MESSAGES_LOADED),
        ]);
        view = { status, show, messages };
        viewGeneration = gen;
        viewVersion = status.storeVersion;
        await o.afterRead(view);
        o.onRead?.(view, null);
        // The watch told of a change this read may have started before: read it, once.
        const told = toldVersion;
        toldVersion = null;
        if (told !== null && told !== viewVersion) changed();
        return view;
      } catch (err) {
        o.onRead?.(null, messageOf(err));
        // A change the watch told meanwhile is read again, not left for the next one.
        if (toldVersion !== null) {
          toldVersion = null;
          changed();
        }
        throw err;
      }
    })();
    reading = { generation: gen, promise };
    void promise
      .finally(() => {
        if (reading?.promise === promise) reading = null;
      })
      .catch(() => undefined);
    return promise;
  }

  async function current(): Promise<StoreView> {
    if (view && viewGeneration === generation) return view;
    return read();
  }

  let readSoon: NodeJS.Timeout | null = null;
  /** The store changed (here or elsewhere): open panels load it again, the status bar too. */
  function changed(): void {
    generation++;
    if (o.closed()) return;
    o.post('changed', { at: o.now().toISOString() });
    if (readSoon) return;
    readSoon = setTimeout(() => {
      readSoon = null;
      if (!o.closed()) read().catch(() => undefined);
    }, 300);
    readSoon.unref?.();
  }

  return {
    read,
    current,
    changed,
    /** No change since the view was read. */
    fresh: () => viewGeneration === generation,
    /**
     * The store's version a `cockpit watch` line gives. Most changes are the worker's own, read
     * already (or about to be, or being read, which looks when it ends): only another version is
     * read.
     */
    told(version: number): void {
      if (version !== viewVersion && !readSoon) {
        if (reading) toldVersion = version;
        else changed();
      }
    },
    close(): void {
      if (readSoon) clearTimeout(readSoon);
    },
  };
}
