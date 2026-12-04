import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Collector, ItemInput, SyncResult } from '../src/collectors/types.js';
import { readChanges } from '../src/read.js';
import { openStore, type Store } from '../src/store/db.js';
import { syncStates } from '../src/store/rows.js';
import { refreshItem, syncAll, syncOne } from '../src/sync/engine.js';
import { fakeRunner, storedItems, tempStore } from './helpers.js';

let store: Store;
let cleanup: () => void;
let clock: Date;
const deps = () => ({
  db: store.sqlite,
  run: fakeRunner(() => {
    throw new Error('no commands');
  }),
  env: {},
  now: () => clock,
});

beforeEach(() => {
  const t = tempStore();
  cleanup = t.cleanup;
  store = openStore(t.path);
  clock = new Date('2026-11-25T08:00:00.000Z');
});
afterEach(() => {
  store.close();
  cleanup();
});

function item(n: number, extra: Partial<ItemInput> = {}): ItemInput {
  return {
    id: `test:thing:${n}`,
    kind: 'thing',
    title: `Thing ${n}`,
    state: 'open',
    data: { n, tags: ['a'] },
    ...extra,
  };
}

/** A collector whose next answer the test sets. */
function scripted(name = 'test') {
  let next: () => SyncResult = () => ({ items: [] });
  const c: Collector & { answer: (f: () => SyncResult) => void } = {
    name,
    kinds: ['thing'],
    volatileFields: [/^data\.heartbeat$/],
    sync: async () => next(),
    handles: (ref) => ref.startsWith(`${name}:`),
    refresh: async (_ctx, ref) => {
      const found = next().items.find((i) => i.id === ref);
      return found ? { items: [found], gone: [] } : { items: [], gone: [{ id: ref }] };
    },
    answer: (f) => {
      next = f;
    },
  };
  return c;
}

const allItems = () => storedItems(store);
const allChanges = () => readChanges(store, '');

describe('sync engine', () => {
  it('records new items as appeared', async () => {
    const c = scripted();
    c.answer(() => ({ items: [item(1), item(2)] }));
    const out = await syncOne(deps(), c);
    expect(out).toMatchObject({ ok: true, seen: 2, appeared: 2, changed: 0, gone: 0 });
    const rows = allItems();
    expect(rows.map((r) => r.id).sort()).toEqual(['test:thing:1', 'test:thing:2']);
    expect(rows[0]).toMatchObject({
      source: 'test',
      firstSeenAt: '2026-11-25T08:00:00.000Z',
      goneAt: null,
    });
    expect(allChanges().map((x) => x.change)).toEqual(['appeared', 'appeared']);
  });

  it('records field-level changes, and ignores volatile-only updates', async () => {
    const c = scripted();
    c.answer(() => ({ items: [item(1, { data: { n: 1, tags: ['a'], heartbeat: 1 } })] }));
    await syncOne(deps(), c);

    clock = new Date('2026-11-25T09:00:00.000Z');
    c.answer(() => ({ items: [item(1, { data: { n: 1, tags: ['a'], heartbeat: 2 } })] }));
    expect(await syncOne(deps(), c)).toMatchObject({ changed: 0 });
    const row = allItems()[0];
    expect(row?.data).toMatchObject({ heartbeat: 2 });
    expect(row?.fetchedAt).toBe('2026-11-25T09:00:00.000Z');
    expect(row?.changedAt).toBe('2026-11-25T08:00:00.000Z');

    clock = new Date('2026-11-25T10:00:00.000Z');
    c.answer(() => ({
      items: [item(1, { state: 'closed', data: { n: 1, tags: ['a', 'b'], heartbeat: 3 } })],
    }));
    expect(await syncOne(deps(), c)).toMatchObject({ changed: 1 });
    const last = allChanges().at(-1);
    expect(last?.change).toBe('changed');
    expect(last?.fields).toEqual([
      { field: 'data.tags.1', from: null, to: 'b' },
      { field: 'state', from: 'open', to: 'closed' },
    ]);
  });

  it('marks missing items gone without deleting them, and brings them back', async () => {
    const c = scripted();
    c.answer(() => ({ items: [item(1), item(2)] }));
    await syncOne(deps(), c);

    clock = new Date('2026-11-25T09:00:00.000Z');
    c.answer(() => ({ items: [item(1)] }));
    expect(await syncOne(deps(), c)).toMatchObject({ gone: 1 });
    const gone = allItems().find((r) => r.id === 'test:thing:2');
    expect(gone?.goneAt).toBe('2026-11-25T09:00:00.000Z');

    // Gone again: no second change row.
    await syncOne(deps(), c);
    expect(allChanges().filter((x) => x.change === 'gone')).toHaveLength(1);

    clock = new Date('2026-11-25T10:00:00.000Z');
    c.answer(() => ({ items: [item(1), item(2)] }));
    expect(await syncOne(deps(), c)).toMatchObject({ appeared: 1 });
    const back = allItems().find((r) => r.id === 'test:thing:2');
    expect(back?.goneAt).toBeNull();
    expect(back?.firstSeenAt).toBe('2026-11-25T08:00:00.000Z');
  });

  it('does not mark rows gone that the result does not cover', async () => {
    const c = scripted();
    c.answer(() => ({ items: [item(1), item(2)] }));
    await syncOne(deps(), c);
    c.answer(() => ({ items: [], covers: () => false }));
    expect(await syncOne(deps(), c)).toMatchObject({ ok: true, gone: 0 });
    expect(allItems().every((r) => r.goneAt === null)).toBe(true);
  });

  it('leaves rows untouched on failure, records the error, and runs the other collectors', async () => {
    const a = scripted('a');
    const b = scripted('b');
    a.answer(() => ({ items: [item(1, { id: 'a:thing:1' })] }));
    b.answer(() => ({ items: [item(1, { id: 'b:thing:1' })] }));
    await syncAll(deps(), [a, b]);
    const before = allItems();

    clock = new Date('2026-11-25T09:00:00.000Z');
    a.answer(() => {
      throw new Error('source is down');
    });
    b.answer(() => ({ items: [item(1, { id: 'b:thing:1', title: 'Renamed' })] }));
    const out = await syncAll(deps(), [a, b]);
    expect(out.map((o) => o.ok)).toEqual([false, true]);
    expect(out[0]?.error).toBe('source is down');

    const aRow = allItems().find((r) => r.id === 'a:thing:1');
    expect(aRow).toEqual(before.find((r) => r.id === 'a:thing:1'));
    expect(allItems().find((r) => r.id === 'b:thing:1')?.title).toBe('Renamed');

    const state = syncStates(store.sqlite);
    const aState = state.find((s) => s.collector === 'a');
    expect(aState).toMatchObject({
      lastOutcome: 'error',
      lastError: 'source is down',
      lastErrorAt: '2026-11-25T09:00:00.000Z',
      lastSucceededAt: '2026-11-25T08:00:00.000Z',
    });
    expect(state.find((s) => s.collector === 'b')?.lastOutcome).toBe('success');
    // An item of a kind the collector does not declare is a failure too.
    const odd = scripted('odd');
    odd.answer(() => ({ items: [item(1, { id: 'odd:thing:1', kind: 'other' })] }));
    expect((await syncOne(deps(), odd)).ok).toBe(false);
    expect(allItems().some((r) => r.id === 'odd:thing:1')).toBe(false);
  });

  it('refreshes one item without touching the others or the freshness', async () => {
    const c = scripted();
    c.answer(() => ({ items: [item(1), item(2)] }));
    await syncOne(deps(), c);

    clock = new Date('2026-11-25T09:00:00.000Z');
    c.answer(() => ({ items: [item(1, { title: 'New title' })] }));
    const out = await refreshItem(deps(), c, 'test:thing:1');
    expect(out).toMatchObject({ ok: true, changed: 1, gone: 0, itemIds: ['test:thing:1'] });
    expect(allItems().find((r) => r.id === 'test:thing:2')?.goneAt).toBeNull();

    const gone = await refreshItem(deps(), c, 'test:thing:2');
    expect(gone).toMatchObject({ ok: true, gone: 1 });
    expect(syncStates(store.sqlite)[0]?.lastSucceededAt).toBe('2026-11-25T08:00:00.000Z');
  });

  describe('overlapping runs', () => {
    const at = (t: string) => new Date(`2026-11-25T${t}:00.000Z`);
    const deferred = () => {
      let resolve!: (r: SyncResult) => void;
      const promise = new Promise<SyncResult>((r) => {
        resolve = r;
      });
      return { promise, resolve };
    };
    const log = () =>
      allChanges().map((x) => [x.change, x.fields.map((f) => `${f.field}:${f.from}>${f.to}`)]);

    it('an older full sync that finishes last does not overwrite a newer one', async () => {
      const c = scripted();
      c.answer(() => ({ items: [item(1, { state: 'queued' })] }));
      clock = at('08:00');
      await syncOne(deps(), c);

      const slow = deferred();
      c.sync = () => slow.promise;
      clock = at('09:00');
      const a = syncOne(deps(), c); // fetch starts at 09:00 and sees `pending`

      c.sync = async () => ({ items: [item(1, { state: 'success' }), item(2)] });
      clock = at('09:01');
      const b = await syncOne(deps(), c); // starts later, finishes first
      expect(b).toMatchObject({ ok: true, changed: 1, appeared: 1 });

      clock = at('09:05');
      slow.resolve({ items: [item(1, { state: 'pending' })] });
      expect(await a).toMatchObject({ ok: true, changed: 0, gone: 0, stale: 1 });

      expect(allItems().find((r) => r.id === 'test:thing:1')?.state).toBe('success');
      expect(allItems().find((r) => r.id === 'test:thing:2')?.goneAt).toBeNull();
      expect(log()).toEqual([
        ['appeared', []],
        ['changed', ['state:queued>success']],
        ['appeared', []],
      ]);
      expect(syncStates(store.sqlite)[0]).toMatchObject({
        dataAsOf: at('09:01').toISOString(),
        supersededCount: 1,
        lastSupersededAt: at('09:05').toISOString(),
        staleCount: 1,
        lastStaleAt: at('09:05').toISOString(),
      });
    });

    it('keeps working when the clock goes backwards', async () => {
      const c = scripted();
      c.answer(() => ({ items: [item(1), item(2)] }));
      clock = at('10:00');
      await syncOne(deps(), c);

      // The clock was an hour ahead and is corrected.
      clock = at('09:00');
      c.answer(() => ({ items: [item(1, { state: 'closed' })] }));
      expect(await syncOne(deps(), c)).toMatchObject({ ok: true, changed: 1, gone: 1, stale: 0 });
      c.answer(() => ({ items: [item(1, { state: 'merged' })] }));
      expect(await refreshItem(deps(), c, 'test:thing:1')).toMatchObject({
        ok: true,
        changed: 1,
        stale: 0,
      });

      expect(allItems().map((r) => [r.id, r.state, r.goneAt !== null])).toEqual([
        ['test:thing:1', 'merged', false],
        ['test:thing:2', 'open', true],
      ]);
      expect(syncStates(store.sqlite)[0]).toMatchObject({
        supersededCount: 0,
        staleCount: 0,
      });
    });

    it('a full sync that began before a refresh does not undo it', async () => {
      const c = scripted();
      c.answer(() => ({ items: [item(1)] }));
      clock = at('08:00');
      await syncOne(deps(), c);

      const slow = deferred();
      c.sync = () => slow.promise;
      clock = at('09:00');
      const timer = syncOne(deps(), c); // sees the PR still open

      // The PR is merged; an event refreshes it.
      c.refresh = async () => ({
        items: [],
        gone: [{ id: 'test:thing:1', lastSeen: item(1, { state: 'merged' }) }],
      });
      clock = at('09:01');
      expect(await refreshItem(deps(), c, 'test:thing:1')).toMatchObject({ gone: 1 });

      clock = at('09:02');
      slow.resolve({ items: [item(1)] });
      expect(await timer).toMatchObject({ ok: true, appeared: 0, stale: 1 });

      const row = allItems()[0];
      expect(row).toMatchObject({ state: 'merged', goneAt: at('09:01').toISOString() });
      expect(log()).toEqual([
        ['appeared', []],
        ['gone', ['state:open>merged']],
      ]);
    });

    it('a refresh that began before a full sync does not undo it', async () => {
      const c = scripted();
      c.answer(() => ({ items: [item(1)] }));
      clock = at('08:00');
      await syncOne(deps(), c);

      let release!: () => void;
      const gate = new Promise<void>((r) => {
        release = r;
      });
      c.refresh = async () => {
        await gate;
        return { items: [item(1, { title: 'Old news' }), item(3)], gone: [] };
      };
      clock = at('09:00');
      const refresh = refreshItem(deps(), c, 'test:thing:1');

      c.answer(() => ({ items: [] }));
      clock = at('09:01');
      expect(await syncOne(deps(), c)).toMatchObject({ gone: 1 });

      clock = at('09:02');
      release();
      expect(await refresh).toMatchObject({ ok: true, appeared: 0, changed: 0, stale: 2 });
      expect(allItems().map((r) => [r.id, r.title, r.goneAt !== null])).toEqual([
        ['test:thing:1', 'Thing 1', true],
      ]);
    });
  });

  it('keeps going when the store stays locked, without recording anything', async () => {
    const t = tempStore();
    const locked = openStore(t.path, { busyTimeoutMs: 100 });
    const other = new Database(t.path);
    try {
      other.exec('BEGIN IMMEDIATE');
      const a = scripted('a');
      const b = scripted('b');
      a.answer(() => ({ items: [item(1, { id: 'a:thing:1' })] }));
      b.answer(() => ({ items: [item(1, { id: 'b:thing:1' })] }));
      const out = await syncAll({ ...deps(), db: locked.sqlite }, [a, b]);
      expect(out.map((o) => [o.collector, o.ok])).toEqual([
        ['a', false],
        ['b', false],
      ]);
      expect(out[1]?.error).toMatch(/database is locked.*could not be recorded/);
    } finally {
      other.exec('ROLLBACK');
      other.close();
      locked.close();
      t.cleanup();
    }
  });
});
