import { toItem } from '../collectors/orca-workspaces.js';
import { firstLine, messageOf, type Runner, type RunResult } from '../lib/exec.js';
import { type Json, obj, str } from '../lib/json.js';
import { type OrcaCall, type OrcaProject, orcaProjects, orcaWorktrees } from '../lib/orca.js';
import type { JsonItem } from '../output.js';
import { OID, type Project } from './review-branch.js';
import { CockpitError } from './store.js';

/**
 * What Review reads before it makes a workspace, read-only: GitHub's answer about the pull
 * request, the Orca project its repository is, and Orca's workspaces now.
 */

/** GitHub's answer about one pull request. */
const LOOK_TIMEOUT_MS = 30_000;

/** What GitHub says about the pull request now. */
export interface Live {
  state: string;
  merged: boolean;
  baseRepo: string | null;
  headRepo: string | null;
  headRef: string | null;
  headOid: string | null;
}

/** A workspace as Review compares them: Orca's answer now, or the store's row. */
export type Wsish = Pick<JsonItem, 'id' | 'title' | 'data' | 'updatedAt'>;

/** What GitHub says about the pull request now: `gh api`, read-only. */
export async function github(run: Runner, repo: string, number: number): Promise<Live> {
  let out: RunResult;
  try {
    out = await run('gh', ['api', `repos/${repo}/pulls/${number}`], {
      timeoutMs: LOOK_TIMEOUT_MS,
    });
  } catch (err) {
    throw new CockpitError('github_failed', `could not ask GitHub: ${messageOf(err)}`);
  }
  let body: Json | undefined;
  try {
    body = obj(JSON.parse(out.stdout));
  } catch {
    body = undefined;
  }
  if (out.code !== 0 || !body || str(body.state) === null) {
    const why = str(body?.message) ?? firstLine(out.stderr || out.stdout || `exit ${out.code}`);
    throw new CockpitError('github_failed', `GitHub did not answer about it: ${why}`);
  }
  const head = obj(body.head);
  const oid = str(head?.sha);
  return {
    state: (str(body.state) as string).toLowerCase(),
    merged: body.merged === true || str(body.merged_at) !== null,
    baseRepo: str(obj(obj(body.base)?.repo)?.full_name),
    headRepo: str(obj(head?.repo)?.full_name),
    headRef: str(head?.ref),
    headOid: oid !== null && OID.test(oid) ? oid : null,
  };
}

/** The one Orca project on this Mac whose GitHub remote is this repository. */
export async function findProject(orca: OrcaCall, repo: string): Promise<Project> {
  const out = await orca(['repo', 'list', '--json']);
  if (!out.ok) throw new CockpitError('orca_failed', `could not ask Orca: ${out.message}`);
  const wanted = `github.com/${repo}`.toLowerCase();
  const found = (orcaProjects(out) ?? []).filter((p) => (p.key ?? '').toLowerCase() === wanted);
  if (found.length === 0) {
    throw new CockpitError(
      'not_a_project',
      `${repo} is not an Orca project on this Mac (no project has it as its GitHub remote): add its clone to Orca, then try again`,
    );
  }
  if (found.length > 1) {
    throw new CockpitError(
      'several_projects',
      `${found.length} Orca projects have ${repo} as their GitHub remote (${found.map((p) => p.name ?? '?').join(', ')}); cockpit does not guess which one`,
    );
  }
  const { id, path, remote: named } = found[0] as OrcaProject;
  const remote = named ?? 'origin';
  if (id === null || path === null || !/^[A-Za-z0-9._-]+$/.test(remote)) {
    throw new CockpitError('orca_failed', 'Orca does not say enough about that project');
  }
  return { id, path, remote };
}

/** Orca's list of workspaces now, as items (no git read). */
export async function lookOrca(orca: OrcaCall, timeoutMs?: number): Promise<Wsish[]> {
  const ps = await orcaWorktrees(orca, timeoutMs);
  if (!ps.ok) throw new CockpitError('orca_failed', `could not ask Orca: ${ps.message}`);
  return ps.worktrees
    .map(toItem)
    .filter((i): i is NonNullable<typeof i> => i !== null)
    .map((i) => ({
      id: i.id,
      title: i.title,
      data: i.data,
      updatedAt: i.sourceUpdatedAt ?? null,
    }));
}
