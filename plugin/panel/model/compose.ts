import type { SendResult } from './actions';
import type { WakeResult } from './contract';
import { sendNote, type Tone } from './messages';

/**
 * The message box's state, as a pure reducer so it can be tested without a browser. While a
 * message is being sent the field is read-only and edits are ignored; after a send the field is
 * emptied only if it still holds exactly what was sent, so nothing typed is ever lost.
 */
export interface ComposeState {
  text: string;
  sending: boolean;
  /** What is being sent. */
  sent: string | null;
  note: { tone: Tone; text: string } | null;
  /** The last send started a wake: its outcome comes as a `wake` event. */
  awaitingWake: boolean;
  /** The latest `wake` event, which may arrive before the answer to the send. */
  lastWake: WakeResult | null;
}

type ComposeAction =
  | { type: 'edit'; text: string }
  | { type: 'start' }
  | { type: 'note'; tone: Tone; text: string }
  | { type: 'done'; result: SendResult; botName: string }
  | { type: 'wake'; result: WakeResult; botName: string };

export const initialCompose: ComposeState = {
  text: '',
  sending: false,
  sent: null,
  note: null,
  awaitingWake: false,
  lastWake: null,
};

export function compose(state: ComposeState, action: ComposeAction): ComposeState {
  switch (action.type) {
    case 'edit':
      return state.sending ? state : { ...state, text: action.text };
    case 'start':
      return { ...state, sending: true, sent: state.text, note: null, awaitingWake: false };
    case 'note':
      return { ...state, note: { tone: action.tone, text: action.text } };
    case 'done': {
      const r = action.result;
      // The wake this send started may already have ended.
      const ended =
        r.ok && r.wake.state === 'waking' && state.lastWake && state.lastWake.at >= r.wake.at
          ? state.lastWake
          : null;
      if (!r.ok) {
        const text =
          r.reason === 'maybe'
            ? 'It may have been saved: cockpit’s worker took it but did not say how it went. Look at the list below before sending it again. Your text is kept.'
            : `Not sent: ${r.error}. Your text is kept.`;
        return { ...state, sending: false, sent: null, note: { tone: 'bad', text } };
      }
      return {
        ...state,
        text: state.text === state.sent ? '' : state.text,
        sending: false,
        sent: null,
        note: sendNote(ended ?? r.wake, action.botName),
        awaitingWake: r.wake.state === 'waking' && !ended,
      };
    }
    case 'wake': {
      const ended = action.result.state === 'woken' || action.result.state === 'failed';
      if (!ended) return state;
      // The worker stopped waking the bot: always say so, whatever the panel was waiting for.
      if (action.result.stopped) {
        return { ...state, lastWake: action.result, note: sendNote(action.result, action.botName) };
      }
      if (!state.awaitingWake) return { ...state, lastWake: action.result };
      return {
        ...state,
        lastWake: action.result,
        awaitingWake: false,
        note: sendNote(action.result, action.botName),
      };
    }
  }
}
