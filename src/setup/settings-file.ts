import {
  chmodSync,
  constants,
  copyFileSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { parseSettings, type Settings, SettingsError } from '../settings.js';

/**
 * How `cockpit setup` changes `settings.json`: it reads the file as JSON, changes only the keys
 * the step owns, checks the whole result with the settings' own parser, and only then writes it,
 * after copying the file as it was beside it. A file it would make invalid is not written: the
 * parser's message says why. Run again with the same flags, it writes nothing.
 */

export type RawSettings = Record<string, unknown>;

export interface Written {
  path: string;
  /** False when the flags asked for what the file already says: nothing was written. */
  changed: boolean;
  /** The copy of the file as it was; null when nothing was written or there was no file. */
  backup: string | null;
  /** The settings as they are now, read by the parser. */
  settings: Settings;
}

export class SetupError extends Error {}

/** The file as JSON and as text; `{}` and null when there is none yet. Throws when it is not a
 * JSON object. */
export function readRaw(path: string): { raw: RawSettings; text: string | null } {
  const text = readText(path);
  if (text === null) return { raw: {}, text };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new SetupError(
      `settings file ${path} is not valid JSON (${(err as Error).message}); fix it by hand first, setup changes nothing in a file it cannot read`,
    );
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw))
    throw new SetupError(`settings file ${path} is not a JSON object; fix it by hand first`);
  return { raw: raw as RawSettings, text };
}

function readText(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new SettingsError(path, (err as Error).message);
  }
}

/**
 * Applies `edit` to the file's JSON and writes it, if the result is different and valid.
 * `now` names the backup.
 */
export function editSettings(path: string, now: Date, edit: (raw: RawSettings) => void): Written {
  const { raw, text: was } = readRaw(path);
  const before = JSON.stringify(raw);
  const next = structuredClone(raw);
  edit(next);
  const text = `${JSON.stringify(next, null, 2)}\n`;
  if (JSON.stringify(next) === before)
    return { path, changed: false, backup: null, settings: parseSettings(text, path) };
  // Its own JSON, so never refused whole: a part the settings would ignore refuses the write.
  const settings = parseSettings(text, path);
  if (settings.warnings.length)
    throw new SetupError(
      `settings file ${path}: ${settings.warnings.join('; ')}; nothing was written`,
    );
  mkdirSync(dirname(path), { recursive: true });
  // A symlinked file stays a link: the file it points to is the one written, keeping its mode.
  const real = was === null ? path : realpathSync(path);
  const mode = was === null ? null : statSync(real).mode & 0o777;
  // Written beside it, then renamed: a reader never sees half a file.
  const tmp = `${real}.setup-${process.pid}`;
  writeFileSync(tmp, text);
  if (mode !== null) chmodSync(tmp, mode);
  // Another setup run (an agent's calls side by side) wrote meanwhile: its change is kept.
  if (readText(real) !== was) {
    rmSync(tmp, { force: true });
    throw new SetupError(
      `settings file ${path} changed while setup ran (another setup at the same time?); nothing was written, run it again`,
    );
  }
  let backup: string | null = null;
  if (was !== null) {
    backup = `${path}.backup-${now.toISOString().replace(/[:.]/g, '-')}-${process.pid}`;
    // Never over an earlier backup: each one is the file as some run found it.
    copyFileSync(real, backup, constants.COPYFILE_EXCL);
  }
  renameSync(tmp, real);
  return { path, changed: true, backup, settings };
}

/** Sets a list key, or removes it when the list is empty (the same as no key). */
export function setList(raw: RawSettings, key: string, list: unknown[]): void {
  if (list.length) raw[key] = list;
  else delete raw[key];
}
