/** Editing operations through `InkEngineApi` (fallback bridge; Wave 2 re-runs these against WASM). */
import { describe, expect, it } from 'vitest';
import type { BoardState, InkBlock, InkPoint, StrokeRecord } from './contract';
import { createFallbackEngine } from './fallbackEngine';

const engine = createFallbackEngine();
const BLACK = { red: 0, green: 0, blue: 0, alpha: 255 };

function stroke(id: string, points: InkPoint[], width = 2.6): StrokeRecord {
  return { id, width, color: BLACK, points, bounds: engine.strokeBounds(points, width)! };
}
const hline = (y: number, x0 = 0, x1 = 100, n = 101) =>
  Array.from({ length: n }, (_, i) => ({ x: x0 + ((x1 - x0) * i) / (n - 1), y, pressure: 0.6 }));

function board(strokes: StrokeRecord[], images: BoardState['images'] = []): BoardState {
  return { strokes, images, labels: [], groups: [] };
}

describe('erase', () => {
  it('splits a stroke cut in the middle and keeps the colour', () => {
    const s = { ...stroke('A', hline(50)), color: { red: 200, green: 30, blue: 30, alpha: 255 } };
    const out = engine.erase([s], { x: 50, y: 40 }, { x: 50, y: 60 }, 4);
    expect(out.changed).toBe(true);
    expect(out.strokes).toHaveLength(2);
    expect(out.strokes.every((p) => p.id !== 'A' && p.color.red === 200)).toBe(true);
    expect(out.dirty).toEqual(s.bounds);
  });

  it('reports no change when nothing is touched', () => {
    const s = stroke('A', hline(50));
    const out = engine.erase([s], { x: 50, y: 200 }, { x: 60, y: 200 }, 4);
    expect(out.changed).toBe(false);
    expect(out.strokes[0]).toBe(s);
  });
});

describe('selection', () => {
  const a = stroke('A', hline(50, 0, 100));
  const b = stroke('B', hline(300, 0, 100));
  const img = { id: 'I', frame: { x: 200, y: 0, width: 100, height: 100 }, dataBase64: '' };
  const brd = board([a, b], [img]);

  it('lasso picks strokes with ≥ half their points inside, and pictures by area', () => {
    const polygon = [{ x: -10, y: 0 }, { x: 320, y: 0 }, { x: 320, y: 120 }, { x: -10, y: 120 }];
    expect(engine.selectLasso(brd, polygon).sort()).toEqual(['A', 'I']);
    expect(engine.selectLasso(brd, [{ x: 0, y: 0 }, { x: 1, y: 1 }])).toEqual([]);
  });

  it('rectangle selects enclosed strokes and mostly-covered pictures', () => {
    expect(engine.selectRect(brd, { x: -5, y: 40, width: 260, height: 30 }).sort()).toEqual(['A']);
    expect(engine.selectRect(brd, { x: 190, y: -10, width: 120, height: 120 })).toEqual(['I']);
    expect(engine.selectRect(brd, { x: 0, y: 0, width: 0, height: 10 })).toEqual([]);
  });

  it('hit-tests ink before pictures', () => {
    const over = board([stroke('S', hline(50, 200, 300))], [img]);
    expect(engine.hitTest(over, { x: 250, y: 51 }, 2)).toBe('S');
    expect(engine.hitTest(over, { x: 250, y: 90 }, 2)).toBe('I');
    expect(engine.hitTest(over, { x: 900, y: 900 }, 2)).toBeNull();
  });
});

describe('move, resize and insert space', () => {
  it('translates only the given ids', () => {
    const a = stroke('A', hline(50));
    const b = stroke('B', hline(80));
    const moved = engine.translateBoard(board([a, b]), ['A'], 10, -5);
    expect(moved.strokes[0].bounds.x).toBeCloseTo(a.bounds.x + 10);
    expect(moved.strokes[0].points[0]).toEqual({ x: 10, y: 45, pressure: 0.6 });
    expect(moved.strokes[1]).toBe(b);
  });

  it('resizes pictures proportionally around the opposite corner', () => {
    const frame = { x: 100, y: 100, width: 200, height: 100 };
    const r = engine.resizeRect(frame, 'bottomRight', { x: 500, y: 150 }, 16);
    expect(r).toEqual({ x: 100, y: 100, width: 400, height: 200 });
    const l = engine.resizeRect(frame, 'topLeft', { x: 290, y: 190 }, 16);
    expect(l.height).toBe(16);
    expect(l.x + l.width).toBe(300);
    expect(l.y + l.height).toBe(200);
  });

  it('pushes items below the line and limits removing space', () => {
    const a = stroke('A', hline(50));
    const b = stroke('B', hline(200));
    const brd = board([a, b], [{ id: 'I', frame: { x: 0, y: 300, width: 10, height: 10 }, dataBase64: '' }]);
    const ids = engine.itemsBelow(brd, 100).sort();
    expect(ids).toEqual(['B', 'I']);
    expect(engine.minimumSpaceDelta(brd, 100, ids)).toBeCloseTo(100 - b.bounds.y);
    expect(engine.minimumSpaceDelta(brd, 100, [])).toBe(0);
  });
});

describe('smoother', () => {
  it('finalises segments one sample late and exposes a tail', () => {
    const s = engine.createSmoother(1, 0.5);
    expect(s.add({ x: 0, y: 0, pressure: 0.5 })).toHaveLength(1);
    expect(s.add({ x: 10, y: 0, pressure: 0.5 })).toHaveLength(0);
    expect(s.tail()).toHaveLength(1);
    const added = s.add({ x: 20, y: 5, pressure: 0.5 });
    expect(added.length).toBeGreaterThanOrEqual(10);
    expect(s.add({ x: 20.1, y: 5, pressure: 0.5 })).toHaveLength(0); // below minInputDistance
    const all = s.finish();
    expect(all[all.length - 1].x).toBeCloseTo(20);
    expect(s.livePathCommands(2.6).length).toBeGreaterThan(0);
    s.dispose();
  });
});

describe('pages', () => {
  const block = (y: number, h: number): InkBlock => ({
    kind: 'text',
    bounds: { x: 0, y, width: 600, height: h },
    strokeIds: [`s${y}`],
    imageIds: [],
    lines: [],
    children: [],
  });

  it('packs whole blocks greedily into shared-width pages', () => {
    const pages = engine.assemblePages([block(0, 500), block(520, 500), block(1040, 500)]);
    expect(pages).toHaveLength(2);
    expect(pages[0].ids).toEqual(['s0', 's520']);
    expect(pages[0].rect.x).toBe(pages[1].rect.x);
    expect(pages[0].rect.width).toBe(pages[1].rect.width);
    expect(engine.assemblePages([])).toEqual([]);
  });
});
