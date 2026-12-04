/**
 * Other people's words made safe to show or to hand a bot: `printable` for a terminal, `oneLine`
 * for a mail's or a task's line as the store keeps it, `visible` for what a bot reads (a Notion
 * page, Slack, a → Todoist message). `oneLine` keeps a joiner inside a word (Persian, 👩‍💻);
 * `visible` keeps no format character at all, as a model reads what no one sees.
 */

/**
 * Whether a code point is a control character (C0 or C1, DEL included) or a bidirectional
 * control (U+061C, U+200E-200F, U+202A-202E, U+2066-2069), which can reorder what a terminal
 * shows.
 */
function isControl(code: number): boolean {
  return (
    code < 0x20 ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0x061c ||
    code === 0x200e ||
    code === 0x200f ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069)
  );
}

/**
 * Text without control characters (escape sequences, bidirectional controls), keeping line breaks and
 * tabs unless `oneLine`, which turns every run of white space into one space.
 */
export function printable(text: string, opts: { oneLine?: boolean } = {}): string {
  let out = '';
  for (const ch of text.replace(/\r\n?/g, '\n')) {
    const code = ch.codePointAt(0) as number;
    if (ch === '\n' || ch === '\t') out += opts.oneLine ? ' ' : ch;
    else if (!isControl(code)) out += ch;
  }
  return opts.oneLine ? out.replace(/\s+/g, ' ') : out;
}

/**
 * Characters that show nothing: format characters (zero-width ones, bidi marks), the whole tag
 * block, assigned or not, variation selectors (which can carry hidden bytes behind an emoji), and
 * the blank fillers (Hangul fillers, the blank Braille pattern).
 */
const SHOWS_NOTHING =
  /[\p{Cf}\p{Variation_Selector}\u{E0000}-\u{E007F}\u{115F}\u{1160}\u{3164}\u{FFA0}\u{2800}]/gu;

/**
 * Someone else's words as a bot will read them: `printable`, and no format characters either,
 * so no invisible text (tag characters a model still reads) or reordered words.
 */
export function visible(text: string, opts: { oneLine?: boolean } = {}): string {
  return printable(text, opts).replace(SHOWS_NOTHING, '');
}

/**
 * Every invisible format character: bidirectional controls, which could reorder the text around
 * them; padding such as U+200B, U+2060, U+FEFF and U+00AD; and the tag block (U+E0000 to
 * U+E007F), which can carry text no one sees but a program reading the JSON would. Only the
 * zero-width joiner and non-joiner are left to `LOOSE_JOINERS`.
 */
const HIDDEN = /(?![\u200c\u200d])[\p{Cf}\u{E0000}-\u{E007F}]/gu;
/** The combining grapheme joiner, which newsletters pad their preview text with too. */
const PADDING = /\u034f/g;
/**
 * Zero-width joiners and non-joiners in a run or next to a space: padding too. One between two
 * letters or emoji (Persian, Indic scripts, 👩‍💻) is part of the text and stays.
 */
const LOOSE_JOINERS = /[\u200c\u200d]{2,}|[\u200c\u200d]+(?=\s|$)|(?<=^|\s)[\u200c\u200d]+/g;

/**
 * Someone else's text as one line: control characters and line breaks become spaces, invisible
 * format characters and padding are removed, runs of spaces become one. The text
 * is otherwise as Orca gave it: Orca has already turned Gmail's HTML entities into characters,
 * so an `&lt;` here is what the mail says.
 */
export function oneLine(v: string): string {
  return v
    .replace(/\p{Cc}/gu, ' ')
    .replace(HIDDEN, '')
    .replace(PADDING, '')
    .replace(LOOSE_JOINERS, '')
    .replace(/\s+/g, ' ')
    .trim();
}
