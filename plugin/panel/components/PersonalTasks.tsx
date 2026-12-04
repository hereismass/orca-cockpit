import { useCallback, useState } from 'react';
import { chatAboutTask, closeTodoistTask } from '../bridge';
import { doneNoteOver } from '../model/actions';
import type { PersonalProject, PersonalTask } from '../model/personal';
import { useRowStates } from '../row-states';
import { useUndoQueue } from '../undo';
import { DoneNote, Section, Split } from './bits';

/** Where a task's Tick done stands, once its countdown is over. */
type Asked = { due: string | null } & (
  | { kind: 'sending' }
  /** Closed in Todoist: the line stays ticked until the list read again drops or moves it. */
  | { kind: 'closed' }
  | { kind: 'dropped'; reason: string }
  | { kind: 'failed'; error: string }
);

/** A Chat click: waiting for the worker, started (`at`, its note's time), or why not. */
type Chat =
  | { busy: true }
  | { busy: false; at: Date; bot: string }
  | { busy: false; error: string };

/**
 * "Personal tasks" (`model/personal.ts`): a small heading per Todoist project, then its tasks, a
 * card of one line each, as in My work: a checkbox, the content (opening the task in Todoist), the due date (red when
 * overdue), and its labels (urgent in red). The checkbox counts down 5 seconds
 * with Undo, as Clean up and the suggested moves do, then the worker reads the task again in
 * Todoist and closes it. Nothing is kept in storage: closing the panel during the countdown sends
 * nothing. A failure is said under the line; ticking again retries. Not shown when there is nothing to show
 * or Todoist is not connected. With a task-chat bot in the settings (`chatBot`), Chat asks the
 * worker to start a new chat with it about the task (`todoist.chat`, by the row's id alone); the
 * line then says where to find it, until dismissed or `DONE_NOTE_MS`.
 */
export function PersonalTasks({
  projects,
  stale,
  ready,
  chatBot,
  now,
}: {
  projects: PersonalProject[];
  stale: string | null;
  ready: boolean;
  chatBot: string | null;
  now: Date;
}) {
  const [asked, set] = useRowStates<Asked>();
  const [chats, setChat] = useRowStates<Chat>();
  const chat = useCallback(
    async (id: string) => {
      setChat(id, { busy: true });
      const r = await chatAboutTask(id);
      setChat(
        id,
        r.ok
          ? { busy: false, at: new Date(), bot: r.body.chat.bot }
          : { busy: false, error: r.error },
      );
    },
    [setChat],
  );
  const [dues] = useState(() => new Map<string, string | null>());
  const send = useCallback(
    async (id: string) => {
      const due = dues.get(id) ?? null;
      set(id, { kind: 'sending', due });
      const r = await closeTodoistTask(id, due);
      if (!r.ok) return set(id, { kind: 'failed', error: r.error, due });
      const c = r.body.close;
      set(
        id,
        c.outcome === 'closed'
          ? { kind: 'closed', due }
          : { kind: 'dropped', reason: c.reason, due },
      );
    },
    [dues, set],
  );
  const queue = useUndoQueue((id) => void send(id));

  if (projects.length === 0) return null;
  const start = (t: PersonalTask) => {
    dues.set(t.id, t.due);
    set(t.id, null);
    queue.schedule(t.id, false);
  };
  return (
    <Section id="personal-tasks" title="Personal tasks" stale={stale}>
      {projects.map((p) => (
        <div key={p.key} className="repo-group">
          <h3 className="repo-head ready-project" dir="auto">
            {p.name}
          </h3>
          <Split
            rows={p.tasks.map((t) => {
              const seconds = queue.secondsLeft(t.id);
              const a = asked.get(t.id);
              // What was asked about the task as it was then: a repeating one read again with its
              // next date is a new line.
              const state = a && a.due === t.due ? a : null;
              const ticked =
                seconds !== null || state?.kind === 'sending' || state?.kind === 'closed';
              const talk = chats.get(t.id);
              const says =
                seconds !== null
                  ? `done in ${seconds} s`
                  : state?.kind === 'sending'
                    ? 'closing…'
                    : state?.kind === 'closed'
                      ? 'done'
                      : null;
              return (
                <li key={t.id} className="row card">
                  <div className="head">
                    <input
                      type="checkbox"
                      className="personal-check"
                      checked={ticked}
                      aria-disabled={
                        !ready || state?.kind === 'sending' || state?.kind === 'closed'
                      }
                      title="Done: closes it in Todoist; after 5 seconds you can undo"
                      aria-label={`Done: ${t.title}`}
                      onChange={() => {
                        if (seconds !== null) queue.undo(t.id);
                        else if (
                          ready &&
                          (!state || state.kind === 'failed' || state.kind === 'dropped')
                        )
                          start(t);
                      }}
                    />
                    <span className="row-title personal-title" title={t.title}>
                      {t.url ? (
                        <a
                          href={t.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          title="Open in Todoist"
                        >
                          <bdi dir="auto">{t.title}</bdi>
                        </a>
                      ) : (
                        <bdi dir="auto">{t.title}</bdi>
                      )}
                    </span>
                    {t.dueWords && (
                      <span className={`personal-due${t.overdue ? ' bad' : ''}`}>
                        {t.overdue && <span className="visually-hidden">overdue, </span>}
                        {t.dueWords}
                      </span>
                    )}
                    {t.labels.length > 0 && (
                      <span
                        className="personal-labels"
                        title={t.labels.map((l) => l.name).join(', ')}
                      >
                        {t.labels.map((l) => (
                          <span
                            key={l.name}
                            className={`chip personal-label${l.urgent ? ' bad' : ''}`}
                            dir="auto"
                          >
                            {l.name}
                          </span>
                        ))}
                      </span>
                    )}
                    <span className="row-state" role="status">
                      {says && <span className="warn">{says}</span>}
                    </span>
                    {(seconds !== null || (chatBot && !ticked)) && (
                      <span className="row-actions">
                        {seconds !== null ? (
                          <button
                            type="button"
                            className="link row-action"
                            onClick={() => queue.undo(t.id)}
                          >
                            Undo<span className="visually-hidden"> done: {t.title}</span>
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="link row-action"
                            aria-disabled={!ready || talk?.busy === true}
                            title={`Start a new chat with ${chatBot} about this task`}
                            onClick={() => {
                              if (ready && !talk?.busy) void chat(t.id);
                            }}
                          >
                            Chat<span className="visually-hidden"> about: {t.title}</span>
                          </button>
                        )}
                      </span>
                    )}
                  </div>
                  {state?.kind === 'failed' && (
                    <p className="compose-note bad">{`Not closed: ${state.error}`}</p>
                  )}
                  {state?.kind === 'dropped' && (
                    <DoneNote text={state.reason} tone="warn" dismiss={() => set(t.id, null)} />
                  )}
                  {talk && !talk.busy && 'error' in talk && (
                    <p className="compose-note bad">{`No chat: ${talk.error}`}</p>
                  )}
                  {talk && !talk.busy && 'at' in talk && !doneNoteOver(talk.at, now) && (
                    <DoneNote
                      text={`Chat started: in ${talk.bot}'s chats in Orca`}
                      tone="good"
                      dismiss={() => setChat(t.id, null)}
                    />
                  )}
                </li>
              );
            })}
          />
        </div>
      ))}
    </Section>
  );
}
