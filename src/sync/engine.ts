import { type Collector, type CollectorContext, ItemNotFoundError } from '../collectors/types.js';
import { messageOf, type Runner } from '../lib/exec.js';
import { iso } from '../lib/time.js';
import type { NotionDeps } from '../notion/api.js';
import { defaultSettings, type Settings } from '../settings.js';
import type { Db } from '../store/db.js';
import { sourceItems } from '../store/rows.js';
import { tieNotes, workNotes } from '../store/task-notes.js';
import type { TodoistDeps } from '../todoist/api.js';
import { type ApplyCounts, applyItems, ZERO } from './apply.js';

export interface CollectorOutcome extends ApplyCounts {
  collector: string;
  ok: boolean;
  error: string | null;
  /** The reference named nothing (refresh only). Not recorded as a collector error. */
  notFound?: boolean;
  /** The source is not connected (`SyncResult.off`). */
  off?: true;
  warnings: string[];
  durationMs: number;
}

export interface EngineDeps {
  db: Db;
  run: Runner;
  env: NodeJS.ProcessEnv;
  now?: () => Date;
  /** Reads the settings file (`cockpit` reads it at each call). Without it: the defaults. */
  settings?: () => Settings;
  /** What a call to Notion needs (`cockpit` builds it from the Keychain). */
  notion?: () => NotionDeps;
  /** What a call to Todoist needs (`cockpit` builds it from the Keychain). */
  todoist?: () => TodoistDeps;
}

/** A collector that fails never stops the others. */
export async function syncAll(
  deps: EngineDeps,
  collectors: readonly Collector[],
): Promise<CollectorOutcome[]> {
  const outcomes: CollectorOutcome[] = [];
  for (const c of collectors) {
    try {
      outcomes.push(await syncOne(deps, c));
    } catch (err) {
      outcomes.push(failed(c.name, messageOf(err), 0));
    }
  }
  return outcomes;
}

/** Every fetch takes a number as it starts, so start order doesn't depend on the clock. */
function takeFetchSeq(db: Db, collector: string, started: Date, fullSync: boolean): number {
  const row = db
    .prepare<[string, string | null], { seq: number }>(`
    INSERT INTO sync_state (collector, fetch_seq, last_started_at) VALUES (?, 1, ?)
    ON CONFLICT (collector) DO UPDATE SET fetch_seq = fetch_seq + 1,
      last_started_at = coalesce(excluded.last_started_at, last_started_at)
    RETURNING fetch_seq AS seq`)
    .get(collector, fullSync ? iso(started) : null);
  if (!row) throw new Error(`could not take a fetch number for ${collector}`);
  return row.seq;
}

function appliedSeq(db: Db, collector: string): number | null {
  return (
    db
      .prepare<[string], { seq: number | null }>(
        'SELECT data_seq AS seq FROM sync_state WHERE collector = ?',
      )
      .get(collector)?.seq ?? null
  );
}

function recordStale(db: Db, collector: string, at: Date, stale: number) {
  if (stale > 0)
    db.prepare(
      'UPDATE sync_state SET stale_count = stale_count + ?, last_stale_at = ? WHERE collector = ?',
    ).run(stale, iso(at), collector);
}

/**
 * The fetch runs outside any lock; its result is applied in one IMMEDIATE transaction,
 * unless a full sync that began later has already been applied.
 */
export async function syncOne(deps: EngineDeps, collector: Collector): Promise<CollectorOutcome> {
  const now = deps.now ?? (() => new Date());
  const started = now();
  const db = deps.db;
  const name = collector.name;
  try {
    const seq = takeFetchSeq(db, name, started, true);
    const result = await collector.sync(context(deps, collector, started));
    const warnings = result.warnings ?? [];
    const failure = result.error ?? null;
    const finished = now();
    const counts = db
      .transaction(() => {
        const dataSeq = appliedSeq(db, name);
        const superseded = dataSeq !== null && dataSeq > seq;
        const c = superseded
          ? { ...ZERO, seen: result.items.length, stale: result.items.length }
          : applyItems(db, collector, result.items, {
              fetchSeq: seq,
              dataSeq,
              fetchStartedAt: started,
              at: finished,
              markMissingGone: result.covers ?? (() => true),
            });
        if (superseded)
          db.prepare(`UPDATE sync_state SET
        superseded_count = superseded_count + 1, last_superseded_at = ? WHERE collector = ?`).run(
            iso(finished),
            name,
          );
        recordStale(db, name, finished, c.stale);
        if (failure !== null) {
          // Applied, but failed: freshness and warnings stay those of the last good sync.
          recordError(db, name, failure, finished, true);
        } else {
          db.prepare(`UPDATE sync_state SET last_finished_at = ?, last_succeeded_at = ?,
          last_outcome = 'success' WHERE collector = ?`).run(iso(finished), iso(finished), name);
          if (!superseded)
            db.prepare(`UPDATE sync_state SET data_seq = ?, data_as_of = ?,
          last_warnings = ?, first_succeeded_at = coalesce(first_succeeded_at, ?) WHERE collector = ?`).run(
              seq,
              iso(started),
              JSON.stringify(warnings),
              iso(finished),
              name,
            );
        }
        return c;
      })
      .immediate();
    return {
      collector: name,
      ok: failure === null,
      error: failure,
      ...(result.off && { off: true }),
      warnings: failure === null ? warnings : [],
      durationMs: finished.getTime() - started.getTime(),
      ...counts,
    };
  } catch (err) {
    const finished = now();
    const message = tryRecordError(db, name, messageOf(err), finished, true);
    return failed(name, message, finished.getTime() - started.getTime());
  }
}

/** Refreshes one item through `collector`. Does not change the collector's freshness. */
export async function refreshItem(
  deps: EngineDeps,
  collector: Collector,
  ref: string,
): Promise<CollectorOutcome & { itemIds: string[] }> {
  const now = deps.now ?? (() => new Date());
  const started = now();
  const db = deps.db;
  try {
    const ctx = context(deps, collector, started);
    const known = new Set(ctx.items().map((r) => r.id));
    const seq = takeFetchSeq(db, collector.name, started, false);
    const result = await collector.refresh(ctx, ref);
    const finished = now();
    const counts = db
      .transaction(() => {
        const gone = new Map(result.gone.map((g) => [g.id, g.lastSeen]));
        const c = applyItems(db, collector, result.items, {
          fetchSeq: seq,
          dataSeq: appliedSeq(db, collector.name),
          fetchStartedAt: started,
          at: finished,
          markMissingGone: (row) => gone.has(row.id),
          lastSeen: (id) => gone.get(id),
        });
        recordStale(db, collector.name, finished, c.stale);
        return c;
      })
      .immediate();
    const itemIds = [
      ...result.items.map((i) => i.id),
      ...result.gone.map((g) => g.id).filter((id) => known.has(id)),
    ];
    return {
      collector: collector.name,
      ok: true,
      error: null,
      warnings: [],
      durationMs: finished.getTime() - started.getTime(),
      itemIds,
      ...counts,
    };
  } catch (err) {
    const finished = now();
    const ms = finished.getTime() - started.getTime();
    if (err instanceof ItemNotFoundError) {
      return { ...failed(collector.name, err.message, ms), notFound: true, itemIds: [] };
    }
    const message = tryRecordError(db, collector.name, messageOf(err), finished, false);
    return { ...failed(collector.name, message, ms), itemIds: [] };
  }
}

function context(deps: EngineDeps, collector: Collector, now: Date): CollectorContext {
  return {
    run: deps.run,
    env: deps.env,
    now,
    items: (source = collector.name) => sourceItems(deps.db, source),
    workClaims: () => workNotes(deps.db),
    ties: () => tieNotes(deps.db),
    settings: deps.settings ?? defaultSettings,
    notion:
      deps.notion ??
      (() => {
        throw new Error('no Notion connection here');
      }),
    todoist:
      deps.todoist ??
      (() => {
        throw new Error('no Todoist connection here');
      }),
  };
}

/** A collector that failed: why, and nothing seen. */
export function failed(collector: string, error: string, durationMs = 0): CollectorOutcome {
  return { collector, ok: false, error, warnings: [], durationMs, ...ZERO };
}

function recordError(db: Db, collector: string, message: string, at: Date, fullSync: boolean) {
  db.prepare(`INSERT INTO sync_state (collector, last_error, last_error_at, last_finished_at, last_outcome)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT (collector) DO UPDATE SET
    last_error = excluded.last_error, last_error_at = excluded.last_error_at,
    last_finished_at = coalesce(excluded.last_finished_at, last_finished_at),
    last_outcome = coalesce(excluded.last_outcome, last_outcome)`).run(
    collector,
    message,
    iso(at),
    fullSync ? iso(at) : null,
    fullSync ? 'error' : null,
  );
}

/** If the store refuses the error itself (locked past the timeout), say so in the message. */
function tryRecordError(
  db: Db,
  collector: string,
  message: string,
  at: Date,
  fullSync: boolean,
): string {
  try {
    recordError(db, collector, message, at, fullSync);
    return message;
  } catch (err) {
    return `${message} (and the error could not be recorded: ${messageOf(err)})`;
  }
}
