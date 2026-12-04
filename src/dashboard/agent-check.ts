import { arr, obj, str } from '../lib/json.js';
import type { OrcaCall } from '../lib/orca.js';
import { lookOrca, type Wsish } from './review-lookup.js';

/**
 * After the launch, Orca's workspaces are read this many times, this far apart, until the new
 * workspace lists an agent: about 30 s. A launcher starts in its own terminal alongside the
 * repository's setup, whatever the setup's length or the project's setup policy, and reported
 * itself within a few seconds in every real launch. Orca's own launch may hold the agent until a
 * setup ends, with a project's `wait-for-setup` policy: then the looks may end first, and the
 * row follows the next syncs.
 */
export const AGENT_LOOKS = { times: 10, everyMs: 3_000 };
/** One look: `orca worktree ps` answers in well under a second; one that does not, ends them. */
const AGENT_LOOK_TIMEOUT_MS = 10_000;

/**
 * What cockpit saw of the new workspace's agent: listed by Orca; not listed by the end of the
 * looks (it may still start, or it failed: a warning says when Orca did not take the launch);
 * or not known, because Orca did not answer or did not say which workspace it made.
 */
export type AgentCheck = 'seen' | 'not_seen' | 'unknown';

/** The ids (Orca's pane keys) of the agents a workspace lists, as the store keeps them. */
export function agentIds(ws: Wsish | undefined): Set<string | null> {
  return new Set(arr(ws?.data.agents).map((a) => str(obj(a)?.id)));
}

/**
 * What Orca lists of a workspace's new agent soon after a launch (`orca worktree ps`, as the
 * sync reads it): an agent not among `before`, those listed before the launch (none in a workspace
 * made moments ago). Orca lists an agent once it reports itself, so a new one was started by this
 * launch. A look Orca does not answer ends the looks: cockpit cannot tell, and says so rather
 * than "none".
 */
export async function agentCheck(
  orca: OrcaCall,
  worktreeId: string,
  stop: AbortSignal,
  before: Set<string | null> = new Set(),
): Promise<AgentCheck> {
  const found = await lookForAgent(stop, AGENT_LOOKS.times, async () => {
    let live: Wsish[];
    try {
      live = await lookOrca(orca, AGENT_LOOK_TIMEOUT_MS);
    } catch {
      return 'unknown';
    }
    const ws = live.find((w) => str(w.data.worktreeId) === worktreeId);
    if ([...agentIds(ws)].some((id) => !before.has(id))) return 'seen';
    return undefined;
  });
  return found === 'stopped' ? 'unknown' : (found ?? 'not_seen');
}

/**
 * The looks for a new agent that Review, Start work and agent actions share: `look` at most
 * `times` times, `AGENT_LOOKS.everyMs` apart, until it answers. `stopped` when the worker closes
 * before a look; undefined when no look answered.
 */
export async function lookForAgent<T>(
  stop: AbortSignal,
  times: number,
  look: () => Promise<T | undefined>,
): Promise<T | 'stopped' | undefined> {
  for (let i = 0; i < times; i++) {
    if (i > 0) await lookPause(stop);
    if (stop.aborted) return 'stopped';
    const found = await look();
    if (found !== undefined) return found;
  }
  return undefined;
}

/** The wait between two looks for an agent, cut short when the worker closes (`stop`). */
function lookPause(stop: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      stop.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, AGENT_LOOKS.everyMs);
    stop.addEventListener('abort', done);
  });
}
