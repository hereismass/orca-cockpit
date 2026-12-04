import { printable } from './lib/words.js';
import type { Store } from './store/db.js';

/**
 * Notes, written by cockpit itself: who wrote it (`author`), what sort of note it is (`kind`),
 * about one item or none, a short `body` and any JSON `data`. So far only the Orca plugin's
 * worker writes any, through `cockpit worker` (not a bots' command): `worker_state` about no
 * item, and one durable `task_work` reservation about each ticket it launches.
 */

const MAX_NAME = 100;
const MAX_BODY = 4000;
const MAX_DATA_BYTES = 16 * 1024;

export interface JsonNote {
  id: number;
  itemId: string | null;
  author: string;
  kind: string;
  body: string;
  data: unknown;
  createdAt: string;
}

/** A note that cannot be stored as asked: bad usage, never a store failure. */
export class NoteError extends Error {
  constructor(
    message: string,
    readonly code: 'usage' | 'not_found',
  ) {
    super(message);
    this.name = 'NoteError';
  }
}

const NOTE_COLUMNS = 'id, item_id AS itemId, author, kind, body, data, created_at AS createdAt';
type SqlNote = Omit<JsonNote, 'data'> & { data: string | null };

function jsonNote(row: SqlNote): JsonNote {
  return { ...row, data: row.data === null ? null : JSON.parse(row.data) };
}

function name(what: string, value: string): string {
  const v = printable(value, { oneLine: true }).trim();
  if (!v) throw new NoteError(`--${what} must not be empty`, 'usage');
  if (v.length > MAX_NAME)
    throw new NoteError(`${what} is too long (at most ${MAX_NAME} characters)`, 'usage');
  return v;
}

/** Adds a note about one item, which must be in the store, or about none. */
export function addNote(
  store: Store,
  n: {
    itemId: string | null;
    author: string;
    kind: string;
    body?: string;
    data?: unknown;
    now: Date;
  },
): JsonNote {
  const body = printable(n.body ?? '', { oneLine: true }).trim();
  if ([...body].length > MAX_BODY)
    throw new NoteError(`--body is too long (at most ${MAX_BODY} characters)`, 'usage');
  const data = n.data == null ? null : JSON.stringify(n.data);
  if (data !== null && Buffer.byteLength(data) > MAX_DATA_BYTES)
    throw new NoteError(`--data is too large (at most ${MAX_DATA_BYTES} bytes)`, 'usage');
  const author = name('author', n.author);
  const kind = name('kind', n.kind);
  if (n.itemId !== null) {
    const item = store.sqlite.prepare('SELECT id FROM items WHERE id = ?').get(n.itemId);
    if (!item) throw new NoteError(`no item ${n.itemId}`, 'not_found');
  }
  const row = store.sqlite
    .prepare(
      `INSERT INTO notes (item_id, author, kind, body, data, created_at)
     VALUES (?, ?, ?, ?, ?, ?) RETURNING ${NOTE_COLUMNS}`,
    )
    .get(n.itemId, author, kind, body, data, n.now.toISOString()) as SqlNote;
  return jsonNote(row);
}

/** The newest notes first, optionally by author, kind and item. */
export function listNotes(
  store: Store,
  opts: { author?: string; kind?: string; itemId?: string; limit?: number } = {},
): JsonNote[] {
  const where = [];
  if (opts.author !== undefined) where.push('author = @author');
  if (opts.kind !== undefined) where.push('kind = @kind');
  if (opts.itemId !== undefined) where.push('item_id = @itemId');
  return store.sqlite
    .prepare(
      `SELECT ${NOTE_COLUMNS} FROM notes ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
     ORDER BY id DESC LIMIT @limit`,
    )
    .all({ ...opts, limit: Math.max(1, Math.min(opts.limit ?? 100, 1000)) })
    .map((row) => jsonNote(row as SqlNote));
}

/** Removes the notes of this author and kind older than `keepId` (a state kept as its last note). */
export function pruneNotes(store: Store, author: string, kind: string, keepId: number): void {
  store.sqlite
    .prepare('DELETE FROM notes WHERE author = ? AND kind = ? AND id < ?')
    .run(author, kind, keepId);
}
