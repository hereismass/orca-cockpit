import type { JsonMessage, WakeResult } from './contract';
import { ago } from './format';

/** How many messages the panel shows under the box. */
const SHOWN_MESSAGES = 5;

export type Tone = 'good' | 'warn' | 'bad' | 'quiet';

export interface MessageView {
  id: number;
  /** What the owner wrote, as written: shown as plain text. */
  text: string;
  /** The state, in words: `waiting`, `with Bot`, `done`, `failed`. */
  label: string;
  tone: Tone;
  /** The bot's line (done), the reason (failed), or what is happening; plain text. */
  detail: string;
  /** `5 min ago`. */
  when: string;
}

function messageView(m: JsonMessage, botName: string, now: Date): MessageView {
  const base = { id: m.id, text: m.text, when: ago(m.createdAt, now) || 'just now' };
  switch (m.state) {
    case 'done':
      return { ...base, label: 'done', tone: 'good', detail: m.result ?? '' };
    case 'failed':
      return { ...base, label: 'failed', tone: 'bad', detail: m.error ?? 'no reason given' };
    case 'taken':
      return {
        ...base,
        label: `with ${botName}`,
        tone: 'warn',
        detail: m.takenAt ? `taken ${ago(m.takenAt, now) || 'just now'}` : '',
      };
    default:
      return {
        ...base,
        label: 'waiting',
        tone: 'quiet',
        detail:
          m.attempts > 0
            ? `put back after a run that did not finish; ${botName} takes it on its next run`
            : `${botName} takes it on its next run`,
      };
  }
}

/** The newest messages first, at most `SHOWN_MESSAGES`. */
export function recentMessages(list: JsonMessage[], botName: string, now: Date): MessageView[] {
  return [...list]
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id - a.id)
    .slice(0, SHOWN_MESSAGES)
    .map((m) => messageView(m, botName, now));
}

/** What the panel says under the box after a send, and when the wake it started has ended. */
export function sendNote(wake: WakeResult, botName: string): { tone: Tone; text: string } {
  if (wake.stopped) {
    return {
      tone: 'bad',
      text: `${botName} was woken twice and took no message, so it is not woken again until your next message. Check that its run takes messages from this store (cockpit messages take).`,
    };
  }
  switch (wake.state) {
    case 'waking':
      return { tone: 'quiet', text: `Sent; waking ${botName}…` };
    case 'woken':
      return { tone: 'good', text: `Sent; ${botName} was woken.` };
    case 'queued':
      return {
        tone: 'good',
        text: `Sent; ${botName} takes it in the run just started, or is woken again shortly.`,
      };
    case 'off':
      return {
        tone: 'warn',
        text: `Saved; ${botName} picks it up on its next run (no wake command is set).`,
      };
    default:
      return {
        tone: 'warn',
        text: `Saved; ${botName} picks it up on its next run (waking it failed: ${wake.error ?? 'unknown error'}).`,
      };
  }
}

/** Enter sends; Shift+Enter (and Enter while an input method is composing) makes a new line. */
export function sendsOnKey(e: { key: string; shiftKey: boolean; isComposing: boolean }): boolean {
  return e.key === 'Enter' && !e.shiftKey && !e.isComposing;
}
