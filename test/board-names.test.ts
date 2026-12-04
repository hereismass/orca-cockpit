import { describe, expect, it } from 'vitest';
import { findProperty } from '../src/notion/board-names.js';

const people = (id: string, name: string) => ({ id, name, type: 'people' });

describe('the assignee property, without a name in the settings', () => {
  it.each([
    ['"Assigned To"', [people('a', 'Assigned To')], 'a'],
    ['"Assignee", the name in Notion’s templates', [people('b', 'Assignee')], 'b'],
    ['"Assigned To" before "Assignee"', [people('b', 'Assignee'), people('a', 'Assigned To')], 'a'],
    ['neither: missing, naming both', [people('c', 'Owner')], null],
  ])('%s', (_, props, id) => {
    const found = findProperty(props, 'assignee', {});
    expect(found.props[0]?.id ?? null).toBe(id);
    if (id === null) expect(found.missing).toMatch(/"Assigned To" or "Assignee"/);
  });
});
