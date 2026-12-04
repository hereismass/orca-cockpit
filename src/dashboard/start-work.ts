import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { itemId } from '../collectors/orca-workspaces.js';
import { EFFORTS, type ModelChoice } from '../launch-rule.js';
import type { Runner } from '../lib/exec.js';
import { GIT_TIMEOUT_MS, gitEnv } from '../lib/git.js';
import { arr, obj, str } from '../lib/json.js';
import {
  callOrca,
  type OrcaCall,
  type OrcaProject,
  orcaProjects,
  orcaWorktrees,
} from '../lib/orca.js';
import { RateLimit } from '../lib/rate-limit.js';
import type { Settings, TaskSetting } from '../settings.js';
import {
  LAUNCH_KEY,
  NEW_WORK_PROMPT,
  startableTicket,
  TASK_ID,
  verifiedEmptyPrFields,
  WORK_REPO,
  type WorkOptions,
  workPromptError,
  workspaceNameError,
} from '../start-work-rule.js';
import type { WorkRecord } from '../store/task-work.js';
import { AGENT_LOOKS, lookForAgent } from './agent-check.js';
import { launchAgent } from './launch.js';
import { panelId } from './panel-view.js';
import { CREATE_TIMEOUT_MS, REVIEWS_STARTED } from './review.js';
import { scrub } from './scrub.js';
import { CockpitError, fail, type StoreAccess } from './store.js';

const checkLaunch = (record?: WorkRecord) =>
  fail(
    'check_launch',
    `Your agent’s launch is not confirmed: Orca lists no agent in ${record ? `${record.name} in ${record.repo}` : 'the workspace'}. cockpit starts the agent only once, right after making the workspace, and will not start it again: if none runs there, start it yourself in that workspace, then Check launch. No second workspace will be created.${record?.source === '' ? '' : ' Notion has not been updated.'}`,
  );
const START_FIELDS = ['repo', 'prompt', 'name', 'model', 'effort'];
/** A claim older than this has no create still running in Orca: its longest, and a minute. */
const CREATE_SETTLED_MS = CREATE_TIMEOUT_MS + 60_000;
const link = (r: WorkRecord) => ({
  repo: r.repo,
  phase: r.phase,
  workspace: r.workspace && panelId(r.workspace),
});

/** The local Orca projects with a GitHub remote, as `owner/name` from that remote, whatever the
 * owner. Only the canonical remote counts: display names, directories or branches are not
 * evidence of a repository. */
async function projects(orca: OrcaCall) {
  const repos = orcaProjects(await orca(['repo', 'list', '--json']));
  if (!repos) throw fail('orca', 'Cannot list local Orca repositories. Open Orca and retry.');
  const found = new Map<string, { repo: string; clones: OrcaProject[] }>();
  for (const p of repos) {
    const repo = p.key?.startsWith('github.com/') ? p.key.slice('github.com/'.length) : null;
    if (!repo || !WORK_REPO.test(repo)) continue;
    const seen = found.get(repo.toLowerCase()) ?? { repo, clones: [] };
    seen.clones.push(p);
    found.set(repo.toLowerCase(), seen);
  }
  return [...found.values()]
    .sort((a, b) => a.repo.localeCompare(b.repo))
    .map(({ repo, clones }) => {
      const project = clones.length === 1 && clones[0]?.id;
      return {
        repo,
        project: project || null,
        path: (project && clones[0]?.path) || null,
        unavailable: clones.length > 1 ? 'Multiple local clones; resolve in Orca' : null,
      };
    });
}

export class TaskStarter {
  private busy = new Set<string>();
  /** New work's launches, by the key its dialog made. In memory only: after a restart, its
   * workspace is a row of My work like any other, and there is no Notion step to finish. */
  private launches = new Map<string, WorkRecord>();
  private starts = new RateLimit(REVIEWS_STARTED.max, REVIEWS_STARTED.windowMs);
  private orca: OrcaCall;
  constructor(
    private store: StoreAccess,
    private run: Runner,
    private env: NodeJS.ProcessEnv,
    private boards: TaskSetting[],
    private launch: Settings['launch'],
    private startPrompt: string,
    /** Aborts when the worker closes: no more looks for the agent. */
    private stop: AbortSignal,
  ) {
    this.orca = (args, timeout) => callOrca(run, env, args, timeout);
  }

  /**
   * Start work on a ticket (`id`), or New work (`launch`, the key its dialog made): the same
   * launch, but New work has no ticket, so no Notion step, and its record is kept in memory.
   */
  async handle(action: 'options' | 'start' | 'resume', input: Record<string, unknown>) {
    const { id, launch, repo, prompt, name } = input;
    const page = typeof id === 'string' && TASK_ID.exec(id)?.[1];
    const key = page
      ? (id as string)
      : typeof launch === 'string' && LAUNCH_KEY.test(launch) && launch;
    const fresh = action === 'start';
    const what = page ? 'Start work' : 'New work';
    if (
      !key ||
      Object.keys(input).some(
        (k) => k !== (page ? 'id' : 'launch') && !(fresh && START_FIELDS.includes(k)),
      ) ||
      (fresh && (typeof repo !== 'string' || !WORK_REPO.test(repo)))
    )
      throw fail(
        'usage',
        `Choose ${page ? 'a ticket, ' : ''}a listed repository and a non-empty prompt.`,
      );
    const inputError = fresh && (workPromptError(prompt) ?? workspaceNameError(name));
    if (inputError) throw fail('usage', inputError);
    const model = fresh ? this.modelChoice(input.model, input.effort) : null;
    const work = (op: Parameters<StoreAccess['work']>[0], ...values: string[]) =>
      page ? this.store.work(op, key, ...values) : this.untracked(op, key, values);
    let record = await work('get');
    let board: TaskSetting | undefined;
    if (page) {
      const items = (await this.store.show('task')).items;
      const ticket = items.find((i) => i.id === id && startableTicket(i));
      board = this.boards.find((b) => b.dataSource === ticket?.data.dataSource);
      if (!ticket || !board)
        throw fail(
          'not_found',
          'This is no longer your open ticket, or one ready for dev, on a configured board. Refresh the panel.',
        );
      if (record && record.source !== board.dataSource)
        throw fail('not_found', 'The ticket changed boards. Check the saved launch in Orca.');
      if (!record && action !== 'resume' && ticket.data.tie)
        throw fail(
          'not_found',
          'Add ticket already tied this ticket to work: it has work, so Start work starts none. Refresh My work.',
        );
      if (!record && action !== 'resume' && !verifiedEmptyPrFields(ticket.data))
        throw fail(
          'not_found',
          'Start work needs a ticket with verified empty PR fields. Refresh My work.',
        );
    }
    if (action === 'options') {
      const repos = record
        ? []
        : (await projects(this.orca)).map(({ repo, unavailable }) => ({
            repo,
            unavailable,
          }));
      const wanted = board?.repository?.toLowerCase();
      return {
        repos,
        selected: (wanted && repos.find((r) => r.repo.toLowerCase() === wanted)?.repo) || null,
        existing: record && link(record),
        models: this.launch.models,
        prompt: page ? this.startPrompt : NEW_WORK_PROMPT,
      } satisfies WorkOptions;
    }
    if (this.busy.has(key))
      throw fail('busy', `${what} is already running for this ${page ? 'ticket' : 'launch'}.`);
    this.busy.add(key);
    // A name asked for, held from its check until the launch is over: two launches (a dialog
    // closed while Orca creates, then opened again) never share one workspace.
    let named: string | null = null;
    try {
      let warning: string | null = null;
      let made: string | null = null;
      if (fresh) {
        if (record)
          throw fail(
            'existing',
            `This ${page ? 'ticket' : 'New work'} already has a launch. Reopen ${what} to check it.`,
          );
        const selected = (await projects(this.orca)).find((r) => r.repo === repo);
        if (!selected?.project || !selected.path)
          throw fail(
            'repository',
            `Add exactly one local clone of this repository to Orca, then reopen ${what}.`,
          );
        if (typeof name === 'string' && name) {
          const held = `name:${selected.project}/${name}`;
          if (this.busy.has(held))
            throw fail(
              'name_taken',
              `“${name}” is being created in this repository. Choose another name.`,
            );
          this.busy.add(held);
          named = held;
          await this.nameFree(selected.project, selected.path, name);
        }
        const slot = this.starts.take();
        if (!slot.ok)
          throw fail('rate_limited', 'Too many workspace launches. Try again in a few minutes.');
        record = await work(
          'claim',
          selected.repo,
          selected.project,
          board?.dataSource ?? '',
          ...(typeof name === 'string' && name ? [name] : []),
        ).catch((e) => {
          slot.release();
          throw e;
        });
        if (record?.phase !== 'checking') throw checkLaunch();
        // No agent here: it starts once the workspace is made (`launch.ts`).
        const create = await this.orca(
          [
            'worktree',
            'create',
            `--repo=id:${record.project}`,
            `--name=${record.name}`,
            '--no-parent',
            '--json',
          ],
          CREATE_TIMEOUT_MS,
        );
        if (!create.ok && create.noEffect) {
          await work('release', record.name);
          slot.release();
          throw fail(
            create.noEffect,
            create.noEffect === 'command_not_found'
              ? `The Orca CLI was not found; no workspace was created. Check the Orca command on the plugin’s PATH, then retry ${what}.`
              : `Orca refused to create the workspace. Update Orca on this Mac, then retry ${what}.`,
          );
        }
        // A lost or failed answer may still have made it: look once, by the claimed name.
        const ws = create.ok
          ? str(obj(obj(create.body.result)?.worktree)?.id)
          : ((await this.look(record).catch(() => null))?.worktreeId ?? null);
        if (!ws?.startsWith(`${record.project}::/`) || ws.includes('\0')) throw checkLaunch(record);
        made = ws;
        record = await work('created', record.name, itemId(ws));
      }
      if (!record) throw fail('not_found', `There is no saved launch to resume. Reopen ${what}.`);
      if (record.phase === 'checking') {
        const checking = record;
        // The agent starts once, right after the create; Check launch only looks.
        const workspace = made
          ? await launchAgent(
              this.orca,
              {
                worktreeId: made,
                command: this.launch.command,
                model,
                prompt: page ? `https://www.notion.so/${page}\n\n${prompt}` : String(prompt),
              },
              (started) => {
                if (started.ok) return this.confirm(checking, true);
                const orca = `Orca: ${scrub(started.message, undefined)}`;
                // It may have started all the same: looked for before saying to start it by hand.
                if (started.maybe)
                  return this.confirm(checking, true).catch((e: Error) => {
                    throw fail('check_launch', `${e.message} (${orca})`);
                  });
                throw fail(
                  'check_launch',
                  `Orca made ${checking.name} in ${checking.repo} but did not start your agent in it${this.launch.command ? '' : ` (${orca})`}. Start it there yourself, then Check launch.${page ? ' Notion has not been updated.' : ''}`,
                );
              },
            )
          : await this.confirm(checking, false).catch(async (e) => {
              // A create that failed made nothing: free the ticket for a fresh start.
              if (e instanceof CockpitError && e.code === 'no_workspace')
                await work('release', checking.name, String(CREATE_SETTLED_MS));
              throw e;
            });
        record = await work('confirm', checking.name, workspace);
        const read = await this.store.refresh('orca-workspaces', workspace).catch(() => null);
        if (!read?.ok || read.notFound)
          warning = 'The workspace has not been read back into My work yet. Refresh the panel.';
      }
      if (record?.phase === 'notion') {
        try {
          record = await work('finish');
        } catch (e) {
          throw fail(
            'retry_notion',
            `Your agent started. ${e instanceof Error ? e.message : 'Notion did not confirm the update.'} Retry Notion only.`,
          );
        }
      }
      if (record?.phase === 'taken')
        throw fail(
          'taken',
          'The ticket changed in Notion while your agent was starting, and cockpit left it as it is. The workspace was started anyway: close it in Orca if you no longer need it.',
        );
      if (record?.phase !== 'done') throw checkLaunch();
      return { existing: link(record), warning };
    } finally {
      this.busy.delete(key);
      if (named) this.busy.delete(named);
    }
  }

  /** New work's record, as `task-work.ts` keeps Start work's (the same operations and
   * values), but in memory: confirming the agent ends it (`done`), with no Notion step. */
  private async untracked(
    op: Parameters<StoreAccess['work']>[0],
    key: string,
    values: string[],
  ): Promise<WorkRecord | null> {
    const record = this.launches.get(key) ?? null;
    if (op === 'get') return record;
    const keep = (r: WorkRecord) => {
      this.launches.set(key, r);
      return r;
    };
    if (op === 'claim' && !record) {
      const [repo = '', project = '', , name] = values;
      // As the store checks Start work's: an Orca project id, nothing else.
      if (!/^[\w.-]{1,160}$/.test(project)) throw fail('repository', 'Invalid Orca project');
      const named = name || `cockpit-work-${randomUUID()}`;
      return keep({ repo, project, source: '', name: named, phase: 'checking', workspace: null });
    }
    if (record?.phase !== 'checking' || values[0] !== record.name)
      throw fail('not_found', 'There is no saved launch to resume. Reopen New work.');
    if (op === 'release') {
      this.launches.delete(key);
      return null;
    }
    const workspace = values[1] ?? null;
    if (op === 'created') return keep({ ...record, workspace });
    if (op === 'confirm') return keep({ ...record, workspace, phase: 'done' });
    throw fail('not_found', 'There is no saved launch to resume. Reopen New work.');
  }

  /** The model and effort asked for: both, a model from the settings, or neither. */
  private modelChoice(model: unknown, effort: unknown): ModelChoice | null {
    const none = (v: unknown) => v === undefined || v === null || v === '';
    if (none(model) && none(effort)) return null;
    if (
      typeof model !== 'string' ||
      !this.launch.models.includes(model) ||
      !(EFFORTS as readonly unknown[]).includes(effort)
    )
      throw fail('usage', 'Choose a listed model with an effort, or the agent’s default for both.');
    return { id: model, effort: effort as string };
  }

  /** Refuses a name a workspace of the project, or a local branch (Orca prefixes its own), has. */
  private async nameFree(project: string, path: string, name: string) {
    const taken = () =>
      fail('name_taken', `“${name}” is already taken in this repository. Choose another name.`);
    const named = (v: unknown) => typeof v === 'string' && (v === name || v.endsWith(`/${name}`));
    const ps = await orcaWorktrees(this.orca, 10_000);
    if (!ps.ok || ps.truncated)
      throw fail('orca', 'Cannot list Orca workspaces to check the name. Open Orca and retry.');
    for (const w of ps.worktrees)
      if (
        w.repoId === project &&
        (w.displayName === name ||
          basename(str(w.path) ?? '') === name ||
          named(str(w.branch)?.replace(/^refs\/heads\//, '')))
      )
        throw taken();
    const refs = await this.run(
      'git',
      ['-C', path, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/'],
      { timeoutMs: GIT_TIMEOUT_MS, env: gitEnv(this.env) },
    ).catch(() => null);
    if (refs?.code !== 0)
      throw fail('git', 'Cannot read the repository’s branches to check the name. Retry.');
    if (refs.stdout.split(/\r?\n/).some(named)) throw taken();
  }

  /** The claimed workspace in Orca's list now (by its id once known, else its name), and how
   * many agents it lists. Null when there is more than one, or the list is cut short; a null
   * `worktreeId` when the full list has none. */
  private async look(record: WorkRecord) {
    const ps = await orcaWorktrees(this.orca, 10_000);
    if (!ps.ok) throw new Error('Cannot read Orca workspaces');
    if (ps.truncated) return null;
    const matches = ps.worktrees.filter(
      (w) =>
        w.repoId === record.project &&
        (w.hostId ?? obj(w.identity)?.executionHostId) === 'local' &&
        w.workspaceKind === 'git' &&
        w.isMainWorktree === false &&
        str(w.worktreeId)?.startsWith(`${record.project}::/`) &&
        (record.workspace
          ? itemId(String(w.worktreeId)) === record.workspace
          : w.displayName === record.name || basename(str(w.path) ?? '') === record.name),
    );
    if (!matches.length) return { worktreeId: null, agents: 0 };
    const w = matches.length === 1 && matches[0];
    return w ? { worktreeId: String(w.worktreeId), agents: arr(w.agents).length } : null;
  }

  /** The workspace's item id once Orca lists an agent in it: the workspace is new, and only the
   * launch's agent starts there, so an agent listed is the one it started. */
  private async confirm(record: WorkRecord, wait: boolean) {
    const id = await lookForAgent(this.stop, wait ? AGENT_LOOKS.times : 1, async () => {
      const found = await this.look(record).catch(() => {
        throw checkLaunch(record);
      });
      if (found?.agents && found.worktreeId) return itemId(found.worktreeId);
      // Check launch, and Orca's full list has no workspace of the claimed name: none was made.
      if (!wait && found && !found.worktreeId && !record.workspace)
        throw fail(
          'no_workspace',
          `Orca has no workspace named ${record.name} in ${record.repo}: the launch made none, and nothing was started. Start again.`,
        );
      return undefined;
    });
    // None seen, or the worker is closing: the launch stays to check (Check launch).
    if (id === undefined || id === 'stopped') throw checkLaunch(record);
    return id;
  }
}
