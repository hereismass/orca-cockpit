/**
 * The work actions in the settings (`actions`): what each value may be, and the one GitHub command
 * a workflow action runs. The settings check every value when they load; the worker checks them
 * again where it builds the command (`workflowArgs`). No imports: the settings, the worker and the
 * tests share it.
 */

/** A button's label: short, and the action's name in requests and memory. */
export const ACTION_LABEL_MAX = 30;
/** The Orca project whose main checkout an agent action runs in, as `orca worktree ps` names it. */
export const ACTION_PROJECT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
/** `owner/name` on github.com: no host, nothing `gh` could read as a flag. */
export const ACTION_REPOSITORY =
  /^(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9_.-]{0,99}\/[A-Za-z0-9_.][A-Za-z0-9_.-]{0,99}$/;
/** A workflow file's name in `.github/workflows`, never a path. */
export const ACTION_WORKFLOW = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}\.ya?ml$/;
/** A branch to dispatch on: plain characters, never a flag, a path trick or a range. */
export const ACTION_REF =
  /^(?!.*\.\.)(?!.*\/\/)(?!.*\/$)(?!.*\.lock$)[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
/** A workflow_dispatch input's name and fixed value. The value is any printable text: it goes
 * with `-f`, which sends it as it is (never `-F`, which reads `@file`), in an argument array that
 * no shell reads. No control, format or line-break character: the countdown shows it. */
export const ACTION_INPUT_NAME = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
export const ACTION_INPUT_VALUE = /^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]{0,200}$/u;

/** After a dispatch that GitHub took (or may have), the button stays off for the action's
 * `hold`, in minutes: a second click is not a second run. */
export const DEFAULT_HOLD_MINUTES = 10;
export const MAX_HOLD_MINUTES = 60;

export interface WorkflowAction {
  kind: 'workflow';
  label: string;
  repository: string;
  workflow: string;
  ref: string;
  inputs: Record<string, string>;
  /** Minutes the button stays off after a dispatch, 0 to `MAX_HOLD_MINUTES`. */
  hold: number;
  /** Show the repository's latest release and the pull requests merged since, beside the button. */
  showRelease: boolean;
}

export interface AgentAction {
  kind: 'agent';
  label: string;
  project: string;
  prompt: string;
  /** A model of `launch.models` with an effort of `EFFORTS`; null: the agent's default. */
  model: { id: string; effort: string } | null;
}

/** A page, opened as the panel opens other links (`plugin/panel/links.ts`). */
export interface LinkAction {
  kind: 'link';
  label: string;
  /** An `https` address, checked with `httpUrl` when the settings load. */
  url: string;
}

export type WorkAction = AgentAction | WorkflowAction | LinkAction;

/** `gh workflow run`'s arguments, each value checked here, where it is used. Null if one fails. */
export function workflowArgs(a: WorkflowAction): string[] | null {
  const inputs = Object.entries(a.inputs);
  if (
    !ACTION_REPOSITORY.test(a.repository) ||
    !ACTION_WORKFLOW.test(a.workflow) ||
    !ACTION_REF.test(a.ref) ||
    !inputs.every(([k, v]) => ACTION_INPUT_NAME.test(k) && ACTION_INPUT_VALUE.test(v))
  )
    return null;
  return [
    'workflow',
    'run',
    a.workflow,
    '-R',
    a.repository,
    '--ref',
    a.ref,
    ...inputs.flatMap(([k, v]) => ['-f', `${k}=${v}`]),
  ];
}

/** What a dispatch runs, in words the owner checks during the countdown. */
export function workflowWhat(a: WorkflowAction): string {
  // Quoted: a value may hold ", " or "=", which would read as another input.
  const inputs = Object.entries(a.inputs).map(([k, v]) => `${k}=${JSON.stringify(v)}`);
  return [`${a.workflow} on ${a.repository}@${a.ref}`, ...inputs].join(', ');
}

/** The workflow's runs on GitHub, where the run a dispatch started shows. */
export function runsUrl(a: Pick<WorkflowAction, 'repository' | 'workflow'>): string {
  return `https://github.com/${a.repository}/actions/workflows/${a.workflow}`;
}
