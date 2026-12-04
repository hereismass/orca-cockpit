import { useCallback, useEffect, useId, useRef } from 'react';
import { type ActionResult, doneNoteOver } from '../model/actions';
import type { MailOpen, MailTodoist } from '../model/contract';
import type { MailView } from '../model/mail';
import { useRowStates } from '../row-states';
import { DoneNote, KindMark, Section } from './bits';

/**
 * A row's last click: waiting for the worker, or what to say about it. `at`: when "→ Todoist"
 * was answered; that note stays across new views until dismissed or `DONE_NOTE_MS`.
 */
type RowState =
  | { busy: true }
  | { busy: false; text: string; tone: 'good' | 'warn' | 'bad'; at?: Date };

/**
 * The owner's unread mail, newest first, a card of two lines a row, as in My work: the sender, the subject and a work or
 * personal mark, then a line of the mail's snippet; as text only, each line cut with an ellipsis.
 * A click anywhere on the row asks the worker to open the thread (`mail.open`: in Chrome with
 * `reuseChromeTabs`, else the default browser); the panel sends the row's id, nothing else.
 * Each text part takes its own direction (`dir="auto"`), so a right-to-left line is cut at its
 * end too. The row's button is named by its sender, subject
 * and mark; the snippet is its description. "→ Todoist", beside it, asks the worker to leave the
 * bot a message to file a task for the mail (`mail.todoist`), by the row's id too; not shown
 * without a bot or without Todoist (`bot` null). The mark shows only when the calendars and mail
 * accounts are not all one kind (`marks`). Not shown at all when nothing is unread.
 */
export function Mail({
  view,
  stale,
  ready,
  open,
  toTodoist,
  bot,
  marks,
  now,
}: {
  view: MailView;
  stale: string | null;
  ready: boolean;
  open: (id: string) => Promise<ActionResult<MailOpen>>;
  toTodoist: (id: string) => Promise<ActionResult<MailTodoist>>;
  bot: string | null;
  marks: boolean;
  now: Date;
}) {
  const [states, set, setStates] = useRowStates<RowState>();
  const openIn = useRef(open);
  openIn.current = open;
  const todoistIn = useRef(toTodoist);
  todoistIn.current = toTodoist;
  const botName = bot ?? 'the bot';
  const uid = useId();

  // A new view of the store (after a sync): what was said about a click is no longer.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs on each new view, on purpose
  useEffect(() => {
    setStates((m) => {
      const kept = [...m].filter(([, s]) => s.busy || s.at);
      return kept.length === m.size ? m : new Map(kept);
    });
  }, [view]);

  const click = useCallback(
    async (id: string) => {
      set(id, { busy: true });
      const r = await openIn.current(id);
      if (r.ok && !r.body.note) set(id, null);
      else if (r.ok) set(id, { busy: false, text: r.body.note as string, tone: 'warn' });
      else set(id, { busy: false, text: `Not opened: ${r.error}`, tone: 'bad' });
    },
    [set],
  );

  const sendToTodoist = useCallback(
    async (id: string) => {
      set(id, { busy: true });
      const r = await todoistIn.current(id);
      const state: RowState = !r.ok
        ? { busy: false, text: `Not sent to ${botName}: ${r.error}`, tone: 'bad' }
        : r.body.sent
          ? { busy: false, text: `Sent to ${botName} for Todoist`, tone: 'good', at: new Date() }
          : { busy: false, text: `Already sent to ${botName}`, tone: 'warn', at: new Date() };
      set(id, state);
    },
    [botName, set],
  );

  if (view.rows.length === 0) return null;
  return (
    <Section id="mail" title="Mail" count={view.total} stale={stale}>
      <ul className="list">
        {view.rows.map((r, i) => {
          const state = states.get(r.id);
          const part = (name: string) => `${uid}-${i}-${name}`;
          const named = ['from', 'subject', ...(marks && r.kind ? ['kind'] : [])]
            .map(part)
            .join(' ');
          return (
            <li key={r.id} className="row card mail">
              <div className="mail-row">
                <button
                  type="button"
                  className="mail-open"
                  aria-disabled={!ready || state?.busy === true}
                  title="Open in Gmail"
                  aria-labelledby={named}
                  aria-describedby={r.snippet ? part('snippet') : undefined}
                  onClick={() => {
                    if (ready && !state?.busy) void click(r.id);
                  }}
                >
                  <span className="mail-line">
                    <span id={part('from')} className="mail-from" dir="auto">
                      {r.from}
                    </span>
                    <span id={part('subject')} className="mail-subject" dir="auto">
                      {r.subject}
                    </span>
                    {marks && r.kind && <KindMark kind={r.kind} id={part('kind')} />}
                  </span>
                  <span id={part('snippet')} className="mail-snippet" dir="auto">
                    {r.snippet}
                  </span>
                </button>
                {bot && (
                  <span className="row-actions">
                    <button
                      type="button"
                      className="link row-action"
                      aria-disabled={!ready || state?.busy === true}
                      title={`Ask ${botName} to add a task in Todoist for this email`}
                      aria-describedby={part('subject')}
                      onClick={() => {
                        if (ready && !state?.busy) void sendToTodoist(r.id);
                      }}
                    >
                      → Todoist
                    </button>
                  </span>
                )}
              </div>
              {state && !state.busy && state.at
                ? !doneNoteOver(state.at, now) && (
                    <DoneNote
                      text={state.text}
                      tone={state.tone === 'bad' ? null : state.tone}
                      dismiss={() => set(r.id, null)}
                    />
                  )
                : state &&
                  !state.busy && (
                    <p className={`compose-note ${state.tone}`} role="status">
                      {state.text}
                    </p>
                  )}
            </li>
          );
        })}
        {view.more.map((m) => (
          <li key={m.account} className="more">
            {m.text}
          </li>
        ))}
      </ul>
    </Section>
  );
}
