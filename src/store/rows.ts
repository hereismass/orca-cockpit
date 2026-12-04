import type { Db } from './db.js';

/** One row per thing shown. UTC ISO timestamps sort as text. */
export interface ItemRow {
  id: string;
  source: string;
  kind: string;
  title: string;
  url: string | null;
  state: string | null;
  sourceCreatedAt: string | null;
  sourceUpdatedAt: string | null;
  firstSeenAt: string;
  fetchedAt: string;
  /** Null on rows that predate fetch sequences (read as 0). */
  fetchSeq: number | null;
  changedAt: string;
  goneAt: string | null;
  data: Record<string, unknown>;
}

export const ITEM_COLUMNS = `id, source, kind, title, url, state, source_created_at AS sourceCreatedAt,
  source_updated_at AS sourceUpdatedAt, first_seen_at AS firstSeenAt, fetched_at AS fetchedAt,
  fetch_seq AS fetchSeq, changed_at AS changedAt, gone_at AS goneAt, data`;
export type SqlItem = Omit<ItemRow, 'data'> & { data: string };

export function itemRow(row: SqlItem): ItemRow {
  return { ...row, data: JSON.parse(row.data) };
}

export function sourceItems(db: Db, source: string): ItemRow[] {
  return db
    .prepare<[string], SqlItem>(`SELECT ${ITEM_COLUMNS} FROM items WHERE source = ?`)
    .all(source)
    .map(itemRow);
}

export interface SyncStateRow {
  collector: string;
  lastStartedAt: string | null;
  lastFinishedAt: string | null;
  lastSucceededAt: string | null;
  firstSucceededAt: string | null;
  dataAsOf: string | null;
  supersededCount: number;
  lastSupersededAt: string | null;
  staleCount: number;
  lastStaleAt: string | null;
  lastOutcome: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
  lastWarnings: string[];
}

export function syncStates(db: Db): SyncStateRow[] {
  return db
    .prepare<[], Omit<SyncStateRow, 'lastWarnings'> & { lastWarnings: string }>(
      `SELECT collector, last_started_at AS lastStartedAt, last_finished_at AS lastFinishedAt,
       last_succeeded_at AS lastSucceededAt, first_succeeded_at AS firstSucceededAt, data_as_of AS dataAsOf,
       superseded_count AS supersededCount, last_superseded_at AS lastSupersededAt, stale_count AS staleCount,
       last_stale_at AS lastStaleAt, last_outcome AS lastOutcome, last_error AS lastError,
       last_error_at AS lastErrorAt, last_warnings AS lastWarnings FROM sync_state`,
    )
    .all()
    .map((row) => ({ ...row, lastWarnings: JSON.parse(row.lastWarnings) }));
}
