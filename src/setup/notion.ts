import { NOTION_ID, notionId } from '../notion/query.js';
import type { BoardNameKey } from '../settings.js';
import { BOARD_NAME_KEYS } from '../settings-lists.js';
import type { RawSettings } from './settings-file.js';

/**
 * The flags of `cockpit setup notion` that change the settings' `tasks`: one board added or
 * changed (`--add`, with its label, kind, repository and the board's own names), or one removed.
 * Keys of a board the flags do not name are kept as they are. A board is found by its id in
 * any form (with or without dashes, as a Notion link gives it).
 */

export interface NotionFlags {
  add?: string;
  remove?: string;
  label?: string;
  kind?: string;
  repository?: string;
  name: string[];
}

export function writesNotion(f: NotionFlags): boolean {
  return f.add !== undefined || f.remove !== undefined;
}

export function editBoards(raw: RawSettings, f: NotionFlags, usage: (m: string) => Error): void {
  const boardFlags =
    f.label !== undefined || f.kind !== undefined || f.repository !== undefined || f.name.length;
  if (f.add !== undefined && f.remove !== undefined)
    throw usage('--add and --remove: one board at a time');
  if (boardFlags && f.add === undefined)
    throw usage('--label, --kind, --repository and --name go with --add');
  const id = f.add ?? f.remove ?? '';
  if (!NOTION_ID.test(id.trim()))
    throw usage(
      `expected a data source id (32 hex digits) as \`cockpit setup notion\` lists it, got "${id}"`,
    );
  const dataSource = notionId(id.trim());
  const tasks: unknown[] = Array.isArray(raw.tasks) ? [...raw.tasks] : [];
  const at = tasks.findIndex((t) => {
    const ds = (t as RawSettings | null)?.dataSource;
    return (
      typeof ds === 'string' && NOTION_ID.test(ds.trim()) && notionId(ds.trim()) === dataSource
    );
  });
  if (f.remove !== undefined) {
    // Never an answer an agent reads as removed while the board is still there.
    if (at < 0) throw usage(`--remove: no board in the settings has the data source ${dataSource}`);
    tasks.splice(at, 1);
  } else {
    if (at < 0 && (f.label === undefined || f.kind === undefined))
      throw usage('a new board needs --label and --kind');
    const board: RawSettings = at >= 0 ? { ...(tasks[at] as RawSettings) } : { dataSource };
    if (f.label !== undefined) board.label = f.label;
    if (f.kind !== undefined) board.kind = f.kind;
    if (f.repository === '') delete board.repository;
    else if (f.repository !== undefined) board.repository = f.repository;
    for (const pair of f.name) {
      const eq = pair.indexOf('=');
      const key = pair.slice(0, eq) as BoardNameKey;
      if (eq < 0 || !BOARD_NAME_KEYS.includes(key))
        throw usage(
          `--name: expected <key>=<name>, the key one of ${BOARD_NAME_KEYS.join(', ')}, got "${pair}"`,
        );
      const value = pair.slice(eq + 1);
      if (value === '') delete board[key];
      else board[key] = key === 'prLink' && value === 'false' ? false : value;
    }
    if (at >= 0) tasks[at] = board;
    else tasks.push(board);
  }
  if (tasks.length) raw.tasks = tasks;
  else delete raw.tasks;
}
