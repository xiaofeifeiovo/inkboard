import { describe, expect, it } from 'vitest';
import { UndoHistory } from './history';

describe('UndoHistory', () => {
  it('undoes and redoes snapshots in order', () => {
    const h = new UndoHistory<number>();
    let state = 0;
    for (const next of [1, 2, 3]) {
      h.record(state, 'step');
      state = next;
    }
    expect(h.canUndo).toBe(true);
    state = h.undo(state)!.state;
    expect(state).toBe(2);
    state = h.undo(state)!.state;
    expect(state).toBe(1);
    state = h.redo(state)!.state;
    expect(state).toBe(2);
    expect(h.undoDepth).toBe(2);
    expect(h.redoDepth).toBe(1);
  });

  it('a new edit clears redo', () => {
    const h = new UndoHistory<string>();
    h.record('a', 'x');
    h.undo('b');
    expect(h.canRedo).toBe(true);
    h.record('a', 'y');
    expect(h.canRedo).toBe(false);
  });

  it('keeps at most `limit` steps', () => {
    const h = new UndoHistory<number>(5);
    for (let i = 0; i < 12; i++) h.record(i, 'step');
    expect(h.undoDepth).toBe(5);
    let s = 12;
    const seen: number[] = [];
    while (h.canUndo) {
      s = h.undo(s)!.state;
      seen.push(s);
    }
    expect(seen).toEqual([11, 10, 9, 8, 7]);
  });

  it('returns null when empty', () => {
    const h = new UndoHistory<number>();
    expect(h.undo(1)).toBeNull();
    expect(h.redo(1)).toBeNull();
  });
});
