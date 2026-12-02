/**
 * Engine-agnostic `InkEngineApi` contract assertions. `wasmGolden.test.ts` runs them against the
 * compiled Rust/WASM binary (and the TS dev bridge, to keep the two honest). Ids are real UUIDs:
 * the Rust core stores ids as `Uuid`, exactly like Swift.
 */
import { describe, expect, it } from 'vitest';
import type { BoardState, InkBlock, InkEngineApi, InkPoint, StrokeRecord } from './contract';
import { PATH_CMD_CLOSE, PATH_CMD_CUBIC_TO, PATH_CMD_LINE_TO, PATH_CMD_MOVE_TO } from './contract';

const A = 'AAAAAAAA-0000-4000-8000-000000000001';
const B = 'BBBBBBBB-0000-4000-8000-000000000002';
const C = 'CCCCCCCC-0000-4000-8000-000000000003';
const S = 'DDDDDDDD-0000-4000-8000-000000000004';
const I = 'EEEEEEEE-0000-4000-8000-000000000005';
const BLACK = { red: 0, green: 0, blue: 0, alpha: 255 };
const UUID_UPPER = /^[0-9A-F]{8}-[0-9A-F]{4}-4[0-9A-F]{3}-[89AB][0-9A-F]{3}-[0-9A-F]{12}$/;

const hline = (y: number, x0 = 0, x1 = 100, n = 101): InkPoint[] =>
  Array.from({ length: n }, (_, i) => ({ x: x0 + ((x1 - x0) * i) / (n - 1), y, pressure: 0.6 }));

/** Signed shoelace area (on-curve points) of each closed subpath; > 0 ⇔ the contract's CCW winding. */
export function subpathAreas(cmds: Float64Array): number[] {
  const areas: number[] = [];
  let pts: [number, number][] = [];
  const flush = () => {
    if (pts.length > 2) {
      let a = 0;
      for (let i = 0; i < pts.length; i++) {
        const [x1, y1] = pts[i];
        const [x2, y2] = pts[(i + 1) % pts.length];
        a += x1 * y2 - x2 * y1;
      }
      areas.push(a / 2);
    }
    pts = [];
  };
  for (let i = 0; i < cmds.length; ) {
    const op = cmds[i];
    if (op === PATH_CMD_MOVE_TO) {
      flush();
      pts.push([cmds[i + 1], cmds[i + 2]]);
      i += 3;
    } else if (op === PATH_CMD_LINE_TO) {
      pts.push([cmds[i + 1], cmds[i + 2]]);
      i += 3;
    } else if (op === PATH_CMD_CUBIC_TO) {
      pts.push([cmds[i + 5], cmds[i + 6]]);
      i += 7;
    } else if (op === PATH_CMD_CLOSE) {
      flush();
      i += 1;
    } else {
      throw new Error(`bad opcode ${op} at ${i}`);
    }
  }
  flush();
  return areas;
}

export function defineEngineContractSuite(label: string, getEngine: () => InkEngineApi): void {
  const stroke = (id: string, points: InkPoint[], width = 2.6): StrokeRecord => ({
    id,
    width,
    color: BLACK,
    points,
    bounds: getEngine().strokeBounds(points, width)!,
  });
  const board = (strokes: StrokeRecord[], images: BoardState['images'] = []): BoardState => ({
    strokes,
    images,
    labels: [],
    groups: [],
  });

  describe(`${label}: stroke geometry`, () => {
    it('matches the StrokeGeometry radius curve', () => {
      const e = getEngine();
      expect(e.strokeRadius(0, 2.6)).toBeCloseTo(0.39, 12);
      expect(e.strokeRadius(1, 2.6)).toBeCloseTo(1.69, 12);
      expect(e.strokeRadius(0, 0.5)).toBe(0.35);
    });

    it('maps empty bounds to null', () => {
      expect(getEngine().strokeBounds([], 2.6)).toBeNull();
      const r = getEngine().strokeBounds([{ x: 10, y: 20, pressure: 1 }], 2.6)!;
      expect(r.x).toBeCloseTo(8.31, 12);
      expect(r.y).toBeCloseTo(18.31, 12);
      expect(r.width).toBeCloseTo(3.38, 12);
      expect(r.height).toBeCloseTo(3.38, 12);
    });

    it('emits only counter-clockwise subpaths (non-zero fill never cancels)', () => {
      const pts: InkPoint[] = Array.from({ length: 120 }, (_, i) => {
        const t = (i / 119) * Math.PI * 3;
        return { x: 40 * Math.cos(t) + i, y: 30 * Math.sin(t), pressure: 0.3 + 0.6 * Math.abs(Math.sin(t)) };
      });
      const cmds = getEngine().strokeOutlineCommands(pts, 2.6);
      expect(cmds).toBeInstanceOf(Float64Array);
      const areas = subpathAreas(cmds);
      expect(areas.length).toBeGreaterThan(pts.length);
      for (const a of areas) expect(a).toBeGreaterThan(0);
    });
  });

  describe(`${label}: erase`, () => {
    it('splits a stroke cut in the middle into fresh-UUID fragments that keep the colour', () => {
      const red = { red: 200, green: 30, blue: 30, alpha: 255 };
      const s = { ...stroke(A, hline(50)), color: red };
      const keep = stroke(B, hline(300));
      const out = getEngine().erase([s, keep], { x: 50, y: 40 }, { x: 50, y: 60 }, 4);
      expect(out.changed).toBe(true);
      expect(out.strokes).toHaveLength(3);
      const [left, right, kept] = out.strokes;
      for (const f of [left, right]) {
        expect(f.id).toMatch(UUID_UPPER);
        expect(f.id).not.toBe(A);
        expect(f.color).toEqual(red);
        expect(f.width).toBe(2.6);
      }
      expect(left.id).not.toBe(right.id);
      expect(left.points[left.points.length - 1].x).toBeLessThan(50);
      expect(right.points[0].x).toBeGreaterThan(50);
      expect(kept).toBe(keep);
      expect(out.dirty).toEqual(s.bounds);
    });

    it('reports no change when nothing is touched', () => {
      const strokes = [stroke(A, hline(50))];
      const out = getEngine().erase(strokes, { x: 50, y: 200 }, { x: 60, y: 200 }, 4);
      expect(out).toEqual({ changed: false, strokes, dirty: null });
      expect(out.strokes[0]).toBe(strokes[0]);
    });
  });

  describe(`${label}: selection`, () => {
    const img = { id: I, frame: { x: 200, y: 0, width: 100, height: 100 }, dataBase64: '' };
    const brd = () => board([stroke(A, hline(50, 0, 100)), stroke(B, hline(300, 0, 100))], [img]);

    it('lasso picks strokes with ≥ half their points inside, and pictures by area', () => {
      const polygon = [{ x: -10, y: 0 }, { x: 320, y: 0 }, { x: 320, y: 120 }, { x: -10, y: 120 }];
      expect(getEngine().selectLasso(brd(), polygon).sort()).toEqual([A, I]);
      expect(getEngine().selectLasso(brd(), [{ x: 0, y: 0 }, { x: 1, y: 1 }])).toEqual([]);
    });

    it('rectangle selects enclosed strokes and mostly-covered pictures', () => {
      const e = getEngine();
      expect(e.selectRect(brd(), { x: -5, y: 40, width: 260, height: 30 }).sort()).toEqual([A]);
      expect(e.selectRect(brd(), { x: 190, y: -10, width: 120, height: 120 })).toEqual([I]);
      expect(e.selectRect(brd(), { x: 0, y: 0, width: 0, height: 10 })).toEqual([]);
    });

    it('hit-tests ink before pictures', () => {
      const over = board([stroke(S, hline(50, 200, 300))], [img]);
      const e = getEngine();
      expect(e.hitTest(over, { x: 250, y: 51 }, 2)).toBe(S);
      expect(e.hitTest(over, { x: 250, y: 90 }, 2)).toBe(I);
      expect(e.hitTest(over, { x: 900, y: 900 }, 2)).toBeNull();
    });
  });

  describe(`${label}: move, resize and insert space`, () => {
    it('translates only the given ids, clears labels/groups and keeps autoCheck', () => {
      const a = stroke(A, hline(50));
      const b = stroke(B, hline(80));
      const autoCheck = { enabled: true, nextTag: 3, checks: [], pages: [] };
      const input: BoardState = {
        ...board([a, b], [{ id: I, frame: { x: 0, y: 0, width: 10, height: 10 }, dataBase64: '' }]),
        labels: [{ strokes: [A], kind: 'formula' }],
        groups: [{ strokes: [A, B], kind: 'text' }],
        autoCheck,
      };
      const moved = getEngine().translateBoard(input, [A, I], 10, -5);
      expect(moved.strokes[0].bounds.x).toBeCloseTo(a.bounds.x + 10, 12);
      expect(moved.strokes[0].points[0]).toEqual({ x: 10, y: 45, pressure: 0.6 });
      expect(moved.strokes[1]).toBe(b);
      expect(moved.images[0].frame).toEqual({ x: 10, y: -5, width: 10, height: 10 });
      expect(moved.labels).toEqual([]);
      expect(moved.groups).toEqual([]);
      expect(moved.autoCheck).toEqual(autoCheck);
    });

    it('resizes pictures proportionally around the opposite corner', () => {
      const frame = { x: 100, y: 100, width: 200, height: 100 };
      const e = getEngine();
      expect(e.resizeRect(frame, 'bottomRight', { x: 500, y: 150 }, 16)).toEqual({ x: 100, y: 100, width: 400, height: 200 });
      const l = e.resizeRect(frame, 'topLeft', { x: 290, y: 190 }, 16);
      expect(l.height).toBe(16);
      expect(l.x + l.width).toBe(300);
      expect(l.y + l.height).toBe(200);
    });

    it('pushes items below the line and limits removing space', () => {
      const b = stroke(B, hline(200));
      const brd = board([stroke(A, hline(50)), b], [{ id: I, frame: { x: 0, y: 300, width: 10, height: 10 }, dataBase64: '' }]);
      const e = getEngine();
      const ids = e.itemsBelow(brd, 100).sort();
      expect(ids).toEqual([B, I]);
      expect(e.minimumSpaceDelta(brd, 100, ids)).toBeCloseTo(100 - b.bounds.y, 12);
      expect(e.minimumSpaceDelta(brd, 100, [])).toBe(0);
    });
  });

  describe(`${label}: smoother`, () => {
    it('finalises segments one sample late, exposes a tail and stamps the live outline', () => {
      const e = getEngine();
      const s = e.createSmoother(1, 0.5);
      expect(s.add({ x: 0, y: 0, pressure: 0.5 })).toHaveLength(1);
      expect(s.add({ x: 10, y: 0, pressure: 0.5 })).toHaveLength(0);
      expect(s.tail()).toHaveLength(1);
      const live = s.livePathCommands(2.6);
      expect(live).toEqual(e.strokeOutlineCommands([...s.output(), ...s.tail()], 2.6));
      const added = s.add({ x: 20, y: 5, pressure: 0.5 });
      expect(added.length).toBeGreaterThanOrEqual(10);
      expect(s.add({ x: 20.1, y: 5, pressure: 0.5 })).toHaveLength(0); // below minInputDistance
      expect(s.livePathCommands(2.6)).toEqual(e.strokeOutlineCommands([...s.output(), ...s.tail()], 2.6));
      const all = s.finish();
      expect(all[all.length - 1].x).toBeCloseTo(20, 12);
      expect(s.tail()).toHaveLength(0);
      expect(s.livePathCommands(2.6)).toEqual(e.strokeOutlineCommands(all, 2.6));
      s.dispose();
      s.dispose(); // idempotent
    });
  });

  describe(`${label}: pages`, () => {
    const block = (id: string, y: number, h: number): InkBlock => ({
      kind: 'text',
      bounds: { x: 0, y, width: 600, height: h },
      strokeIds: [id],
      imageIds: [],
      lines: [],
      children: [],
    });

    it('packs whole blocks greedily into shared-width pages', () => {
      const e = getEngine();
      const pages = e.assemblePages([block(A, 0, 500), block(B, 520, 500), block(C, 1040, 500)]);
      expect(pages).toHaveLength(2);
      expect(pages[0].ids).toEqual([A, B]);
      expect(pages[1].ids).toEqual([C]);
      expect(pages[0].rect.x).toBe(pages[1].rect.x);
      expect(pages[0].rect.width).toBe(pages[1].rect.width);
      expect(e.assemblePages([])).toEqual([]);
      expect(e.assemblePages([block(A, 0, 500)], { padding: 0, maxSide: undefined })[0].rect).toEqual({ x: 0, y: 0, width: 600, height: 500 });
    });
  });

  describe(`${label}: .inkboard JSON`, () => {
    const IMG = '44444444-4444-4444-8444-444444444444';
    const sample = (): BoardState =>
      getEngine().decodeInkboardJson(
        JSON.stringify({
          version: 2,
          strokes: [
            { id: B.toLowerCase(), width: 2.6, points: [10.123, 20.456, 0.6, 30, 40, 0.61234], color: '#1d4ed8' },
            { id: A, width: 1.6, points: [1, 2, 0.5, 3, 4, 0.5, 9] },
            { id: C, width: 1.6, points: [1, 2], color: '#nothex' },
          ],
          images: [{ id: IMG, frame: [5, 6, 70, 80], data: 'aGVsbG8=' }, { id: C, frame: [0, 0, 0, 1], data: 'eA==' }],
          labels: [{ strokes: [B, A], kind: 'formula' }, { strokes: [C], kind: 'text' }],
          groups: [{ strokes: [A, C], kind: 'diagram' }, { strokes: [C], kind: 'text' }, { strokes: [A], kind: 'image' }],
        }),
      );

    it('decodes strokes, images (base64), labels and groups; omits an empty autoCheck', () => {
      const brd = sample();
      expect(brd.strokes.map((s) => s.id)).toEqual([B, A]);
      expect(brd.strokes[0].color).toEqual({ red: 0x1d, green: 0x4e, blue: 0xd8, alpha: 255 });
      expect(brd.strokes[1].points).toEqual([{ x: 1, y: 2, pressure: 0.5 }, { x: 3, y: 4, pressure: 0.5 }]);
      expect(brd.images).toEqual([{ id: IMG, frame: { x: 5, y: 6, width: 70, height: 80 }, dataBase64: 'aGVsbG8=' }]);
      expect(brd.labels).toEqual([{ strokes: [A, B], kind: 'formula' }]);
      expect(brd.groups).toEqual([{ strokes: [A], kind: 'diagram' }]);
      expect('autoCheck' in brd).toBe(false);
    });

    it('rejects non-board JSON', () => {
      expect(() => getEngine().decodeInkboardJson('{"strokes": 4}')).toThrow();
      expect(() => getEngine().decodeInkboardJson('[]')).toThrow();
    });

    it('encodes: rounds to 1/100, omits black, sorts ids, restores image bytes', () => {
      const file = JSON.parse(getEngine().encodeInkboardJson(sample()));
      expect(file.version).toBe(2);
      expect(file.strokes[0]).toEqual({ id: B, width: 2.6, points: [10.12, 20.46, 0.6, 30, 40, 0.61], color: '#1D4ED8' });
      expect(file.strokes[1].color).toBeUndefined();
      expect(file.images[0]).toEqual({ id: IMG, frame: [5, 6, 70, 80], data: 'aGVsbG8=' });
      expect(file.labels).toEqual([{ strokes: [A, B], kind: 'formula' }]);
      expect(file.groups).toEqual([{ strokes: [A], kind: 'diagram' }]);
      expect(file.autoCheck).toBeUndefined();
      expect(JSON.parse(getEngine().encodeInkboardJson({ strokes: [], images: [], labels: [], groups: [] }))).toEqual({
        version: 2,
        strokes: [],
        images: [],
      });
    });

    it('preserves and prunes autoCheck losslessly across a round-trip', () => {
      const e = getEngine();
      const brd = sample();
      brd.autoCheck = {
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
      const json = e.encodeInkboardJson(brd);
      const file = JSON.parse(json);
      expect(file.autoCheck.checks).toHaveLength(1);
      expect(file.autoCheck.checks[0].strokes).toEqual([A, B]);
      expect(file.autoCheck.pages).toHaveLength(1);
      expect(file.autoCheck.pages[0].rect).toEqual([0, 0, 800, 1131.2]);

      const again = e.decodeInkboardJson(json);
      expect(again.autoCheck).toEqual({ enabled: true, nextTag: 7, checks: [file.autoCheck.checks[0]], pages: [file.autoCheck.pages[0]] });
      expect(e.encodeInkboardJson(again)).toBe(json);

      brd.autoCheck = { enabled: false, nextTag: 1, checks: [], pages: [] };
      expect(JSON.parse(e.encodeInkboardJson(brd)).autoCheck).toBeUndefined();
    });
  });
}
