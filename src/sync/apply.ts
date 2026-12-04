import type { Collector, ItemInput } from '../collectors/types.js';
import { diffFields, type FieldChange, type FieldValue, flatten } from '../lib/diff.js';
import { iso } from '../lib/time.js';
import type { Db } from '../store/db.js';
import { type ItemRow, sourceItems } from '../store/rows.js';

export interface ApplyCounts {
  seen: number;
  appeared: number;
  changed: number;
  gone: number;
  /** Items not written because a fetch that began later had already written them. */
  stale: number;
}

export const ZERO: ApplyCounts = { seen: 0, appeared: 0, changed: 0, gone: 0, stale: 0 };

interface ApplyOptions {
  fetchSeq: number;
  /** Sequence of the newest applied full sync. */
  dataSeq: number | null;
  fetchStartedAt: Date;
  at: Date;
  markMissingGone: (row: ItemRow) => boolean;
  lastSeen?: (id: string) => ItemInput | undefined;
}

/** Upserts the answer and marks missing rows gone, inside the caller's IMMEDIATE transaction. */
export function applyItems(
  db: Db,
  collector: Collector,
  inputs: ItemInput[],
  opts: ApplyOptions,
): ApplyCounts {
  const at = iso(opts.at);
  const fetched = iso(opts.fetchStartedAt);
  const seq = opts.fetchSeq;
  const source = collector.name;
  const volatile = collector.volatileFields ?? [];
  const meaningful = (fields: FieldChange[]) =>
    fields.filter((f) => !volatile.some((p) => p.test(f.field)));
  const counts = { ...ZERO };
  const existing = new Map(sourceItems(db, source).map((row) => [row.id, row]));
  const seen = new Map(inputs.map((input) => [input.id, input]));

  const insert = db.prepare(`INSERT INTO items
    (id, source, kind, title, url, state, source_created_at, source_updated_at, data,
     first_seen_at, fetched_at, fetch_seq, changed_at)
    VALUES (@id, @source, @kind, @title, @url, @state, @sourceCreatedAt, @sourceUpdatedAt,
            @data, @at, @fetched, @seq, @at)`);
  const update = db.prepare(`UPDATE items SET title = @title, url = @url, state = @state,
    source_created_at = @sourceCreatedAt, source_updated_at = @sourceUpdatedAt, data = @data,
    fetched_at = @fetched, fetch_seq = @seq, changed_at = @changedAt, gone_at = @goneAt WHERE id = @id`);
  const change = db.prepare(`INSERT INTO changes (item_id, source, kind, change, at, fields)
    VALUES (?, ?, ?, ?, ?, ?)`);

  for (const raw of seen.values()) {
    if (!collector.kinds.includes(raw.kind))
      throw new Error(`${source} returned an item of unknown kind "${raw.kind}"`);
    counts.seen++;
    const row = existing.get(raw.id);
    if (!row) {
      // A newer full sync already applied and didn't see it: don't insert it now.
      if (opts.dataSeq !== null && opts.dataSeq > seq) {
        counts.stale++;
        continue;
      }
      insert.run({
        ...columns(raw),
        id: raw.id,
        kind: raw.kind,
        source,
        data: JSON.stringify(raw.data),
        at,
        fetched,
        seq,
      });
      change.run(raw.id, source, raw.kind, 'appeared', at, '[]');
      counts.appeared++;
      continue;
    }
    if ((row.fetchSeq ?? 0) > seq) {
      counts.stale++;
      continue;
    }
    const next = columns(collector.carryOver ? collector.carryOver(row, raw) : raw);
    const fields = meaningful(diffFields(snapshot(row), snapshot(next)));
    const event = row.goneAt !== null ? 'appeared' : fields.length ? 'changed' : null;
    update.run({
      ...next,
      data: JSON.stringify(next.data),
      id: raw.id,
      seq,
      fetched,
      changedAt: event ? at : row.changedAt,
      goneAt: null,
    });
    if (event) {
      change.run(raw.id, source, raw.kind, event, at, JSON.stringify(fields));
      counts[event]++;
    }
  }

  for (const row of existing.values()) {
    if (seen.has(row.id) || row.goneAt !== null || !opts.markMissingGone(row)) continue;
    if ((row.fetchSeq ?? 0) > seq) {
      counts.stale++;
      continue;
    }
    const last = opts.lastSeen?.(row.id);
    const next = last
      ? { ...row, ...columns(collector.carryOver ? collector.carryOver(row, last) : last) }
      : row;
    const fields = last ? meaningful(diffFields(snapshot(row), snapshot(next))) : [];
    // Scrubbing is not a field change: never put the forgotten values in history.
    const stored = { ...next, ...collector.forget?.(next) };
    update.run({
      ...stored,
      data: JSON.stringify(stored.data),
      seq,
      fetched,
      changedAt: at,
      goneAt: at,
    });
    change.run(row.id, source, row.kind, 'gone', at, JSON.stringify(fields));
    counts.gone++;
  }
  return counts;
}

function columns(input: ItemInput) {
  return {
    title: input.title,
    url: input.url ?? null,
    state: input.state ?? null,
    sourceCreatedAt: input.sourceCreatedAt ?? null,
    sourceUpdatedAt: input.sourceUpdatedAt ?? null,
    data: input.data,
  };
}

function snapshot(r: ReturnType<typeof columns>): Map<string, FieldValue> {
  const out = new Map<string, FieldValue>();
  out.set('title', r.title);
  out.set('url', r.url);
  out.set('state', r.state);
  out.set('createdAt', r.sourceCreatedAt);
  out.set('updatedAt', r.sourceUpdatedAt);
  flatten(r.data, 'data', out);
  return out;
}
