import type { ActionView, CollectorStatus, JsonItem } from './contract';
import { clock } from './format';

/**
 * What a work action's button and its note say: the worker's view of the action (a dispatch
 * holding it) and what this panel asked since it loaded.
 */

/** What this panel asked of an action, and the worker's answer. */
export type ActionAsk =
  | { state: 'counting'; seconds: number }
  | { state: 'sending' }
  | {
      state: 'agent';
      agent: 'seen' | 'not_seen' | 'unknown';
      workspace: string;
      warning: string | null;
    }
  | { state: 'dispatched'; dispatched: NonNullable<ActionView['dispatched']> }
  | { state: 'failed'; error: string };

interface ActionSays {
  /** The button takes no click. */
  off: boolean;
  /** The countdown's Undo replaces the button. */
  undo: boolean;
  note: {
    text: string;
    tone: 'good' | 'warn' | 'bad' | 'quiet';
    /** Show the workspace the agent started in, or open the workflow's runs on GitHub. */
    link: { show: string } | { runs: string } | null;
  } | null;
}

export function actionSays(view: ActionView, ask: ActionAsk | null, now: Date): ActionSays {
  // The worker's answer holds the button until the store's next load says the same.
  const d = view.dispatched ?? (ask?.state === 'dispatched' ? ask.dispatched : null);
  const held = d !== null && now.getTime() < Date.parse(d.until);
  if (ask?.state === 'counting')
    return {
      off: true,
      undo: true,
      note: {
        text: `${view.what ?? view.label} in ${ask.seconds} s`,
        tone: 'warn',
        link: null,
      },
    };
  if (ask?.state === 'sending')
    return { off: true, undo: false, note: { text: 'Starting…', tone: 'quiet', link: null } };
  if (ask?.state === 'agent') {
    const text = ask.agent === 'seen' ? 'Agent started' : 'No agent seen yet: look in its terminal';
    return {
      off: false,
      undo: false,
      note: {
        text: ask.warning ? `${text}. ${ask.warning}` : text,
        tone: ask.agent === 'seen' ? 'good' : 'warn',
        link: { show: ask.workspace },
      },
    };
  }
  if (held)
    return {
      off: true,
      undo: false,
      note: {
        text: d.sure
          ? `Started at ${clock(d.at, now)}`
          : `May have started at ${clock(d.at, now)}: gh did not confirm it`,
        tone: d.sure ? 'good' : 'warn',
        link: { runs: d.url },
      },
    };
  if (ask?.state === 'failed')
    return {
      off: false,
      undo: false,
      note: { text: `Not started: ${ask.error}`, tone: 'bad', link: null },
    };
  return { off: false, undo: false, note: null };
}

/**
 * Beside each action that asks for it, its repository's latest release and the pull requests
 * merged since ("v4.12.3 · 9 merged since"), by label. Nothing while GitHub's last sync failed:
 * the header says so, and the count may be old.
 */
export function releaseNotes(
  actions: ActionView[],
  items: JsonItem[],
  github: CollectorStatus | undefined,
): Map<string, string> {
  const out = new Map<string, string>();
  if (github?.status !== 'ok') return out;
  for (const a of actions) {
    const repo = a.release?.toLowerCase();
    const r = repo
      ? items.find(
          (i) =>
            i.kind === 'release' && i.goneAt === null && String(i.data.repo).toLowerCase() === repo,
        )
      : undefined;
    const merged = r?.data.mergedSince;
    if (r && typeof merged === 'number') out.set(a.label, `${r.title} · ${merged} merged since`);
  }
  return out;
}
