import { describe, expect, it } from 'vitest';
import { diffFields, type FieldValue, flatten } from '../src/lib/diff.js';

function flat(value: unknown): Map<string, FieldValue> {
  const out = new Map<string, FieldValue>();
  flatten(value, 'data', out);
  return out;
}

describe('flatten and diff', () => {
  it('keys list elements by their id, and others by position', () => {
    const out = flat({
      agents: [{ id: 'p1', state: 'done' }],
      tags: ['a'],
      empty: [],
      none: {},
    });
    expect(Object.fromEntries(out)).toEqual({
      'data.agents[p1].id': 'p1',
      'data.agents[p1].state': 'done',
      'data.tags.0': 'a',
      'data.empty': '[]',
      'data.none': '{}',
    });
  });

  it('escapes ids and numbers repeated ones', () => {
    const out = flat({ l: [{ id: 'a]b\\c' }, { id: 'x' }, { id: 'x' }, { id: 7 }] });
    expect([...out.keys()]).toEqual([
      'data.l[a\\]b\\\\c].id',
      'data.l[x].id',
      'data.l[x#2].id',
      'data.l[7].id',
    ]);
  });

  it('removing or reordering an element does not change the others', () => {
    const two = flat({
      agents: [
        { id: 'p1', state: 'done' },
        { id: 'p2', state: 'working' },
      ],
    });
    const swapped = flat({
      agents: [
        { id: 'p2', state: 'working' },
        { id: 'p1', state: 'done' },
      ],
    });
    const one = flat({ agents: [{ id: 'p2', state: 'working' }] });
    expect(diffFields(two, swapped)).toEqual([]);
    expect(diffFields(two, one)).toEqual([
      { field: 'data.agents[p1].id', from: 'p1', to: null },
      { field: 'data.agents[p1].state', from: 'done', to: null },
    ]);
    // Positions count only among elements without an id.
    const before = flat({ l: [{ id: 'a', s: 'x' }, { s: 'y' }] });
    const after = flat({ l: [{ s: 'y' }] });
    expect(diffFields(before, after)).toEqual([
      { field: 'data.l[a].id', from: 'a', to: null },
      { field: 'data.l[a].s', from: 'x', to: null },
    ]);
  });
});
