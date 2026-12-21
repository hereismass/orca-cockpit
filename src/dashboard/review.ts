import { basename } from 'node:path';
import { itemId as workspaceItemId } from '../collectors/orca-workspaces.js';
import { GITHUB_SOURCE, ORCA_SOURCE, workspacePrId } from '../collectors/workspace-pr.js';
import { messageOf, type Runner } from '../lib/exec.js';
import { num, obj, str } from '../lib/json.js';
import { callOrca, type OrcaCall } from '../lib/orca.js';
import { RateLimit } from '../lib/rate-limit.js';
import type { JsonItem } from '../output.js';
import { isReviewWorkspace, type ReviewTarget } from '../review-rule.js';
import { type AgentCheck, agentCheck } from './agent-check.js';
import { listedWorkspaces } from './cleanup.js';
import { launchAgent } from './launch.js';
import { panelId } from './panel-view.js';
import { createArgs, prUrl, reviewName, reviewPrompt } from './review-args.js';
import { prepareLocalBranch } from './review-branch.js';
import { findProject, github, lookOrca, type Wsish } from './review-lookup.js';
import { scrub } from './scrub.js';
import { CockpitError, type StoreAccess } from './store.js';

/**
 * The panel's Review action: one Orca workspace per pull request to review, on that pull
 * request's own branch at its head, with the agent started there with the review prompt
 * (`launch.ts`). The same as the owner opening a workspace on the branch and starting the
 * agent by hand: the same checkout, the repository's own instructions, skills and setup. Nothing
 * is posted to GitHub.
 *
 * - The panel sends only the pull request's item id. Everything given to Orca comes from the
 *   store, GitHub's answer about that pull request, Orca's own project list and the settings
 *   file, as separate arguments of commands run without a shell.
 * - `orca worktree create --branch <head> --base-branch <remote>/<head> --pr <n>` checks out
 *   the pull request's branch at its head (Orca fetches `<remote>/<head>` first) as a local
 *   branch of the same name tracking it. `--pr` alone only links the workspace to the pull
 *   request; with `--branch` it also lets Orca take a branch name that already has that pull
 *   request.
 * - The prompt is the settings' prompt with `{url}` replaced by the link cockpit builds from the
 *   store's repository and number: nothing from the pull request's title or body. It goes to
 *   Orca as an argument, or to a launcher through a file, never on a command line (`launch.ts`).
 * - Orca taking the launch does not prove an agent started: an agent or a launcher that fails
 *   prints its error and starts nothing. So cockpit looks for itself (`agentCheck`) and says what
 *   it saw, never more: an agent may still come after the looks (a slow start), so the panel
 *   offers Show and the prompt to copy, and the row follows Orca's workspaces at each sync.
 * - A local branch of that name is moved forward, fast-forward only, or refused, as
 *   `review-branch.ts` says.
 * - Refused, with the reason: a pull request that is closed or merged, one from a fork (Orca's
 *   command line cannot check those out), a repository that is not an Orca project here.
 * - One workspace per pull request, by the rule in `review-rule.ts` that the panel uses too: one
 *   there is already is shown instead of making another, and a second request while one runs
 *   is refused.
 */

/** `orca worktree create` fetches and adds the worktree: it may take a while. */
export const CREATE_TIMEOUT_MS = 180_000;
/** At most this many new review workspaces (each starts an agent) per 10 minutes. */
export const REVIEWS_STARTED = { max: 5, windowMs: 10 * 60_000 };
/** After Orca timed out, no new workspace for that pull request for this long: it may still come. */
export const RETRY_AFTER_TIMEOUT_MS = 5 * 60_000;
/** A branch name cockpit passes to Orca and git: plain characters, never a flag or a path trick. */
const BRANCH =
  /^(?!-)(?!.*\.\.)(?!.*\/\/)(?!.*@\{)(?!\/)(?!.*\/$)(?!.*\.lock$)[A-Za-z0-9._/-]{1,200}$/;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export type Outcome = 'created' | 'exists';

/** A review workspace as the panel is told about it: no path, no Orca id. */
export interface ReviewWorkspace {
  /** The workspace item's panel id. */
  id: string;
  title: string;
  branch: string | null;
}

export interface StartResult {
  outcome: Outcome;
  workspace: ReviewWorkspace;
  pr: { repo: string; number: number; url: string; headRef: string | null; headOid: string | null };
  /** With `created`: what cockpit saw of the new workspace's agent (`AgentCheck`). Null with `exists`. */
  agent: AgentCheck | null;
  /** The local branch was moved forward (fast-forward only) before the checkout. */
  branchMoved: { from: string; to: string } | null;
  /** Created, but not quite as asked (another branch, another commit, not read back). */
  warnings: string[];
}

export interface ShowResult {
  workspace: ReviewWorkspace;
}

export interface PromptTextResult {
  /** Exactly what Orca is given: the settings' prompt, link filled in. */
  prompt: string;
}

export interface ReviewerOptions {
  store: StoreAccess;
  run: Runner;
  env: NodeJS.ProcessEnv;
  now: () => Date;
  log: (line: string) => void;
  /** From the settings file: the review prompt, and the launcher's words (`launch.command`;
   * null: Orca's default agent). */
  prompt: string;
  command: string[] | null;
  /**
   * Called when the pull requests nothing new may be made for change (until when, wall clock),
   * so the worker keeps them across a restart (`restore`).
   */
  onPending?: (pending: Record<string, string>) => void;
  /** Aborts when the worker closes: no more looks for an agent. */
  stop: AbortSignal;
}

/** The best of several: the most recently active. */
function pick<T extends Wsish>(list: T[]): T | undefined {
  return [...list].sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''))[0];
}

export class Reviewer {
  /** Pull requests whose workspace is being made right now. */
  private creating = new Set<string>();
  /** Pull requests Orca timed out on, and until when nothing new is made for them. */
  private waitUntil = new Map<string, number>();
  /** New workspaces (each starts an agent): at most 5 in 10 minutes. */
  private readonly createRate = new RateLimit(REVIEWS_STARTED.max, REVIEWS_STARTED.windowMs);

  /** Pull requests nothing new may be made for until then (wall clock): kept by the worker. */
  private pending: Record<string, string> = {};
  /** Runs one `orca` command (`callOrca`) with this worker's runner and environment. */
  private readonly orca: OrcaCall = (args, timeoutMs) =>
    callOrca(this.o.run, this.o.env, args, timeoutMs);

  constructor(private readonly o: ReviewerOptions) {}

  /** A monotonic clock, in milliseconds. */
  private clock(): number {
    return performance.now();
  }

  /**
   * Goes on from what an earlier worker remembered: the pull requests it was making a workspace
   * for, or that Orca timed out on. Orca may still be making those, so nothing new is made for
   * them until then.
   */
  restore(pending: Record<string, string>): void {
    const now = this.o.now().getTime();
    for (const [key, at] of Object.entries(pending)) {
      // Never longer than a worker can have set: a clock set back, or an odd note, does not
      // keep Review off for that pull request.
      const left = Math.min(Date.parse(at) - now, CREATE_TIMEOUT_MS + RETRY_AFTER_TIMEOUT_MS);
      if (typeof at === 'string' && left > 0) {
        this.pending[key] = new Date(now + left).toISOString();
        this.waitUntil.set(key, this.clock() + left);
      }
    }
  }

  /** Makes the review workspace of the pull request this item id names, or gives the one there is. */
  async start(id: string): Promise<StartResult> {
    const { repo, number } = await this.prOf(id);
    const key = `${repo.toLowerCase()}#${number}`;
    if (this.creating.has(key)) {
      throw new CockpitError(
        'in_progress',
        'a review workspace is already being made for this pull request',
      );
    }
    const until = this.waitUntil.get(key);
    if (until !== undefined && this.clock() < until) {
      throw new CockpitError(
        'retry_later',
        'Orca did not answer in time the last time; it may still be making that workspace. Look again in a few minutes',
        { retryAfterMs: Math.ceil(until - this.clock()) },
      );
    }
    this.creating.add(key);
    // Kept across a worker restart: Orca may still be making it when a new worker starts.
    this.setPending(key, CREATE_TIMEOUT_MS + RETRY_AFTER_TIMEOUT_MS);
    try {
      return await this.startLocked(repo, number, key);
    } finally {
      this.creating.delete(key);
      const until = this.waitUntil.get(key);
      if (until === undefined || this.clock() >= until) this.setPending(key, 0);
    }
  }

  /** Remembers (or forgets, with 0) that nothing new may be made for this pull request a while. */
  private setPending(key: string, ms: number): void {
    const now = this.o.now().getTime();
    for (const [k, at] of Object.entries(this.pending))
      if (Date.parse(at) <= now) delete this.pending[k];
    if (ms > 0) this.pending[key] = new Date(now + ms).toISOString();
    else delete this.pending[key];
    this.o.onPending?.({ ...this.pending });
  }

  /** Reveals the review workspace of this pull request in Orca (`orca worktree activate`). */
  async show(id: string): Promise<ShowResult> {
    const row = await this.prRow(id, { allowGone: true });
    const repo = str(row.data.repo);
    const number = num(row.data.number);
    if (repo === null || number === null) {
      throw new CockpitError('unknown_pr', 'the store does not say which pull request this is');
    }
    const target = { repo, number, headRef: str(row.data.headRef) };
    const ws = pick(
      (await listedWorkspaces(this.o.store)).filter((w) => isReviewWorkspace(target, w.data)),
    );
    if (!ws || str(ws.data.worktreeId) === null) {
      throw new CockpitError('no_workspace', 'this pull request has no review workspace');
    }
    return this.activate(ws);
  }

  /**
   * Reveals a workspace in Orca (`orca worktree activate`), by its panel id: the Show action on
   * a workspace row. Only that: no agent is started. A folder that is not git is refused:
   * Orca's command line cannot open one.
   */
  async showWorkspace(id: string): Promise<ShowResult> {
    const found = (await listedWorkspaces(this.o.store)).filter((w) => panelId(w.id) === id);
    const ws = found.length === 1 ? found[0] : undefined;
    if (!ws || str(ws.data.worktreeId) === null) {
      throw new CockpitError('not_found', 'Orca no longer lists this workspace');
    }
    if (str(ws.data.workspaceKind) !== 'git') {
      throw new CockpitError('not_git', 'Orca cannot show a folder that is not git from here');
    }
    return this.activate(ws);
  }

  private async activate(ws: Wsish): Promise<ShowResult> {
    const worktreeId = str(ws.data.worktreeId) as string;
    const out = await this.orca(['worktree', 'activate', `--worktree=id:${worktreeId}`, '--json']);
    if (!out.ok) {
      throw new CockpitError('orca_failed', scrub(`Orca did not show it: ${out.message}`, ws));
    }
    return { workspace: summary(ws) };
  }

  /**
   * The prompt's text for a pull request, exactly as Orca is given it, for the panel to copy
   * when no agent is seen. Nothing is run.
   */
  async promptText(id: string): Promise<PromptTextResult> {
    const { repo, number } = await this.prOf(id, { allowGone: true });
    return { prompt: reviewPrompt(this.o.prompt, prUrl(repo, number)) };
  }

  private async startLocked(repo: string, number: number, key: string): Promise<StartResult> {
    const url = prUrl(repo, number);
    const live = await github(this.o.run, repo, number);
    if (live.merged || live.state !== 'open') {
      throw new CockpitError(
        'closed',
        `${repo}#${number} is ${live.merged ? 'merged' : 'closed'}: there is nothing to review`,
      );
    }
    const base = live.baseRepo ?? repo;
    if (live.headRepo === null || live.headRepo.toLowerCase() !== base.toLowerCase()) {
      throw new CockpitError(
        'fork',
        live.headRepo === null
          ? 'this pull request’s branch is in a fork that no longer exists: there is no branch to check out'
          : `this pull request comes from a fork (${live.headRepo}): Orca’s command line cannot check out a fork’s branch, so cockpit does not start a review of other code. Open it from Orca’s own “start from a pull request”`,
      );
    }
    const headRef = live.headRef;
    if (headRef === null || !BRANCH.test(headRef) || live.headOid === null) {
      throw new CockpitError(
        'unusual_branch',
        `cockpit only checks out branch names made of letters, digits, “.”, “_”, “-” and “/” (this one: ${JSON.stringify(headRef)})`,
      );
    }
    const headOid = live.headOid;
    const target: ReviewTarget = { repo, number, headRef };
    const result = (
      outcome: Outcome,
      ws: Wsish,
      more: Partial<Pick<StartResult, 'agent' | 'branchMoved' | 'warnings'>> = {},
    ): StartResult => ({
      outcome,
      workspace: summary(ws),
      pr: { repo, number, url, headRef, headOid },
      agent: more.agent ?? null,
      branchMoved: more.branchMoved ?? null,
      warnings: more.warnings ?? [],
    });

    const project = await findProject(this.orca, base);
    const look = await lookOrca(this.orca);
    const existing = await this.existing(target, project.id, look);
    // There is one already: shown, and no second agent is started.
    if (existing) return result('exists', existing);

    // The slot and the name first: a review refused for either has not moved the local branch.
    const slot = this.createRate.take();
    if (!slot.ok) {
      const s = Math.ceil(slot.retryAfterMs / 1000);
      throw new CockpitError('rate_limited', `too many reviews started; try again in ${s} s`, {
        retryAfterMs: slot.retryAfterMs,
      });
    }

    const name = reviewName(number);
    const taken = this.named(look, project.id, name);
    // Orca made it before under `<name>-2`, on `<head>-2` (another workspace had the name or the
    // branch): linked to this pull request, it is the one cockpit made, and has its agent.
    if (taken && num(obj(taken.data.linkedPr)?.number) === number) {
      slot.release();
      return result('exists', taken);
    }
    if (taken) {
      slot.release();
      throw new CockpitError(
        'name_taken',
        `the project already has a workspace named like this review's (${taken.title}), and it is not this pull request’s review workspace: look at it, remove it if it is a leftover, then try again`,
      );
    }
    const branchMoved = await prepareLocalBranch(this.o, project, headRef, headOid, look).catch(
      (e: unknown) => {
        slot.release();
        throw e;
      },
    );
    const args = createArgs({
      projectId: project.id,
      name,
      remote: project.remote,
      headRef,
      number,
    });
    const made = await this.orca(args, CREATE_TIMEOUT_MS);

    if (!made.ok) {
      // Orca may have made it all the same (an answer lost, a timeout): look before saying it
      // failed, so that the row shows it, its agent starts and no second one is made.
      const after = await lookOrca(this.orca)
        .then(
          async (l) =>
            (await this.existing(target, project.id, l)) ?? this.named(l, project.id, name),
        )
        .catch(() => undefined);
      const worktreeId = after ? str(after.data.worktreeId) : null;
      if (after && worktreeId) {
        const warnings = [scrub(`Orca reported: ${made.message}`, undefined)];
        const agent = await this.launch(worktreeId, url, warnings);
        const ws = (await this.storeNew(worktreeId, warnings)) ?? after;
        this.o.log(`review: ${repo}#${number}: Orca reported a problem but made ${ws.title}`);
        return result('created', ws, { agent, branchMoved, warnings });
      }
      // Nothing was made, so nothing was started: the slot is not used.
      slot.release();
      if (made.timedOut) {
        this.waitUntil.set(key, this.clock() + RETRY_AFTER_TIMEOUT_MS);
        this.setPending(key, RETRY_AFTER_TIMEOUT_MS);
        throw new CockpitError(
          'orca_timeout',
          'Orca did not answer in time; it may still be making the workspace. Look again in a few minutes before starting another',
        );
      }
      this.o.log(`review: ${repo}#${number}: Orca did not make it: ${made.message}`);
      throw new CockpitError(
        'orca_failed',
        scrub(`Orca did not make the workspace: ${made.message}`, undefined),
      );
    }

    const worktree = obj(obj(made.body.result)?.worktree);
    const worktreeId = str(worktree?.id);
    const warnings: string[] = [];
    const branch = str(worktree?.branch)?.replace(/^refs\/heads\//, '') ?? null;
    const head = str(worktree?.head);
    if (branch !== headRef) {
      warnings.push(
        `Orca put it on ${branch === null ? 'no branch' : `the branch ${branch}`}, not on the pull request’s branch ${headRef}`,
      );
    }
    if (head !== null && head !== headOid) {
      warnings.push(
        `it is at ${head.slice(0, 7)}, and the pull request’s head is ${headOid.slice(0, 7)} (pushed to since?)`,
      );
    }
    const agent = worktreeId ? await this.launch(worktreeId, url, warnings) : 'unknown';
    const stored = worktreeId ? await this.storeNew(worktreeId, warnings) : null;
    const ws: Wsish = stored ?? {
      id: worktreeId ? workspaceItemId(worktreeId) : 'unknown',
      title: str(worktree?.displayName) ?? name,
      data: { branch },
      updatedAt: null,
    };
    this.o.log(
      `review: ${repo}#${number}: made ${ws.title}, agent ${agent}${warnings.length ? ` (${warnings.join('; ')})` : ''}`,
    );
    return result('created', ws, {
      agent,
      branchMoved,
      warnings: warnings.map((w) => scrub(w, stored ?? undefined)),
    });
  }

  /** Starts the agent in the new workspace with the review prompt, and looks for it. */
  private launch(worktreeId: string, url: string, warnings: string[]): Promise<AgentCheck> {
    const prompt = reviewPrompt(this.o.prompt, url);
    return launchAgent(
      this.orca,
      { worktreeId, command: this.o.command, model: null, prompt },
      async (started) => {
        if (started.ok) return agentCheck(this.orca, worktreeId, this.o.stop);
        // It may have started all the same: looked for before saying it did not.
        const agent = started.maybe
          ? await agentCheck(this.orca, worktreeId, this.o.stop)
          : 'not_seen';
        if (agent !== 'seen')
          warnings.push(scrub(`Orca did not start the agent: ${started.message}`, undefined));
        return agent;
      },
    );
  }

  /** The repository and number of the pull request to review this id names (`prRow`). */
  private async prOf(
    id: string,
    opts: { allowGone?: boolean } = {},
  ): Promise<{ repo: string; number: number }> {
    const row = await this.prRow(id, opts);
    const repo = str(row.data.repo);
    const number = num(row.data.number);
    if (repo === null || !REPO.test(repo) || number === null || !Number.isSafeInteger(number)) {
      throw new CockpitError('unknown_pr', 'the store does not say which pull request this is');
    }
    return { repo, number };
  }

  /**
   * The `pr_to_review` row this id names, or the `pr_reviewed` one (under Back to you or
   * Waiting on author), exactly (`cockpit show <kind>`).
   */
  private async prRow(id: string, opts: { allowGone?: boolean } = {}): Promise<JsonItem> {
    const kind = ['pr_to_review', 'pr_reviewed'].find(
      (k) => typeof id === 'string' && id.startsWith(`${GITHUB_SOURCE}:${k}:`),
    );
    const row = kind
      ? (await this.o.store.show(kind, { includeGone: true })).items.find((r) => r.id === id)
      : undefined;
    if (!row) throw new CockpitError('not_found', 'no pull request to review has this id');
    if (row.goneAt !== null && !opts.allowGone) {
      throw new CockpitError(
        'not_to_review',
        'this pull request is no longer waiting for your review',
      );
    }
    return row;
  }

  /**
   * The pull request's review workspace there is already, by the one rule (`review-rule.ts`),
   * among those Orca lists now: on what Orca says now, and on GitHub's last answer in the store.
   * A workspace of the project on the pull request's branch that the rule does not match yet
   * (not linked, not looked up on GitHub since) is read again first, Orca and GitHub, as a sync
   * would: the rule then decides on fresh data, and the panel, which reads the store, agrees.
   */
  private async existing(
    pr: ReviewTarget,
    projectId: string,
    live: Wsish[],
  ): Promise<Wsish | undefined> {
    const liveIds = new Set(live.map((w) => w.id));
    const stored = new Map(
      (await listedWorkspaces(this.o.store)).filter((w) => liveIds.has(w.id)).map((w) => [w.id, w]),
    );
    const matches = (w: Wsish) =>
      isReviewWorkspace(pr, w.data) || isReviewWorkspace(pr, stored.get(w.id)?.data ?? {});
    const found = live.filter(matches);
    if (found.length > 0) {
      // The panel reads the store: make sure it has the one found.
      const best = pick(found) as Wsish;
      const row = stored.get(best.id);
      if (row && isReviewWorkspace(pr, row.data)) return row;
      const worktreeId = str(best.data.worktreeId);
      return (worktreeId ? await this.storeNew(worktreeId, []) : null) ?? best;
    }
    for (const w of live) {
      const onBranch = str(w.data.branch) === pr.headRef;
      const worktreeId = str(w.data.worktreeId);
      if (!onBranch || w.data.isMain === true || str(w.data.repoId) !== projectId || !worktreeId) {
        continue;
      }
      const fresh = await this.storeNew(worktreeId, []);
      if (fresh && isReviewWorkspace(pr, fresh.data)) return fresh;
    }
    return undefined;
  }

  /** A workspace of the project Orca lists now with this name, or this name and Orca's `-<n>`. */
  private named(live: Wsish[], projectId: string, name: string): Wsish | undefined {
    const same = (v: string | null) =>
      v !== null && (v === name || new RegExp(`^${name}-\\d+$`).test(v));
    return live.find(
      (w) =>
        str(w.data.repoId) === projectId &&
        (same(w.title) || same(basename(str(w.data.path) ?? ''))),
    );
  }

  /**
   * Reads the workspace into the store, and GitHub's answer about it, as a sync would
   * (`cockpit sync <collector> --item`).
   */
  private async storeNew(worktreeId: string, warnings: string[]): Promise<JsonItem | null> {
    const id = workspaceItemId(worktreeId);
    const refresh = (collector: string, ref: string) =>
      this.o.store.refresh(collector, ref).catch((err: unknown) => ({
        ok: false,
        notFound: false,
        error: messageOf(err),
        changed: false,
      }));
    const first = await refresh(ORCA_SOURCE, worktreeId);
    if (!first.ok) warnings.push(`made, but not read back yet: ${first.error}`);
    else {
      // So that `data.pr` names the pull request at once, not after the next full sync. GitHub's
      // answer unchanged, the first read already copied it.
      const pr = await refresh(GITHUB_SOURCE, workspacePrId(id));
      if (pr.ok && pr.changed) await refresh(ORCA_SOURCE, worktreeId);
    }
    try {
      return (await listedWorkspaces(this.o.store)).find((r) => r.id === id) ?? null;
    } catch (err) {
      warnings.push(`made, but not read back yet: ${messageOf(err)}`);
      return null;
    }
  }
}

function summary(ws: Wsish): ReviewWorkspace {
  return {
    id: panelId(ws.id),
    title: ws.title,
    branch: str(ws.data.branch),
  };
}
