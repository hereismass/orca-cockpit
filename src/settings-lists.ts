import {
  ACTION_INPUT_NAME,
  ACTION_INPUT_VALUE,
  ACTION_LABEL_MAX,
  ACTION_PROJECT,
  DEFAULT_HOLD_MINUTES,
  MAX_HOLD_MINUTES,
  type WorkAction,
  type WorkflowAction,
  workflowArgs,
} from './action-rule.js';
import { DEFAULT_EFFORT, EFFORTS, launchWords, MODEL_ID } from './launch-rule.js';
import { httpUrl } from './link-rule.js';
import { DEFAULT_MAIL_RULE, MAIL_RULES, type MailRule } from './mail-rule.js';
import { NOTION_ID, notionId } from './notion/query.js';
import type {
  BoardNameKey,
  CalendarSetting,
  MailSetting,
  Settings,
  TaskSetting,
} from './settings.js';
import { WORK_REPO } from './start-work-rule.js';
import { controlCharacter } from './terminal-prompt-rule.js';

/**
 * The settings file's lists (`actions`, `launch`, `calendars`, `mail`, `tasks`) and the checks
 * every part of the file shares. `parseSettings` (`settings.ts`) reads the file and calls these.
 */

const MAX_REVIEW_PROMPT = 8000;
const MAX_LAUNCH_WORDS = 20;
const MAX_LAUNCH_MODELS = 10;
/** More calendars than this is refused: each one is a call to Google at every sync. */
const MAX_CALENDARS = 10;

/** More mail accounts than this is refused: each one is a search at every sync. */
const MAX_MAIL_ACCOUNTS = 5;

/** More work actions than this is refused: they are one line of buttons. */
const MAX_ACTIONS = 6;

/** More task databases than this is refused: each one is a few requests to Notion at every sync. */
const MAX_TASK_DATABASES = 10;
const MAX_TASK_LABEL = 20;

/** The `tasks` keys that name a property or a status of the board. */
export const BOARD_NAME_KEYS = [
  'assignee',
  'prLink',
  'prNumber',
  'project',
  'ready',
  'inProgress',
  'review',
  'done',
] as const;

/** One part of the settings file failing its check: why, naming its key. */
export class Refused extends Error {}
export const bad = (why: string) => new Refused(why);

/**
 * Runs `read`; when it refuses, says why in the settings' warnings and goes on: what `read` did
 * not set stays out.
 */
export type Skip = (read: () => void) => void;

/**
 * A name from the file, as a warning repeats it: quoted, and cut, as it may be anything pasted
 * there (a token as a key), and the warnings go to the panel, the log and `--json`.
 */
export function keyName(prefix: string, name: string): string {
  return JSON.stringify(prefix + (name.length > 40 ? `${name.slice(0, 40)}…` : name));
}

/** A prompt the settings give an agent: what `review.prompt` and `start.prompt` may be. */
export function promptError(v: unknown, max = MAX_REVIEW_PROMPT): string | null {
  if (typeof v !== 'string' || !v.trim()) return 'must be a non-empty string';
  if (v.length > max) return `is longer than ${max} characters`;
  const why = controlCharacter(v);
  return why ? `holds ${why}` : null;
}

/**
 * Three kinds, none of which runs a command the file names: any agent running as the owner can
 * write this file, and such a button would turn that write into code run on the owner's click.
 */
export function parseActions(raw: unknown, models: string[], skip: Skip): WorkAction[] {
  if (!Array.isArray(raw))
    throw bad(
      '"actions" must be a list like [{ "kind": "workflow", "label": "Release", "repository": "acme/widgets", "workflow": "release.yml", "ref": "main", "inputs": { "bump": "patch" } }]',
    );
  if (raw.length > MAX_ACTIONS) throw bad(`"actions" holds more than ${MAX_ACTIONS}`);
  const out: WorkAction[] = [];
  const entry = (a: unknown, i: number) => {
    const at = `"actions[${i}]`;
    if (!isObject(a)) throw bad(`${at}" must be an object`);
    const label = typeof a.label === 'string' ? a.label.trim() : '';
    if (!label || [...label].length > ACTION_LABEL_MAX || unsafeLabel(label))
      throw bad(
        `${at}.label" must be a short name, at most ${ACTION_LABEL_MAX} characters, no control characters`,
      );
    if (out.some((o) => o.label.toLowerCase() === label.toLowerCase()))
      throw bad(`${at}" has the same label as an earlier one`);
    if (a.kind === 'agent') {
      unknownKeys(
        a,
        ['kind', 'label', 'project', 'prompt', 'model', 'effort'],
        `actions[${i}].`,
        bad,
      );
      if (typeof a.project !== 'string' || !ACTION_PROJECT.test(a.project))
        throw bad(`${at}.project" must be an Orca project's name, e.g. "widgets"`);
      const why = promptError(a.prompt);
      if (why) throw bad(`${at}.prompt" ${why}`);
      const model = a.model ?? null;
      const effort = a.effort ?? (model === null ? null : DEFAULT_EFFORT);
      if (model !== null && (typeof model !== 'string' || !models.includes(model)))
        throw bad(`${at}.model" must be one of "launch.models" (\`cockpit setup launch --model\`)`);
      if (effort !== null && (model === null || !(EFFORTS as readonly unknown[]).includes(effort)))
        throw bad(`${at}.effort" goes with a model, and is one of ${EFFORTS.join(', ')}`);
      out.push({
        kind: 'agent',
        label,
        project: a.project,
        prompt: a.prompt as string,
        model: model === null ? null : { id: model as string, effort: effort as string },
      });
    } else if (a.kind === 'workflow') {
      unknownKeys(
        a,
        ['kind', 'label', 'repository', 'workflow', 'ref', 'inputs', 'hold', 'showRelease'],
        `actions[${i}].`,
        bad,
      );
      const inputs = a.inputs ?? {};
      if (!isObject(inputs)) throw bad(`${at}.inputs" must be an object like { "bump": "patch" }`);
      for (const [k, v] of Object.entries(inputs))
        if (!ACTION_INPUT_NAME.test(k) || typeof v !== 'string' || !ACTION_INPUT_VALUE.test(v))
          throw bad(
            `${at}.inputs" has ${keyName('', k)}: a name must be letters, digits, "_" and "-", and its value text in quotes, at most 200 characters, with no control or line-break character`,
          );
      const hold = a.hold ?? DEFAULT_HOLD_MINUTES;
      const action = { ...a, kind: 'workflow', label, inputs, hold } as WorkflowAction;
      // The command's own check (`workflowArgs`), so the settings refuse what it would.
      if (
        ![a.repository, a.workflow, a.ref].every((v) => typeof v === 'string') ||
        !workflowArgs(action)
      )
        throw bad(
          `${at}" must have a "repository" ("owner/name"), a "workflow" file ("release.yml") and a branch "ref" ("main"): letters, digits, ".", "_", "/" and "-", starting with a letter or digit`,
        );
      if (!Number.isInteger(hold) || (hold as number) < 0 || (hold as number) > MAX_HOLD_MINUTES)
        throw bad(`${at}.hold" must be a whole number of minutes from 0 to ${MAX_HOLD_MINUTES}`);
      if (a.showRelease !== undefined && typeof a.showRelease !== 'boolean')
        throw bad(`${at}.showRelease" must be true or false`);
      out.push({
        ...action,
        inputs: { ...(inputs as Record<string, string>) },
        showRelease: a.showRelease === true,
      });
    } else if (a.kind === 'link') {
      unknownKeys(a, ['kind', 'label', 'url'], `actions[${i}].`, bad);
      const url = httpUrl(a.url);
      if (!url?.startsWith('https://'))
        throw bad(`${at}.url" must be an https address, e.g. "https://example.com/dashboard"`);
      out.push({ kind: 'link', label, url });
    } else throw bad(`${at}.kind" must be "agent", "workflow" or "link"`);
  };
  raw.forEach((a, i) => {
    skip(() => entry(a, i));
  });
  return out;
}

export function parseLaunch(raw: unknown, defaults: Settings['launch']): Settings['launch'] {
  if (!isObject(raw)) throw bad('"launch" must be an object');
  unknownKeys(raw, ['command', 'models'], 'launch.', bad);
  const out = { ...defaults };
  if (raw.command !== undefined && raw.command !== null) {
    const words = raw.command;
    if (
      !Array.isArray(words) ||
      words.length === 0 ||
      words.length > MAX_LAUNCH_WORDS ||
      !words.every((w) => typeof w === 'string') ||
      !launchWords(words as string[])
    )
      throw bad(
        `"launch.command" must be the launcher as a list of at most ${MAX_LAUNCH_WORDS} words of letters, digits, ".", "_", "/" and "-", the first not a flag, e.g. ["my-launcher", "new"]`,
      );
    out.command = words as string[];
  }
  if (raw.models !== undefined && raw.models !== null) {
    const models = raw.models;
    if (
      !Array.isArray(models) ||
      models.length > MAX_LAUNCH_MODELS ||
      !models.every((m) => typeof m === 'string' && MODEL_ID.test(m)) ||
      new Set(models).size !== models.length
    )
      throw bad(
        `"launch.models" must be a list of at most ${MAX_LAUNCH_MODELS} different model ids like "openai/gpt-6.2-sol" or "gpt-6.2-sol"`,
      );
    out.models = models as string[];
  }
  return out;
}

/** A Google account's address, and never something `orca` could read as a flag. */
function isAccount(account: string): boolean {
  return /^[^\s@-][^\s@]*@[^\s@]+$/.test(account) && account.length <= 254;
}

export function parseMail(raw: unknown, skip: Skip): MailSetting[] {
  if (!Array.isArray(raw)) {
    throw bad('"mail" must be a list like [{ "account": "work@example.com", "kind": "work" }]');
  }
  if (raw.length > MAX_MAIL_ACCOUNTS) throw bad(`"mail" holds more than ${MAX_MAIL_ACCOUNTS}`);
  const out: MailSetting[] = [];
  const entry = (m: unknown, i: number) => {
    const at = `"mail[${i}]`;
    if (!isObject(m)) throw bad(`${at}" must be an object`);
    unknownKeys(m, ['account', 'kind', 'rule'], `mail[${i}].`, bad);
    const account = typeof m.account === 'string' ? m.account.trim() : '';
    if (!isAccount(account)) {
      throw bad(`${at}.account" must be a Google account's address, e.g. "work@example.com"`);
    }
    if (m.kind !== 'work' && m.kind !== 'personal') {
      throw bad(`${at}.kind" must be "work" or "personal"`);
    }
    const rule = m.rule ?? DEFAULT_MAIL_RULE;
    if (!MAIL_RULES.includes(rule as MailRule)) {
      throw bad(`${at}.rule" must be ${MAIL_RULES.map((r) => `"${r}"`).join(' or ')}`);
    }
    if (out.some((o) => o.account.toLowerCase() === account.toLowerCase())) {
      throw bad(`${at}" names the same account as an earlier one`);
    }
    out.push({
      account,
      kind: m.kind,
      rule: rule as MailRule,
    });
  };
  raw.forEach((m, i) => {
    skip(() => entry(m, i));
  });
  return out;
}

export function parseTasks(raw: unknown, skip: Skip): TaskSetting[] {
  if (!Array.isArray(raw)) {
    throw bad(
      '"tasks" must be a list like [{ "dataSource": "<id from cockpit notion describe>", "label": "Tasks", "kind": "work" }]',
    );
  }
  if (raw.length > MAX_TASK_DATABASES) throw bad(`"tasks" holds more than ${MAX_TASK_DATABASES}`);
  const out: TaskSetting[] = [];
  const entry = (t: unknown, i: number) => {
    const at = `"tasks[${i}]`;
    if (!isObject(t)) throw bad(`${at}" must be an object`);
    unknownKeys(
      t,
      ['dataSource', 'label', 'kind', 'repository', ...BOARD_NAME_KEYS],
      `tasks[${i}].`,
      bad,
    );
    const id = typeof t.dataSource === 'string' ? t.dataSource.trim() : '';
    if (!NOTION_ID.test(id)) {
      throw bad(
        `${at}.dataSource" must be a data source id as \`cockpit notion describe\` prints it (32 hex digits)`,
      );
    }
    const label = typeof t.label === 'string' ? t.label.trim() : '';
    if (!label || [...label].length > MAX_TASK_LABEL || unsafeLabel(label)) {
      throw bad(
        `${at}.label" must be a short name, at most ${MAX_TASK_LABEL} characters, no control characters`,
      );
    }
    if (t.kind !== 'work' && t.kind !== 'personal') {
      throw bad(`${at}.kind" must be "work" or "personal"`);
    }
    const dataSource = notionId(id);
    if (out.some((o) => o.dataSource === dataSource)) {
      throw bad(`${at}" names the same data source as an earlier one`);
    }
    const names: Pick<TaskSetting, BoardNameKey> = {};
    if (t.prLink === false) names.prLink = false;
    for (const key of BOARD_NAME_KEYS) {
      const name = t[key];
      if (name === undefined || (key === 'prLink' && name === false)) continue;
      if (
        typeof name !== 'string' ||
        !name.trim() ||
        name.length > MAX_BOARD_NAME ||
        unsafeLabel(name)
      )
        throw bad(
          `${at}.${key}" must be the name of the board's property or status, as \`cockpit notion describe\` lists it${key === 'prLink' ? ', or false for a board with no pull request link' : ''}`,
        );
      names[key] = name;
    }
    const repository = t.repository;
    if (repository !== undefined && (typeof repository !== 'string' || !WORK_REPO.test(repository)))
      throw bad(`${at}.repository" must be a GitHub repository as "owner/name" ("acme/widgets")`);
    out.push({
      dataSource,
      label,
      kind: t.kind,
      ...(repository !== undefined && { repository }),
      ...names,
    });
  };
  raw.forEach((t, i) => {
    skip(() => entry(t, i));
  });
  return out;
}

/** Notion's names are short; this only keeps a typo from becoming a page of text. */
const MAX_BOARD_NAME = 100;

export function unsafeLabel(label: string): boolean {
  return [...label].some((c) => {
    const code = c.codePointAt(0) as number;
    return code < 0x20 || (code >= 0x7f && code <= 0x9f);
  });
}

export function parseCalendars(raw: unknown, skip: Skip): CalendarSetting[] {
  if (!Array.isArray(raw)) {
    throw bad(
      '"calendars" must be a list like [{ "account": "work@example.com", "kind": "work" }]',
    );
  }
  if (raw.length > MAX_CALENDARS) throw bad(`"calendars" holds more than ${MAX_CALENDARS}`);
  const out: CalendarSetting[] = [];
  const entry = (c: unknown, i: number) => {
    const at = `"calendars[${i}]`;
    if (!isObject(c)) throw bad(`${at}" must be an object`);
    unknownKeys(c, ['account', 'calendar', 'kind'], `calendars[${i}].`, bad);
    const account = typeof c.account === 'string' ? c.account.trim() : '';
    if (!isAccount(account)) {
      throw bad(`${at}.account" must be a Google account's address, e.g. "work@example.com"`);
    }
    let calendar: string | null = null;
    if (c.calendar !== undefined && c.calendar !== null) {
      calendar = typeof c.calendar === 'string' ? c.calendar.trim() : '';
      if (!calendar || calendar.startsWith('-') || calendar.length > 254) {
        throw bad(
          `${at}.calendar" must be a calendar's id or name, or left out for the account's main calendar`,
        );
      }
    }
    if (c.kind !== 'work' && c.kind !== 'personal') {
      throw bad(`${at}.kind" must be "work" or "personal"`);
    }
    const same = out.find(
      (o) =>
        o.account.toLowerCase() === account.toLowerCase() &&
        (o.calendar ?? '').toLowerCase() === (calendar ?? '').toLowerCase(),
    );
    if (same) throw bad(`${at}" names the same calendar as an earlier one`);
    out.push({ account, calendar, kind: c.kind });
  };
  raw.forEach((c, i) => {
    skip(() => entry(c, i));
  });
  return out;
}

const MAX_BOT_NAME = 40;

/** An Orca bot's name, as the panel shows it; `key` names the setting in the refusal. */
export function botName(v: unknown, key: string): string {
  if (typeof v !== 'string' || !v.trim()) throw bad(`"${key}" must be a non-empty string`);
  if ([...v.trim()].length > MAX_BOT_NAME)
    throw bad(`"${key}" is longer than ${MAX_BOT_NAME} characters`);
  return v.trim();
}

export function isObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

export function unknownKeys(
  obj: Record<string, unknown>,
  known: string[],
  prefix: string,
  bad: (why: string) => Error,
): void {
  const extra = Object.keys(obj).filter((k) => !known.includes(k));
  if (extra.length) {
    throw bad(
      `unknown setting ${extra.map((k) => keyName(prefix, k)).join(', ')}; known: ${known.map((k) => `"${prefix}${k}"`).join(', ')}`,
    );
  }
}
