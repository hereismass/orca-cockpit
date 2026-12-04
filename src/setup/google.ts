import type { Runner } from '../lib/exec.js';
import { arr, obj, str } from '../lib/json.js';
import { callOrca } from '../lib/orca.js';
import { MAIL_RULES } from '../mail-rule.js';
import type { OrcaAccount } from './check.js';
import { type RawSettings, setList } from './settings-file.js';

/**
 * `cockpit setup google`: the Google accounts Orca has, each with its calendars (`orca calendar
 * list --calendars`, read only, one call per connected account), and the flags that write the
 * settings' `calendars`, `mail` and `reuseChromeTabs`.
 */

const LIST_TIMEOUT_MS = 60_000;

export interface OrcaCalendar {
  id: string;
  name: string;
  primary: boolean;
}

export interface GoogleAccount extends OrcaAccount {
  /** Null when Orca could not list them (`error` says why), or the account is not connected. */
  calendars: OrcaCalendar[] | null;
  error: string | null;
}

export async function listGoogle(
  run: Runner,
  env: NodeJS.ProcessEnv,
  accounts: OrcaAccount[],
): Promise<GoogleAccount[]> {
  const out: GoogleAccount[] = [];
  for (const a of accounts) {
    if (a.status !== 'connected') {
      out.push({ ...a, calendars: null, error: 'not connected in Orca: `orca google connect`' });
      continue;
    }
    // `--account=…`: the address is one argument, never read as a flag.
    const r = await callOrca(
      run,
      env,
      ['calendar', 'list', '--calendars', `--account=${a.account}`, '--json'],
      LIST_TIMEOUT_MS,
    );
    if (!r.ok) {
      out.push({ ...a, calendars: null, error: `Orca did not list its calendars: ${r.message}` });
      continue;
    }
    const calendars: OrcaCalendar[] = [];
    for (const c of arr(obj(r.body.result)?.calendars).map(obj)) {
      const id = str(c?.id);
      if (id) calendars.push({ id, name: str(c?.name) ?? id, primary: c?.primary === true });
    }
    out.push({ ...a, calendars, error: null });
  }
  return out;
}

export interface GoogleFlags {
  calendar: string[];
  mail: string[];
  clearCalendars?: boolean;
  clearMail?: boolean;
  /** `on` or `off`: the settings' `reuseChromeTabs`. */
  reuseChromeTabs?: string;
}

export const CALENDAR_FLAG = '<kind>:<account>[:<calendar id or name>]';
export const MAIL_FLAG = `<kind>:<account>[:${MAIL_RULES.join('|')}]`;

/** Whether the flags write anything. */
export function writesGoogle(f: GoogleFlags): boolean {
  return (
    f.calendar.length > 0 ||
    f.mail.length > 0 ||
    !!f.clearCalendars ||
    !!f.clearMail ||
    f.reuseChromeTabs !== undefined
  );
}

/**
 * Each `--calendar` and `--mail` given replaces that whole list (`--clear-…` empties it), so the
 * same command run twice writes the same file. The settings' parser checks every value.
 */
export function editGoogle(raw: RawSettings, f: GoogleFlags, usage: (m: string) => Error): void {
  if (f.clearCalendars && f.calendar.length)
    throw usage('--clear-calendars and --calendar: give one or the other');
  if (f.clearMail && f.mail.length) throw usage('--clear-mail and --mail: give one or the other');
  if (f.reuseChromeTabs !== undefined && f.reuseChromeTabs !== 'on' && f.reuseChromeTabs !== 'off')
    throw usage(`--reuse-chrome-tabs: expected on or off, got "${f.reuseChromeTabs}"`);
  // Off is the default, so it is written as no key at all.
  if (f.reuseChromeTabs === 'on') raw.reuseChromeTabs = true;
  if (f.reuseChromeTabs === 'off') delete raw.reuseChromeTabs;
  if (f.clearCalendars || f.calendar.length)
    setList(
      raw,
      'calendars',
      f.calendar.map((v) => {
        const { kind, account, rest } = split('--calendar', v, CALENDAR_FLAG, usage);
        return { account, ...(rest ? { calendar: rest } : {}), kind };
      }),
    );
  if (f.clearMail || f.mail.length)
    setList(
      raw,
      'mail',
      f.mail.map((v) => {
        const { kind, account, rest } = split('--mail', v, MAIL_FLAG, usage);
        return { account, kind, ...(rest ? { rule: rest } : {}) };
      }),
    );
}

/** `kind:account[:rest]`; the rest may hold colons (a calendar's name). */
function split(flag: string, v: string, shape: string, usage: (m: string) => Error) {
  const [kind, account, ...rest] = v.split(':');
  if ((kind !== 'work' && kind !== 'personal') || !account)
    throw usage(`${flag}: expected ${shape}, kind "work" or "personal", got "${v}"`);
  return { kind, account, rest: rest.join(':') };
}
