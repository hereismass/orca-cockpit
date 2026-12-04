import type { ItemInput } from '../src/collectors/types.js';

/**
 * Invented Todoist tasks for `pnpm preview`: [project, its place in the sidebar, content, due in
 * days from today (null: none; a string: a time today), labels]. Every word is made up.
 */
const TASKS: [string, number, string, number | string | null, string[]][] = [
  ['Inbox', 0, 'Call the dentist to move the check-up', -2, ['urgent']],
  ['Inbox', 0, 'Return the borrowed ladder', 0, ['short', 'neighbours', 'weekend']],
  ['Inbox', 0, 'Look into a second bike lock', null, []],
  ['Home', 1, 'Pay the electricity bill', -1, []],
  ['Home', 1, 'Clean the oven', 0, ['urgent']],
  ['Home', 1, 'Water the balcony plants', '18:00', ['short']],
  ['Home', 1, 'Book the train to the coast', 3, []],
];

const day = (offset: number) => {
  const d = new Date(Date.now() + offset * 86_400_000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};

export function personalItems(): ItemInput[] {
  return TASKS.map(([project, projectOrder, content, due, labels], i) => {
    const taskId = `6Demo${String(i).padStart(4, '0')}`;
    return {
      id: `todoist-tasks:personal_task:${taskId}`,
      kind: 'personal_task',
      title: content,
      url: `https://app.todoist.com/app/task/${taskId}`,
      state: 'open',
      data: {
        taskId,
        project,
        projectOrder,
        due: due === null ? null : typeof due === 'string' ? `${day(0)}T${due}:00` : day(due),
        labels,
      },
    };
  });
}
