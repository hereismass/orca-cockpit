/**
 * An error or usage message with every secret-shaped word replaced by `…`. Commander repeats the
 * argument it refuses (`unknown option '--token=…'`, `too many arguments … got 1: …`), and some
 * of cockpit's own usage errors quote an argument: a token pasted on the wrong command line must
 * not be printed back, to the terminal or into `--json`.
 *
 * By prefix: Slack's tokens (`xoxp-`, `xoxb-`, `xoxe.`, `xapp-`, `xwfp-`; docs.slack.dev
 * /authentication/tokens) and Notion's (`ntn_`, `secret_`). Todoist's have no prefix: they are
 * 40 hex digits (the only shape `cockpit todoist connect` takes), so any run of 40 or more is
 * blanked (a token pasted twice, or with a character glued on), a git commit's full hash too.
 * Not any long run of characters: that would also blank the ids an error needs to name (a Notion
 * data source is a UUID).
 */
export function redactSecrets(text: string): string {
  // At least 8 token characters after the prefix: a real token is hidden, while cockpit's own
  // advice ("paste the User OAuth Token (xoxp-)") reads whole. Any letter case.
  // Not covered: a token URL-encoded (`xoxp%2D…`) or split by a space (`xoxp- 1111…`).
  return text
    .replace(/(?:xox[a-z][-.]|xapp-|xwfp-|ntn_|secret_)[A-Za-z0-9._-]{8,}[^\s'"`]*/gi, '…')
    .replace(/[0-9a-f]{40,}/gi, '…');
}
