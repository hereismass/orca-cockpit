import { type ReactNode, useEffect, useRef, useState } from 'react';
import { DEFAULT_EFFORT, EFFORTS } from '../../../src/launch-rule';
import {
  WORK_PROMPT_MAX,
  WORKSPACE_NAME_MAX,
  type WorkOptions,
  workPrompt,
  workPromptError,
  workspaceName,
  workspaceNameError,
} from '../../../src/start-work-rule';
import { ticketWork, type WorkTarget } from '../bridge';
import type { TaskView } from '../model/tasks';

export type TicketAction = (ticket: TaskView, allowStart?: boolean) => ReactNode;

/** A UUID-shaped key (`LAUNCH_KEY`). Not `crypto.randomUUID`: it needs a secure context, which
 * Orca's isolated panel frame may not be. */
function launchKey(): string {
  const h = [...crypto.getRandomValues(new Uint8Array(16))]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** Native modal: siblings are inert, Tab stays within it, Escape closes. A submitted launch
 * continues if the panel closes; only another explicit click can resume an interrupted step.
 * With no ticket, New work: the same launch, with nothing in Notion. */
export function StartWork({
  ticket,
  close,
  opener,
}: {
  ticket: TaskView | null;
  close: () => void;
  opener: HTMLElement;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  // New work's launch is known by this key alone, so Check launch finds it again.
  const [target] = useState<WorkTarget>(() =>
    ticket ? { id: ticket.id } : { launch: launchKey() },
  );
  const [options, setOptions] = useState<WorkOptions | null>(null);
  const [repo, setRepo] = useState('');
  const [prompt, setPrompt] = useState('');
  const [name, setName] = useState(() =>
    ticket ? workspaceName(ticket.taskId, ticket.title) : '',
  );
  // Empty: the agent's default for both. A model always has an effort (`ModelChoice`).
  const [model, setModel] = useState('');
  const [effort, setEffort] = useState('');
  const [error, setError] = useState('');
  const [sending, setSending] = useState(false);
  const [ready, setReady] = useState(false);
  const busy = useRef(false);
  useEffect(() => {
    const el = dialog.current;
    el?.showModal();
    let mounted = true;
    void ticketWork.options(target).then((r) => {
      if (!mounted) return;
      if (r.ok) {
        setOptions(r.body);
        setRepo(r.body.selected ?? '');
        setPrompt(workPrompt(r.body.prompt, ticket?.taskId ?? null));
        setReady(true);
      } else setError(r.error);
    });
    return () => {
      mounted = false;
      el?.close();
      if (opener.isConnected) opener.focus();
      else
        (
          document.getElementById(opener.id) ??
          document.querySelector<HTMLElement>('button.refresh')
        )?.focus();
    };
  }, [target, opener, ticket?.taskId]);
  // If a stale recovery dialog outlives its record, it can only ask to resume, never to create.
  const existing = options?.existing ?? ticket?.startWork ?? null;
  const done = existing?.phase === 'done';
  const selected = options?.repos.find((r) => r.repo === repo);
  const promptError = workPromptError(prompt);
  const hint = prompt.trim() ? promptError : null;
  const nameError = workspaceNameError(name);
  async function submit() {
    if (
      busy.current ||
      !ready ||
      done ||
      (!existing && (!selected || selected.unavailable || promptError || nameError))
    )
      return;
    busy.current = true;
    setSending(true);
    setError('');
    const r = existing
      ? await ticketWork.resume(target)
      : await ticketWork.start(target, { repo, prompt, name, model, effort });
    if (r.ok) {
      setOptions({ repos: [], selected: null, existing: r.body.existing, models: [], prompt: '' });
      if (r.body.warning) setError(r.body.warning);
    } else {
      setError(r.error);
      // A late/lost answer, failed Notion patch, or another panel may have advanced the
      // durable phase. Never blindly submit the same create after a failure.
      const current = await ticketWork.options(target);
      if (current.ok) setOptions(current.body);
      else {
        setReady(false);
        setError(`${r.error} Close and reopen to check the saved state.`);
      }
    }
    busy.current = false;
    setSending(false);
  }
  return (
    <dialog
      ref={dialog}
      className="work-dialog"
      aria-labelledby="start-work-title"
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <h2 id="start-work-title">{ticket ? (ticket.workAction ?? 'Start work') : 'New work'}</h2>
        {ticket && (
          <p className="work-ticket">
            <bdi>
              {ticket.taskId ? `${ticket.taskId} · ` : ''}
              {ticket.title}
            </bdi>
          </p>
        )}
        {!options && !error && (
          <p role="status">{existing ? 'Checking saved launch…' : 'Loading repositories…'}</p>
        )}
        {options && !existing && (
          <>
            <label>
              Repository
              <select value={repo} onChange={(e) => setRepo(e.target.value)} disabled={sending}>
                <option value="">Choose a repository</option>
                {options.repos.map((r) => (
                  <option key={r.repo} value={r.repo} disabled={!!r.unavailable}>
                    {r.repo}
                    {r.unavailable && ` — ${r.unavailable}`}
                  </option>
                ))}
              </select>
            </label>
            {ticket && !options.selected && !repo && (
              <p>No repository default on this board is available. Choose one to continue.</p>
            )}
            {selected?.unavailable && (
              <p className="warn">
                {selected.unavailable}. Choose another repository or resolve its clones in Orca.
              </p>
            )}
            {!options.repos.some((r) => !r.unavailable) && (
              <p className="warn">
                No available repository. Add the repository to Orca as a project, then reopen this
                dialog.
              </p>
            )}
            <label>
              Workspace name
              <input
                type="text"
                value={name}
                maxLength={WORKSPACE_NAME_MAX}
                spellCheck={false}
                autoComplete="off"
                placeholder="Generated when left empty"
                aria-invalid={nameError ? true : undefined}
                aria-describedby={nameError ? 'work-name-error' : undefined}
                disabled={sending}
                onChange={(e) => setName(e.target.value)}
              />
            </label>
            {nameError && (
              <p id="work-name-error" role="status" className="warn">
                {nameError}
              </p>
            )}
            {options.models.length > 0 && (
              <div className="work-pair">
                <label>
                  Model
                  <select
                    value={model}
                    disabled={sending}
                    onChange={(e) => {
                      setModel(e.target.value);
                      setEffort(e.target.value ? effort || DEFAULT_EFFORT : '');
                    }}
                  >
                    <option value="">Agent default</option>
                    {options.models.map((m) => (
                      <option key={m} value={m}>
                        {m}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Effort
                  <select
                    value={effort}
                    disabled={sending || !model}
                    onChange={(e) => setEffort(e.target.value)}
                  >
                    {!model && <option value="">Agent default</option>}
                    {EFFORTS.map((e) => (
                      <option key={e} value={e}>
                        {e}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
            )}
            <label>
              Prompt
              <textarea
                rows={10}
                maxLength={WORK_PROMPT_MAX}
                value={prompt}
                aria-invalid={hint ? true : undefined}
                aria-describedby={hint ? 'work-prompt-error' : undefined}
                disabled={sending}
                onChange={(e) => setPrompt(e.target.value)}
              />
            </label>
            {hint && (
              <p id="work-prompt-error" role="status" className="warn">
                {hint}
              </p>
            )}
            <p>
              {ticket
                ? 'The ticket link goes with your prompt to your agent in a new terminal workspace. After launch, cockpit moves a To-do ticket to In progress and assigns it to you if needed.'
                : 'Your prompt goes to your agent in a new terminal workspace. No ticket: Add ticket links one later.'}
            </p>
          </>
        )}
        {existing && (
          <p role="status">
            <strong>{existing.repo}</strong>
            <br />
            {done
              ? ticket
                ? 'Agent launch and Notion update confirmed.'
                : 'Agent launch confirmed.'
              : existing.phase === 'notion'
                ? 'Your agent started. Only the Notion update remains.'
                : `A launch was requested. Check for your agent${ticket ? ', then update Notion' : ''}. No new workspace will be created.`}
          </p>
        )}
        {error && (
          <p role="alert" className="bad">
            {error}
          </p>
        )}
        <div className="work-buttons">
          <button className="btn" type="button" onClick={close}>
            {sending || done || error ? 'Close' : 'Cancel'}
          </button>
          {!done && (
            <button
              className="btn"
              type="submit"
              disabled={
                !ready ||
                sending ||
                (!existing && (!selected || !!selected.unavailable || !!promptError || !!nameError))
              }
            >
              {sending
                ? 'Working…'
                : existing?.phase === 'notion'
                  ? 'Retry Notion update'
                  : existing
                    ? 'Check launch'
                    : ticket
                      ? 'Start work'
                      : 'New work'}
            </button>
          )}
        </div>
      </form>
    </dialog>
  );
}
