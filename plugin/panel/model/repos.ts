import type { BoardRepository } from '../../../src/ticket-tie-rule.js';
import { prName, sharedNames } from './places.js';
import type { WorkRow } from './work.js';

/**
 * "To review" and "My work" by repository: a heading per repository, its rows under it. Pure:
 * no clock, no browser.
 */

interface RepoGroup<T> {
  /**
   * `owner/name`, as its first row writes it; for My work, an Orca project's name when its rows
   * have no repository known (`workGroups`); null: the rows with neither.
   */
  repo: string | null;
  /** Its heading: the short name, or `owner/name` when another group has that short name. */
  name: string;
  /** In the order they were given. */
  rows: T[];
}

/** The heading of the rows with no repository nor project known. */
const NO_REPOSITORY = 'No repository';

/**
 * The rows by repository, compared in any case. The groups come in the order of their first row,
 * so a list ordered by activity has its groups ordered by their most recent activity; the rows
 * with no repository known come last.
 */
export function byRepo<T>(rows: T[], repoOf: (row: T) => string | null): RepoGroup<T>[] {
  const groups = new Map<string, { repo: string | null; rows: T[] }>();
  for (const row of rows) {
    const repo = repoOf(row);
    const key = repo?.toLowerCase() ?? '';
    const group = groups.get(key) ?? { repo, rows: [] };
    group.rows.push(row);
    groups.set(key, group);
  }
  const all = [...groups.values()];
  const shared = sharedNames(all.flatMap((g) => g.repo ?? []));
  return [...all.filter((g) => g.repo), ...all.filter((g) => !g.repo)].map((g) => ({
    ...g,
    name: g.repo ? prName(g.repo, null, shared) : NO_REPOSITORY,
  }));
}

/**
 * The repository of a row of My work: its most recent block's that has one (its pull request's,
 * else its workspace's); else, as for a ticket with no block, its board's in the settings
 * (`tasks[].repository`); else none.
 */
function workRowRepo(row: WorkRow, boards: readonly BoardRepository[]): string | null {
  for (const p of row.parts) {
    const w = p.workspaces[0];
    const repo = p.pr?.repo ?? w?.repository ?? w?.pr?.repo;
    if (repo) return repo;
  }
  for (const t of row.tasks) {
    const repo = boards.find((b) => b.label === t.label)?.repository;
    if (repo) return repo;
  }
  return null;
}

const short = (repo: string) => (repo.split('/').pop() ?? repo).toLowerCase();

/** Whether a block's repository is its group's: its name is then left out (`#415`). */
export const sameRepo = (repo: string | null | undefined, group: string | null): boolean =>
  !!repo && !!group && repo.toLowerCase() === group.toLowerCase();

/**
 * My work by repository (`workRowRepo`). A row with no repository known, such as a main checkout
 * (GitHub is not asked about it) or a workspace on no pull request yet, goes under the group
 * whose short name is its workspace's project in Orca, else under a group of that project's name:
 * for the heading only, as nothing acts on it. "No repository" keeps the rows with neither, such
 * as a ticket on a board with no repository.
 */
export function workGroups(
  rows: WorkRow[],
  boards: readonly BoardRepository[],
): RepoGroup<WorkRow>[] {
  const repos = new Map(rows.map((r) => [r, workRowRepo(r, boards)]));
  const known = [...repos.values()].filter((r): r is string => r !== null);
  return byRepo(rows, (r) => {
    const project = r.parts[0]?.workspaces[0]?.project?.toLowerCase();
    return (
      repos.get(r) ??
      known.find((k) => project && short(k) === project) ??
      r.parts[0]?.workspaces[0]?.project ??
      null
    );
  });
}

/** Whether a workspace's tag would repeat its heading: its repository, else its project, is it. */
export const workspaceInGroup = (
  w: { repository: string | null; project: string | null },
  group: string | null,
): boolean =>
  w.repository
    ? sameRepo(w.repository, group)
    : !!group && !!w.project && w.project.toLowerCase() === short(group);
