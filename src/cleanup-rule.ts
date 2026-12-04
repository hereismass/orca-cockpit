/**
 * Which workspaces have a Clean up action, and which of git's refusals Remove anyway answers.
 * The first is one rule for the plugin's worker (`dashboard/cleanup.ts`, which refuses the others
 * even when asked for them directly) and for the panel (`plugin/panel/model/view.ts`, which shows
 * no action on them), so the two never disagree. No imports: the panel bundles this file as it is.
 *
 * Never cleaned up: the main checkout, a bot's home, a folder that is not a git workspace. An
 * Orca that does not say a workspace is not the main checkout, or that it is git, is not taken
 * at its silence.
 */

export type NoCleanUp = 'main_checkout' | 'bot_home' | 'not_git';

/**
 * How long git's refusal may be answered with Remove anyway. cockpit does not read the folder,
 * so after this the list of files in the refusal may be stale: Clean up asks git again.
 */
export const FORCE_WINDOW_MS = 5 * 60_000;

/** Whether a refusal given at `at` (ISO time) may still be answered with `--force` at `now`. */
export function refusalFresh(at: string, now: Date): boolean {
  // The panel's clock ticks every 30 s, so a refusal may look a little in the future there.
  return now.getTime() - Date.parse(at) < FORCE_WINDOW_MS;
}

const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

/**
 * A bot's home folder. Orca says so with `botHome`; rows from an Orca that does not say fall
 * back to "a bot's folder that is not a git workspace".
 */
export function isBotHome(data: Record<string, unknown>): boolean {
  if (typeof data.botHome === 'boolean') return data.botHome;
  return str(data.bot) !== null && str(data.workspaceKind) !== 'git';
}

/** Why a `workspace` item's `data` has no Clean up action, or null when it has one. */
export function noCleanUp(data: Record<string, unknown>): NoCleanUp | null {
  if (data.isMain === true) return 'main_checkout';
  if (isBotHome(data)) return 'bot_home';
  if (str(data.workspaceKind) !== 'git') return 'not_git';
  if (data.isMain !== false) return 'main_checkout';
  return null;
}

/**
 * Whether Orca's message is git refusing this folder because of changes in it, and nothing
 * else. Orca 1.4 answers `runtime_error` with "Failed to delete worktree at <the folder>." and
 * then only git's status lines, one per line (the first one loses its leading space:
 * `M README.md`, `?? a.txt`); git's own words are "fatal: '<the folder>' contains modified or
 * untracked files, use --force to delete it". Both are anchored to this workspace's own folder,
 * from the start of the message to its end. Any wording about a lock is never a refusal for
 * changes (a lock reason is free text), nor is anything else: no Remove anyway, the safe side.
 */
export function refusedForChanges(message: string, path: string): boolean {
  if (/\block(?:ed)?\b/i.test(message)) return false;
  const at = regexEscape(path);
  if (
    new RegExp(
      `^fatal: '${at}' contains modified or untracked files(?:, use --force to delete it)?\\s*$`,
    ).test(message)
  ) {
    return true;
  }
  const head = new RegExp(`^Failed to delete worktree at ${at}\\.\\s+`).exec(message);
  if (!head) return false;
  const lines = message.slice(head[0].length).replace(/\s+$/, '').split('\n');
  // `XY path` from `git status --porcelain`, or `Y path` when Orca trimmed the leading space.
  // git quotes a path with a space in it, so a path is one token or a quoted string, and a
  // rename is `old -> new`: free text ("CA certificate error") is not a status line.
  const path1 = '(?:"(?:[^"\\\\]|\\\\.)*"|[^\\s"]+)';
  const status = new RegExp(`^(?:[ MADRCU?!][ MADRCUT?!]|[MADRCUT]) ${path1}(?: -> ${path1})?$`);
  return lines.length > 0 && lines.every((l) => status.test(l));
}

function regexEscape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
