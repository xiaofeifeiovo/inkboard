/**
 * `.inkboard` import/export through `InkEngineApi` (the same calls Wave 2 routes to Rust).
 */
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { BoardState } from './contract';
import { createFallbackEngine } from './fallbackEngine';

const engine = createFallbackEngine();
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const C = '33333333-3333-4333-8333-333333333333';
const IMG = '44444444-4444-4444-8444-444444444444';

function sample(): BoardState {
  return engine.decodeInkboardJson(
    JSON.stringify({
      version: 2,
      strokes: [
        { id: B.toLowerCase(), width: 2.6, points: [10.123, 20.456, 0.6, 30, 40, 0.61234], color: '#1d4ed8' },
        { id: A, width: 1.6, points: [1, 2, 0.5, 3, 4, 0.5, 9] },
        { id: C, width: 1.6, points: [1, 2], color: '#nothex' },
      ],
      images: [{ id: IMG, frame: [5, 6, 70, 80], data: 'aGVsbG8=' }, { id: C, frame: [0, 0, 0, 1], data: 'x' }],
      labels: [{ strokes: [B, A], kind: 'formula' }, { strokes: [C], kind: 'text' }],
      groups: [{ strokes: [A, C], kind: 'diagram' }, { strokes: [C], kind: 'text' }, { strokes: [A], kind: 'image' }],
    }),
  );
}

describe('decodeInkboardJson', () => {
  it('reads strokes, colours, images, labels and groups', () => {
    const board = sample();
    expect(board.strokes.map((s) => s.id)).toEqual([B, A]); // C has < 3 floats → dropped; ids uppercased
    expect(board.strokes[0].color).toEqual({ red: 0x1d, green: 0x4e, blue: 0xd8, alpha: 255 });
    expect(board.strokes[1].color).toEqual({ red: 0, green: 0, blue: 0, alpha: 255 });
    expect(board.strokes[1].points).toHaveLength(2); // trailing partial triple ignored
    expect(board.strokes[0].bounds.width).toBeGreaterThan(0);
    expect(board.images).toEqual([{ id: IMG, frame: { x: 5, y: 6, width: 70, height: 80 }, dataBase64: 'aGVsbG8=' }]);
    expect(board.labels).toEqual([{ strokes: [A, B], kind: 'formula' }]);
    expect(board.groups).toEqual([{ strokes: [A], kind: 'diagram' }]);
    expect(board.autoCheck).toBeUndefined();
  });

  it('opens version 1 files (ink only)', () => {
    const board = engine.decodeInkboardJson(JSON.stringify({ version: 1, strokes: [{ id: A, width: 2, points: [0, 0, 0.5, 1, 1, 0.5] }] }));
    expect(board.strokes).toHaveLength(1);
    expect(board.images).toEqual([]);
  });

  it('rejects non-board JSON', () => {
    expect(() => engine.decodeInkboardJson('{"strokes": 4}')).toThrow();
    expect(() => engine.decodeInkboardJson('[]')).toThrow();
  });
});

describe('encodeInkboardJson', () => {
  it('rounds to 1/100, omits black and sorts ids', () => {
    const file = JSON.parse(engine.encodeInkboardJson(sample()));
    expect(file.version).toBe(2);
    expect(file.strokes[0]).toEqual({ id: B, width: 2.6, points: [10.12, 20.46, 0.6, 30, 40, 0.61], color: '#1D4ED8' });
    expect(file.strokes[1].color).toBeUndefined();
    expect(file.images[0]).toEqual({ id: IMG, frame: [5, 6, 70, 80], data: 'aGVsbG8=' });
    expect(file.labels).toEqual([{ strokes: [A, B], kind: 'formula' }]);
    expect(file.groups).toEqual([{ strokes: [A], kind: 'diagram' }]);
    expect(file.autoCheck).toBeUndefined();
  });

  it('omits empty labels / groups but always writes images', () => {
    const file = JSON.parse(engine.encodeInkboardJson({ strokes: [], images: [], labels: [], groups: [] }));
    expect(file).toEqual({ version: 2, strokes: [], images: [] });
  });

  it('preserves and prunes autoCheck losslessly', () => {
    const board = sample();
    board.autoCheck = {
      enabled: true,
      nextTag: 7,
      checks: [
        { tag: 'B1', strokes: [B, A], reading: 'x^2', dismissed: false, issues: [{ severity: 'error', summary: 's', detail: 'd', related: ['B2'] }] },
        { tag: 'B9', strokes: ['99999999-9999-4999-8999-999999999999'], reading: '', dismissed: false, issues: [] },
      ],
      pages: [
        { ids: [IMG], rect: [0, 0, 800, 1131.2], tags: ['B1'], markdown: '<!-- B1 -->\n$x^2$' },
        { ids: ['99999999-9999-4999-8999-999999999999'], rect: [0, 0, 1, 1], tags: [], markdown: '' },
      ],
    };
    const json = engine.encodeInkboardJson(board);
    const file = JSON.parse(json);
    expect(file.autoCheck.checks).toHaveLength(1);
    expect(file.autoCheck.checks[0].strokes).toEqual([A, B]);
    expect(file.autoCheck.pages).toHaveLength(1);
    expect(file.autoCheck.pages[0].rect).toEqual([0, 0, 800, 1131.2]);

    const again = engine.decodeInkboardJson(json);
    expect(again.autoCheck).toEqual({
      enabled: true,
      nextTag: 7,
      checks: [file.autoCheck.checks[0]],
      pages: [file.autoCheck.pages[0]],
    });
    expect(engine.encodeInkboardJson(again)).toBe(json);
  });

  it('drops an empty autoCheck state', () => {
    const board = sample();
    board.autoCheck = { enabled: false, nextTag: 1, checks: [], pages: [] };
    expect(JSON.parse(engine.encodeInkboardJson(board)).autoCheck).toBeUndefined();
  });
});

describe('real handwriting samples', () => {
  const testDir = fileURLToPath(new URL('../../../../test/', import.meta.url));
  for (const name of ['多元统计分析.inkboard', '未命名.inkboard', 'test.inkboard', 'FNO.inkboard']) {
    const path = testDir + name;
    it.skipIf(!existsSync(path))(`${name} round-trips stably`, () => {
      const text = readFileSync(path, 'utf8');
      const board = engine.decodeInkboardJson(text);
      expect(board.strokes.length).toBeGreaterThan(0);
      const once = engine.encodeInkboardJson(board);
      const twice = engine.encodeInkboardJson(engine.decodeInkboardJson(once));
      expect(twice).toBe(once);
      const original = JSON.parse(text);
      expect(JSON.parse(once).strokes.length).toBe(original.strokes.length);
      if (original.autoCheck) expect(JSON.parse(once).autoCheck.nextTag).toBe(original.autoCheck.nextTag);

      const layout = engine.analyzeLayout(board);
      expect(layout.blocks.length).toBeGreaterThan(0);
      const pages = engine.assemblePages(layout.blocks);
      const covered = new Set(pages.flatMap((p) => p.ids));
      for (const s of board.strokes) expect(covered.has(s.id)).toBe(true);
    });
  }
});
