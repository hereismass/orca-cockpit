import type { RawSettings } from './settings-file.js';

/**
 * The flags of `cockpit setup action` that change the settings' `actions`: one action added
 * (`--add <kind>`, with that kind's flags), or one removed by its label. An action is never
 * changed in place: one the flags did not name would lose its other keys. The settings' parser
 * checks every value. There is no kind that runs a command: any agent running as the person can
 * write the settings, and such a button would run whatever that write named on the person's click.
 */

export interface ActionFlags {
  add?: string;
  remove?: string;
  label?: string;
  project?: string;
  prompt?: string;
  model?: string;
  effort?: string;
  repository?: string;
  workflow?: string;
  ref?: string;
  input: string[];
  hold?: string;
  showRelease?: boolean;
  url?: string;
}

/** Each kind's flags, as the settings' keys they write. */
const KIND_FLAGS = {
  agent: ['project', 'prompt', 'model', 'effort'],
  workflow: ['repository', 'workflow', 'ref', 'hold', 'showRelease'],
  link: ['url'],
} as const;
type Kind = keyof typeof KIND_FLAGS;

const sameLabel = (a: unknown, label: string) => {
  const l = (a as RawSettings | null)?.label;
  return typeof l === 'string' && l.trim().toLowerCase() === label.trim().toLowerCase();
};

export function editActions(raw: RawSettings, f: ActionFlags, usage: (m: string) => Error): void {
  const { add, remove, label, input, ...kindFlags } = f;
  const named = Object.keys(kindFlags).filter(
    (k) => kindFlags[k as keyof typeof kindFlags] !== undefined,
  );
  if (input.length) named.push('input');
  const actions: unknown[] = Array.isArray(raw.actions) ? [...raw.actions] : [];
  if (remove !== undefined) {
    if (add !== undefined || label !== undefined || named.length)
      throw usage('--remove takes the label alone');
    const at = actions.findIndex((a) => sameLabel(a, remove));
    // Never an answer an agent reads as removed while the action is still there.
    if (at < 0) throw usage(`--remove: no action in the settings has the label "${remove}"`);
    actions.splice(at, 1);
  } else {
    if (add === undefined) throw usage('--label and the kind flags go with --add <kind>');
    if (!Object.hasOwn(KIND_FLAGS, add))
      throw usage(`--add: expected agent, workflow or link, got "${add}"`);
    const kind = add as Kind;
    const own: readonly string[] = [...KIND_FLAGS[kind], ...(kind === 'workflow' ? ['input'] : [])];
    const other = named.filter((k) => !own.includes(k));
    if (other.length)
      throw usage(
        `${other.map((k) => `--${k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`).join(', ')}: not flags of --add ${kind}`,
      );
    if (label === undefined) throw usage('--add needs --label');
    if (actions.some((a) => sameLabel(a, label)))
      throw usage(
        `an action is labelled "${label}" already: run --remove "${label}" first, then --add it with all its flags`,
      );
    const action: RawSettings = { kind, label };
    for (const key of KIND_FLAGS[kind]) {
      const v = kindFlags[key];
      if (v === undefined) continue;
      if (key === 'hold' && !/^\d+$/.test(v as string))
        throw usage(`--hold: expected whole minutes, got "${v}"`);
      action[key] = key === 'hold' ? Number(v) : v;
    }
    if (input.length) {
      // No prototype: a name such as `constructor` or `__proto__` is an input like any other.
      const inputs: Record<string, string> = Object.create(null);
      for (const pair of input) {
        const eq = pair.indexOf('=');
        const name = pair.slice(0, eq);
        if (eq < 1 || Object.hasOwn(inputs, name))
          throw usage(`--input: expected <name>=<value>, each name once, got "${pair}"`);
        inputs[name] = pair.slice(eq + 1);
      }
      action.inputs = inputs;
    }
    actions.push(action);
  }
  if (actions.length) raw.actions = actions;
  else delete raw.actions;
}
