/**
 * What every local git command cockpit runs shares: a time limit, an environment without
 * `GIT_*` variables, and a bound on how many run at once.
 */

/** Per git command. A command that takes longer is killed. */
export const GIT_TIMEOUT_MS = 10_000;
/** Folders read at the same time. */
const CONCURRENCY = 8;

/**
 * The environment for git: cockpit's, without any `GIT_*` variable. Run from a git hook or a
 * tool that exports `GIT_DIR` or `GIT_WORK_TREE`, git would otherwise read that repository
 * instead of the workspace's; `GIT_CONFIG_*` could change what it shows.
 */
export function gitEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([k]) => !k.startsWith('GIT_')));
}

/** Runs `fn` on every element, at most `limit` at a time, keeping the order. */
export async function mapLimited<T, R>(
  list: readonly T[],
  fn: (t: T) => Promise<R>,
  limit = CONCURRENCY,
): Promise<R[]> {
  const out: R[] = new Array(list.length);
  let next = 0;
  const worker = async () => {
    while (next < list.length) {
      const i = next++;
      out[i] = await fn(list[i] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, list.length) }, worker));
  return out;
}
