import { useState } from 'react';
import type { ActionResult } from '../model/actions';
import type { MentionView } from '../model/back';
import { clock } from '../model/format';
import { prName } from '../model/places';
import { GroupRow, PartLine } from './Row';

/**
 * A mention of the owner on a pull request or issue cockpit does not list: the @ mark, its title
 * as the link, where and who, when, and Dismiss (kept in cockpit's store only).
 */
export function MentionRow({
  m,
  now,
  shared,
  canAct,
  dismiss,
}: {
  m: MentionView;
  now: Date;
  shared: Set<string>;
  canAct: boolean;
  dismiss: (id: string) => Promise<ActionResult<object>>;
}) {
  const [note, setNote] = useState<{ text: string; busy: boolean } | null>(null);
  const go = async () => {
    setNote({ text: 'Dismissing…', busy: true });
    const r = await dismiss(m.id);
    // Done, the row goes with the next load; else why not.
    setNote(r.ok ? null : { text: r.error, busy: false });
  };
  const title = (
    <bdi dir="auto" className="title row-title" title={m.title}>
      {m.title}
    </bdi>
  );
  return (
    <GroupRow>
      <div className="block">
        <div className="head">
          <span className="at-mark" aria-hidden="true">
            @
          </span>
          {m.url ? (
            <a
              className="mention-link"
              href={m.url}
              target="_blank"
              rel="noopener noreferrer"
              aria-label={`Mention on ${m.repo}#${m.number}: ${m.title}`}
            >
              {title}
            </a>
          ) : (
            title
          )}
          <span className="row-actions">
            <button
              type="button"
              className="link row-action"
              aria-disabled={!canAct || note?.busy}
              title="Dismiss: leave it out of cockpit (GitHub is not told)"
              onClick={() => {
                if (canAct && !note?.busy) void go();
              }}
            >
              Dismiss
              <span className="visually-hidden">
                {' '}
                the mention on {m.repo}#{m.number}
              </span>
            </button>
          </span>
        </div>
        <PartLine
          left={
            <span className="from" title={`${m.repo}#${m.number}${m.by ? `, ${m.by}` : ''}`}>
              {[prName(m.repo, m.number, shared), m.by].filter(Boolean).join(' · ')}
            </span>
          }
          right={m.at && <span className="from">{clock(m.at, now)}</span>}
        />
        {note && (
          <p className={`compose-note${note.busy ? '' : ' bad'}`} role="status">
            {note.text}
          </p>
        )}
      </div>
    </GroupRow>
  );
}
