import { addNote } from '../notes.js';
import type { Db, Store } from './db.js';

/**
 * Dismiss on a mention: a note cockpit keeps (`mention_dismissed`), never a write to GitHub. It
 * holds the time of the mention dismissed, so a newer mention on the same pull request or issue
 * shows again.
 */

const KIND = 'mention_dismissed';
const MENTION_ID = /^github-prs:mention:\d+$/;

/** A mention's time: who mentioned the owner when, else its notification's last update. */
const mentionAt = (data: Record<string, unknown>, updatedAt: string | null): string | null =>
  typeof data.mentionedAt === 'string' ? data.mentionedAt : updatedAt;

/** When the owner dismissed this mention as it is now; null: not dismissed. */
export function dismissedAt(
  db: Db,
): (item: {
  id: string;
  data: Record<string, unknown>;
  updatedAt: string | null;
}) => string | null {
  const notes = new Map(
    db
      .prepare<[], { id: string; at: string | null; dismissedAt: string }>(
        `SELECT item_id AS id, json_extract(data, '$.at') AS at, created_at AS dismissedAt
         FROM notes WHERE author = 'cockpit' AND kind = '${KIND}' ORDER BY id`,
      )
      .all()
      .map((n) => [n.id, n]),
  );
  return (item) => {
    const n = notes.get(item.id);
    return n && n.at === mentionAt(item.data, item.updatedAt) ? n.dismissedAt : null;
  };
}

/** Dismisses a listed mention (`cockpit worker dismiss-mention`). False: no such mention listed. */
export function dismissMention(store: Store, id: string, now: Date): boolean {
  if (!MENTION_ID.test(id)) return false;
  const row = store.sqlite
    .prepare<[string], { data: string; updatedAt: string | null }>(
      `SELECT data, source_updated_at AS updatedAt FROM items
       WHERE id = ? AND kind = 'mention' AND gone_at IS NULL`,
    )
    .get(id);
  if (!row) return false;
  const at = mentionAt(JSON.parse(row.data), row.updatedAt);
  addNote(store, { itemId: id, author: 'cockpit', kind: KIND, data: { at }, now });
  return true;
}
