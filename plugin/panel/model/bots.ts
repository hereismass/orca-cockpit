import { isBotHome } from '../../../src/cleanup-rule.js';
import type { JsonItem } from './contract.js';
import { agentWords } from './places.js';
import { workspaceView } from './view.js';

/**
 * The Bots line: one chip per bot, from its home in Orca (`botHome`, `src/cleanup-rule.ts`).
 * Pure: no browser; `now` only for the age in its tooltip. A bot's home is listed here only,
 * never in My work.
 */

export interface BotView {
  /** Its home's workspace id. */
  id: string;
  name: string;
  working: boolean;
  unread: boolean;
  /** Its state and age, as its tooltip says them after its name: `unread, claude idle 3 h`. */
  says: string;
}

export function bots(items: JsonItem[], now: Date): BotView[] {
  return items
    .filter((i) => i.kind === 'workspace' && i.goneAt === null && isBotHome(i.data))
    .map((i) => {
      const w = workspaceView(i, new Map());
      const name = typeof i.data.bot === 'string' && i.data.bot ? i.data.bot : w.title;
      const words = [w.unread && 'unread', agentWords(w, now) || 'agent not known'];
      return {
        id: w.id,
        name,
        working: w.agent !== null && w.agent !== 'none' && w.agent.working,
        unread: w.unread,
        says: words.filter(Boolean).join(', '),
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}
