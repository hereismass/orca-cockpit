import { str } from '../lib/json.js';
import type { ItemRow } from '../store/rows.js';

/**
 * Text for the panel with no folder path in it: Orca's id and the folder of the workspace are
 * replaced by its title, and any other absolute path (`/a/b...`) by `…`. URLs are kept.
 */
export function scrub(text: string, row: Pick<ItemRow, 'title' | 'data'> | undefined): string {
  let out = text;
  const title = row?.title ?? 'the workspace';
  const wt = row ? str(row.data.worktreeId) : null;
  const path = row ? str(row.data.path) : null;
  if (wt) out = out.split(`id:${wt}`).join(title).split(wt).join(title);
  if (path) out = out.split(path).join(title);
  // A path ends at whitespace or a quote; punctuation right after it (a closing bracket, a
  // comma, a full stop) is kept, as it belongs to the sentence.
  return out
    .replace(
      /(?<![\w/.])\/(?!\/)[^\s'"`]*\/[^\s'"`]*/g,
      (m) => `…${/[)\]}>,;:.!?]*$/.exec(m)?.[0] ?? ''}`,
    )
    .replace(/::…/g, '…');
}
