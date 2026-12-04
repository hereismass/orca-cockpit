import type { Runner } from '../lib/exec.js';
import { arr, obj, str } from '../lib/json.js';
import { callOrca } from '../lib/orca.js';
import { type RawSettings, SetupError } from './settings-file.js';

/**
 * `cockpit setup launch`: the agents Orca can start and its default (what cockpit launches when
 * `launch.command` is unset), read with `orca agent installed`; and the flags that set or clear
 * `launch.command` and `launch.models`.
 */

export interface OrcaAgent {
  id: string;
  name: string;
  default: boolean;
}

export async function orcaAgents(
  run: Runner,
  env: NodeJS.ProcessEnv,
): Promise<{ agents: OrcaAgent[]; error: null } | { agents: null; error: string }> {
  const r = await callOrca(run, env, ['agent', 'installed', '--json']);
  if (!r.ok) return { agents: null, error: `Orca did not list its agents: ${r.message}` };
  const agents: OrcaAgent[] = [];
  for (const a of arr(obj(r.body.result)?.agents).map(obj)) {
    const id = str(a?.id);
    if (id) agents.push({ id, name: str(a?.name) ?? id, default: a?.default === true });
  }
  return { agents, error: null };
}

export interface LaunchFlags {
  command?: string;
  clearCommand?: boolean;
  model: string[];
  clearModels?: boolean;
}

export function writesLaunch(f: LaunchFlags): boolean {
  return f.command !== undefined || !!f.clearCommand || f.model.length > 0 || !!f.clearModels;
}

/** `--command` is the launcher's words in one string (a word never holds a space); `--model`,
 * given once or more, replaces the whole list. The settings' parser checks every word and id. */
export function editLaunch(raw: RawSettings, f: LaunchFlags, usage: (m: string) => Error): void {
  if (f.clearCommand && f.command !== undefined)
    throw usage('--clear-command and --command: give one or the other');
  if (f.clearModels && f.model.length)
    throw usage('--clear-models and --model: give one or the other');
  const now = raw.launch ?? {};
  if (now === null || typeof now !== 'object' || Array.isArray(now))
    throw new SetupError('"launch" in the settings is not an object; fix it by hand first');
  const launch: RawSettings = { ...(now as RawSettings) };
  if (f.clearCommand) delete launch.command;
  if (f.command !== undefined) launch.command = f.command.trim().split(/\s+/).filter(Boolean);
  if (f.clearModels) delete launch.models;
  if (f.model.length) launch.models = f.model;
  if (Object.keys(launch).length) raw.launch = launch;
  else delete raw.launch;
}
