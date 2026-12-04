import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launchWords, type ModelChoice, modelArg } from '../launch-rule.js';
import { arr, obj, str } from '../lib/json.js';
import type { OrcaCall } from '../lib/orca.js';

/**
 * How Start work, Review and the `agent` work actions start the agent in a workspace, one of two
 * ways:
 *
 * - With no `launch.command` in the settings: Orca's own launch of the person's default agent
 *   (`orca agent launch`, with the agent `orca agent installed` marks as default), the prompt,
 *   model and effort as arguments of a command run without a shell. Orca opens it as a chat or a
 *   terminal, as the person chose for that agent.
 * - With `launch.command`: that launcher, in a new terminal of the workspace (`orca terminal
 *   create --command`), for an agent Orca's launch does not start as wanted.
 *
 * Either way, Orca's answer says only that it took the launch, not that an agent runs: the
 * caller looks for the agent in `orca worktree ps` itself.
 *
 * Orca types `--command` into the terminal's shell, so this one line is the exception to "no
 * shell": it holds only the launcher's words (`launchWords`), a model and an effort (checked
 * against `MODEL_ID` and `EFFORTS`), and the path of a file cockpit made, each checked here. The
 * prompt, which holds the owner's typing and links, is never on it: it is written to a file only
 * the owner can read, which the shell reads (`"$(cat …)"`, whose output the shell does not
 * evaluate) and removes before the launcher starts. The worker removes it too once its looks are
 * over, or at once when Orca makes no terminal.
 */

/** A path the shell reads as itself inside single quotes: no quote, nothing else. */
const SAFE_PATH = /^\/[A-Za-z0-9._/+-]{1,1000}$/;

export class LaunchError extends Error {}

/** The line Orca types into the terminal, each part checked here, where it is used. */
export function launchLine(command: string[], model: ModelChoice | null, path: string): string {
  const value = model && modelArg(model);
  if (!launchWords(command) || (model && !value) || !SAFE_PATH.test(path))
    throw new LaunchError(
      'cockpit will not put this launcher, model or prompt path on a command line',
    );
  // `command` bypasses an alias of cat or rm (`alias cat=bat`) in the owner's shell.
  return [
    ...command,
    ...(value ? ['--model', `'${value}'`] : []),
    '--prompt',
    `"$(command cat -- '${path}'; command rm -f -- '${path}')"`,
  ].join(' ');
}

/** The prompt, written where only the owner can read it, and how to remove it. */
export async function writePrompt(
  text: string,
): Promise<{ path: string; remove: () => Promise<void> }> {
  // mkdtemp makes the folder for the owner alone (0700), under a name nobody else can guess.
  const dir = await mkdtemp(join(tmpdir(), 'cockpit-launch-'));
  const path = join(dir, 'prompt.txt');
  const remove = () => rm(dir, { recursive: true, force: true });
  try {
    await writeFile(path, text, { mode: 0o600, flag: 'wx' });
  } catch (err) {
    await remove();
    throw err;
  }
  return { path, remove };
}

/** An agent id as Orca lists it (`claude`, `opencode`): one argument, never a flag. */
const AGENT_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

/** Orca took the launch, or not, with its reason; `maybe`: it may have started all the same (a
 * lost or late answer), so the caller looks before saying it did not. */
type Started = { ok: true } | { ok: false; message: string; maybe: boolean };

/**
 * Starts the agent in the workspace as the settings say: `command` null, Orca's default agent;
 * otherwise the launcher in a new terminal, with the prompt in a file that `then` looks for the
 * agent beside, removed afterwards whatever happens. Orca's answer is read only for whether it
 * took the launch; when it did not, its error message is passed on for the person to read.
 */
export async function launchAgent<T>(
  orca: OrcaCall,
  o: { worktreeId: string; command: string[] | null; model: ModelChoice | null; prompt: string },
  then: (started: Started) => Promise<T>,
): Promise<T> {
  if (!o.command) return then(await orcaLaunch(orca, o));
  const file = await writePrompt(o.prompt);
  try {
    const line = launchLine(o.command, o.model, file.path);
    const made = await orca([
      'terminal',
      'create',
      `--worktree=id:${o.worktreeId}`,
      `--command=${line}`,
      // A terminal made from an Orca worker's environment closes with that worker otherwise; the
      // agent's must outlive whatever started it.
      '--keep-open',
      '--json',
    ]);
    const handle = made.ok && str(obj(obj(made.body.result)?.terminal)?.handle);
    return await then(
      handle
        ? { ok: true }
        : {
            ok: false,
            message: made.ok ? 'Orca did not say which terminal it made' : made.message,
            maybe: false,
          },
    );
  } finally {
    await file.remove();
  }
}

/** Orca's launch of the person's default agent where the workspace runs agents, read just before:
 * Orca's `agent launch` takes no default of its own. */
async function orcaLaunch(
  orca: OrcaCall,
  o: { worktreeId: string; model: ModelChoice | null; prompt: string },
): Promise<Started> {
  if (o.model && !modelArg(o.model))
    throw new LaunchError('cockpit will not hand Orca this model or effort');
  const worktree = `--worktree=id:${o.worktreeId}`;
  const installed = await orca(['agent', 'installed', worktree, '--json']);
  if (!installed.ok)
    return {
      ok: false,
      message: `Orca did not list its agents: ${installed.message}`,
      maybe: false,
    };
  const agent = str(
    arr(obj(installed.body.result)?.agents)
      .map(obj)
      .find((a) => a?.default === true)?.id,
  );
  if (!agent || !AGENT_ID.test(agent))
    return {
      ok: false,
      message:
        'Orca names no default agent here. Choose one in Orca’s Settings → Agents, or set launch.command in cockpit’s settings.',
      maybe: false,
    };
  const made = await orca([
    'agent',
    'launch',
    `--agent=${agent}`,
    worktree,
    `--prompt=${o.prompt}`,
    ...(o.model ? [`--model=${o.model.id}`, `--effort=${o.model.effort}`] : []),
    '--json',
  ]);
  // Any failed answer may still be a launch (a lost reply asks for `--retry-launch`, a refusal
  // reads the same): cockpit never retries, and the caller's looks tell.
  return made.ok ? { ok: true } : { ok: false, message: made.message, maybe: true };
}
