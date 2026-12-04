import { useEffect, useReducer } from 'react';
import { NOT_ANSWERING, type SendResult } from '../model/actions';
import { type ComposeState, compose, initialCompose } from '../model/compose';
import type { JsonMessage, WakeResult } from '../model/contract';
import { type MessageView, recentMessages, sendsOnKey } from '../model/messages';

/** The list under the box. Everything the owner or the bot wrote is plain text, never markup. */
export function MessageList({ views, botName }: { views: MessageView[]; botName: string }) {
  if (views.length === 0) {
    return <p className="empty">Nothing sent yet. What you write goes to {botName}.</p>;
  }
  return (
    <ul className="list messages">
      {views.map((m) => (
        <li key={m.id} className="row">
          <div className="msg-text">{m.text}</div>
          <div className="meta">
            <span className={`chip ${m.tone}`}>{m.label}</span>
            <span>{m.when}</span>
            {m.detail && (
              <span className={`msg-detail ${m.tone === 'bad' ? 'bad' : ''}`}>{m.detail}</span>
            )}
          </div>
        </li>
      ))}
    </ul>
  );
}

/**
 * The field, its hint, and the note under it. Read-only while a message is being sent, so
 * nothing typed then can be lost.
 */
function ComposeForm({
  state,
  botName,
  maxLength,
  ready,
  onEdit,
  onSubmit,
}: {
  state: ComposeState;
  botName: string;
  maxLength: number;
  /** The worker answers. */
  ready: boolean;
  onEdit: (text: string) => void;
  onSubmit: () => void;
}) {
  const length = [...state.text.trim()].length;
  const tooLong = length > maxLength;
  return (
    <form
      className="compose-form"
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit();
      }}
    >
      <label htmlFor="compose-text" className="visually-hidden">
        Message to {botName}
      </label>
      <textarea
        id="compose-text"
        className="compose-text"
        rows={2}
        value={state.text}
        readOnly={state.sending}
        placeholder={`Write to ${botName}…`}
        aria-describedby="compose-hint compose-note"
        aria-invalid={tooLong}
        onChange={(e) => onEdit(e.target.value)}
        onKeyDown={(e) => {
          if (
            sendsOnKey({
              key: e.key,
              shiftKey: e.shiftKey,
              isComposing: e.nativeEvent.isComposing,
            })
          ) {
            e.preventDefault();
            onSubmit();
          }
        }}
      />
      <div className="compose-foot">
        <span id="compose-hint" className="hint">
          {ready ? 'Enter sends · Shift+Enter for a new line' : NOT_ANSWERING}
          {tooLong && <span className="bad"> · {length - maxLength} characters too many</span>}
        </span>
        <button
          type="submit"
          className="btn"
          aria-disabled={state.sending || !state.text.trim()}
          aria-busy={state.sending}
        >
          {state.sending ? 'Sending…' : 'Send'}
        </button>
      </div>
      <p id="compose-note" className={`compose-note ${state.note?.tone ?? ''}`} role="status">
        {state.note?.text ?? ''}
      </p>
    </form>
  );
}

/**
 * One field at the bottom of the panel: Enter sends, Shift+Enter makes a new line. When sending
 * fails, the text stays and the panel says why; after a send it says whether the bot was woken.
 */
export function MessageBox({
  messages,
  botName,
  maxLength,
  ready,
  wakeEvent,
  now,
  send,
}: {
  messages: JsonMessage[] | null;
  botName: string;
  maxLength: number;
  /** The worker answers. */
  ready: boolean;
  wakeEvent: WakeResult | null;
  now: Date;
  send: (text: string) => Promise<SendResult>;
}) {
  const [state, dispatch] = useReducer(compose, initialCompose);

  // A send that started a wake learns from the worker's event whether it worked.
  useEffect(() => {
    if (wakeEvent) dispatch({ type: 'wake', result: wakeEvent, botName });
  }, [wakeEvent, botName]);

  const submit = () => {
    const length = [...state.text.trim()].length;
    if (state.sending || length === 0) return;
    if (length > maxLength) {
      dispatch({
        type: 'note',
        tone: 'bad',
        text: `Too long: ${length} characters, at most ${maxLength}.`,
      });
      return;
    }
    if (!ready) {
      dispatch({
        type: 'note',
        tone: 'bad',
        text: 'Not sent: cockpit’s worker is not answering. Your text is kept.',
      });
      return;
    }
    dispatch({ type: 'start' });
    void send(state.text).then((result) => dispatch({ type: 'done', result, botName }));
  };

  const views = recentMessages(messages ?? [], botName, now);
  return (
    <section className="panel compose" aria-labelledby="compose">
      <h2 id="compose" tabIndex={-1}>
        To {botName}
      </h2>
      <ComposeForm
        state={state}
        botName={botName}
        maxLength={maxLength}
        ready={ready}
        onEdit={(text) => dispatch({ type: 'edit', text })}
        onSubmit={submit}
      />
      <MessageList views={views} botName={botName} />
    </section>
  );
}
