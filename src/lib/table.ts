export interface Column<T> {
  header: string;
  value: (row: T) => string;
  /** The one column that shrinks to fit the terminal width. */
  flex?: boolean;
}

/** A plain-text table with a header row, sized to `width`. */
export function renderTable<T>(rows: T[], columns: Column<T>[], width = 120): string {
  const cells = rows.map((r) => columns.map((c) => clean(c.value(r))));
  const widths = columns.map((c, i) =>
    Math.max(c.header.length, ...cells.map((row) => (row[i] ?? '').length)),
  );
  const flex = columns.findIndex((c) => c.flex);
  if (flex >= 0) {
    const fixed =
      widths.reduce((sum, w, i) => (i === flex ? sum : sum + w), 0) + 2 * (columns.length - 1);
    const room = Math.max(20, width - fixed);
    widths[flex] = Math.min(widths[flex] ?? room, room);
  }
  const line = (values: string[]) =>
    values
      .map((v, i) => padOrCut(v, widths[i] ?? v.length))
      .join('  ')
      .trimEnd();
  return [line(columns.map((c) => c.header)), ...cells.map(line)].join('\n');
}

/**
 * One line of plain text: runs of white space become one space, and every other control
 * character goes (an escape sequence in a title must not reach the terminal).
 */
export function clean(v: string): string {
  return v
    .replace(/\s+/g, ' ')
    .replace(/\p{Cc}/gu, '')
    .trim();
}

function padOrCut(v: string, width: number): string {
  if (v.length <= width) return v.padEnd(width);
  return `${v.slice(0, Math.max(0, width - 1))}…`;
}
