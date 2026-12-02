/**
 * Whole-snapshot undo/redo (like macOS Inkboard swapping `Board` values). Snapshots are immutable
 * and share unchanged strokes / image payloads structurally, so 100 steps stay cheap.
 */
export interface HistoryEntry<T> {
  state: T;
  actionName: string;
}

export class UndoHistory<T> {
  private undoStack: HistoryEntry<T>[] = [];
  private redoStack: HistoryEntry<T>[] = [];

  constructor(readonly limit = 100) {}

  /** Records `previous` as the state an undo returns to; clears redo. */
  record(previous: T, actionName: string): void {
    this.undoStack.push({ state: previous, actionName });
    if (this.undoStack.length > this.limit) this.undoStack.splice(0, this.undoStack.length - this.limit);
    this.redoStack = [];
  }

  /** Returns the state to restore, pushing `current` onto redo; null when nothing to undo. */
  undo(current: T): HistoryEntry<T> | null {
    const entry = this.undoStack.pop();
    if (!entry) return null;
    this.redoStack.push({ state: current, actionName: entry.actionName });
    return entry;
  }

  redo(current: T): HistoryEntry<T> | null {
    const entry = this.redoStack.pop();
    if (!entry) return null;
    this.undoStack.push({ state: current, actionName: entry.actionName });
    return entry;
  }

  clear(): void {
    this.undoStack = [];
    this.redoStack = [];
  }

  get canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  get canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  get undoDepth(): number {
    return this.undoStack.length;
  }

  get redoDepth(): number {
    return this.redoStack.length;
  }
}
