import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { firstLine, type Runner } from '../lib/exec.js';
import { obj, str } from '../lib/json.js';
import { callOrca, orcaCommand, orcaEnv, orcaWorktrees } from '../lib/orca.js';
import { THREAD_ID } from '../mail-rule.js';

/**
 * What a click in the panel opens, outside the panel: a mail thread in the owner's Google
 * Chrome, in that account's profile, when the settings opt in (else the default browser), and a
 * pull request in Orca's own browser.
 *
 * Nothing here is built from mail content. A thread's link is a fixed Gmail shape with a thread
 * id that must be hex; the account's address comes from the settings file, and a Chrome
 * profile's folder from Chrome's own `Local State`. Every command runs without a shell, each
 * value one argument; the AppleScripts' text is constant, and what they act on reaches them as
 * their arguments, never as part of their source.
 */

export const CHROME_APP = 'Google Chrome';
/** Chrome's own list of its profiles: each profile folder with its signed-in account. */
export function chromeLocalStatePath(home = homedir()): string {
  return join(home, 'Library/Application Support/Google/Chrome/Local State');
}

/** How long the script may take: the first one waits for the owner's answer to macOS's ask. */
const SCRIPT_TIMEOUT_MS = 60_000;
const OPEN_TIMEOUT_MS = 15_000;
const ORCA_TIMEOUT_MS = 15_000;

/** A Chrome profile folder's name, as Chrome makes them (`Default`, `Profile 3`). */
const PROFILE_DIR = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/;

/** The thread in Gmail's web app, as the account `account`; null if the id is not hex. */
export function gmailThreadUrl(account: string, threadId: string): string | null {
  if (!THREAD_ID.test(threadId)) return null;
  return `https://mail.google.com/mail/?authuser=${encodeURIComponent(account)}#all/${threadId}`;
}

/** Separates the fields of one tab, and the tabs, in `LIST_TABS_SCRIPT`'s answer. */
const FIELD = '\u001f';
const RECORD = '\u001e';

/**
 * Lists Chrome's Gmail tabs: for each tab whose address is under `https://mail.google.com/`,
 * its window's id, its own id, its address and its title, nothing else. Answers `not-running`
 * when Chrome is closed: `running` is answered without asking Chrome anything, so macOS is not
 * asked and Chrome is not started. It takes no arguments. Which tab to use is decided in
 * TypeScript (`pickGmailTab`), where each rule is tested.
 *
 * A tab whose title or address holds either separator is left out: a title is partly a mail's
 * subject, and with a separator in it, it could add a made-up tab to the list.
 */
export const LIST_TABS_SCRIPT = `on run
  if application "${CHROME_APP}" is not running then return "not-running"
  set out to "tabs"
  tell application "${CHROME_APP}"
    repeat with w in windows
      set wid to (id of w) as text
      repeat with t in tabs of w
        set u to URL of t
        if u starts with "https://mail.google.com/" then
          set tl to title of t
          if not (tl contains (character id 30) or tl contains (character id 31) or u contains (character id 30) or u contains (character id 31)) then
            set out to out & (character id 30) & wid & (character id 31) & ((id of t) as text) & (character id 31) & u & (character id 31) & tl
          end if
        end if
      end repeat
    end repeat
  end tell
  return out
end run`;

/**
 * Shows the thread in one tab: its arguments are the window's id, the tab's id, the address the
 * tab had when it was listed, and the address to give it (from `pickGmailTab`). If the tab is
 * gone or its address changed since (a compose opened, say), it answers `moved` and touches
 * nothing; else it sets the address, makes the tab the window's active one, brings the window to
 * the front and Chrome forward, and answers `tab`.
 */
export const SHOW_TAB_SCRIPT = `on run argv
  set wid to item 1 of argv
  set tid to item 2 of argv
  set expected to item 3 of argv
  set target to item 4 of argv
  tell application "${CHROME_APP}"
    repeat with w in windows
      if ((id of w) as text) is wid then
        set i to 0
        repeat with t in tabs of w
          set i to i + 1
          if ((id of t) as text) is tid then
            considering case
              if (URL of t) is not expected then return "moved"
            end considering
            set URL of t to target
            set active tab index of w to i
            set index of w to 1
            activate
            return "tab"
          end if
        end repeat
      end if
    end repeat
  end tell
  return "moved"
end run`;

export interface ChromeTab {
  windowId: string;
  tabId: string;
  url: string;
  title: string;
}

/** `LIST_TABS_SCRIPT`'s answer as tabs; null when it is not a list of tabs. */
export function parseTabs(stdout: string): ChromeTab[] | null {
  const text = stdout.replace(/\n$/, '');
  const [head, ...records] = text.split(RECORD);
  if (head !== 'tabs') return null;
  const tabs: ChromeTab[] = [];
  for (const r of records) {
    const f = r.split(FIELD);
    // A field holding the separator (a title, say) makes the record unreadable: skipped.
    if (f.length !== 4) continue;
    const [windowId, tabId, url, title] = f as [string, string, string, string];
    if (!/^\d{1,12}$/.test(windowId) || !/^\d{1,12}$/.test(tabId)) continue;
    tabs.push({ windowId, tabId, url, title });
  }
  return tabs;
}

/** Query keys Gmail's main view has in its address (`?ogbl`, `?tab=rm`); any other: not reused. */
const MAIN_VIEW_KEYS = new Set(['ogbl', 'tab', 'authuser', 'pli']);

/**
 * The address to give `tab` to show the thread, or null when the tab must not be reused:
 *
 * - it is Gmail's main view, `https://mail.google.com/mail/` or `/mail/u/<n>/`, with no query
 *   but `MAIN_VIEW_KEYS`: not a popped-out compose (`?view=cm`), a printed thread or any other
 *   page under mail.google.com;
 * - no compose is open in it (`compose=` anywhere in its address): a draft is never disturbed;
 * - its title's second-to-last ` - ` part is the account's address, ignoring case. Gmail's title
 *   is `<page> - <address> - Gmail` (`- <Company> Mail` for a Workspace account), and only its
 *   first part comes from a mail (a subject): a subject naming the other account cannot make
 *   the last parts.
 *
 * Only the part after `#` changes, so Gmail shows the thread without reloading.
 */
export function reuseTarget(tab: ChromeTab, account: string, threadId: string): string | null {
  if (!THREAD_ID.test(threadId)) return null;
  let url: URL;
  try {
    url = new URL(tab.url);
  } catch {
    return null;
  }
  if (url.origin !== 'https://mail.google.com' || url.username || url.password) return null;
  if (!/^\/mail\/(u\/\d{1,2}\/)?$/.test(url.pathname)) return null;
  if ([...url.searchParams.keys()].some((k) => !MAIN_VIEW_KEYS.has(k))) return null;
  if (tab.url.toLowerCase().includes('compose=')) return null;
  const parts = tab.title.split(' - ');
  if (parts.length < 3) return null;
  if (parts[parts.length - 2]?.trim().toLowerCase() !== account.toLowerCase()) return null;
  return `${tab.url.split('#')[0]}#all/${threadId}`;
}

/** The first of the account's Gmail tabs that may show the thread, with the address to give it. */
export function pickGmailTab(
  tabs: ChromeTab[],
  account: string,
  threadId: string,
): { tab: ChromeTab; target: string } | null {
  for (const tab of tabs) {
    const target = reuseTarget(tab, account, threadId);
    if (target !== null) return { tab, target };
  }
  return null;
}

/** The profile folder whose signed-in account is `account`, from Chrome's `Local State`. */
export function chromeProfileFor(localState: string | null, account: string): string | null {
  if (localState === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(localState);
  } catch {
    return null;
  }
  const cache = obj(obj(obj(parsed)?.profile)?.info_cache);
  if (!cache) return null;
  const want = account.toLowerCase();
  for (const [dir, info] of Object.entries(cache)) {
    if (str(obj(info)?.user_name)?.toLowerCase() === want && PROFILE_DIR.test(dir)) return dir;
  }
  return null;
}

export interface OpenDeps {
  run: Runner;
  env: NodeJS.ProcessEnv;
  /** Chrome's `Local State`, or null when it cannot be read. */
  readLocalState?: () => string | null;
  log?: (line: string) => void;
}

export type MailOpened = 'tab' | 'profile' | 'browser';

export interface OpenAnswer<T extends string> {
  opened: T;
  /** Something the owner should know (Chrome may not be controlled), or null. */
  note: string | null;
}

export const NOTE_REFUSED =
  'Orca may not control Google Chrome, so the mail opened in a new tab: allow it in System Settings › Privacy & Security › Automation to reuse your Gmail tab';
export const NOTE_NO_PROFILE =
  'No Chrome profile is signed in to this account: the mail opened in your default browser';

function defaultLocalState(): string | null {
  try {
    return readFileSync(chromeLocalStatePath(), 'utf8');
  } catch {
    return null;
  }
}

/** AppleScript's error number in osascript's message, `-1743`; never the message itself. */
export function errorNumber(stderr: string): string | null {
  return /\((-?\d{1,6})\)\s*$/.exec(stderr.trim())?.[1] ?? null;
}

/** macOS refused to let Orca control Chrome (the owner said no, or could not be asked). */
const REFUSED = new Set(['-1743', '-1744']);

type ScriptAnswer = { ok: true; said: string } | { ok: false; refused: boolean };

/**
 * Runs one of the fixed scripts. A failure is logged by its error number only: osascript's
 * message can quote a tab's address or title.
 */
async function script(
  deps: OpenDeps,
  args: string[],
  timeoutMs: number,
  what: string,
): Promise<ScriptAnswer> {
  try {
    const r = await deps.run('osascript', args, { timeoutMs });
    if (r.code === 0) return { ok: true, said: r.stdout };
    const n = errorNumber(r.stderr);
    deps.log?.(`mail: ${what}: osascript error ${n ?? `(exit ${r.code})`}`);
    return { ok: false, refused: n !== null && REFUSED.has(n) };
  } catch {
    deps.log?.(`mail: ${what}: osascript did not answer`);
    return { ok: false, refused: false };
  }
}

/**
 * Opens a mail thread. With `chrome` (the settings' `reuseChromeTabs`): in the account's Gmail
 * tab when Chrome has one it may reuse (`pickGmailTab`), else as a new tab in the account's
 * Chrome profile, else in the default browser. Without it, in the default browser, and Chrome is
 * not asked anything: reusing a tab needs macOS to let Orca control Chrome, which the owner opts
 * into. Throws only when even the default browser could not be asked.
 */
export async function openMail(
  deps: OpenDeps,
  account: string,
  threadId: string,
  chrome: boolean,
): Promise<OpenAnswer<MailOpened>> {
  const url = gmailThreadUrl(account, threadId);
  if (url === null) throw new Error('not a Gmail thread id');
  if (!chrome) {
    await openInBrowser(deps, url);
    return { opened: 'browser', note: null };
  }
  let note: string | null = null;
  const listed = await script(
    deps,
    ['-e', LIST_TABS_SCRIPT],
    SCRIPT_TIMEOUT_MS,
    "Chrome's tabs not read",
  );
  if (!listed.ok && listed.refused) note = NOTE_REFUSED;
  const tabs = listed.ok ? parseTabs(listed.said) : null;
  const pick = tabs ? pickGmailTab(tabs, account, threadId) : null;
  if (pick) {
    const { tab, target } = pick;
    const shown = await script(
      deps,
      ['-e', SHOW_TAB_SCRIPT, tab.windowId, tab.tabId, tab.url, target],
      OPEN_TIMEOUT_MS,
      'Gmail tab not used',
    );
    if (shown.ok && shown.said.trim() === 'tab') return { opened: 'tab', note: null };
  }
  const profile = chromeProfileFor((deps.readLocalState ?? defaultLocalState)(), account);
  if (profile !== null) {
    const r = await deps
      .run('open', ['-na', CHROME_APP, '--args', `--profile-directory=${profile}`, url], {
        timeoutMs: OPEN_TIMEOUT_MS,
      })
      .catch((err: unknown) => ({ code: 1, stdout: '', stderr: (err as Error).message }));
    if (r.code === 0) return { opened: 'profile', note };
    deps.log?.(`mail: Chrome did not open the profile: ${firstLine(r.stderr || `exit ${r.code}`)}`);
  }
  await openInBrowser(deps, url);
  return { opened: 'browser', note: profile === null ? NOTE_NO_PROFILE : note };
}

/** Opens a link in the default browser (`open`), or throws saying why not. */
export async function openInBrowser(deps: Pick<OpenDeps, 'run'>, url: string): Promise<void> {
  const r = await deps.run('open', [url], { timeoutMs: OPEN_TIMEOUT_MS });
  if (r.code !== 0) {
    throw new Error(`the browser did not open it: ${firstLine(r.stderr || `exit ${r.code}`)}`);
  }
}

/**
 * The workspace Orca shows now (`isActive` in `orca worktree ps`), as `--worktree` takes it, or
 * null. Outside an Orca terminal (the worker is never in one), `--worktree active` means the
 * workspace holding the current folder, not the one on screen. A folder workspace (a bot's home)
 * is named `folder:<id>`, and takes browser tabs like a git one.
 */
async function activeWorktree(deps: OpenDeps): Promise<string | null> {
  const ps = await orcaWorktrees(
    (args, timeoutMs) => callOrca(deps.run, deps.env, args, timeoutMs),
    ORCA_TIMEOUT_MS,
  );
  if (!ps.ok) throw new Error(ps.message);
  const id = str(ps.worktrees.find((w) => w.isActive === true)?.worktreeId);
  if (!id) {
    // Cut short, the list may have left the one on screen out: say so rather than guess.
    if (ps.truncated) deps.log?.("link: Orca's list of workspaces was cut short");
    return null;
  }
  return id.startsWith('folder:') ? id : `id:${id}`;
}

/**
 * Opens a GitHub link in Orca's own browser: a new tab in the workspace on screen, brought to the
 * front of it (`orca tab create --focus`, which does not switch workspaces). When no workspace is
 * on screen, or Orca refuses or does not answer, in the default browser. The caller has checked
 * it is a GitHub link (Orca would take anything, even a bad URL, and make something of it).
 */
export async function openInOrca(
  deps: OpenDeps,
  url: string,
): Promise<OpenAnswer<'orca' | 'browser'>> {
  let why: string;
  try {
    const worktree = await activeWorktree(deps);
    if (worktree === null) {
      why = 'no workspace is open';
    } else {
      const r = await deps.run(
        orcaCommand(deps.env),
        ['tab', 'create', '--url', url, '--worktree', worktree, '--focus', '--json'],
        { timeoutMs: ORCA_TIMEOUT_MS, env: orcaEnv(deps.env) },
      );
      let body: Record<string, unknown> | undefined;
      try {
        body = obj(JSON.parse(r.stdout));
      } catch {
        body = undefined;
      }
      if (r.code === 0 && body?.ok === true) return { opened: 'orca', note: null };
      const e = obj(body?.error);
      why = str(e?.code) ?? firstLine(r.stderr || `exit ${r.code}`);
    }
  } catch (err) {
    why = (err as Error).message;
  }
  deps.log?.(`link: not opened in Orca (${why}); opening it in the default browser`);
  await openInBrowser(deps, url);
  return { opened: 'browser', note: null };
}
