import { readyTicket } from '../../../src/start-work-rule.js';
import type { JsonItem } from './contract.js';
import { type TaskView, taskView, text } from './tasks.js';

/**
 * "Ready for dev": the tickets nobody has taken, in their board's ready-for-dev status
 * (`readyTicket`), a line per board with its count, and inside it the tickets grouped by their
 * project. No ranking: the boards by name, the projects by name with the tickets under no project
 * last, and in a project the newest ticket first (its unique ID's number, else when it was
 * created). Pure: no clock, no browser.
 */

interface ReadyGroup {
  /** The project's name; null: the tickets under no project, or one cockpit cannot read. */
  project: string | null;
  tickets: TaskView[];
}

export interface ReadyBoard {
  /** Its data source id: the key the panel remembers it open by. */
  id: string;
  /** Its first ticket: the board's tag is drawn from it. */
  first: TaskView;
  count: number;
  groups: ReadyGroup[];
}

/** The number in a unique ID ("ABC-123" → 123); null when it has none. */
const idNumber = (taskId: string | null) => {
  const m = taskId ? /(\d+)$/.exec(taskId) : null;
  return m ? Number(m[1]) : null;
};

export function readyForDev(items: JsonItem[]): ReadyBoard[] {
  const boards = new Map<string, { item: JsonItem; view: TaskView }[]>();
  for (const item of items) {
    if (item.kind !== 'task' || !readyTicket(item)) continue;
    const board = text(item.data.dataSource, 64) ?? '';
    boards.set(board, [...(boards.get(board) ?? []), { item, view: taskView(item) }]);
  }
  const newestFirst = (
    a: { item: JsonItem; view: TaskView },
    b: { item: JsonItem; view: TaskView },
  ) =>
    (idNumber(b.view.taskId) ?? -1) - (idNumber(a.view.taskId) ?? -1) ||
    (b.item.createdAt ?? '').localeCompare(a.item.createdAt ?? '') ||
    a.item.id.localeCompare(b.item.id);
  return [...boards]
    .map(([id, tickets]) => {
      const byProject = new Map<string | null, typeof tickets>();
      for (const t of tickets) {
        const project = text(t.item.data.project, 100);
        byProject.set(project, [...(byProject.get(project) ?? []), t]);
      }
      const groups = [...byProject]
        .sort(([a], [b]) => (a === null ? 1 : b === null ? -1 : a.localeCompare(b)))
        .map(([project, ts]) => ({
          project,
          tickets: ts.sort(newestFirst).map((t) => t.view),
        }));
      return {
        id,
        first: groups[0]?.tickets[0] as TaskView,
        count: tickets.length,
        groups,
      };
    })
    .sort((a, b) => a.first.label.localeCompare(b.first.label) || a.id.localeCompare(b.id));
}
