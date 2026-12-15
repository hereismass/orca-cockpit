import type { Collector } from './collectors/types.js';
import {
  type CollectorStatus,
  collectorStatus,
  type ItemRowWithAppeared,
  type JsonChange,
  type JsonItem,
  jsonItem,
} from './output.js';
import { type Store, storeVersion } from './store/db.js';
import { dismissedAt } from './store/mention-dismiss.js';
import { ITEM_COLUMNS, itemRow, type SqlItem, syncStates } from './store/rows.js';
import { tieNotes, workNotes } from './store/task-notes.js';

/**
 * The reads behind `cockpit show` and `cockpit status`, shared by the command-line tool and the
 * Orca plugin's worker (through the command) so both answer with the same JSON (docs/json.md).
 * `version` is added by the caller.
 */

export interface ShowBody {
  ok: true;
  generatedAt: string;
  kind: string;
  items: JsonItem[];
}

export interface StatusBody {
  ok: true;
  generatedAt: string;
  store: string;
  /** The store's version when this was read (`storeVersion`), before the rest. */
  storeVersion: number;
  collectors: CollectorStatus[];
}

/** Items of one kind, or `all`; ordered by kind, present before gone, newest update first. */
export function readItems(
  store: Store,
  kind: string,
  opts: { includeGone?: boolean } = {},
): ItemRowWithAppeared[] {
  const filters = [];
  if (kind !== 'all') filters.push('kind = ?');
  if (!opts.includeGone) filters.push('gone_at IS NULL');
  const where = filters.length ? `WHERE ${filters.join(' AND ')}` : '';
  return store.sqlite
    .prepare<string[], SqlItem & { appearedAt: string | null }>(
      `SELECT ${ITEM_COLUMNS}, (SELECT max(c.at) FROM changes c
       WHERE c.item_id = items.id AND c.change = 'appeared') AS appearedAt
     FROM items ${where} ORDER BY kind, gone_at IS NOT NULL, source_updated_at DESC, id`,
    )
    .all(...(kind === 'all' ? [] : [kind]))
    .map((r) => ({ ...itemRow(r), appearedAt: r.appearedAt }));
}

export function showBody(
  store: Store,
  kind: string,
  now: Date,
  opts: { includeGone?: boolean } = {},
): ShowBody {
  const items = readItems(store, kind, opts).map(jsonItem);
  if (items.some((i) => i.kind === 'task')) {
    const links = new Map(
      workNotes(store.sqlite).map(({ ticket, repo, phase, workspace }) => [
        ticket,
        { repo, phase, workspace },
      ]),
    );
    const ties = new Map(
      tieNotes(store.sqlite).map(({ ticket, workspace, pr }) => [
        ticket,
        { workspace, pr: pr && JSON.parse(pr) },
      ]),
    );
    for (const i of items) {
      const link = links.get(i.id);
      if (link) i.data.startWork = link;
      const tie = ties.get(i.id);
      if (tie) i.data.tie = tie;
    }
  }
  if (items.some((i) => i.kind === 'mention')) {
    const dismissed = dismissedAt(store.sqlite);
    for (const i of items) if (i.kind === 'mention') i.data.dismissedAt = dismissed(i);
  }
  return {
    ok: true,
    generatedAt: now.toISOString(),
    kind,
    items,
  };
}

export function readStatus(
  store: Store,
  collectors: readonly Collector[],
  now: Date,
): CollectorStatus[] {
  const states = syncStates(store.sqlite);
  const counts = store.sqlite
    .prepare<[], { kind: string; n: number }>(
      'SELECT kind, count(*) AS n FROM items WHERE gone_at IS NULL GROUP BY kind',
    )
    .all();
  const byKind = Object.fromEntries(counts.map((c) => [c.kind, Number(c.n)]));
  return collectors.map((c) =>
    collectorStatus(
      c.name,
      c.kinds,
      states.find((s) => s.collector === c.name),
      byKind,
      now,
    ),
  );
}

export function readChanges(store: Store, since: string): JsonChange[] {
  return store.sqlite
    .prepare<[string], Omit<JsonChange, 'fields'> & { fields: string }>(
      `SELECT c.id, c.at, c.item_id AS itemId, c.source, c.kind, c.change, c.fields, i.title, i.url
     FROM changes c LEFT JOIN items i ON i.id = c.item_id WHERE c.at >= ? ORDER BY c.id`,
    )
    .all(since)
    .map((row) => ({ ...row, fields: JSON.parse(row.fields) }));
}

export function statusBody(store: Store, collectors: readonly Collector[], now: Date): StatusBody {
  return {
    ok: true,
    generatedAt: now.toISOString(),
    store: store.path,
    storeVersion: storeVersion(store.sqlite),
    collectors: readStatus(store, collectors, now),
  };
}
