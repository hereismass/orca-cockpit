import type { Runner } from '../lib/exec.js';
import { arr, obj, str } from '../lib/json.js';
import { callOrca } from '../lib/orca.js';
import { type RawSettings, SetupError } from './settings-file.js';

/**
 * `cockpit setup bot`: links cockpit to the person's Orca bot. The bot itself runs it, once it has
 * made its wake automation (`bot/SETUP.md`): `bot.wake` becomes `orca automations run <id>`, only
 * for an automation Orca lists as that bot's own; and, with `--task-chat`, its automation that
 * starts a chat about a personal task (`todoist.chat`), checked the same way. Reading Orca's bots
 * and automations is all it asks of Orca.
 */

/**
 * A precheck that never passes: the task-chat automation's schedule (which Orca requires) then
 * starts nothing, and only `orca automations run`, which skips the precheck, starts a chat.
 */
const NEVER_PASSES = ['/usr/bin/false', 'false'];

/**
 * Throws unless Orca lists the automation `id` as the bot `name`'s own (another bot's would
 * wake that bot; a project's would start an agent in a repository). With `taskChat`, it must also
 * start a new chat on each run (one click, one chat; the bot's one chat would get every click)
 * and have a precheck that never passes (its scheduled runs would start chats nobody asked for).
 */
export async function checkBotAutomation(
  run: Runner,
  env: NodeJS.ProcessEnv,
  name: string,
  id: string,
  opts: { taskChat?: boolean } = {},
): Promise<void> {
  const list = async (args: string[], key: string) => {
    const r = await callOrca(run, env, [...args, '--json']);
    if (!r.ok)
      throw new SetupError(
        `Orca did not answer ${args.join(' ')}: ${r.message}; nothing was written`,
      );
    return arr(obj(r.body.result)?.[key]).map(obj);
  };
  const botId = str(
    (await list(['bot', 'list'], 'bots')).find(
      (b) => str(b?.name)?.toLowerCase() === name.toLowerCase(),
    )?.id,
  );
  if (!botId) throw new SetupError(`Orca has no bot named "${name}"; nothing was written`);
  const automation = (await list(['automations', 'list'], 'automations')).find(
    (a) => str(a?.id) === id,
  );
  if (!automation) throw new SetupError(`Orca has no automation ${id}; nothing was written`);
  if (str(obj(automation.bot)?.botId) !== botId)
    throw new SetupError(`automation ${id} is not ${name}'s own; nothing was written`);
  if (!opts.taskChat) return;
  if (str(obj(automation.bot)?.runsIn) !== 'new')
    throw new SetupError(
      `automation ${id} does not start a new chat on each run (create it with --runs-in new, bot/SETUP.md step 6); nothing was written`,
    );
  const precheck = str(obj(automation.precheck)?.command)?.trim();
  if (!precheck || !NEVER_PASSES.includes(precheck))
    throw new SetupError(
      `automation ${id} needs the precheck /usr/bin/false, so its schedule starts no chat (bot/SETUP.md step 6); nothing was written`,
    );
}

/** The settings' parser checks the name. `bot.wakeTimeout` is left as it is. */
export function editBot(raw: RawSettings, name: string, id: string): void {
  const now = raw.bot ?? {};
  if (now === null || typeof now !== 'object' || Array.isArray(now))
    throw new SetupError('"bot" in the settings is not an object; fix it by hand first');
  raw.bot = { ...(now as RawSettings), name, wake: ['orca', 'automations', 'run', id] };
}

/** Personal tasks' Chat button: the bot `name`'s automation `id`. `todoist.sortLabels` is kept. */
export function editTaskChat(raw: RawSettings, name: string, id: string): void {
  const now = raw.todoist ?? {};
  if (now === null || typeof now !== 'object' || Array.isArray(now))
    throw new SetupError('"todoist" in the settings is not an object; fix it by hand first');
  raw.todoist = { ...(now as RawSettings), chat: { bot: name, automation: id } };
}
