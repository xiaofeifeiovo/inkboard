import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AutoCheckStateRecord, InkPoint } from '../wasm/contract';
import { createFallbackEngine } from '../wasm/fallbackEngine';
import { eraseStrokes } from './erase';
import { defaultPreferences } from './preferences';
import { MemoryStorage } from './storage';
import { ALL_CHANGES, AppStore, Change, MIN_CANVAS, CANVAS_MARGIN } from './store';

const engine = createFallbackEngine();
const BLACK = { red: 0, green: 0, blue: 0, alpha: 255 };
const BLUE = { red: 0x1d, green: 0x4e, blue: 0xd8, alpha: 255 };

function line(x0: number, y0: number, x1: number, y1: number, n = 30): InkPoint[] {
  return Array.from({ length: n }, (_, i) => ({ x: x0 + ((x1 - x0) * i) / (n - 1), y: y0 + ((y1 - y0) * i) / (n - 1), pressure: 0.6 }));
}

function makeStore(storage: MemoryStorage | null = null) {
  const store = new AppStore({ engine, storage, initialPreferences: defaultPreferences(false), autosaveDelay: 10 });
  store.setViewportSize(1000, 800);
  return store;
}

const PNG_1PX = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

afterEach(() => {
  vi.useRealTimers();
});

describe('AppStore editing & undo', () => {
  it('adds strokes as undoable steps', () => {
    const store = makeStore();
    const a = store.addStroke(line(10, 10, 100, 10), 2.6, BLACK)!;
    store.addStroke(line(10, 40, 100, 40), 4.5, BLUE);
    expect(store.board.strokes).toHaveLength(2);
    expect(a.id).toMatch(/^[0-9A-F-]{36}$/);
    expect(store.board.strokes[1].color).toEqual(BLUE);
    expect(store.undo()).toBe(true);
    expect(store.board.strokes).toHaveLength(1);
    expect(store.redo()).toBe(true);
    expect(store.board.strokes).toHaveLength(2);
    expect(store.fileDirty).toBe(true);
  });

  it('keeps autoCheck out of the undo stack', () => {
    const store = makeStore();
    const s = store.addStroke(line(0, 0, 50, 0), 2.6, BLACK)!;
    const autoCheck: AutoCheckStateRecord = {
      enabled: true,
      nextTag: 2,
      checks: [{ tag: 'B1', strokes: [s.id], reading: 'x', dismissed: false, issues: [] }],
      pages: [],
    };
    store.autoCheck = autoCheck;
    store.addStroke(line(0, 30, 50, 30), 2.6, BLACK);
    store.undo();
    store.undo();
    expect(store.board.strokes).toHaveLength(0);
    expect(store.autoCheck).toBe(autoCheck);
    store.redo();
    expect(JSON.parse(store.serialize()).autoCheck.checks[0].tag).toBe('B1');
  });

  it('deletes the selection and restores it on undo', () => {
    const store = makeStore();
    const a = store.addStroke(line(0, 0, 50, 0), 2.6, BLACK)!;
    store.addStroke(line(0, 30, 50, 30), 2.6, BLACK);
    store.setSelection([a.id]);
    expect(store.deleteSelection()).toBe(true);
    expect(store.board.strokes.map((s) => s.id)).not.toContain(a.id);
    expect(store.selection.size).toBe(0);
    store.undo();
    expect(store.board.strokes[0].id).toBe(a.id);
  });

  it('erases live and commits one undo step', () => {
    const store = makeStore();
    store.addStroke(line(0, 100, 200, 100, 200), 2.6, BLACK);
    const keep = store.addStroke(line(0, 300, 200, 300, 50), 2.6, BLACK)!;
    const before = store.board;
    const step = eraseStrokes(engine, store.board.strokes, { x: 100, y: 90 }, { x: 100, y: 110 }, 5, 10)!;
    expect(step).not.toBeNull();
    store.setBoardLive({ ...store.board, strokes: step.strokes });
    // The horizontal line is cut in two; the untouched stroke keeps its identity and Z-order.
    expect(store.board.strokes).toHaveLength(3);
    expect(store.board.strokes[2]).toBe(keep);
    store.recordUndo(before, 'erase');
    expect(store.history.undoDepth).toBe(3);
    store.undo();
    expect(store.board).toBe(before);
  });

  it('inserting images selects them and switches to the lasso', () => {
    const store = makeStore();
    const n = store.insertImages([{ dataBase64: PNG_1PX, width: 4000, height: 1000 }]);
    expect(n).toBe(1);
    expect(store.tool).toBe('lasso');
    const image = store.board.images[0];
    expect(store.selection.has(image.id)).toBe(true);
    // Fits 80% of the 1000×800 view.
    expect(image.frame.width).toBeCloseTo(800, 6);
    expect(image.frame.height).toBeCloseTo(200, 6);
    expect(store.resizableImage()?.id).toBe(image.id);
    store.undo();
    expect(store.board.images).toHaveLength(0);
  });

  it('switching away from the lasso clears the selection', () => {
    const store = makeStore();
    const s = store.addStroke(line(0, 0, 50, 0), 2.6, BLACK)!;
    store.setTool('lasso');
    store.setSelection([s.id]);
    store.setTool('pen');
    expect(store.selection.size).toBe(0);
  });
});

describe('AppStore viewport', () => {
  it('zooms around an anchor and clamps the range', () => {
    const store = makeStore();
    store.setViewport({ ...store.viewport, x: 200, y: 300 });
    const anchor = { x: 400, y: 300 };
    const before = store.screenToCanvas(anchor);
    store.zoomAt(2, anchor);
    const after = store.screenToCanvas(anchor);
    expect(after.x).toBeCloseTo(before.x, 6);
    expect(after.y).toBeCloseTo(before.y, 6);
    store.zoomAt(100);
    expect(store.viewport.scale).toBe(5);
    store.zoomAt(0.0001);
    expect(store.viewport.scale).toBe(0.25);
  });

  it('keeps the view inside the canvas, which grows with content', () => {
    const store = makeStore();
    store.panBy(500, 500);
    expect(store.viewport.x).toBe(0);
    expect(store.viewport.y).toBe(0);
    store.panBy(-1e6, -1e6);
    expect(store.viewport.x).toBe(MIN_CANVAS.width - 1000);
    expect(store.viewport.y).toBe(MIN_CANVAS.height - 800);
    store.addStroke(line(5000, 6000, 5100, 6000), 2.6, BLACK);
    expect(store.world.width).toBeGreaterThanOrEqual(5100 + CANVAS_MARGIN);
    expect(store.world.height).toBeGreaterThanOrEqual(6000 + CANVAS_MARGIN);
  });

  it('emits viewport changes without rebuilding the UI snapshot while panning', () => {
    const store = makeStore();
    const seen: number[] = [];
    store.subscribe((c) => seen.push(c));
    store.setViewport({ ...store.viewport, y: 100 });
    const snap = store.snapshot();
    store.panBy(0, -50);
    expect(seen.every((c) => c & Change.viewport)).toBe(true);
    expect(store.snapshot()).toBe(snap);
    store.zoomAt(1.5);
    expect(store.snapshot()).not.toBe(snap);
  });
});

describe('AppStore documents & autosave', () => {
  it('loads .inkboard JSON and notices autoCheck metadata', () => {
    const store = makeStore();
    const source = makeStore();
    const s = source.addStroke(line(0, 0, 80, 20), 2.6, BLUE)!;
    source.autoCheck = { enabled: false, nextTag: 3, checks: [{ tag: 'B2', strokes: [s.id], reading: 'a', dismissed: true, issues: [] }], pages: [] };
    const json = source.serialize();

    const seen: number[] = [];
    store.subscribe((c) => seen.push(c));
    const result = store.loadJson(json, 'notes');
    expect(result.hasAutoCheck).toBe(true);
    expect(seen).toContain(ALL_CHANGES);
    expect(store.board.strokes[0].color).toEqual(BLUE);
    expect(store.history.canUndo).toBe(false);
    expect(store.snapshot().docTitle).toBe('notes');
    expect(JSON.parse(store.serialize()).autoCheck.checks[0].dismissed).toBe(true);
  });

  it('throws on files that are not boards', () => {
    expect(() => makeStore().loadJson('{"hello":1}', 'x')).toThrow();
    expect(() => makeStore().loadJson('nope', 'x')).toThrow();
  });

  it('autosaves after edits and restores into a new store', async () => {
    vi.useFakeTimers();
    const storage = new MemoryStorage();
    const store = makeStore(storage);
    store.addStroke(line(0, 0, 80, 20), 2.6, BLACK);
    expect(store.saveStatus).toBe('unsaved');
    await vi.advanceTimersByTimeAsync(20);
    expect(store.saveStatus).toBe('saved');
    expect(storage.doc?.json).toContain('"version":2');
    vi.useRealTimers();

    const restored = makeStore(storage);
    expect(await restored.restoreAutosave()).toBe(true);
    expect(restored.board.strokes).toHaveLength(1);
    expect(restored.fileDirty).toBe(true);
  });

  it('newBoard resets document state', () => {
    const store = makeStore();
    store.addStroke(line(0, 0, 80, 20), 2.6, BLACK);
    store.newBoard();
    expect(store.board.strokes).toHaveLength(0);
    expect(store.history.canUndo).toBe(false);
    expect(store.fileDirty).toBe(false);
    expect(store.docName).toBeNull();
  });
});

describe('AppStore layout overlay', () => {
  it('computes blocks and pages when 显示分块 is on', () => {
    const store = makeStore();
    for (let i = 0; i < 6; i++) store.addStroke(line(20 + i * 30, 20, 40 + i * 30, 44, 12), 2.6, BLACK);
    store.updatePrefs({ showBlocks: true });
    const layout = store.computeLayout()!;
    expect(layout.blocks.length).toBeGreaterThan(0);
    expect(layout.pages.length).toBe(1);
    expect(store.snapshot().blockCount).toBe(layout.blocks.length);
    store.updatePrefs({ showBlocks: false });
    expect(store.layout).toBeNull();
  });

  it('marks AI-grouped blocks', () => {
    const store = makeStore();
    const ids = [0, 1, 2].map((i) => store.addStroke(line(20 + i * 30, 20, 40 + i * 30, 44, 12), 2.6, BLACK)!.id);
    store.commit({ ...store.board, groups: [{ strokes: ids, kind: 'formula' }] }, 'groups');
    store.updatePrefs({ showBlocks: true, useAiGroups: true });
    const layout = store.computeLayout()!;
    expect(layout.blocks[0].kind).toBe('formula');
    expect(layout.aiLabels.has('1')).toBe(true);
  });
});
