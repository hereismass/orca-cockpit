/** A prompt reaches the agent's terminal interface, which shows it. Permit new lines, but not
 * controls a terminal could read as editing keys or escape sequences. */
export function controlCharacter(prompt: string): string | null {
  for (const c of prompt) {
    const code = c.codePointAt(0) as number;
    if ((code < 0x20 && c !== '\n') || (code >= 0x7f && code <= 0x9f)) {
      const name = `U+${code.toString(16).toUpperCase().padStart(4, '0')}`;
      return `the control character ${name}${c === '\t' ? ' (a tab)' : ''}; only new lines are allowed`;
    }
  }
  return null;
}
