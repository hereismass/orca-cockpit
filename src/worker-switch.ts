/**
 * The Orca plugin's worker's own way into the command-line tool (`cockpit worker …`): refused
 * unless this environment variable is `1`, hidden from the help, and not part of the `--json`
 * contract. Apart from `notes.ts` so that the worker's bundle does not load the store's code.
 */
export const WORKER_SWITCH = 'COCKPIT_WORKER';

/** The notes `cockpit worker note` may write, always as `cockpit`. */
export const WORKER_NOTE_KINDS = ['worker_state'];
