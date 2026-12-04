import { githubPrs } from './github-prs.js';
import { gmail } from './gmail.js';
import { googleCalendar } from './google-calendar.js';
import { notionTasks } from './notion-tasks.js';
import { orcaWorkspaces } from './orca-workspaces.js';
import { todoistTasks } from './todoist-tasks.js';
import type { Collector } from './types.js';

/** Every collector, in the order `cockpit sync` runs them. Add new ones here. */
export const COLLECTORS: readonly Collector[] = [
  githubPrs,
  orcaWorkspaces,
  googleCalendar,
  gmail,
  notionTasks,
  todoistTasks,
];

export function findCollector(
  name: string,
  all: readonly Collector[] = COLLECTORS,
): Collector | undefined {
  return all.find((c) => c.name === name);
}

export function allKinds(all: readonly Collector[] = COLLECTORS): string[] {
  return all.flatMap((c) => [...c.kinds]);
}
