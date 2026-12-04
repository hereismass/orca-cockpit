import { openLink, showWorkspace } from '../bridge';
import type { ActionResult } from '../model/actions';
import type { ActionRun, ActionView } from '../model/contract';
import { type ActionAsk, actionSays } from '../model/work-actions';
import { useRowStates } from '../row-states';
import { useUndoQueue } from '../undo';

/**
 * The line of work actions under the header, one button each (`actions` in the settings). An
 * agent action starts at the click; a workflow counts down 5 seconds with an Undo first, as Clean
 * up does, and stays off while its dispatch holds it; a link is a link, which the panel's click
 * handler opens (`links.ts`).
 */
export function ActionLine({
  actions,
  releases,
  ready,
  now,
  run,
}: {
  actions: ActionView[];
  /** Release status beside an action, by label (`releaseNotes`). */
  releases: Map<string, string>;
  /** The worker answers. */
  ready: boolean;
  now: Date;
  run: (label: string) => Promise<ActionResult<ActionRun>>;
}) {
  const [asks, set] = useRowStates<ActionAsk>();
  const send = async (label: string) => {
    set(label, { state: 'sending' });
    const r = await run(label);
    if (!r.ok) set(label, { state: 'failed', error: r.error });
    else if (r.body.kind === 'agent')
      set(label, {
        state: 'agent',
        agent: r.body.agent,
        workspace: r.body.workspace,
        warning: r.body.warning,
      });
    else set(label, { state: 'dispatched', dispatched: r.body.dispatched });
  };
  const queue = useUndoQueue((label) => void send(label));
  if (actions.length === 0) return null;

  const show = async (label: string, ask: Extract<ActionAsk, { state: 'agent' }>) => {
    const r = await showWorkspace(ask.workspace);
    if (!r.ok) set(label, { ...ask, warning: `Not shown: ${r.error}` });
  };

  return (
    <nav className="actions-line" aria-label="Work actions">
      <ul>
        {actions.map((a) => {
          const seconds = queue.secondsLeft(a.label);
          const asked = asks.get(a.label) ?? null;
          const ask: ActionAsk | null = seconds !== null ? { state: 'counting', seconds } : asked;
          const says = actionSays(a, ask, now);
          const off = says.off || !ready;
          const note = says.note;
          return (
            <li key={a.label}>
              {a.kind === 'link' && a.url ? (
                <a className="btn" href={a.url} title={a.url}>
                  {a.label}
                </a>
              ) : says.undo ? (
                <button type="button" className="btn" onClick={() => queue.undo(a.label)}>
                  Undo<span className="visually-hidden"> {a.label}</span>
                </button>
              ) : (
                <button
                  type="button"
                  className="btn"
                  aria-disabled={off}
                  title={a.kind === 'workflow' ? 'Starts after 5 seconds you can undo' : undefined}
                  onClick={() => {
                    if (off) return;
                    if (a.kind === 'workflow') {
                      set(a.label, null);
                      queue.schedule(a.label, false);
                    } else void send(a.label);
                  }}
                >
                  {a.label}
                </button>
              )}
              {releases.has(a.label) && (
                <span className="action-note">{releases.get(a.label)}</span>
              )}
              {note && (
                <span className={`action-note ${note.tone}`} role="status">
                  {note.text}
                  {note.link && (
                    <>
                      {' · '}
                      <button
                        type="button"
                        className="link"
                        onClick={() => {
                          const link = note.link;
                          if (link && 'runs' in link) void openLink(link.runs);
                          else if (asked?.state === 'agent') void show(a.label, asked);
                        }}
                      >
                        {'runs' in note.link ? 'Runs on GitHub' : 'Show'}
                      </button>
                    </>
                  )}
                </span>
              )}
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
