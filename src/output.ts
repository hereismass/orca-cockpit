import type { FieldChange } from './lib/diff.js';
import type { Column } from './lib/table.js';
import { ago } from './lib/time.js';
import type { ItemRow, SyncStateRow } from './store/rows.js';

/**
 * The `--json` contract (see docs/json.md). Bump JSON_VERSION on any breaking change:
 * removing or renaming a field, or changing its type or meaning. Adding fields is not breaking.
 */
export const JSON_VERSION = 3;

export interface JsonItem {
  id: string;
  source: string;
  kind: string;
  title: string;
  url: string | null;
  state: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  firstSeenAt: string;
  appearedAt: string;
  fetchedAt: string;
  changedAt: string;
  goneAt: string | null;
  data: Record<string, unknown>;
}

/** A row with the time of its latest `appeared` change, as `readItems` gives it. */
export type ItemRowWithAppeared = ItemRow & { appearedAt?: string | null };

export function jsonItem(r: ItemRowWithAppeared): JsonItem {
  return {
    id: r.id,
    source: r.source,
    kind: r.kind,
    title: r.title,
    url: r.url,
    state: r.state,
    createdAt: r.sourceCreatedAt,
    updatedAt: r.sourceUpdatedAt,
    firstSeenAt: r.firstSeenAt,
    appearedAt: r.appearedAt ?? r.firstSeenAt,
    fetchedAt: r.fetchedAt,
    changedAt: r.changedAt,
    goneAt: r.goneAt,
    data: r.data,
  };
}

export interface JsonChange {
  id: number;
  at: string;
  itemId: string;
  source: string;
  kind: string;
  change: string;
  fields: FieldChange[];
  title: string | null;
  url: string | null;
}

export interface CollectorStatus {
  name: string;
  kinds: string[];
  status: 'ok' | 'error' | 'never';
  inProgress: boolean;
  lastStartedAt: string | null;
  lastFinishedAt: string | null;
  lastSucceededAt: string | null;
  ageSeconds: number | null;
  dataAsOf: string | null;
  /**
   * When this collector's first full sync was applied. Items it stored were already at the
   * source before cockpit looked, so their `appearedAt` says nothing about when they appeared.
   */
  firstSyncedAt: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
  warnings: string[];
  /** Full syncs not applied because a newer one already was. */
  superseded: { count: number; lastAt: string | null };
  /** Items skipped because a newer fetch had already written them. */
  stale: { count: number; lastAt: string | null };
  items: Record<string, number>;
}

export function collectorStatus(
  name: string,
  kinds: readonly string[],
  row: SyncStateRow | undefined,
  counts: Record<string, number>,
  now: Date,
): CollectorStatus {
  const status = !row?.lastOutcome ? 'never' : row.lastOutcome === 'success' ? 'ok' : 'error';
  const started = row?.lastStartedAt ?? null;
  const finished = row?.lastFinishedAt ?? null;
  const succeeded = row?.lastSucceededAt ?? null;
  return {
    name,
    kinds: [...kinds],
    status,
    inProgress: started !== null && (finished === null || started > finished),
    lastStartedAt: started,
    lastFinishedAt: finished,
    lastSucceededAt: succeeded,
    ageSeconds: succeeded
      ? Math.max(0, Math.round((now.getTime() - new Date(succeeded).getTime()) / 1000))
      : null,
    dataAsOf: row?.dataAsOf ?? null,
    firstSyncedAt: row?.firstSucceededAt ?? null,
    lastError: row?.lastError ?? null,
    lastErrorAt: row?.lastErrorAt ?? null,
    warnings: row?.lastWarnings ?? [],
    superseded: { count: row?.supersededCount ?? 0, lastAt: row?.lastSupersededAt ?? null },
    stale: { count: row?.staleCount ?? 0, lastAt: row?.lastStaleAt ?? null },
    items: Object.fromEntries(kinds.map((k) => [k, counts[k] ?? 0])),
  };
}

// ---- the human table ------------------------------------------------------------------------

/**
 * `cockpit show` in a terminal: one table for every kind (a bot reads `--json`, the owner the
 * panel). The id is what `cockpit sync --item` takes.
 */
export function itemColumns(now: Date): Column<ItemRow>[] {
  return [
    { header: 'ID', value: (r) => r.id },
    { header: 'TITLE', value: (r) => r.title + (r.goneAt ? ' (gone)' : ''), flex: true },
    { header: 'STATE', value: (r) => r.state ?? '' },
    { header: 'UPDATED', value: (r) => ago(r.sourceUpdatedAt, now) },
  ];
}
