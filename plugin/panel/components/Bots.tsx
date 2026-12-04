import type { BotView } from '../model/bots';

/**
 * The Bots line under the work actions: a chip per bot, its dot lit while its agent works, its
 * name in the unread colour when it has output not read; its state and age in its tooltip. Not
 * shown when there is no bot. A chip does nothing on a click: Orca gives a plugin no way to
 * switch to a folder workspace, which a bot's home is.
 */
export function Bots({ bots }: { bots: BotView[] }) {
  if (bots.length === 0) return null;
  return (
    <section className="bots-line" aria-labelledby="bots">
      <h2 id="bots">Bots</h2>
      <ul>
        {bots.map((b) => (
          <li
            key={b.id}
            className={`bot${b.working ? ' working' : ''}`}
            title={`${b.name}: ${b.says}`}
          >
            <span className="bot-dot" aria-hidden="true" />
            <bdi dir="auto" className={b.unread ? 'unread-word' : undefined}>
              {b.name}
            </bdi>
            <span className="visually-hidden">: {b.says}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
