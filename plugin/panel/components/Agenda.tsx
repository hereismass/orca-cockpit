import type { AgendaRow } from '../model/agenda';
import { KindMark, Section } from './bits';

/**
 * Today's events from the calendars in the settings file, in one list. Titles are shown as
 * text; Join is a link only for an http(s) URL (`agenda.ts`), opened in a new tab without a
 * referrer. Not shown at all when there is nothing today. `marks`: each event says work or
 * personal, only when the calendars and mail accounts are not all one kind.
 */
export function Agenda({
  rows,
  stale,
  marks,
}: {
  rows: AgendaRow[];
  stale: string | null;
  marks: boolean;
}) {
  if (rows.length === 0) return null;
  return (
    <Section id="agenda" title="Agenda" count={rows.length} stale={stale}>
      <ul className="list">
        {rows.map((r) => (
          <li key={r.id} className={`row event${r.past ? ' dim' : ''}`}>
            <span className="event-time">{r.time}</span>
            <span className="title event-title">{r.title}</span>
            <span className="event-meta">
              {marks && r.kind && <KindMark kind={r.kind} />}
              {r.joinUrl && (
                <a href={r.joinUrl} target="_blank" rel="noopener noreferrer">
                  Join<span className="visually-hidden"> {r.title}</span>
                </a>
              )}
            </span>
          </li>
        ))}
      </ul>
    </Section>
  );
}
