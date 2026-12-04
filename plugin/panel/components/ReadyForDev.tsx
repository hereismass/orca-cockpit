import { useState } from 'react';
import type { ReadyBoard } from '../model/ready';
import { Section, Split } from './bits';
import { Board, TicketLine } from './Row';
import type { TicketAction } from './StartWork';

/**
 * "Ready for dev" (`model/ready.ts`): a line per board, its tag and how many tickets nobody has
 * taken, which opens and closes that board's list: the tickets by project (no heading when they
 * are all in one), each a card with its ticket line and Start work at its right, as in My work. Closed by default; what
 * is open is kept in memory only, so a reload closes it. Not shown when no board has any.
 */
export function ReadyForDev({
  boards,
  stale,
  ticketAction,
}: {
  boards: ReadyBoard[];
  stale: string | null;
  ticketAction: TicketAction;
}) {
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  if (boards.length === 0) return null;
  const toggle = (id: string) =>
    setOpen((was) => {
      const next = new Set(was);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  return (
    <Section id="ready-for-dev" title="Ready for dev" stale={stale}>
      <ul className="list">
        {boards.map((b, n) => {
          const shown = open.has(b.id);
          const list = `ready-for-dev-${n}`;
          return (
            <li key={b.id} className="repo-group">
              <button
                type="button"
                className="ready-board"
                aria-expanded={shown}
                aria-controls={shown ? list : undefined}
                onClick={() => toggle(b.id)}
              >
                <span className="ready-chevron" aria-hidden="true">
                  {shown ? '▾' : '▸'}
                </span>
                <Board t={b.first} />
                <span className="ready-count">
                  · {b.count}
                  <span className="visually-hidden">
                    {' '}
                    ticket{b.count === 1 ? '' : 's'} ready for dev
                  </span>
                </span>
              </button>
              {shown && (
                <div id={list} className="ready-list">
                  {b.groups.map((g) => (
                    <div key={g.project ?? ''} className="repo-group">
                      {/* One group only: its heading would just repeat the board. */}
                      {b.groups.length > 1 && (
                        <h3 className="repo-head ready-project" dir="auto">
                          {g.project ?? 'No project'}
                        </h3>
                      )}
                      <Split
                        as="div"
                        rows={g.tickets.map((t) => (
                          <div key={t.id} className="row card">
                            <TicketLine t={t} actions={ticketAction(t, true)} />
                          </div>
                        ))}
                      />
                    </div>
                  ))}
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </Section>
  );
}
