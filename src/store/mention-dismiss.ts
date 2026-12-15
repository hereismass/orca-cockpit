import { addNote } from '../notes.js';
import type { Db, Store } from './db.js';

/**
 * Dismiss on a mention: a note cockpit keeps (`mention_dismissed`), never a write to GitHub. It
 * holds until a mention made after it on the same pull request or issue, which shows again; not
 * the notification's later activity, nor who mentioned the owner turning unknown.
 */

const KIND = 'mention_dismissed';
const MENTION_ID = /^github-prs:mention:\d+$/;

/** When the owner dismissed this mention, unless a mention came after; null: not dismissed. */
export function dismissedAt(
  db: Db,
): (item: { id: string; data: Record<string, unknown> }) => string | null {
  const notes = new Map(
    db
      .prepare<[], { id: string; at: string }>(
        `SELECT item_id AS id, max(created_at) AS at FROM notes
         WHERE author = 'cockpit' AND kind = '${KIND}' GROUP BY item_id`,
      )
      .all()
      .map((n) => [n.id, n.at]),
  );
  return (item) => {
    const at = notes.get(item.id) ?? null;
    const mentioned = item.data.mentionedAt;
    return at && !(typeof mentioned === 'string' && mentioned > at) ? at : null;
  };
}

/** Dismisses a listed mention (`cockpit worker dismiss-mention`). False: no such mention listed. */
export function dismissMention(store: Store, id: string, now: Date): boolean {
  if (!MENTION_ID.test(id)) return false;
  const listed = store.sqlite
    .prepare(`SELECT 1 FROM items WHERE id = ? AND kind = 'mention' AND gone_at IS NULL`)
    .get(id);
  if (!listed) return false;
  addNote(store, { itemId: id, author: 'cockpit', kind: KIND, now });
  return true;
}
