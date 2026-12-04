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
  /**
   * Its heading: its Orca project's name (`repoProjects`), else the short name, or `owner/name`
   * when another group has that short name.
   */
  name: string;
  /** In the order they were given. */
  rows: T[];
}

/** Each repository's Orca project, by `owner/name` in lower case (`repoProjects`). */
export type RepoProjects = Map<string, { repo: string; project: string }>;

/**
 * The Orca project of each repository, matched by its workspaces' `origin` remote, not by name:
 * a clone's folder, which Orca names the project after, can differ from its name on GitHub. The
 * first workspace of a repository names it, should two projects be clones of one repository.
 */
export function repoProjects(
  workspaces: Iterable<{ repository: string | null; project: string | null }>,
): RepoProjects {
  const out: RepoProjects = new Map();
  for (const w of workspaces) {
    const key = w.repository?.toLowerCase();
    if (key && w.project && !out.has(key)) {
      out.set(key, { repo: w.repository as string, project: w.project });
    }
  }
  return out;
}

/** The heading of the rows with no repository nor project known. */
const NO_REPOSITORY = 'No repository';

/**
 * The rows by repository, compared in any case, each group named after its Orca project when it
 * has one, as Orca's sidebar names it. The groups come in the order of their first row, so a
 * list ordered by activity has its groups ordered by their most recent activity; the rows with no
 * repository known come last.
 */
export function byRepo<T>(
  rows: T[],
  repoOf: (row: T) => string | null,
  projects: RepoProjects,
): RepoGroup<T>[] {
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
    name: g.repo
      ? (projects.get(g.repo.toLowerCase())?.project ?? prName(g.repo, null, shared))
      : NO_REPOSITORY,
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

/** Whether a block's repository is its group's: its name is then left out (`#415`). */
export const sameRepo = (repo: string | null | undefined, group: string | null): boolean =>
  !!repo && !!group && repo.toLowerCase() === group.toLowerCase();

/**
 * My work by repository (`workRowRepo`). A row with no repository known yet, such as a new
 * workspace on no pull request before a full sync reads its `origin`, goes under the repository
 * of its workspace's Orca project (`repoProjects`), else under a group of that project's name:
 * for the heading only, as nothing acts on it. "No repository" keeps the rows with neither, such
 * as a ticket on a board with no repository.
 */
export function workGroups(
  rows: WorkRow[],
  boards: readonly BoardRepository[],
  projects: RepoProjects,
): RepoGroup<WorkRow>[] {
  return byRepo(
    rows,
    (r) => {
      const project = r.parts[0]?.workspaces[0]?.project ?? null;
      return (
        workRowRepo(r, boards) ??
        [...projects.values()].find((p) => p.project === project)?.repo ??
        project
      );
    },
    projects,
  );
}

/** The heading a row is under: its group's repository and name. */
export type Heading = Pick<RepoGroup<unknown>, 'repo' | 'name'>;

/** Whether a workspace's tag would repeat its heading: the heading is its Orca project's name. */
export const workspaceInGroup = (w: { project: string | null }, heading: Heading | null): boolean =>
  !!heading && w.project === heading.name;
