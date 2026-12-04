import { type Json, str } from '../lib/json.js';
import type { TaskSetting } from '../settings.js';
import { type NotionDeps, NotionError, readCall } from './api.js';
import { findProperty, type PropertyKey } from './board-names.js';
import { boardStatuses, type StatusKey } from './board-statuses.js';
import { propertiesOf, readStatus } from './schema.js';
import { withAccessToken } from './token.js';

/**
 * For `cockpit notion describe`: what each board in the settings' `tasks` holds of the names
 * cockpit reads and writes, found as the sync finds them, so a new person can fill their
 * settings. Structure only: 1 request per board, no row read. `prNumber` is not checked: it is a
 * property of another database, and a sync whose search by it fails says so, naming the key.
 */

type Key = PropertyKey | StatusKey;
const KEYS: Key[] = ['assignee', 'prLink', 'project', 'ready', 'inProgress', 'review', 'done'];

export interface NameCheck {
  key: Key;
  /** The property's or status's name on the board; null: missing. */
  found: string | null;
  /** Why it is missing; null when found, or with `found` null too, `"prLink": false`. */
  missing: string | null;
}

export interface BoardReport {
  label: string;
  dataSource: string;
  /** The board could not be read at all. */
  error: string | null;
  names: NameCheck[];
}

export async function describeBoards(
  deps: NotionDeps,
  boards: TaskSetting[],
): Promise<BoardReport[]> {
  if (!boards.length) return [];
  return withAccessToken(deps, async (token) => {
    const out: BoardReport[] = [];
    for (const board of boards) {
      const report = { label: board.label, dataSource: board.dataSource };
      let body: Json;
      try {
        body = await readCall(deps, token, 'GET', `/v1/data_sources/${board.dataSource}`);
      } catch (e) {
        // A 401 is for the refresh; any other failure is that board's, said in its report.
        if (!(e instanceof NotionError) || e.status === 401) throw e;
        const error =
          e.status === 403 || e.status === 404
            ? 'Notion cannot find this data source, or the connection may not read it; share the database with the connection in Notion'
            : `Notion did not answer for it (${e.message})`;
        out.push({ ...report, error, names: [] });
        continue;
      }
      out.push({ ...report, error: null, names: boardNames(body, board) });
    }
    return out;
  });
}

function boardNames(body: Json, board: TaskSetting): NameCheck[] {
  const props = propertiesOf(body);
  const checks = new Map<Key, Omit<NameCheck, 'key'>>();
  for (const key of ['assignee', 'prLink', 'project'] as const) {
    const f = findProperty(props, key, board);
    const found = f.props.length ? f.props.map((p) => str(p.name)?.trim() ?? '').join(', ') : null;
    checks.set(key, { found, missing: f.missing });
  }
  let statuses: ReturnType<typeof boardStatuses> | null = null;
  let broken: string | null = null;
  try {
    statuses = boardStatuses(readStatus(props).groupOf, board);
  } catch (e) {
    broken = (e as Error).message;
  }
  for (const key of ['ready', 'inProgress', 'review', 'done'] as const) {
    const found = statuses?.[key] ?? null;
    checks.set(key, { found, missing: found ? null : (broken ?? statuses?.missing[key] ?? null) });
  }
  return KEYS.map((key) => ({ key, ...(checks.get(key) as Omit<NameCheck, 'key'>) }));
}
