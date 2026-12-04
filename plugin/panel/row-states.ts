import { type Dispatch, type SetStateAction, useCallback, useState } from 'react';

/**
 * What a section says about each of its rows after a click (sending, sent, failed), by the row's
 * id; `set` with null forgets a row's. The whole map's setter is there for a section that prunes
 * it on a new load.
 */
export function useRowStates<T>(): [
  Map<string, T>,
  (id: string, state: T | null) => void,
  Dispatch<SetStateAction<Map<string, T>>>,
] {
  const [states, setStates] = useState<Map<string, T>>(() => new Map());
  const set = useCallback((id: string, state: T | null) => {
    setStates((m) => {
      if (state === null && !m.has(id)) return m;
      const next = new Map(m);
      if (state !== null) next.set(id, state);
      else next.delete(id);
      return next;
    });
  }, []);
  return [states, set, setStates];
}
