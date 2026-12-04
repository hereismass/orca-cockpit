import type { Command } from 'commander';
import { BrowserKeys, browserKeysPath, forgetBrowsers } from '../browser-keys.js';
import { DEFAULT_BROWSER_PORT } from '../browser-rule.js';
import type { Runner } from '../lib/exec.js';
import { clean } from '../lib/table.js';
import { NotConnectedError, type NotionDeps } from '../notion/api.js';
import { describeDataSources } from '../notion/data-sources.js';
import { describeBoards } from '../notion/describe-boards.js';
import type { Keychain } from '../notion/keychain.js';
import { readSettings, settingsPath } from '../settings.js';
import { AUTOMATION_ID } from '../settings-todoist.js';
import { type ActionFlags, editActions } from './action.js';
import { checkBotAutomation, editBot, editTaskChat } from './bot.js';
import { type BrowserFlags, editBrowser } from './browser.js';
import { checkRequirements, PLUGIN_KEY } from './check.js';
import {
  CALENDAR_FLAG,
  editGoogle,
  type GoogleFlags,
  listGoogle,
  MAIL_FLAG,
  writesGoogle,
} from './google.js';
import { editLaunch, type LaunchFlags, orcaAgents, writesLaunch } from './launch.js';
import { editBoards, type NotionFlags, writesNotion } from './notion.js';
import { editSettings, type RawSettings, type Written } from './settings-file.js';
import { nextStep, STEP_IDS, type StepId, setupSteps } from './steps.js';

/**
 * `cockpit setup`: a setup a coding agent can drive for the person. Every step takes flags (no
 * question is asked) and can be run again; `status` says what is done and what to run next, the
 * others print JSON for the agent. Setup never asks for or prints a secret: Notion's and
 * Todoist's tokens are the person's to type, at the hidden prompts of `cockpit notion connect`
 * and `cockpit todoist connect` in their own terminal. `status` only looks whether their Keychain
 * items are there; `setup notion` uses Notion's connection to ask Notion, as `describe` does. Its
 * writes go to `settings.json` only (`settings-file.ts`).
 */

const RESTART = `orca plugin restart ${PLUGIN_KEY}`;

export function addSetupCommands(
  program: Command,
  ctx: {
    run: Runner;
    env: NodeJS.ProcessEnv;
    now: () => Date;
    platform: string;
    node: string;
    out: (text: string) => void;
    json: (v: object) => void;
    usage: (message: string) => Error;
    notion: () => NotionDeps;
    todoist: () => Keychain;
  },
): void {
  const { run, env, out } = ctx;
  const path = () => settingsPath(env);
  const check = () => checkRequirements({ run, env, platform: ctx.platform, node: ctx.node });
  const list = (v: string, prev: string[]) => [...prev, v];
  const write = (edit: (raw: RawSettings) => void): Written =>
    editSettings(path(), ctx.now(), edit);
  const written = (w: Written) => ({
    path: w.path,
    changed: w.changed,
    backup: w.backup,
    restart: w.changed ? RESTART : null,
  });
  /** Whether the item is there; null when the Keychain does not answer (locked). */
  const present = (k: Keychain) => k.exists().catch(() => null);

  const setup = program
    .command('setup')
    .description(
      'Set cockpit up, one step at a time, by flags: made for a coding agent to drive (start with `cockpit setup status`)',
    );

  setup
    .command('status')
    .description(
      'Each setup step, done, missing or optional, and the command that comes next; the requirements with how to fix each',
    )
    .option(
      '--skip <step>',
      `an optional step the person declined, passed over for next; one of ${STEP_IDS.join(', ')}`,
      list,
      [],
    )
    .option('--json', 'machine-readable output')
    .action(async (opts: { skip: string[]; json?: boolean }) => {
      const skip = opts.skip.map((s) => {
        if (!(STEP_IDS as readonly string[]).includes(s))
          throw ctx.usage(`--skip: expected one of ${STEP_IDS.join(', ')}, got "${s}"`);
        return s as StepId;
      });
      const { checks, accounts } = await check();
      const settings = readSettings(path());
      const agents = await orcaAgents(run, env);
      const steps = setupSteps({
        checks,
        accounts,
        settings,
        notion: await present(ctx.notion().keychain),
        todoist: await present(ctx.todoist()),
        defaultAgent: agents.agents
          ? (agents.agents.find((a) => a.default)?.id ?? null)
          : undefined,
      });
      const next = nextStep(steps, skip);
      const complete = steps.every((s) => s.state !== 'missing');
      if (opts.json) {
        ctx.json({
          ok: true,
          settings: path(),
          settingsWarnings: settings.warnings,
          complete,
          next,
          steps,
        });
        return;
      }
      for (const s of steps) {
        out(`${s.state.padEnd(8)}  ${s.id}: ${clean(s.detail)}`);
        for (const c of s.checks ?? []) if (c.fix) out(`          fix ${c.id}: ${c.fix}`);
        if (s.next)
          out(`          next: ${s.next.command}${s.next.by === 'person' ? ' (the person)' : ''}`);
      }
      // Once nothing required is missing, an optional step is not pressed as the next one on every
      // run (`--skip` is not remembered): they are named once, as optional.
      const optional = steps.filter((s) => s.state === 'optional' && !skip.includes(s.id));
      if (!complete && next) out(`\nNext: ${next.command}`);
      else if (optional.length)
        out(`\nNothing required left. Optional: ${optional.map((s) => s.id).join(', ')}.`);
      else out('\nNothing left to do.');
      for (const w of settings.warnings) out(`settings file: ignored: ${w}`);
    });

  setup
    .command('google')
    .description(
      "Prints JSON. Without flags, Orca's Google accounts with their calendars, and the settings' calendars and mail; with flags, write them",
    )
    .option(
      '--calendar <spec>',
      `a calendar for the Agenda, ${CALENDAR_FLAG}; once per calendar, replacing the list`,
      list,
      [],
    )
    .option(
      '--mail <spec>',
      `an account for Mail, ${MAIL_FLAG}; once per account, replacing the list`,
      list,
      [],
    )
    .option('--clear-calendars', 'no Agenda')
    .option('--clear-mail', 'no Mail')
    .option(
      '--reuse-chrome-tabs <on|off>',
      "on: a mail opens in the account's Gmail tab in Chrome, once the person lets Orca control Chrome (README's Settings); off: in the default browser",
    )
    .option('--json', 'accepted; it always prints JSON')
    .action(async (opts: GoogleFlags) => {
      if (writesGoogle(opts)) {
        const w = write((raw) => editGoogle(raw, opts, ctx.usage));
        const { calendars, mail, reuseChromeTabs } = w.settings;
        ctx.json({ ok: true, ...written(w), calendars, mail, reuseChromeTabs });
        return;
      }
      const { calendars, mail, reuseChromeTabs, warnings } = readSettings(path());
      const { accounts: orca } = await check();
      if (!orca) throw new Error('Orca did not list its Google accounts; is Orca running?');
      ctx.json({
        ok: true,
        accounts: await listGoogle(run, env, orca),
        calendars,
        mail,
        reuseChromeTabs,
        settingsWarnings: warnings,
      });
    });

  setup
    .command('notion')
    .description(
      "Prints JSON. Without flags, the databases the Notion connection sees and the settings' boards with the names found on each; with flags, add or remove one board",
    )
    .option('--add <data-source-id>', 'add a board, or change the one with this id')
    .option('--remove <data-source-id>', 'remove a board')
    .option('--label <name>', 'with --add: the short name shown on its tasks')
    .option('--kind <kind>', 'with --add: work or personal')
    .option('--repository <owner/name>', 'with --add: its GitHub repository ("" removes it)')
    .option(
      '--name <key=name>',
      "with --add: the board's own name for one key cockpit did not find (prLink=false: no pull request link; key= removes it)",
      list,
      [],
    )
    .option('--json', 'accepted; it always prints JSON')
    .action(async (opts: NotionFlags) => {
      const deps = ctx.notion();
      if (writesNotion(opts)) {
        const w = write((raw) => editBoards(raw, opts, ctx.usage));
        const connected = (await present(deps.keychain)) === true;
        // Written either way: Notion failing now does not undo it, it is said beside it.
        let boards = null;
        let error = null;
        if (connected)
          boards = await describeBoards(deps, w.settings.tasks).catch((e: Error) => {
            error = e.message;
            return null;
          });
        ctx.json({ ok: true, ...written(w), connected, boards, error });
        return;
      }
      if (!(await deps.keychain.exists())) throw new NotConnectedError();
      const { tasks, warnings } = readSettings(path());
      const dataSources = (await describeDataSources(deps)).map((d) => ({
        dataSourceId: d.dataSourceId,
        title: d.title,
      }));
      ctx.json({
        ok: true,
        dataSources,
        boards: await describeBoards(deps, tasks),
        settingsWarnings: warnings,
      });
    });

  setup
    .command('launch')
    .description(
      "Prints JSON. Without flags, Orca's default agent (what cockpit launches with no launch.command) and the launch settings; with flags, set or clear them",
    )
    .option('--command <words>', 'your launcher, as words separated by spaces ("my-launcher new")')
    .option('--clear-command', "use Orca's default agent")
    .option(
      '--model <id>',
      'a model Start work offers; once per model, replacing the list',
      list,
      [],
    )
    .option('--clear-models', 'no model choice')
    .option('--json', 'accepted; it always prints JSON')
    .action(async (opts: LaunchFlags) => {
      if (writesLaunch(opts)) {
        const w = write((raw) => editLaunch(raw, opts, ctx.usage));
        ctx.json({ ok: true, ...written(w), launch: w.settings.launch });
        return;
      }
      const { launch, warnings } = readSettings(path());
      const { agents, error } = await orcaAgents(run, env);
      const defaultAgent = agents?.find((a) => a.default)?.id ?? null;
      ctx.json({ ok: true, agents, defaultAgent, error, launch, settingsWarnings: warnings });
    });

  setup
    .command('action')
    .description(
      "Prints JSON. Without flags, the settings' work actions; with flags, add or remove one",
    )
    .option('--add <kind>', 'add an action of this kind: agent, workflow or link')
    .option('--remove <label>', 'remove the action with this label')
    .option('--label <label>', "with --add: the button's label, not one the settings have already")
    .option('--project <name>', 'agent: the Orca project whose main checkout it runs in')
    .option('--prompt <text>', "agent: the agent's prompt")
    .option('--model <id>', 'agent: one of launch.models (else the agent’s default)')
    .option(
      '--effort <effort>',
      'agent, with --model: low, medium, high (the default), xhigh or max',
    )
    .option('--repository <owner/name>', 'workflow: its GitHub repository')
    .option('--workflow <file>', 'workflow: its file in .github/workflows ("release.yml")')
    .option('--ref <branch>', 'workflow: the branch it runs on')
    .option('--input <name=value>', 'workflow: a fixed input; once per input', list, [])
    .option('--hold <minutes>', 'workflow: how long the button stays off after a run, 0 to 60 (10)')
    .option('--show-release', "workflow: show the repository's latest release beside the button")
    .option('--url <https-url>', 'link: the page it opens')
    .option('--json', 'accepted; it always prints JSON')
    .action(({ json: _, ...flags }: ActionFlags & { json?: boolean }) => {
      // Any flag writes, or is refused saying why: never a listing in its place.
      if (Object.values(flags).some((v) => (Array.isArray(v) ? v.length : v !== undefined))) {
        const w = write((raw) => editActions(raw, flags, ctx.usage));
        ctx.json({ ok: true, ...written(w), actions: w.settings.actions });
        return;
      }
      const { actions, warnings } = readSettings(path());
      ctx.json({ ok: true, actions, settingsWarnings: warnings });
    });

  setup
    .command('browser')
    .description(
      'Prints JSON. Without arguments, whether the browser page is on, its port and how many browsers are paired; on or off turns it on or off; --forget unpairs every browser',
    )
    .argument('[state]', 'on or off')
    .option('--port <n>', `with on: the port on 127.0.0.1, from 1024 (${DEFAULT_BROWSER_PORT})`)
    .option('--forget', 'unpair every browser: each is paired again from the panel')
    .option('--json', 'accepted; it always prints JSON')
    .action((state: string | undefined, opts: BrowserFlags) => {
      if (state !== undefined && state !== 'on' && state !== 'off')
        throw ctx.usage(`expected on or off, got "${state}"`);
      if (state === undefined && opts.port !== undefined) throw ctx.usage('--port goes with on');
      const keysPath = browserKeysPath(env);
      const forgotten = opts.forget ? forgetBrowsers(keysPath) : false;
      const w = state ? write((raw) => editBrowser(raw, state, opts, ctx.usage)) : null;
      const { browser, warnings } = w?.settings ?? readSettings(path());
      const keys = new BrowserKeys(keysPath);
      ctx.json({
        ok: true,
        ...(w ? written(w) : { path: path(), changed: false, backup: null, restart: null }),
        browser,
        url: browser ? `http://127.0.0.1:${browser.port}/` : null,
        paired: keys.count(),
        // Why none is paired although the file is there (a link, readable by others), or null.
        keysProblem: keys.problem(),
        forgotten,
        ...(w ? {} : { settingsWarnings: warnings }),
      });
    });

  setup
    .command('bot')
    .description(
      "Prints JSON. Links the bot: bot.wake becomes `orca automations run <id>`; with --task-chat, Personal tasks' Chat button runs that one. Each only once Orca lists the automation as the bot's own (bot/SETUP.md has the bot run it)",
    )
    .requiredOption('--name <name>', "the bot's name in Orca, shown in the panel")
    .option('--automation <id>', "the bot's automation that wakes it for the message box")
    .option('--task-chat <id>', "the bot's automation that starts a new chat about a personal task")
    .option('--json', 'accepted; it always prints JSON')
    .action(async (opts: { name: string; automation?: string; taskChat?: string }) => {
      const ids = { '--automation': opts.automation, '--task-chat': opts.taskChat };
      if (!opts.automation && !opts.taskChat)
        throw ctx.usage('expected --automation <id>, --task-chat <id>, or both');
      for (const [flag, id] of Object.entries(ids))
        if (id !== undefined && !AUTOMATION_ID.test(id))
          throw ctx.usage(`${flag}: expected an Orca automation id, got "${id}"`);
      if (opts.automation) await checkBotAutomation(run, env, opts.name, opts.automation);
      if (opts.taskChat)
        await checkBotAutomation(run, env, opts.name, opts.taskChat, { taskChat: true });
      const w = write((raw) => {
        if (opts.automation) editBot(raw, opts.name, opts.automation);
        if (opts.taskChat) editTaskChat(raw, opts.name, opts.taskChat);
      });
      const { name, wake } = w.settings.bot;
      ctx.json({
        ok: true,
        ...written(w),
        bot: { name, wake },
        taskChat: w.settings.todoist.chat,
      });
    });
}
