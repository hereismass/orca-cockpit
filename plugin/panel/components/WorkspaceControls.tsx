import { type ReactNode, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ActionResult } from '../model/actions';
import { type RowCleanup, rowCleanup } from '../model/cleanup';
import type { EnvScan, Removal, RemovalStarted, ReviewShow } from '../model/contract';
import { ago } from '../model/format';
import type { WorkspaceView } from '../model/view';
import { useRowStates } from '../row-states';
import { useUndoQueue } from '../undo';
import { type EnvControl, LocalEnvChips, useEnvControl } from './LocalEnvs';

/**
 * A workspace's own controls, wherever its row is (My work, or its To review row): Show, Clean up
 * with its 5-second undo, Remove anyway, its local servers, and the notes under the row.
 */

/** The actions on a workspace: Show and Clean up. */
export interface WorkspaceActions {
  /** The worker answers: the actions can work. */
  ready: boolean;
  /** Where each removal stands in the worker, by workspace id. */
  removals: Removal[];
  /** `branch` is the one the row showed: the worker refuses if the workspace is on another now. */
  remove: (
    id: string,
    force: boolean,
    branch: string | null,
  ) => Promise<ActionResult<RemovalStarted>>;
  /** Shows the workspace in Orca (`orca worktree activate`): no agent, nothing typed. */
  show: (id: string) => Promise<ActionResult<ReviewShow>>;
  /** The local web servers each workspace runs, as last scanned. */
  envs: EnvScan;
  /** Opens one in an Orca browser tab in its workspace, then `show`s the workspace. */
  openEnv: (id: string, port: number) => Promise<ActionResult<{ opened: string }>>;
}

/** A Show asked for and not answered yet, or why it failed. */
type RowShow = { busy: true } | { busy: false; error: string };

/** Where focus goes after an action on a row replaced the button that had it. */
type FocusTo = { id: string; to: 'undo' | 'action' } | null;

/** Which of a workspace's controls had focus. */
type FocusedControl = 'undo' | 'action' | 'show' | 'status';
/** How long focus that left with a workspace's controls waits for them to show elsewhere. */
const HANDOVER_MS = 1_000;

/**
 * Show and Clean up for every workspace the panel lists, under "My work" and under "To review"
 * alike: one 5-second undo queue, so a countdown keeps going wherever its workspace is listed.
 */
export interface WorkspaceControl {
  canAct: boolean;
  removals: Removal[];
  cleanupOf: (w: WorkspaceView) => RowCleanup;
  /** The last request was refused before it reached Orca (too many, the worker away, ...). */
  errorOf: (id: string) => { message: string; force: boolean } | null;
  showOf: (id: string) => RowShow | null;
  focus: FocusTo;
  show: (id: string) => void;
  cleanUp: (w: WorkspaceView, force: boolean) => void;
  undo: (id: string) => void;
  /**
   * A workspace's controls went away with focus in them: its row moved to the other section
   * (a review request went during a countdown, say). The controls shown next for it take focus.
   */
  focusLeft: (id: string, control: FocusedControl) => void;
  /** Focus left with this workspace's controls just before: where it was. Asked once. */
  focusToTake: (id: string) => FocusedControl | null;
  envs: EnvControl;
}

/**
 * @param loaded changes each time the store is loaded again (after a sync, say): a Show that
 *   failed is then no longer said.
 */
export function useWorkspaceControl(
  actions: WorkspaceActions,
  now: Date,
  loaded: unknown,
): WorkspaceControl {
  const [errors, setError] = useRowStates<{ message: string; force: boolean }>();
  const [shows, setShow, setShows] = useRowStates<RowShow>();
  const [focus, setFocus] = useState<FocusTo>(null);
  /** The branch each row showed when it was clicked: the worker checks it is still that one. */
  const shown = useRef(new Map<string, string | null>());
  const remove = useRef(actions.remove);
  remove.current = actions.remove;
  const showIn = useRef(actions.show);
  showIn.current = actions.show;
  const handover = useRef<{ id: string; control: FocusedControl; at: number } | null>(null);
  const envs = useEnvControl(actions.envs, actions.openEnv, actions.show);

  // biome-ignore lint/correctness/useExhaustiveDependencies: runs on each new load, on purpose
  useEffect(() => {
    setShows((m) => {
      const busy = [...m].filter(([, s]) => s.busy);
      return busy.length === m.size ? m : new Map(busy);
    });
  }, [loaded]);

  const show = useCallback(
    async (id: string) => {
      setShow(id, { busy: true });
      const r = await showIn.current(id);
      setShow(id, r.ok ? null : { busy: false, error: r.error });
    },
    [setShow],
  );

  const send = useCallback(
    async (id: string, force: boolean) => {
      const r = await remove.current(id, force, shown.current.get(id) ?? null);
      if (!r.ok) {
        setError(id, { message: r.error, force });
      }
    },
    [setError],
  );
  const queue = useUndoQueue((id, force) => void send(id, force));

  // Focus moves once, on the render that follows the action.
  useEffect(() => {
    if (focus) setFocus(null);
  }, [focus]);

  const byId = new Map(actions.removals.map((r) => [r.workspaceId, r]));
  return {
    canAct: actions.ready,
    removals: actions.removals,
    cleanupOf: (w) => {
      const seconds = queue.secondsLeft(w.id);
      const p = queue.get(w.id);
      return rowCleanup(
        w.noCleanUp === null,
        seconds !== null && p ? { seconds, force: p.force } : null,
        byId.get(w.id) ?? null,
        now,
      );
    },
    errorOf: (id) => errors.get(id) ?? null,
    showOf: (id) => shows.get(id) ?? null,
    focus,
    show: (id) => void show(id),
    cleanUp: (w, force) => {
      setError(w.id, null);
      setShow(w.id, null);
      shown.current.set(w.id, w.branch);
      queue.schedule(w.id, force);
      setFocus({ id: w.id, to: 'undo' });
    },
    undo: (id) => {
      queue.undo(id);
      setFocus({ id, to: 'action' });
    },
    focusLeft: (id, control) => {
      handover.current = { id, control, at: Date.now() };
    },
    focusToTake: (id) => {
      const h = handover.current;
      if (!h || h.id !== id) return null;
      handover.current = null;
      return Date.now() - h.at <= HANDOVER_MS ? h.control : null;
    },
    envs,
  };
}

/** Show is offered only on a workspace that is not being removed nor perhaps gone. */
function showable(cleanup: RowCleanup): boolean {
  return cleanup.kind === 'ready' || cleanup.kind === 'failed' || cleanup.kind === 'none';
}

/** What a note under a row says, and how. */
type Note = { text: string; tone: 'bad' | 'warn' };

/**
 * What a workspace's Clean up and Show say: its state next to its actions (`state`, and what a
 * screen reader hears, `spoken`), and the notes under the row.
 */
function workspaceSays(w: WorkspaceView, now: Date, ctl: WorkspaceControl, offerShow: boolean) {
  const cleanup = ctl.cleanupOf(w);
  const error = ctl.errorOf(w.id);
  const show = ctl.showOf(w.id);
  let state: string | null = null;
  /** What a screen reader hears: the countdown is not read out every second. */
  let spoken: string | null = null;
  let note: Note | null = null;
  switch (cleanup.kind) {
    case 'counting':
      state = `${cleanup.force ? 'removing anyway' : 'removing'} in ${cleanup.seconds} s`;
      spoken = `${w.title} will be removed${cleanup.force ? ' with --force' : ''} in 5 seconds unless you undo`;
      break;
    case 'removing':
      state = cleanup.force ? 'removing anyway…' : 'removing…';
      spoken = `removing ${w.title}`;
      break;
    case 'failed':
      // How old git's answer is: the list of files in it may no longer be what is there.
      state = `not removed · ${ago(cleanup.at, now)}`;
      note = { text: cleanup.message, tone: 'bad' };
      spoken = `${w.title} was not removed: ${cleanup.message}`;
      break;
    case 'unsure':
      state = 'may not be removed';
      note = { text: cleanup.message, tone: 'warn' };
      spoken = `${w.title}: ${cleanup.message}`;
      break;
  }
  // Show only switches Orca to the workspace. Not on a row being removed or perhaps gone, nor on a
  // folder that is not git (Orca's command line cannot open one).
  const canShow = offerShow && w.git && showable(cleanup);
  const showError = canShow && show && !show.busy ? `Not shown: ${show.error}` : null;
  if (showError) spoken = `${w.title}: ${showError}${spoken ? `. ${spoken}` : ''}`;
  // The last request was refused before it reached Orca (too many, the worker away...):
  // said on the row whatever its state, so it is not read as Orca's answer.
  const notSent = error && cleanup.kind !== 'counting' ? `Not sent: ${error.message}` : null;
  if (notSent) spoken = `${w.title}: ${notSent}${spoken ? `. ${spoken}` : ''}`;
  const notes: Note[] = [
    ...(showError ? [{ text: showError, tone: 'bad' as const }] : []),
    ...(notSent ? [{ text: notSent, tone: 'bad' as const }] : []),
    ...(note ? [note] : []),
  ];
  return { cleanup, show, canShow, state, spoken, notes };
}

/**
 * A workspace's Clean up (and Show, with `offerShow`) and its state, at the end of a row's title
 * line (or of its own places line, for a second workspace on the row); what they say beyond a
 * word or two is a note under the row (`WorkspaceNotes`). `ownShow` is a row's own way to show
 * the workspace (on a review), kept with the actions and offered as Show is.
 */
export function WorkspaceControls({
  w,
  now,
  ctl,
  offerShow,
  ownShow,
  describedBy,
}: {
  w: WorkspaceView;
  now: Date;
  ctl: WorkspaceControl;
  offerShow: boolean;
  ownShow?: ReactNode;
  /** The hint said while the worker does not answer. */
  describedBy: string;
}) {
  const { cleanup, show, canShow, state, spoken } = workspaceSays(w, now, ctl, offerShow);
  const { canAct, focus } = ctl;
  const status = useRef<HTMLSpanElement>(null);
  const undo = useRef<HTMLButtonElement>(null);
  const action = useRef<HTMLButtonElement>(null);
  const showRef = useRef<HTMLButtonElement>(null);
  const kind = useRef(cleanup.kind);
  const control = useRef(ctl);
  control.current = ctl;

  // The workspace's controls moved from one section to the other (its review request went):
  // focus that was in them follows them instead of falling to the page.
  useLayoutEffect(() => {
    const to = control.current.focusToTake(w.id);
    const active = document.activeElement;
    if (to && (active === null || active === document.body)) {
      const target = { undo, action, show: showRef, status }[to];
      (target.current ?? undo.current ?? action.current ?? status.current)?.focus();
    }
    return () => {
      const now = document.activeElement;
      const which: FocusedControl | null =
        now === undo.current
          ? 'undo'
          : now === action.current
            ? 'action'
            : now === showRef.current
              ? 'show'
              : now === status.current
                ? 'status'
                : null;
      if (which) control.current.focusLeft(w.id, which);
    };
  }, [w.id]);

  useLayoutEffect(() => {
    const was = kind.current;
    kind.current = cleanup.kind;
    if (focus?.id === w.id) {
      (focus.to === 'undo' ? undo : action).current?.focus();
      return;
    }
    // The countdown ended while its Undo had focus: keep it on the row, on what it says now.
    const active = typeof document === 'undefined' ? null : document.activeElement;
    const row = status.current?.closest('li');
    if (
      was === 'counting' &&
      cleanup.kind !== 'counting' &&
      (active === null || active === document.body || row?.contains(active))
    ) {
      status.current?.focus();
    }
  });

  const described = canAct ? undefined : describedBy;
  const button = (force: boolean, label: string) => (
    <button
      type="button"
      ref={action}
      className={`link row-action${force ? ' danger' : ''}`}
      aria-disabled={!canAct}
      aria-describedby={described}
      title={
        force
          ? 'Remove it with --force: uncommitted and untracked changes are deleted'
          : 'Remove it with Orca, after 5 seconds you can undo'
      }
      onClick={() => {
        if (canAct) ctl.cleanUp(w, force);
      }}
    >
      {label}
      <span className="visually-hidden"> {w.title}</span>
    </button>
  );

  let controls: ReactNode = null;
  switch (cleanup.kind) {
    case 'ready':
    case 'unsure':
      controls = button(false, 'Clean up');
      break;
    case 'counting':
      controls = (
        <button type="button" ref={undo} className="link row-action" onClick={() => ctl.undo(w.id)}>
          Undo<span className="visually-hidden"> the removal of {w.title}</span>
        </button>
      );
      break;
    case 'failed':
      // Only git's refusal of a folder with changes is answered by forcing it.
      controls = cleanup.canForce ? button(true, 'Remove anyway') : button(false, 'Clean up');
      break;
  }
  const showButton = canShow && (
    <button
      type="button"
      ref={showRef}
      className="link row-action"
      aria-disabled={!canAct || show?.busy === true}
      aria-describedby={described}
      title="Switch Orca to this workspace"
      onClick={() => {
        if (canAct && !show?.busy) ctl.show(w.id);
      }}
    >
      Show<span className="visually-hidden"> {w.title}</span>
    </button>
  );

  return (
    <>
      <span
        ref={status}
        tabIndex={-1}
        className="row-state"
        role="status"
        title={state ?? undefined}
      >
        {state && (
          <span aria-hidden="true" className={cleanup.kind === 'failed' ? 'bad' : 'warn'}>
            {state}
          </span>
        )}
        {spoken && <span className="visually-hidden">{spoken}</span>}
      </span>
      {showable(cleanup) && ownShow}
      {showButton}
      {controls}
    </>
  );
}

/**
 * Under a workspace's line: its local servers, then what its Clean up and Show say beyond a word
 * (Orca's message, a request not sent, a Show that failed), a line each. `name`: the row has
 * several workspaces, so each line says which.
 */
export function WorkspaceNotes({
  w,
  now,
  ctl,
  offerShow,
  name = false,
}: {
  w: WorkspaceView;
  now: Date;
  ctl: WorkspaceControl;
  offerShow: boolean;
  name?: boolean;
}) {
  const { notes } = workspaceSays(w, now, ctl, offerShow);
  return (
    <>
      <LocalEnvChips w={w} ctl={ctl} name={name} />
      {notes.map((n) => (
        <p key={n.text} className={`compose-note ${n.tone}`}>
          {name ? `${w.title}: ${n.text}` : n.text}
        </p>
      ))}
    </>
  );
}
