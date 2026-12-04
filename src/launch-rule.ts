/**
 * What may go to the agent's launch besides the prompt: a model and an effort, both checked here,
 * shared by the settings, the worker and Start work's modal; and the launcher's own words. No
 * imports: the panel bundles it.
 */

/** A model as the agent names it, `model` or `provider/model`. Only these characters: it may go on
 * a shell line, in single quotes, so never a quote, a space, a `#` or a leading `-`. */
export const MODEL_ID = /^[a-z0-9][a-z0-9._-]{0,63}(\/[A-Za-z0-9][A-Za-z0-9._-]{0,127})?$/;

/**
 * One word of the launcher. Orca types the line into the terminal's shell, so only characters no
 * shell reads as anything but themselves: no quote, space, `$`, `;`, `~`, glob or leading `=`.
 */
const LAUNCH_WORD = /^[A-Za-z0-9._/-]{1,200}$/;

/** The launcher's words can go on the line as they are: at least one, the first not a flag. */
export function launchWords(words: string[]): boolean {
  return words.length > 0 && words.every((w) => LAUNCH_WORD.test(w)) && !words[0]?.startsWith('-');
}

/** The efforts offered with a model: Orca's `--effort`, or the launcher's after the model's `#`
 * (`none` left out: not every model has it). */
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
/** The effort proposed with a model. */
export const DEFAULT_EFFORT = 'high';

/**
 * The model and effort chosen for one launch; null: the agent's default for both. A model always
 * has an effort: a launcher may start nothing for a model without one (one tried on 1 December
 * 2026 did not confirm the model it asked for).
 */
export interface ModelChoice {
  id: string;
  effort: string;
}

/** The launcher's `--model` value, `<model>#<effort>`. Null unless both pass their checks. */
export function modelArg(choice: ModelChoice): string | null {
  return MODEL_ID.test(choice.id) && (EFFORTS as readonly string[]).includes(choice.effort)
    ? `${choice.id}#${choice.effort}`
    : null;
}
