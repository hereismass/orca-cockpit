import type { Settings } from '../settings.js';
import type { Check, OrcaAccount } from './check.js';

/**
 * `cockpit setup status`: the steps in order, each done, missing (set up but not working, or
 * needed) or optional (not set up, and cockpit works without), with the one command that moves it
 * on. A pure function of what was read, so the rule is tested on its own.
 */

export const STEP_IDS = [
  'requirements',
  'google',
  'notion-connection',
  'notion-boards',
  'todoist',
  'launch',
  'bot',
] as const;
export type StepId = (typeof STEP_IDS)[number];

export interface Next {
  /** A command line; for `requirements`, the fix in words. */
  command: string;
  /**
   * `agent`: the agent may run it. `person`: the person does it, in their own terminal or in
   * Orca, because it asks for a secret, a sign-in or an install.
   */
  by: 'agent' | 'person';
}

export interface Step {
  id: StepId;
  state: 'done' | 'missing' | 'optional';
  detail: string;
  /** Null when done. */
  next: Next | null;
  /** On `requirements` only: every check, with how to fix the ones not met. */
  checks?: Check[];
}

export interface Facts {
  checks: Check[];
  /** Orca's Google accounts; null when Orca did not list them. */
  accounts: OrcaAccount[] | null;
  settings: Settings;
  /** Whether cockpit's Keychain item is there (its value is not read); null: the Keychain did
   * not answer. */
  notion: boolean | null;
  todoist: boolean | null;
  /** Orca's default agent; null: none; undefined: Orca did not say. */
  defaultAgent: string | null | undefined;
}

const agent = (command: string): Next => ({ command, by: 'agent' });
const person = (command: string): Next => ({ command, by: 'person' });
const LOCKED = 'the Keychain did not answer (is the login keychain locked?)';

export function setupSteps(f: Facts): Step[] {
  return [
    requirements(f),
    google(f),
    notionConnection(f),
    // Its boards are a step once Notion is connected: before, it would repeat the connection's.
    ...(f.notion === true ? [notionBoards(f)] : []),
    todoist(f),
    launch(f),
    bot(f),
  ];
}

/**
 * What to run next: the first missing step, else the first optional one the person has not
 * declined (`skip`). A missing step is never skipped. Null when nothing is left.
 */
export function nextStep(steps: Step[], skip: StepId[] = []): (Next & { step: StepId }) | null {
  const s =
    steps.find((x) => x.state === 'missing') ??
    steps.find((x) => x.state === 'optional' && !skip.includes(x.id));
  return s?.next ? { step: s.id, ...s.next } : null;
}

function requirements(f: Facts): Step {
  const failing = f.checks.filter((c) => !c.ok);
  const first = failing[0];
  return first
    ? {
        id: 'requirements',
        state: 'missing',
        detail: failing.map((c) => `${c.id}: ${c.detail}`).join('; '),
        next: person(first.fix ?? ''),
        checks: f.checks,
      }
    : { id: 'requirements', state: 'done', detail: 'all met', next: null, checks: f.checks };
}

function google(f: Facts): Step {
  const { calendars, mail } = f.settings;
  const named = [...new Set([...calendars, ...mail].map((c) => c.account.toLowerCase()))];
  if (f.accounts === null)
    return {
      id: 'google',
      state: named.length ? 'missing' : 'optional',
      detail: 'Orca did not list its Google accounts',
      next: person('orca google status'),
    };
  const connected = new Set(
    f.accounts.filter((a) => a.status === 'connected').map((a) => a.account.toLowerCase()),
  );
  const absent = named.filter((a) => !connected.has(a));
  if (absent.length)
    return {
      id: 'google',
      state: 'missing',
      detail: `the settings name ${absent.join(', ')}, which Orca does not have connected`,
      next: person('orca google connect'),
    };
  if (named.length)
    return {
      id: 'google',
      state: 'done',
      detail: `${calendars.length} calendar(s), ${mail.length} mail account(s)`,
      next: null,
    };
  return {
    id: 'google',
    state: 'optional',
    detail: connected.size
      ? 'no calendar or mail account in the settings yet'
      : 'Orca has no Google account connected',
    next: connected.size ? agent('cockpit setup google') : person('orca google connect'),
  };
}

function notionConnection(f: Facts): Step {
  if (f.notion === true)
    return { id: 'notion-connection', state: 'done', detail: 'connected', next: null };
  if (f.notion === null)
    return {
      id: 'notion-connection',
      state: 'missing',
      detail: LOCKED,
      next: person('cockpit notion status'),
    };
  return {
    id: 'notion-connection',
    state: f.settings.tasks.length ? 'missing' : 'optional',
    detail: f.settings.tasks.length
      ? 'the settings name boards, but Notion is not connected'
      : "not connected (README's Notion section: `--internal` for an internal integration's token)",
    next: person('cockpit notion connect'),
  };
}

function notionBoards(f: Facts): Step {
  const n = f.settings.tasks.length;
  return n
    ? {
        id: 'notion-boards',
        state: 'done',
        detail: `${n} board(s); \`cockpit setup notion\` says which names it finds on each`,
        next: null,
      }
    : {
        id: 'notion-boards',
        state: 'optional',
        detail: 'no board in the settings yet',
        next: agent('cockpit setup notion'),
      };
}

function todoist(f: Facts): Step {
  if (f.todoist === true) return { id: 'todoist', state: 'done', detail: 'connected', next: null };
  if (f.todoist === null)
    return {
      id: 'todoist',
      state: 'missing',
      detail: LOCKED,
      next: person('cockpit todoist status'),
    };
  return {
    id: 'todoist',
    state: 'optional',
    detail: 'not connected (for Personal tasks)',
    next: person('cockpit todoist connect'),
  };
}

function launch(f: Facts): Step {
  const { command } = f.settings.launch;
  if (command)
    return {
      id: 'launch',
      state: 'done',
      detail: `launch.command: ${command.join(' ')}`,
      next: null,
    };
  if (f.defaultAgent)
    return {
      id: 'launch',
      state: 'done',
      detail: `Orca's default agent, ${f.defaultAgent}`,
      next: null,
    };
  return {
    id: 'launch',
    state: 'optional',
    detail:
      f.defaultAgent === null
        ? "Orca names no default agent: choose one in Orca's Settings → Agents, or set a launcher"
        : 'Orca did not say which agent is its default',
    next: agent('cockpit setup launch'),
  };
}

function bot(f: Facts): Step {
  const { name, wake } = f.settings.bot;
  if (wake)
    return { id: 'bot', state: 'done', detail: `${name}, woken by ${wake.join(' ')}`, next: null };
  return {
    id: 'bot',
    state: 'optional',
    detail:
      "no bot: the message box and Mail's → Todoist need one (INSTALL.md's step 6, bot/SETUP.md)",
    next: agent('cockpit setup bot --name <bot> --automation <id>'),
  };
}
