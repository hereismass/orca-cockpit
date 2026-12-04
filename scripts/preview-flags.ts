import { parseArgs } from 'node:util';

/** The sources `pnpm preview --sources` takes. GitHub and Orca are always there: cockpit needs both. */
const SOURCES = ['github', 'orca', 'google', 'notion', 'todoist', 'bot'] as const;
export type Source = (typeof SOURCES)[number];

/** `pnpm preview`'s flags: `--problems`, `--browser`, and `--sources` as a comma-separated list
 * of SOURCES. */
export function previewFlags(args: string[]): {
  problems: boolean;
  browser: boolean;
  has: (s: Source) => boolean;
} {
  const { values } = parseArgs({
    args,
    options: {
      problems: { type: 'boolean' },
      browser: { type: 'boolean' },
      sources: { type: 'string' },
    },
  });
  const listed = values.sources?.split(',').map((x) => x.trim()) ?? [...SOURCES];
  for (const name of listed)
    if (!(SOURCES as readonly string[]).includes(name))
      throw new Error(`--sources: unknown source "${name}"; the sources are ${SOURCES.join(', ')}`);
  return {
    problems: values.problems === true,
    browser: values.browser === true,
    has: (s) => s === 'github' || s === 'orca' || listed.includes(s),
  };
}
