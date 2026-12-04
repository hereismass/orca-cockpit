import {
  runsUrl,
  type WorkAction,
  type WorkflowAction,
  workflowArgs,
  workflowWhat,
} from '../action-rule.js';
import { CommandNotFoundError, firstLine, messageOf, type Runner } from '../lib/exec.js';
import { str } from '../lib/json.js';
import { callOrca, type OrcaCall } from '../lib/orca.js';
import { type AgentCheck, agentCheck, agentIds } from './agent-check.js';
import { launchAgent } from './launch.js';
import { panelId } from './panel-view.js';
import { lookOrca } from './review-lookup.js';
import { fail } from './store.js';

/**
 * The panel's line of work actions (`actions` in the settings), one button each:
 *
 * - `agent`: the agent (`launch.ts`) in the project's main checkout, with the settings' prompt
 *   and model (else the agent's default). The main checkout may already run agents, so the one
 *   this launch started is an agent Orca did not list before it.
 * - `workflow`: `gh workflow run` on the settings' repository, workflow, ref and fixed inputs,
 *   after the panel's 5-second undo. Once GitHub took it, or may have, the action is refused for
 *   its `hold`: a second click is not a second run. The worker keeps the hold across a restart
 *   (`restore`, `onDispatch`).
 * - `link`: the panel opens it as it opens its other links; the worker runs nothing for it.
 */

/** `gh workflow run` makes one request; one that does not answer in this long may still land. */
const DISPATCH_TIMEOUT_MS = 60_000;
/** One look at Orca's workspaces. */
const LOOK_TIMEOUT_MS = 10_000;
/** gh prints GitHub's answer to a refused request as `HTTP 4xx`: nothing was dispatched. */
const REFUSED = /\bHTTP 4\d\d\b/;

/** A dispatch: when (ISO), and whether GitHub said it took it. */
export type Dispatch = { at: string; sure: boolean };

/** What the panel is told of an action: its label and kind, and a dispatch still holding it. */
export interface ActionView {
  label: string;
  kind: WorkAction['kind'];
  /** A workflow's command in words, for its countdown; null for an agent. */
  what: string | null;
  /** A dispatch GitHub took (`sure`), or may have, holding the button `until` (ISO). Null
   * otherwise. */
  dispatched: (Dispatch & { url: string; until: string }) | null;
  /** The repository whose release status shows beside the button (`showRelease`); null: none. */
  release: string | null;
  /** A link action's address; null for the others. */
  url: string | null;
}

export type ActionAnswer =
  | { kind: 'agent'; agent: AgentCheck; workspace: string; warning: string | null }
  | { kind: 'workflow'; dispatched: NonNullable<ActionView['dispatched']> };

export class WorkActions {
  private busy = new Set<string>();
  private dispatches: Record<string, Dispatch> = {};
  private orca: OrcaCall;

  constructor(
    private o: {
      actions: WorkAction[];
      command: string[] | null;
      run: Runner;
      env: NodeJS.ProcessEnv;
      now: () => Date;
      log: (line: string) => void;
      /** The dispatches still holding a button changed: the worker keeps them. */
      onDispatch?: (dispatches: Record<string, Dispatch>) => void;
      /** Aborts when the worker closes: no more looks for an agent. */
      stop: AbortSignal;
    },
  ) {
    this.orca = (args, timeout) => callOrca(o.run, o.env, args, timeout);
  }

  /** Goes on from an earlier worker's dispatches, those still holding a button. */
  restore(saved: unknown): void {
    if (!saved || typeof saved !== 'object') return;
    const now = this.o.now().getTime();
    for (const [label, d] of Object.entries(saved as Record<string, Partial<Dispatch>>)) {
      // A clock set back, or an odd note, never holds a button longer than the hold.
      const at = Math.min(Date.parse(String(d?.at)), now);
      if (now - at < this.holdMs(label))
        this.dispatches[label] = { at: new Date(at).toISOString(), sure: d?.sure === true };
    }
  }

  /** The dispatches still holding a button, as the worker keeps them. */
  held(): Record<string, Dispatch> {
    const now = this.o.now().getTime();
    for (const [label, d] of Object.entries(this.dispatches))
      if (now - Date.parse(d.at) >= this.holdMs(label)) delete this.dispatches[label];
    return { ...this.dispatches };
  }

  /** How long a dispatch holds the workflow action `label`; 0 for an action no longer listed. */
  private holdMs(label: string): number {
    const a = this.o.actions.find((x) => x.label === label);
    return a?.kind === 'workflow' ? a.hold * 60_000 : 0;
  }

  private dispatched(a: WorkflowAction, d: Dispatch): NonNullable<ActionView['dispatched']> {
    const until = new Date(Date.parse(d.at) + a.hold * 60_000).toISOString();
    return { ...d, url: runsUrl(a), until };
  }

  list(): ActionView[] {
    const held = this.held();
    return this.o.actions.map((a) => {
      const d = a.kind === 'workflow' ? held[a.label] : undefined;
      return {
        label: a.label,
        kind: a.kind,
        what: a.kind === 'workflow' ? workflowWhat(a) : null,
        dispatched: a.kind === 'workflow' && d ? this.dispatched(a, d) : null,
        release: a.kind === 'workflow' && a.showRelease ? a.repository : null,
        url: a.kind === 'link' ? a.url : null,
      };
    });
  }

  async run(label: unknown): Promise<ActionAnswer> {
    const action = this.o.actions.find((a) => a.label === label);
    if (!action)
      throw fail('not_found', 'This action is no longer in the settings. Reload the panel.');
    if (this.busy.has(action.label)) throw fail('busy', `${action.label} is already starting.`);
    if (action.kind === 'link')
      throw fail('usage', `${action.label} is a link: the panel opens it. Reload the panel.`);
    if (action.kind === 'workflow' && this.held()[action.label])
      throw fail(
        'dispatched',
        `${action.label} was started less than ${action.hold} minutes ago. Look at its runs on GitHub.`,
      );
    this.busy.add(action.label);
    try {
      return action.kind === 'agent' ? await this.launch(action) : await this.dispatch(action);
    } finally {
      this.busy.delete(action.label);
    }
  }

  private hold(a: WorkflowAction, sure: boolean): NonNullable<ActionView['dispatched']> {
    const d = { at: this.o.now().toISOString(), sure };
    this.dispatches[a.label] = d;
    this.o.onDispatch?.(this.held());
    return this.dispatched(a, d);
  }

  private async dispatch(a: WorkflowAction): Promise<ActionAnswer> {
    const args = workflowArgs(a);
    if (!args)
      throw fail('settings', `cockpit will not put ${a.label}'s settings on gh's command line.`);
    const maybe = (why: string) => {
      // gh may have reached GitHub before it failed, and the workflow may queue runs: held as if
      // it had, so a second click after a dropped connection is not a second run.
      this.hold(a, false);
      this.o.log(`action ${a.label}: ${why}`);
      return fail(
        'maybe',
        `gh did not say GitHub refused it, so ${a.label} may have started. Look at its runs on GitHub before starting it again.`,
      );
    };
    let out: Awaited<ReturnType<Runner>>;
    try {
      out = await this.o.run('gh', args, { timeoutMs: DISPATCH_TIMEOUT_MS });
    } catch (err) {
      if (err instanceof CommandNotFoundError)
        throw fail('github', 'gh was not found on the plugin’s PATH; nothing was started.');
      throw maybe(`gh did not answer: ${messageOf(err)}`);
    }
    if (out.code !== 0) {
      const why = firstLine(out.stderr || out.stdout || `gh exited with code ${out.code}`);
      if (REFUSED.test(out.stderr)) throw fail('github', `GitHub did not start ${a.label}: ${why}`);
      throw maybe(`gh failed: ${why}`);
    }
    this.o.log(`action ${a.label}: dispatched ${workflowWhat(a)}`);
    return { kind: 'workflow', dispatched: this.hold(a, true) };
  }

  private async launch(a: Extract<WorkAction, { kind: 'agent' }>): Promise<ActionAnswer> {
    const main = await this.mainCheckout(a.project);
    const worktreeId = str(main.data.worktreeId) as string;
    const before = agentIds(main);
    let warning: string | null = null;
    const agent = await launchAgent(
      this.orca,
      { worktreeId, command: this.o.command, model: a.model, prompt: a.prompt },
      async (started): Promise<AgentCheck> => {
        if (started.ok) return agentCheck(this.orca, worktreeId, this.o.stop, before);
        // It may have started all the same: looked for before saying it did not.
        const agent = started.maybe
          ? await agentCheck(this.orca, worktreeId, this.o.stop, before)
          : 'not_seen';
        if (agent !== 'seen') warning = `Orca did not start the agent: ${started.message}`;
        return agent;
      },
    );
    this.o.log(`action ${a.label}: agent ${agent}`);
    return { kind: 'agent', agent, workspace: panelId(main.id), warning };
  }

  /** The project's one local main checkout, as Orca lists it now. */
  private async mainCheckout(project: string) {
    const live = await lookOrca(this.orca, LOOK_TIMEOUT_MS).catch(() => {
      throw fail('orca', 'Cannot list Orca workspaces. Open Orca and retry.');
    });
    const found = live.filter((w) => {
      const d = w.data;
      const id = str(d.worktreeId);
      return (
        d.isMain === true &&
        d.project === project &&
        d.workspaceKind === 'git' &&
        d.hostId === 'local' &&
        typeof d.repoId === 'string' &&
        !!id?.startsWith(`${d.repoId}::/`) &&
        !id.includes('\0')
      );
    });
    const main = found.length === 1 && found[0];
    if (!main)
      throw fail(
        'not_found',
        found.length
          ? `Orca lists ${found.length} main checkouts of a project named ${project}; cockpit does not guess which one.`
          : `Orca lists no main checkout of a project named ${project} on this Mac. Check the action's project in the settings.`,
      );
    return main;
  }
}
