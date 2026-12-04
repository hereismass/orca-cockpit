import { existsSync } from 'node:fs';
import { noCleanUp, refusalFresh, refusedForChanges } from '../cleanup-rule.js';
import { ORCA_SOURCE } from '../collectors/workspace-pr.js';
import { firstLine, messageOf, type Runner } from '../lib/exec.js';
import { type Json, obj, str } from '../lib/json.js';
import { orcaCommand, orcaEnv } from '../lib/orca.js';
import type { JsonItem } from '../output.js';
import { panelId } from './panel-view.js';
import { scrub } from './scrub.js';
import { CockpitError, type StoreAccess } from './store.js';

/**
 * The panel's Clean up action on one workspace. It deletes a folder, so:
 *
 * - The panel names a workspace only by its panel id (a digest; it never gets a path). The
 *   worker maps that id to exactly one stored workspace, reads it again from Orca right before
 *   removing, and asks Orca to remove it by Orca's own id (`id:<repoId>::<path>`), never a
 *   folder of its own choosing. cockpit never deletes a folder itself: `orca worktree rm` does,
 *   with safe branch deletion (`--delete-branch` keeps a branch whose work Orca cannot prove is
 *   merged), never on the default branch.
 * - The first try never forces: without `--force`, git refuses a worktree with uncommitted or
 *   untracked changes, and the row says so in Orca's words. "Remove anyway" is the same with
 *   `--force`, and the worker takes it only as the answer to that refusal: a non-forced removal
 *   of the same workspace ran, git refused it because of what is in the folder, and the
 *   workspace has not changed since (`canForce`). Kept in the worker's memory: after it
 *   restarts, the first click is a normal one again.
 * - The main checkout, a bot's home and a folder that is not a git workspace are refused (the
 *   rule in `cleanup-rule.ts`), on the stored row and again on what Orca says right before.
 * - The request answers at once; the removal runs in the background, several at a time. What
 *   happened is kept per workspace (`list`), so a panel opened meanwhile shows it too.
 */

/** `orca worktree rm` stops the workspace's sessions and runs git; it may take a while. */
export const REMOVE_TIMEOUT_MS = 120_000;
/** How long an outcome stays listed once the workspace's row is gone. */
export const GONE_OUTCOME_MS = 10 * 60_000;

/**
 * Where a workspace's removal stands:
 * - `removing`: running now;
 * - `failed`: not removed: Orca refused or failed and still lists it (`message` has Orca's own
 *   words), or it could not be read again before acting, or it may not be removed;
 * - `maybe`: Orca may still be removing it (it timed out, says a removal is running, or says
 *   it removed it but still lists it);
 * - `unknown`: not known whether it is gone: Orca no longer lists it but its folder is still on
 *   disk, or cockpit could not read it again after Orca answered.
 * A removed workspace has no state: its row goes.
 */
export type RemovalState = 'removing' | 'failed' | 'maybe' | 'unknown';

/** What the panel is told about one removal. No path. */
export interface Removal {
  /** The workspace item's panel id. */
  workspaceId: string;
  /** Its name, for when its row is gone (Orca no longer lists it, but its folder is there). */
  title: string;
  state: RemovalState;
  /** Asked with `--force` (Remove anyway). */
  forced: boolean;
  /**
   * With `failed`: git refused this non-forced removal because of what is in the folder
   * (uncommitted or untracked changes), so Remove anyway (`force: true`) may be asked.
   */
  canForce: boolean;
  /** With `failed`, `maybe` and `unknown`: why, in words (Orca's own message included). */
  message: string | null;
  /** When it was asked for, or when it ended. */
  at: string;
}

export interface RemoverOptions {
  store: StoreAccess;
  run: Runner;
  env: NodeJS.ProcessEnv;
  now: () => Date;
  log: (line: string) => void;
  /** Called when a removal's state changed (the worker tells the panel). */
  changed?: () => void;
  /** Whether a folder is on disk (tests may replace it). */
  exists?: (path: string) => boolean;
}

interface Entry extends Removal {
  /** The stored workspace's `changedAt` when it ended: a later change clears the state. */
  changedAt: string | null;
}

export class Remover {
  /** By the workspace's stored item id. */
  private entries = new Map<string, Entry>();
  private running = new Set<Promise<void>>();
  /** Panel ids being looked up for a start: a second start of the same one waits for none. */
  private starting = new Set<string>();

  constructor(private readonly o: RemoverOptions) {}

  /**
   * Starts removing the workspace the panel names, and answers once it has started. Refused at
   * once: an unknown id, a workspace that may never be removed, one already being removed, a
   * branch other than the one the panel showed, and `force` that does not answer git's refusal.
   */
  async start(id: unknown, force: boolean, branch?: string | null): Promise<Removal> {
    if (typeof id !== 'string') throw new CockpitError('not_found', 'no workspace has this id');
    if (this.starting.has(id)) {
      throw new CockpitError('in_progress', 'this workspace is already being removed');
    }
    this.starting.add(id);
    try {
      return this.begin(await this.byPanelId(id), force, branch);
    } finally {
      this.starting.delete(id);
    }
  }

  private begin(stored: JsonItem, force: boolean, branch?: string | null): Removal {
    const never = refusal(stored);
    if (never) throw new CockpitError('not_removable', never);
    const worktreeId = str(stored.data.worktreeId);
    if (worktreeId === null) {
      throw new CockpitError('not_removable', 'Orca gives no id for this workspace');
    }
    const last = this.entries.get(stored.id);
    if (last?.state === 'removing') {
      throw new CockpitError('in_progress', 'this workspace is already being removed');
    }
    if (branch !== undefined && branch !== str(stored.data.branch)) {
      throw new CockpitError(
        'changed',
        'this workspace is on another branch than the panel showed: look at it again',
      );
    }
    if (
      force &&
      !(
        last?.state === 'failed' &&
        last.canForce &&
        last.changedAt === stored.changedAt &&
        refusalFresh(last.at, this.o.now())
      )
    ) {
      throw new CockpitError(
        'not_refused',
        'Remove anyway only answers git refusing this workspace because of changes in it, within 5 minutes: Clean up first',
      );
    }
    const entry: Entry = {
      workspaceId: panelId(stored.id),
      title: stored.title,
      state: 'removing',
      forced: force,
      canForce: false,
      message: null,
      at: this.o.now().toISOString(),
      changedAt: null,
    };
    this.entries.set(stored.id, entry);
    const job = this.remove(stored, worktreeId, force, branch)
      .catch((err: unknown) =>
        this.end(stored, force, 'unknown', `cockpit could not finish: ${messageOf(err)}`),
      )
      .finally(() => {
        this.running.delete(job);
        this.o.changed?.();
      });
    this.running.add(job);
    return publicOf(entry);
  }

  /**
   * Every removal running, and how the others ended, given the workspaces the store lists now
   * (`cockpit show workspace`). An outcome is dropped once the workspace changed since; for a
   * workspace Orca no longer lists, only `unknown` (its folder is still on disk) is kept, for
   * `GONE_OUTCOME_MS`, so the panel does not take its missing row for removed.
   */
  list(listed: readonly JsonItem[]): Removal[] {
    const out: Removal[] = [];
    const now = this.o.now().getTime();
    const rows = new Map(listed.map((r) => [r.id, r]));
    for (const [itemId, e] of this.entries) {
      if (e.state !== 'removing') {
        // Rows are never deleted: one the store no longer lists is gone.
        const row = rows.get(itemId);
        const keep =
          row !== undefined && row.goneAt === null
            ? row.changedAt === e.changedAt
            : e.state === 'unknown' && now - Date.parse(e.at) < GONE_OUTCOME_MS;
        if (!keep) {
          this.entries.delete(itemId);
          continue;
        }
      }
      // Past the window, the refusal's list of files may be stale: Clean up asks git again.
      out.push({ ...publicOf(e), canForce: e.canForce && refusalFresh(e.at, this.o.now()) });
    }
    return out;
  }

  /** Resolves when every removal started so far has ended. */
  async idle(): Promise<void> {
    while (this.running.size > 0) await Promise.allSettled([...this.running]);
  }

  private async remove(
    stored: JsonItem,
    worktreeId: string,
    force: boolean,
    shown: string | null | undefined,
  ): Promise<void> {
    const end = (
      state: RemovalState | 'removed',
      message: string | null = null,
      canForce = false,
    ) => this.end(stored, force, state, message === null ? null : scrub(message, stored), canForce);
    const onDisk = (row: JsonItem) => {
      const path = str(row.data.path);
      return path !== null && (this.o.exists ?? existsSync)(path);
    };

    // Read it again from Orca right before: what Orca says now decides, not the last sync.
    let row: JsonItem | null;
    try {
      row = await this.lookAgain(stored.id);
    } catch (err) {
      return end(
        'failed',
        `could not read it again, so nothing was asked of Orca: ${messageOf(err)}`,
      );
    }
    if (!row) {
      // Nothing was asked of Orca: say removed only if its folder is gone too.
      return onDisk(stored)
        ? end(
            'unknown',
            'Orca no longer lists it, but its folder is still on disk; nothing was asked of Orca',
          )
        : end('removed', null);
    }
    const never = refusal(row);
    if (str(row.data.worktreeId) !== worktreeId || never) {
      return end('failed', never ?? 'it is not the same workspace any more');
    }
    if (shown !== undefined && str(row.data.branch) !== shown) {
      return end(
        'failed',
        'it is on another branch now than the panel showed: nothing was asked of Orca',
      );
    }

    const args = ['worktree', 'rm', '--worktree', `id:${worktreeId}`];
    if (force) args.push('--force');
    // Safe deletion only (Orca keeps a branch it cannot prove is merged), never of the
    // repository's default branch. The option names no branch: Orca deletes the one checked out.
    const branch = str(row.data.branch);
    if (branch !== null && branch !== str(row.data.defaultBranch)) args.push('--delete-branch');
    args.push('--json');
    const rm = await this.runOrca(args);

    // What really happened: read it again. Never `removed` while the folder is still on disk.
    let after: JsonItem | null = null;
    let lookError: string | null = null;
    try {
      after = await this.lookAgain(stored.id);
    } catch (err) {
      lookError = messageOf(err);
    }
    const still = onDisk(row);
    if (lookError === null && after === null) {
      if (!still) return end('removed', rm.ok ? null : rm.message);
      return end(
        'unknown',
        rm.ok
          ? 'Orca says it removed it and no longer lists it, but its folder is still on disk'
          : `Orca no longer lists it, but its folder is still on disk: ${rm.message}`,
      );
    }
    if (rm.ok) {
      if (lookError === null) {
        return end(
          'maybe',
          'Orca says it removed it but still lists it: it may still be removing it',
        );
      }
      if (!still) return end('removed', null);
      return end(
        'unknown',
        `Orca says it removed it, but its folder is still on disk and cockpit could not read it again: ${lookError}`,
      );
    }
    if (rm.mayContinue) return end('maybe', `Orca may still be removing it: ${rm.message}`);
    if (lookError !== null) {
      return end(
        'unknown',
        `Orca answered: ${rm.message}; cockpit could not read it again to see whether it is gone: ${lookError}`,
      );
    }
    // Git refused because of what is in the folder: only then may the owner force it.
    const path = str(row.data.path);
    return end(
      'failed',
      rm.message,
      !force && still && path !== null && refusedForChanges(rm.message, path),
    );
  }

  /**
   * Keeps how it ended, with the workspace's `changedAt` as the store has it now: a later change
   * clears the outcome.
   */
  private async end(
    stored: JsonItem,
    forced: boolean,
    state: RemovalState | 'removed',
    message: string | null,
    canForce = false,
  ): Promise<void> {
    const itemId = stored.id;
    const how = forced ? ' (forced)' : '';
    this.o.log(`clean-up: ${stored.title}${how}: ${state}${message ? `: ${message}` : ''}`);
    if (state === 'removed') {
      // The store changed first (the row is gone), then the state: never a row without either.
      this.o.changed?.();
      this.entries.delete(itemId);
      return;
    }
    const row = await this.listed(itemId).catch(() => stored);
    this.entries.set(itemId, {
      workspaceId: panelId(itemId),
      title: row?.title ?? stored.title,
      state,
      forced,
      canForce,
      message,
      at: this.o.now().toISOString(),
      changedAt: row?.changedAt ?? null,
    });
  }

  /**
   * Runs `orca worktree rm`. `mayContinue`: it timed out, or Orca says a removal is already
   * running: Orca's host keeps going after its client stops waiting.
   */
  private async runOrca(
    args: string[],
  ): Promise<{ ok: boolean; message: string; mayContinue: boolean }> {
    const command = orcaCommand(this.o.env);
    let out: { stdout: string; stderr: string; code: number | null };
    try {
      out = await this.o.run(command, args, {
        timeoutMs: REMOVE_TIMEOUT_MS,
        env: orcaEnv(this.o.env),
      });
    } catch (err) {
      const message = messageOf(err);
      return { ok: false, message, mayContinue: /timed out or was killed/.test(message) };
    }
    let body: Json | undefined;
    try {
      body = obj(JSON.parse(out.stdout.trim()));
    } catch {
      body = undefined;
    }
    if (out.code === 0 && body?.ok !== false) return { ok: true, message: '', mayContinue: false };
    const e = obj(body?.error);
    const message =
      str(e?.message) ??
      str(e?.code) ??
      firstLine(out.stderr || out.stdout || `${command} worktree rm exited with code ${out.code}`);
    return { ok: false, message, mayContinue: str(e?.code) === 'worktree_removal_in_progress' };
  }

  /** One workspace as the store lists it now, or null when it is gone. */
  private async listed(itemId: string): Promise<JsonItem | null> {
    return (await listedWorkspaces(this.o.store)).find((r) => r.id === itemId) ?? null;
  }

  /** The stored workspace this panel id names: exactly one still listed, or a refusal. */
  private async byPanelId(id: string): Promise<JsonItem> {
    const found = (await listedWorkspaces(this.o.store)).filter((r) => panelId(r.id) === id);
    if (found.length !== 1) throw new CockpitError('not_found', 'no workspace has this id');
    return found[0] as JsonItem;
  }

  /**
   * Reads one workspace again from Orca (`cockpit sync orca-workspaces --item`), and returns
   * it as the store lists it then, or null if gone.
   */
  private async lookAgain(itemId: string): Promise<JsonItem | null> {
    const r = await this.o.store.refresh(ORCA_SOURCE, itemId);
    if (!r.ok && !r.notFound) throw new Error(`could not read the workspace again: ${r.error}`);
    return this.listed(itemId);
  }
}

/** The workspaces the store lists now (`cockpit show workspace`). */
export async function listedWorkspaces(store: StoreAccess): Promise<JsonItem[]> {
  return (await store.show('workspace')).items.filter(
    (r) => r.source === ORCA_SOURCE && r.kind === 'workspace' && r.goneAt === null,
  );
}

/** Why cockpit never removes this workspace, in words; null when it may. */
function refusal(row: JsonItem): string | null {
  switch (noCleanUp(row.data)) {
    case 'main_checkout':
      return 'this is the main checkout (or Orca does not say it is not): cockpit never removes it';
    case 'bot_home':
      return 'this is a bot’s home: cockpit never removes it';
    case 'not_git':
      return 'this is not a git workspace: cockpit never removes it';
    default:
      return null;
  }
}

function publicOf(e: Entry): Removal {
  const { changedAt: _changedAt, ...rest } = e;
  return rest;
}
