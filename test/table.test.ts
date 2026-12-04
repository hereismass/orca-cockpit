import { describe, expect, it } from 'vitest';
import { renderTable } from '../src/lib/table.js';

describe('tables', () => {
  it('print each cell as one plain line: no escape sequence or other control character', () => {
    const titles = [
      // An OSC 8 hyperlink, a screen clear and a colour, a C1 control.
      'Standup\u001b]8;;https://evil.example\u0007click\u001b]8;;\u0007',
      'Lunch\u001b[2J\u001b[31m',
      'Retro\r\nnotes\u0000\u009b',
    ];
    const out = renderTable(titles, [{ header: 'TITLE', value: (t) => t, flex: true }]);
    expect(out.split('\n').map((l) => l.trimEnd())).toEqual([
      'TITLE',
      'Standup]8;;https://evil.exampleclick]8;;',
      'Lunch[2J[31m',
      'Retro notes',
    ]);
    // Only the line breaks between rows remain.
    expect([...out].filter((c) => /\p{Cc}/u.test(c) && c !== '\n')).toEqual([]);
  });
});
