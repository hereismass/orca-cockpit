import type { WorkLink } from '../start-work-rule.js';
import type { Db } from './db.js';

/**
 * The notes cockpit keeps on tickets, as the sync (`CollectorContext`) and `cockpit show` read
 * them: one reader each, so both read the same fields.
 */

/** Each ticket's Start work record (`task_work`): where its workspace is, and how far it got. */
export function workNotes(db: Db) {
  return db
    .prepare<[], WorkLink & { ticket: string; project: string; name: string }>(`SELECT
      item_id AS ticket, json_extract(data, '$.repo') AS repo, json_extract(data, '$.phase') AS phase,
      json_extract(data, '$.project') AS project, json_extract(data, '$.name') AS name,
      json_extract(data, '$.workspace') AS workspace FROM notes WHERE author='cockpit' AND kind='task_work'`)
    .all();
}

/** Each ticket's tie (`task_tie`): its workspace and pull request, whole (`pr`, as JSON) and in
 * parts. */
export function tieNotes(db: Db) {
  return db
    .prepare<
      [],
      {
        ticket: string;
        workspace: string | null;
        pr: string | null;
        repo: string | null;
        number: number | null;
      }
    >(`SELECT item_id AS ticket, json_extract(data, '$.workspace') AS workspace,
      json_extract(data, '$.pr') AS pr, json_extract(data, '$.pr.repo') AS repo,
      json_extract(data, '$.pr.number') AS number FROM notes WHERE author='cockpit' AND kind='task_tie'`)
    .all();
}
