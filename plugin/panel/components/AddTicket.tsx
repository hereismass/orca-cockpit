import { useEffect, useMemo, useRef, useState } from 'react';
import { TICKET_TITLE_MAX, ticketTitleError } from '../../../src/ticket-tie-rule';
import { type AddAnswer, ticketAdd } from '../bridge';
import { doneNoteOver } from '../model/actions';
import type { JsonItem } from '../model/contract';
import type { TaskView } from '../model/tasks';
import {
  type AddTarget,
  boardStarted,
  linkableTickets,
  matchesFilter,
  offersTitle,
} from '../model/ticket-add';
import { useRowStates } from '../row-states';
import { DoneNote } from './bits';

/**
 * Add ticket: on a block of My work with no ticket, a modal to link a ticket Start work would
 * take, or to create one; on confirm the modal closes and the block says where it stands. The
 * worker checks it all again (`src/dashboard/ticket-add.ts`). Nothing is kept in storage: a
 * reload forgets every answer, never what Notion or GitHub hold.
 */

type TitleState =
  | { kind: 'sending' }
  | { kind: 'done'; outcome: 'added' | 'already'; id: string; at: Date }
  | { kind: 'failed'; error: string };

type AddState =
  | { kind: 'sending' }
  | { kind: 'failed'; error: string; at: Date }
  | (Omit<AddAnswer, 'title' | 'titleError'> & {
      kind: 'added';
      title: TitleState | null;
      at: Date;
    });

type Request = Parameters<typeof ticketAdd.add>[0];

export interface TicketAdds {
  canAct: boolean;
  /** Where the block's Add ticket stands; null: nothing asked, or its note's time is over. */
  of(key: string): AddState | null;
  /** The answer about a ticket now on a row of its own: its title's state, a note. */
  ofTicket(id: string): { key: string; state: Extract<AddState, { kind: 'added' }> } | null;
  send(key: string, request: Request): void;
  retryTitle(key: string): void;
  dismiss(key: string): void;
}

export function useTicketAdds(ready: boolean, now: Date): TicketAdds {
  const [asked, set] = useRowStates<AddState>();
  const title = (r: { ok: true; body: AddAnswer } | { ok: false; error: string }) =>
    r.ok
      ? r.body.title
        ? ({ kind: 'done', ...r.body.title, at: new Date() } as const)
        : r.body.titleError
          ? ({ kind: 'failed', error: r.body.titleError } as const)
          : null
      : null;
  const over = (s: AddState) =>
    (s.kind === 'failed' || s.kind === 'added') &&
    doneNoteOver(s.at, now) &&
    !(s.kind === 'added' && s.title?.kind === 'failed');
  return {
    canAct: ready,
    of: (key) => {
      const s = asked.get(key);
      return s && !over(s) ? s : null;
    },
    ofTicket: (id) => {
      for (const [key, s] of asked)
        if (s.kind === 'added' && s.ticket === id && !over(s)) return { key, state: s };
      return null;
    },
    send: (key, request) => {
      set(key, { kind: 'sending' });
      void ticketAdd.add(request).then((r) => {
        const at = new Date();
        set(
          key,
          r.ok
            ? { kind: 'added', ...r.body, title: title(r), at }
            : { kind: 'failed', error: r.error, at },
        );
      });
    },
    retryTitle: (key) => {
      const s = asked.get(key);
      if (s?.kind !== 'added') return;
      set(key, { ...s, title: { kind: 'sending' } });
      void ticketAdd.rename(s.ticket).then((r) =>
        set(key, {
          ...s,
          title: r.ok
            ? { kind: 'done', ...r.body.title, at: new Date() }
            : { kind: 'failed', error: r.error },
        }),
      );
    },
    dismiss: (key) => set(key, null),
  };
}

/** Under a block with no ticket: Add ticket being sent, refused, or a ticket made but not tied. */
export function AddBlockNote({ k, adds }: { k: string; adds: TicketAdds }) {
  const s = adds.of(k);
  if (s?.kind === 'sending')
    return (
      <p className="compose-note" role="status">
        Adding a ticket…
      </p>
    );
  if (s?.kind === 'failed')
    return <DoneNote text={`Not added: ${s.error}`} tone="warn" dismiss={() => adds.dismiss(k)} />;
  if (s?.kind === 'added' && !s.tied && s.note)
    return <DoneNote text={s.note} tone="warn" dismiss={() => adds.dismiss(k)} />;
  return null;
}

/** Under the ticket's line once added: what became of the pull request's title. */
export function AddTicketNote({ t, adds }: { t: TaskView; adds: TicketAdds }) {
  const found = adds.ofTicket(t.id);
  const title = found?.state.title;
  if (!found || !title) return null;
  const id = t.taskId ?? 'its ID';
  if (title.kind === 'sending')
    return (
      <p className="compose-note" role="status">
        Adding ({id}) to the pull request’s title…
      </p>
    );
  if (title.kind === 'failed')
    return (
      <p className="compose-note bad" role="status">
        The pull request’s title was not changed: {title.error}{' '}
        <button
          type="button"
          className="link"
          disabled={!adds.canAct}
          onClick={() => adds.retryTitle(found.key)}
        >
          Retry title
        </button>
      </p>
    );
  return (
    <DoneNote
      text={
        title.outcome === 'added'
          ? `Added (${title.id}) to the pull request’s title.`
          : `The pull request’s title already holds ${title.id}.`
      }
      tone="good"
      dismiss={() => adds.dismiss(found.key)}
    />
  );
}

/** Native modal, as Start work's: siblings are inert, Tab stays within it, Escape closes. */
export function AddTicket({
  target,
  items,
  boards,
  close,
  send,
  opener,
}: {
  target: AddTarget;
  items: JsonItem[];
  boards: string[];
  close: () => void;
  send: (key: string, request: Request) => void;
  opener: HTMLElement;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const tickets = useMemo(() => linkableTickets(items), [items]);
  const [mode, setMode] = useState<'link' | 'create'>(tickets.length ? 'link' : 'create');
  const [filter, setFilter] = useState('');
  const [picked, setPicked] = useState<string | null>(null);
  const [board, setBoard] = useState(target.board);
  const [title, setTitle] = useState(target.title.slice(0, TICKET_TITLE_MAX));
  const [assign, setAssign] = useState(true);
  const [start, setStart] = useState(true);
  const [rename, setRename] = useState(true);
  useEffect(() => {
    const el = dialog.current;
    el?.showModal();
    return () => {
      el?.close();
      if (opener.isConnected) opener.focus();
      else document.querySelector<HTMLElement>('button.refresh')?.focus();
    };
  }, [opener]);

  const linking = mode === 'link';
  const shown = tickets.filter((t) => matchesFilter(t, filter));
  const ticket = tickets.find((t) => t.id === picked) ?? null;
  const titleError = linking ? null : ticketTitleError(title);
  const offerTitle = offersTitle(target.prTitle, linking ? (ticket?.taskId ?? null) : 'new');
  const started = (linking ? ticket?.startedStatus : boardStarted(items, board)) ?? 'In progress';
  // A ticket from Ready for dev (the only listed one not the owner's) is taken, as Start work
  // takes it: always assigned to the owner and moved to In progress.
  const taking = linking && ticket?.mine === false;
  const offerStart = !linking || (ticket?.group === 'to_do' && !taking);
  const ready = linking ? ticket !== null : !titleError;
  function submit() {
    if (!ready) return;
    send(target.key, {
      mode,
      ticket: linking ? picked : null,
      board: linking ? null : board,
      title: linking ? null : title.trim(),
      assign: linking || assign,
      start: taking || (offerStart && start),
      workspace: target.workspace,
      pr: target.pr,
      rename: offerTitle && rename,
    });
    close();
  }
  return (
    <dialog
      ref={dialog}
      className="work-dialog"
      aria-labelledby="add-ticket-title"
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <h2 id="add-ticket-title">Add ticket</h2>
        <p className="work-ticket">
          <bdi>{target.title || target.pr}</bdi>
        </p>
        <fieldset className="add-mode">
          <legend className="visually-hidden">How</legend>
          {(['link', 'create'] as const).map((m) => (
            <label key={m}>
              <input
                type="radio"
                name="add-mode"
                checked={mode === m}
                onChange={() => setMode(m)}
              />
              {m === 'link' ? 'Link existing' : 'Create'}
            </label>
          ))}
        </fieldset>
        {linking ? (
          <>
            <label>
              Filter
              <input
                type="search"
                value={filter}
                placeholder="ID or title"
                onChange={(e) => setFilter(e.target.value)}
              />
            </label>
            <fieldset className="add-tickets">
              <legend className="visually-hidden">Ticket</legend>
              {shown.map((t) => (
                <label key={t.id}>
                  <input
                    type="radio"
                    name="add-ticket"
                    checked={picked === t.id}
                    onChange={() => setPicked(t.id)}
                  />
                  <span>
                    <span className="board-label board-plain">{t.label}</span>{' '}
                    {t.taskId && <span className="ref">{t.taskId} </span>}
                    <bdi dir="auto">{t.title}</bdi>
                    <span className="status"> · {t.status}</span>
                  </span>
                </label>
              ))}
              {!shown.length && (
                <p className="hint">
                  {tickets.length
                    ? 'No ticket matches.'
                    : 'None of your open tickets is free of work. Create one instead.'}
                </p>
              )}
            </fieldset>
          </>
        ) : (
          <>
            <label>
              Board
              <select value={board} onChange={(e) => setBoard(e.target.value)}>
                {boards.map((b) => (
                  <option key={b} value={b}>
                    {b}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Title
              <input
                type="text"
                value={title}
                maxLength={TICKET_TITLE_MAX}
                aria-invalid={titleError ? true : undefined}
                onChange={(e) => setTitle(e.target.value)}
              />
            </label>
            {titleError && title && (
              <p role="status" className="warn">
                {titleError}
              </p>
            )}
          </>
        )}
        {!linking && (
          <label className="check">
            <input type="checkbox" checked={assign} onChange={(e) => setAssign(e.target.checked)} />
            Assign to me
          </label>
        )}
        {taking && <p>It is ready for dev: it will be assigned to you and moved to {started}.</p>}
        {offerStart && (
          <label className="check">
            <input type="checkbox" checked={start} onChange={(e) => setStart(e.target.checked)} />
            {linking ? `Move to ${started}` : `Status ${started}`}
          </label>
        )}
        {offerTitle && (
          <label className="check">
            <input type="checkbox" checked={rename} onChange={(e) => setRename(e.target.checked)} />
            {linking && ticket?.taskId
              ? `Add (${ticket.taskId}) to the pull request’s title`
              : 'Add the new ticket’s ID to the pull request’s title'}
          </label>
        )}
        <p>
          {linking
            ? 'Cockpit checks the ticket in Notion again before it writes, then ties it to this work.'
            : 'One new page on the board, with this title and what is ticked; then cockpit ties it to this work.'}
        </p>
        <div className="work-buttons">
          <button className="btn" type="button" onClick={close}>
            Cancel
          </button>
          <button className="btn" type="submit" disabled={!ready}>
            {linking ? 'Link ticket' : 'Create ticket'}
          </button>
        </div>
      </form>
    </dialog>
  );
}
