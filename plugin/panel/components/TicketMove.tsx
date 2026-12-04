import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { TicketMove } from '../../../src/ticket-move-rule';
import { moveTicket } from '../bridge';
import { doneNoteOver } from '../model/actions';
import type { TaskView } from '../model/tasks';
import { useRowStates } from '../row-states';
import { useUndoQueue } from '../undo';
import { DoneNote } from './bits';

/**
 * A suggested move of a ticket in Notion (`→ In review`, `→ Done`): one click, then 5 seconds
 * to undo, as Clean up has, then the worker checks it again and writes. Nothing is kept in
 * storage: closing the panel during the countdown sends nothing, and a reload forgets every
 * answer. A move that is over (made, or dropped) is said until dismissed, or for `DONE_NOTE_MS`;
 * a failed one stays, with its Retry.
 */

type MoveState =
  | { kind: 'counting'; seconds: number }
  | { kind: 'sending' }
  /** Written (or already so in Notion); `warning`: the PR field was left empty, and why. */
  | { kind: 'moved'; warning: string | null; at: Date }
  /** The ticket was no longer as the suggestion assumed: nothing written. */
  | { kind: 'dropped'; reason: string; at: Date }
  | { kind: 'failed'; error: string };

type Asked = Exclude<MoveState, { kind: 'counting' }> & { move: TicketMove };

export interface TicketMoves {
  canAct: boolean;
  /** Where this ticket's move stands; null: nothing asked about its current suggestion. */
  of(t: TaskView): MoveState | null;
  start(t: TaskView): void;
  undo(id: string): void;
  /** Hides what a move that is over says; nothing is sent. */
  dismiss(id: string): void;
  focus: { id: string; to: 'undo' | 'action' } | null;
}

export function useTicketMoves(ready: boolean, now: Date): TicketMoves {
  const [asked, set] = useRowStates<Asked>();
  const [focus, setFocus] = useState<TicketMoves['focus']>(null);
  const moves = useRef(new Map<string, TicketMove>());
  const send = useCallback(
    async (id: string) => {
      const move = moves.current.get(id);
      if (!move) return;
      set(id, { kind: 'sending', move });
      const r = await moveTicket(id, move.to, move.from);
      if (!r.ok) return set(id, { kind: 'failed', error: r.error, move });
      const a = r.body.move;
      const at = new Date();
      set(
        id,
        a.outcome === 'dropped'
          ? { kind: 'dropped', reason: a.reason, at, move }
          : { kind: 'moved', warning: a.warning, at, move },
      );
    },
    [set],
  );
  const queue = useUndoQueue((id) => void send(id));
  useEffect(() => {
    if (focus) setFocus(null);
  }, [focus]);

  return {
    canAct: ready,
    of: (t) => {
      const seconds = queue.secondsLeft(t.id);
      if (seconds !== null) return { kind: 'counting', seconds };
      const a = asked.get(t.id);
      // What was asked from another status, or another suggestion, says nothing now; a moved
      // ticket keeps its PR field's warning until dismissed or its time is over.
      if (!a || (a.kind !== 'failed' && a.kind !== 'sending' && doneNoteOver(a.at, now)))
        return null;
      const same = t.status === a.move.from && t.move?.to === a.move.to;
      return same || (a.kind === 'moved' && a.warning) ? a : null;
    },
    start: (t) => {
      if (!t.move) return;
      moves.current.set(t.id, t.move);
      set(t.id, null);
      queue.schedule(t.id, false);
      setFocus({ id: t.id, to: 'undo' });
    },
    undo: (id) => {
      queue.undo(id);
      setFocus({ id, to: 'action' });
    },
    dismiss: (id) => set(id, null),
    focus,
  };
}

/** At the right end of the ticket's line: the suggestion, its countdown and Undo, or its state. */
export function MoveControl({ t, moves }: { t: TaskView; moves: TicketMoves }) {
  const state = moves.of(t);
  const button = useRef<HTMLButtonElement>(null);
  const undo = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (moves.focus?.id === t.id) (moves.focus.to === 'undo' ? undo : button).current?.focus();
  });
  const name = t.taskId ?? t.title;
  const to = t.move?.status ?? '';
  let says: string | null = null;
  let spoken: string | null = null;
  if (state?.kind === 'counting') {
    says = `moving in ${state.seconds} s`;
    spoken = `${name} will move to ${to} in Notion in 5 seconds unless you undo`;
  } else if (state?.kind === 'sending') says = 'moving…';
  else if (state?.kind === 'moved' && t.move) says = 'moved';
  const offer = t.move && (!state || state.kind === 'failed');
  return (
    <>
      <span className="row-state" role="status">
        {says && (
          <span aria-hidden="true" className="warn">
            {says}
          </span>
        )}
        {(spoken ?? says) && <span className="visually-hidden">{spoken ?? says}</span>}
      </span>
      {state?.kind === 'counting' && (
        <button
          type="button"
          ref={undo}
          className="link row-action"
          onClick={() => moves.undo(t.id)}
        >
          Undo<span className="visually-hidden"> the move of {name}</span>
        </button>
      )}
      {offer && (
        <button
          type="button"
          ref={button}
          className="link row-action"
          aria-disabled={!moves.canAct}
          title={`Move it to ${to} in Notion; after 5 seconds you can undo`}
          onClick={() => {
            if (moves.canAct) moves.start(t);
          }}
        >
          {state?.kind === 'failed' ? `Retry → ${to}` : `→ ${to}`}
          <span className="visually-hidden">: {name}</span>
        </button>
      )}
    </>
  );
}

/** Under the ticket's line: why a move was dropped or failed, or why its PR field was left empty. */
export function MoveNote({ t, moves }: { t: TaskView; moves: TicketMoves }) {
  const state = moves.of(t);
  if (state?.kind === 'failed')
    return <p className="compose-note bad">{`Not moved: ${state.error}`}</p>;
  const text =
    state?.kind === 'dropped'
      ? `Not moved: ${state.reason}`
      : state?.kind === 'moved'
        ? state.warning
        : null;
  return text && <DoneNote text={text} tone="warn" dismiss={() => moves.dismiss(t.id)} />;
}
