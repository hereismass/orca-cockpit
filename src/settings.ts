import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { WorkAction } from './action-rule.js';
import { browserPort } from './browser-rule.js';
import { parseDuration } from './lib/time.js';
import type { MailRule } from './mail-rule.js';
import {
  type BOARD_NAME_KEYS,
  bad,
  botName,
  isObject,
  keyName,
  parseActions,
  parseCalendars,
  parseLaunch,
  parseMail,
  parseTasks,
  promptError,
  Refused,
  type Skip,
  unknownKeys,
} from './settings-lists.js';
import { parseTodoist } from './settings-todoist.js';
import { START_PROMPT_MAX, WORK_PROMPT } from './start-work-rule.js';
import { storePath } from './store/path.js';
import { parseWorkingHours, WORKING_HOURS_EXAMPLE, type WorkingHours } from './working-hours.js';

/**
 * A small settings file next to the store (`settings.json`, or `$COCKPIT_SETTINGS`). It is
 * optional: without it, everything has a default. The Orca plugin's worker reads it when it
 * starts, so a change takes effect at its next start (`orca plugin restart local.cockpit`).
 *
 * ```json
 * {
 *   "syncEvery": "10m",
 *   "sync": { "orca-workspaces": "1m", "notion-tasks": "15m" },
 *   "bot": { "name": "My bot", "wake": ["orca", "automations", "run", "<id>"], "wakeTimeout": "30s" },
 *   "review": { "prompt": "Can you do a review of ... {url}? ..." },
 *   "start": { "prompt": "Read the linked ticket. ..." },
 *   "launch": { "command": ["my-launcher", "new"], "models": ["openai/gpt-6.2-sol"] },
 *   "calendars": [
 *     { "account": "work@example.com", "kind": "work" },
 *     { "account": "me@example.com", "calendar": "Family", "kind": "personal" }
 *   ],
 *   "mail": [
 *     { "account": "work@example.com", "kind": "work", "rule": "primary" },
 *     { "account": "me@example.com", "kind": "personal" }
 *   ],
 *   "tasks": [
 *     { "dataSource": "<Notion data source id>", "label": "Tasks", "kind": "work", "done": "Done",
 *       "repository": "acme/widgets" }
 *   ],
 *   "workingHours": { "days": ["mon", "tue", "wed", "thu", "fri"], "start": "08:00", "end": "19:00" },
 *   "actions": [
 *     { "kind": "agent", "label": "Weekly update", "project": "widgets", "prompt": "..." },
 *     { "kind": "workflow", "label": "Release", "repository": "acme/widgets",
 *       "workflow": "release.yml", "ref": "main", "inputs": { "bump": "patch" }, "showRelease": true },
 *     { "kind": "link", "label": "Status", "url": "https://example.com/status" }
 *   ],
 *   "todoist": { "sortLabels": ["urgent", "short"], "chat": { "bot": "My bot", "automation": "<id>" } },
 *   "reuseChromeTabs": true,
 *   "browser": { "port": 4280 }
 * }
 * ```
 */

export const DEFAULT_BOT_NAME = 'Bot';
/** The worker's timed full sync: GitHub's pull requests, then Orca's workspaces; the calendars too. */
export const DEFAULT_SYNC_EVERY_MS = 10 * 60_000;
/** A shorter interval than this is refused (`0` turns the timed sync off). */
export const MIN_SYNC_EVERY_MS = 10_000;
/**
 * The sources `sync` may time, with the shortest timing each takes. A minute for the services
 * (each sync is several requests, and GitHub, Google, Notion and Todoist limit how many an hour);
 * 30 seconds for Orca's workspaces, read on the Mac, as `orca worktree ps` costs Orca itself.
 */
export const SYNC_FLOOR_MS: Readonly<Record<string, number>> = {
  'github-prs': 60_000,
  'orca-workspaces': 30_000,
  'google-calendar': 60_000,
  gmail: 60_000,
  'notion-tasks': 60_000,
  'todoist-tasks': 60_000,
};
/** A source's timing in `sync` is at most this: a source read less often reads as late anyway. */
const MAX_SYNC_MS = 24 * 3_600_000;
export const DEFAULT_WAKE_TIMEOUT_MS = 30_000;

/** What the Review action asks the agent; `{url}` becomes the pull request's link. */
export const DEFAULT_REVIEW_PROMPT = [
  'Can you do a review of this branch and the pull request associated with it, {url}? Be thorough.',
  'If this repository has a review skill or command, use it.',
  'Review only: do not push, comment or change anything on GitHub.',
  'End with your findings ordered from most to least serious, each with its file and line, and say what you ran and what you could not check.',
].join('\n');
/** The placeholder in the review prompt for the pull request's link. */
export const URL_PLACEHOLDER = '{url}';

/** Whether a calendar's events (or an account's mail) are the owner's work or their personal life. */
export type CalendarKind = 'work' | 'personal';

/** One Google calendar the Agenda shows, read through Orca (`orca calendar list`). */
export interface CalendarSetting {
  /** The Google account, as connected in Orca (`orca google status`). */
  account: string;
  /** The calendar's id or name (`orca calendar list --calendars`); null: the account's main one. */
  calendar: string | null;
  kind: CalendarKind;
}

/** One Gmail account whose unread mail the panel lists, read through Orca. */
export interface MailSetting {
  /** The Google account, as connected in Orca (`orca google status`). */
  account: string;
  kind: CalendarKind;
  /**
   * Which unread inbox mail: Gmail's Primary tab (the default) or its important marker.
   */
  rule: MailRule;
}

/** One Notion task database whose open tasks assigned to the owner "My work" lists. */
export interface TaskSetting {
  /** Its data source id, as `cockpit notion describe` prints it (lower case, with dashes). */
  dataSource: string;
  /** A short name shown on each of its tasks ("Atlas"). */
  label: string;
  kind: CalendarKind;
  /**
   * The board's status for a done ticket, when it has several Complete ones
   * (`board-statuses.ts`), set with `cockpit setup notion --name done=`; without it, no done
   * suggestion there.
   */
  done?: string;
  /** Its GitHub repository (`owner/name`): Start work's default, and Add ticket's board for work
   * there. Without it, neither guesses one. */
  repository?: string;
  /**
   * The board's own names for what cockpit reads and writes, when not the defaults
   * (`board-names.ts`, `board-statuses.ts`): its people property for the assignee, its pull
   * request link (a relation or url), the number property of the pull requests database that
   * relation leads to, its project relation, and its statuses for a ticket ready for dev, in
   * progress and in review. `prLink: false`: the board has no pull request link, as the owner
   * says; the only way cockpit takes a board to have none (Notion can hide a relation).
   */
  assignee?: string;
  prLink?: string | false;
  prNumber?: string;
  project?: string;
  ready?: string;
  inProgress?: string;
  review?: string;
}

export type BoardNameKey = (typeof BOARD_NAME_KEYS)[number];

export interface Settings {
  /** Where they were read from; null when there is no file. */
  path: string | null;
  /** The worker's timed full sync, in milliseconds; 0: no timed sync at all. */
  syncEveryMs: number;
  /** A source's own timer, in milliseconds, by collector name; a source not named: `syncEveryMs`. */
  sync: Record<string, number>;
  bot: {
    /** Shown in the panel. */
    name: string;
    /** The command that wakes the bot, as an argument array; null when not set. */
    wake: string[] | null;
    wakeTimeoutMs: number;
  };
  /** What the panel's Review action asks the agent in the new workspace. */
  review: {
    /** May hold `{url}`, replaced by the pull request's link. */
    prompt: string;
  };
  /** What Start work proposes to ask the agent, after the ticket's link; editable per launch. */
  start: { prompt: string };
  /**
   * How Start work, Review and agent actions start the agent (`src/dashboard/launch.ts`): the
   * launcher's words, run in a terminal with the model and prompt added; null, Orca's launch of
   * its default agent. And the models Start work offers; empty, no model picker.
   */
  launch: { command: string[] | null; models: string[] };
  /** The calendars the Agenda shows; empty: no Agenda, and the calendar collector reads nothing. */
  calendars: CalendarSetting[];
  /** The Gmail accounts the Mail section lists; empty: no Mail section, and nothing is read. */
  mail: MailSetting[];
  /** The Notion task databases My work reads; empty: no tasks, and Notion is not asked. */
  tasks: TaskSetting[];
  /** Null: only the panel's toggle pauses the plugin's timers. `cockpit sync` ignores it. */
  workingHours: WorkingHours | null;
  /** The panel's line of work action buttons; empty: no line. */
  actions: WorkAction[];
  /**
   * Personal tasks: on one day, the tasks with these labels first, in this order (any case),
   * instead of Todoist's priority; empty: the priority. `chat`: the bot whose automation starts a
   * new chat about a task (its Chat button); null, no button.
   */
  todoist: { sortLabels: string[]; chat: { bot: string; automation: string } | null };
  /**
   * A mail opens in the account's Gmail tab in Chrome, or its Chrome profile (`open.ts`); off,
   * in the default browser. Off unless the owner opts in: reusing a tab needs macOS to let Orca
   * control Chrome, which lets Orca read and act on every Chrome tab.
   */
  reuseChromeTabs: boolean;
  /**
   * The browser page (`src/dashboard/browser-page.ts`): the worker serves the panel on
   * 127.0.0.1 at this port, for a browser paired from the panel. Null, the default: no listener.
   */
  browser: { port: number } | null;
  /**
   * The parts of the file that fail their check, one line each saying which and why. Each is
   * ignored, at its default, and the rest of the file holds (`parseSettings`).
   */
  warnings: string[];
  /**
   * The keys with an ignored part (the key, or an entry of its list). An ignored `launch` stops
   * agent launches rather than fall back to Orca's default agent; an ignored entry of `calendars`,
   * `mail` or `tasks` keeps the rows of what is not read, as a failed one does.
   */
  ignored: string[];
}

export class SettingsError extends Error {
  constructor(path: string, why: string) {
    super(`settings file ${path}: ${why}`);
    this.name = 'SettingsError';
  }
}

export function settingsPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.COCKPIT_SETTINGS?.trim();
  if (override) return override;
  return join(dirname(storePath(env)), 'settings.json');
}

export function defaultSettings(): Settings {
  return {
    path: null,
    syncEveryMs: DEFAULT_SYNC_EVERY_MS,
    sync: {},
    bot: { name: DEFAULT_BOT_NAME, wake: null, wakeTimeoutMs: DEFAULT_WAKE_TIMEOUT_MS },
    review: { prompt: DEFAULT_REVIEW_PROMPT },
    start: { prompt: WORK_PROMPT },
    launch: { command: null, models: [] },
    calendars: [],
    mail: [],
    tasks: [],
    workingHours: null,
    actions: [],
    todoist: { sortLabels: [], chat: null },
    reuseChromeTabs: false,
    browser: null,
    warnings: [],
    ignored: [],
  };
}

/**
 * Reads the settings file; a missing file gives the defaults, one that is not a JSON object
 * throws saying why, and a bad part of one is left out (`parseSettings`).
 */
export function readSettings(path: string): Settings {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return defaultSettings();
    throw new SettingsError(path, (err as Error).message);
  }
  return parseSettings(text, path);
}

const KEYS = [
  'syncEvery',
  'sync',
  'bot',
  'review',
  'start',
  'launch',
  'calendars',
  'mail',
  'tasks',
  'workingHours',
  'actions',
  'todoist',
  'reuseChromeTabs',
  'browser',
];

/**
 * A file that is not a JSON object throws. In one that is, a key (or one entry of a list) that
 * fails its check is left at its default, or out, and said in `warnings`; the rest holds, as
 * people edit some keys by hand. Never wider than the setting: no `bot` is no wake and no message
 * box, no action no button, and `ignored` stops launches and keeps rows where a default would not.
 */
export function parseSettings(text: string, path: string): Settings {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new SettingsError(path, `not valid JSON (${(err as Error).message})`);
  }
  if (!isObject(raw)) throw new SettingsError(path, 'expected a JSON object');
  const file = raw;
  const s = defaultSettings();
  s.path = path;
  let reading = '';
  const skip: Skip = (read) => {
    try {
      read();
    } catch (err) {
      if (!(err instanceof Refused)) throw err;
      s.warnings.push(err.message);
      if (!s.ignored.includes(reading)) s.ignored.push(reading);
    }
  };
  /** Each part sets `s` only once it has passed: a part refused halfway leaves no trace. */
  const key = (name: string, read: (v: unknown) => void) => {
    const v = file[name];
    reading = name;
    if (v !== undefined && v !== null) skip(() => read(v));
  };
  for (const k of Object.keys(file))
    if (!KEYS.includes(k))
      s.warnings.push(
        `unknown setting ${keyName('', k)}; known: ${KEYS.map((n) => `"${n}"`).join(', ')}`,
      );
  key('syncEvery', (v) => {
    const every = typeof v === 'string' ? v.trim() : null;
    const ms = every === '0' ? 0 : every === null ? null : parseDuration(every);
    if (ms === null || (ms > 0 && ms < MIN_SYNC_EVERY_MS))
      throw bad('"syncEvery" must be a duration of at least 10s like "10m", or "0" for none');
    s.syncEveryMs = ms;
  });
  key('sync', (v) => {
    if (!isObject(v))
      throw bad('"sync" must be an object like { "orca-workspaces": "1m", "notion-tasks": "15m" }');
    // Each source's timing is its own part: a bad one leaves that source at its default.
    for (const [name, value] of Object.entries(v))
      skip(() => {
        unknownKeys({ [name]: value }, Object.keys(SYNC_FLOOR_MS), 'sync.', bad);
        const floor = SYNC_FLOOR_MS[name] ?? 0;
        const ms = typeof value === 'string' ? parseDuration(value) : null;
        if (ms === null || ms < floor || ms > MAX_SYNC_MS)
          throw bad(
            `"sync.${name}" must be a duration from "${floor / 1000}s" to "24h", like "10m"`,
          );
        s.sync[name] = ms;
      });
  });
  key('bot', (bot) => {
    if (!isObject(bot)) throw bad('"bot" must be an object');
    unknownKeys(bot, ['name', 'wake', 'wakeTimeout'], 'bot.', bad);
    const out = { ...s.bot };
    if (bot.name !== undefined && bot.name !== null) out.name = botName(bot.name, 'bot.name');
    if (bot.wake !== undefined && bot.wake !== null) {
      const wake = bot.wake;
      if (
        !Array.isArray(wake) ||
        wake.length === 0 ||
        !wake.every((a) => typeof a === 'string') ||
        !(wake[0] as string).trim()
      ) {
        throw bad(
          '"bot.wake" must be a command as an array of strings, e.g. ["orca", "automations", "run", "<id>"]; it is run without a shell',
        );
      }
      out.wake = wake as string[];
    }
    if (bot.wakeTimeout !== undefined && bot.wakeTimeout !== null) {
      const ms = typeof bot.wakeTimeout === 'string' ? parseDuration(bot.wakeTimeout) : null;
      if (ms === null || ms < 1000 || ms > 10 * 60_000)
        throw bad('"bot.wakeTimeout" must be a duration from "1s" to "10m"');
      out.wakeTimeoutMs = ms;
    }
    s.bot = out;
  });
  key('review', (review) => {
    if (!isObject(review)) throw bad('"review" must be an object');
    unknownKeys(review, ['prompt'], 'review.', bad);
    if (review.prompt !== undefined && review.prompt !== null) {
      const why = promptError(review.prompt);
      if (why) throw bad(`"review.prompt" ${why}`);
      s.review.prompt = review.prompt as string;
    }
  });
  key('start', (start) => {
    if (!isObject(start)) throw bad('"start" must be an object');
    unknownKeys(start, ['prompt'], 'start.', bad);
    if (start.prompt !== undefined && start.prompt !== null) {
      const why = promptError(start.prompt, START_PROMPT_MAX);
      if (why) throw bad(`"start.prompt" ${why}`);
      s.start.prompt = start.prompt as string;
    }
  });
  key('launch', (v) => {
    s.launch = parseLaunch(v, s.launch);
  });
  key('calendars', (v) => {
    s.calendars = parseCalendars(v, skip);
  });
  key('mail', (v) => {
    s.mail = parseMail(v, skip);
  });
  key('tasks', (v) => {
    s.tasks = parseTasks(v, skip);
  });
  key('workingHours', (hours) => {
    if (!isObject(hours))
      throw bad(`"workingHours" must be an object like ${WORKING_HOURS_EXAMPLE}`);
    unknownKeys(hours, ['days', 'start', 'end'], 'workingHours.', bad);
    s.workingHours = parseWorkingHours(hours, bad);
  });
  key('actions', (v) => {
    s.actions = parseActions(v, s.launch.models, skip);
  });
  key('todoist', (v) => {
    s.todoist = parseTodoist(v, skip);
  });
  key('reuseChromeTabs', (v) => {
    if (typeof v !== 'boolean') throw bad('"reuseChromeTabs" must be true or false');
    s.reuseChromeTabs = v;
  });
  key('browser', (browser) => {
    if (!isObject(browser)) throw bad('"browser" must be an object like { "port": 4280 }');
    unknownKeys(browser, ['port'], 'browser.', bad);
    const port = browserPort(browser.port);
    if (port === null) throw bad('"browser.port" must be a whole number from 1024 to 65535');
    s.browser = { port };
  });
  return s;
}
