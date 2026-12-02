import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PATH_CMD_CLOSE, PATH_CMD_CUBIC_TO, PATH_CMD_LINE_TO, PATH_CMD_MOVE_TO, type InkPoint, type StrokeRecord } from './contract';
import { replayPathCommands, StrokePathCache, type PathSink } from './path2d';
import { createFallbackEngine } from './fallbackEngine';

type Op = [string, ...number[]];

class RecordingSink implements PathSink {
  ops: Op[] = [];
  moveTo(x: number, y: number) {
    this.ops.push(['M', x, y]);
  }
  lineTo(x: number, y: number) {
    this.ops.push(['L', x, y]);
  }
  bezierCurveTo(a: number, b: number, c: number, d: number, x: number, y: number) {
    this.ops.push(['C', a, b, c, d, x, y]);
  }
  closePath() {
    this.ops.push(['Z']);
  }
}

describe('replayPathCommands', () => {
  it('decodes every opcode with its operands', () => {
    const stream = new Float64Array([
      PATH_CMD_MOVE_TO, 1, 2,
      PATH_CMD_LINE_TO, 3, 4,
      PATH_CMD_CUBIC_TO, 5, 6, 7, 8, 9, 10,
      PATH_CMD_CLOSE,
    ]);
    const sink = new RecordingSink();
    expect(replayPathCommands(stream, sink)).toBe(4);
    expect(sink.ops).toEqual([['M', 1, 2], ['L', 3, 4], ['C', 5, 6, 7, 8, 9, 10], ['Z']]);
  });

  it('accepts plain arrays and empty streams', () => {
    const sink = new RecordingSink();
    expect(replayPathCommands([], sink)).toBe(0);
    expect(replayPathCommands([0, 0, 0, 3], sink)).toBe(2);
  });

  it('rejects unknown opcodes and truncated commands', () => {
    expect(() => replayPathCommands([7, 0, 0], new RecordingSink())).toThrow(RangeError);
    expect(() => replayPathCommands([PATH_CMD_CUBIC_TO, 1, 2, 3], new RecordingSink())).toThrow(RangeError);
    expect(() => replayPathCommands([PATH_CMD_MOVE_TO, 1], new RecordingSink())).toThrow(RangeError);
  });
});

/** Signed shoelace area of each closed subpath, using on-curve points. */
function subpathAreas(commands: Float64Array): number[] {
  const sink = new RecordingSink();
  replayPathCommands(commands, sink);
  const areas: number[] = [];
  let poly: [number, number][] = [];
  for (const op of sink.ops) {
    if (op[0] === 'M') poly = [[op[1], op[2]]];
    else if (op[0] === 'L') poly.push([op[1], op[2]]);
    else if (op[0] === 'C') poly.push([op[5], op[6]]);
    else {
      let a = 0;
      for (let i = 0; i < poly.length; i++) {
        const [x0, y0] = poly[i];
        const [x1, y1] = poly[(i + 1) % poly.length];
        a += x0 * y1 - x1 * y0;
      }
      areas.push(a / 2);
    }
  }
  return areas;
}

describe('fallback StrokeGeometry outline', () => {
  const engine = createFallbackEngine();
  const points: InkPoint[] = Array.from({ length: 40 }, (_, i) => ({
    x: 10 + i * 2,
    y: 50 + Math.sin(i / 4) * 12,
    pressure: 0.3 + (i % 7) / 10,
  }));

  it('winds every subpath the same way (counter-clockwise in y-down space)', () => {
    const areas = subpathAreas(engine.strokeOutlineCommands(points, 2.6));
    expect(areas.length).toBeGreaterThan(points.length);
    for (const area of areas) expect(area).toBeGreaterThan(0);
  });

  it('starts and ends with circular caps', () => {
    const sink = new RecordingSink();
    replayPathCommands(engine.strokeOutlineCommands(points, 2.6), sink);
    expect(sink.ops[0][0]).toBe('M');
    expect(sink.ops.slice(1, 5).every((op) => op[0] === 'C')).toBe(true);
    expect(sink.ops.at(-1)).toEqual(['Z']);
  });

  it('a single point is a start cap plus an end cap (Swift Stamper parity)', () => {
    const commands = engine.strokeOutlineCommands([{ x: 0, y: 0, pressure: 0.6 }], 2.6);
    expect(commands.length).toBe(2 * (3 + 4 * 7 + 1));
  });

  it('radius follows the macOS pressure curve', () => {
    expect(engine.strokeRadius(0, 2.6)).toBeCloseTo(0.39, 6);
    expect(engine.strokeRadius(1, 2.6)).toBeCloseTo(1.69, 6);
    expect(engine.strokeRadius(0, 0.5)).toBe(0.35);
  });
});

describe('StrokePathCache', () => {
  const original = (globalThis as { Path2D?: unknown }).Path2D;
  const originalMatrix = (globalThis as { DOMMatrix?: unknown }).DOMMatrix;

  class FakePath2D implements PathSink {
    ops: Op[] = [];
    added: { from: FakePath2D; matrix: unknown }[] = [];
    moveTo(x: number, y: number) {
      this.ops.push(['M', x, y]);
    }
    lineTo(x: number, y: number) {
      this.ops.push(['L', x, y]);
    }
    bezierCurveTo(a: number, b: number, c: number, d: number, x: number, y: number) {
      this.ops.push(['C', a, b, c, d, x, y]);
    }
    closePath() {
      this.ops.push(['Z']);
    }
    addPath(path: FakePath2D, matrix?: unknown) {
      this.added.push({ from: path, matrix });
    }
  }

  beforeEach(() => {
    (globalThis as Record<string, unknown>).Path2D = FakePath2D;
    (globalThis as Record<string, unknown>).DOMMatrix = class {
      constructor(readonly values: number[]) {}
    };
  });
  afterEach(() => {
    (globalThis as Record<string, unknown>).Path2D = original;
    (globalThis as Record<string, unknown>).DOMMatrix = originalMatrix;
  });

  it('builds each outline once and reuses translated outlines', () => {
    const engine = createFallbackEngine();
    let builds = 0;
    const cache = new StrokePathCache({
      strokeOutlineCommands: (pts, w) => {
        builds += 1;
        return engine.strokeOutlineCommands(pts, w);
      },
    });
    const pts: InkPoint[] = [
      { x: 0, y: 0, pressure: 0.5 },
      { x: 10, y: 4, pressure: 0.6 },
      { x: 20, y: 0, pressure: 0.7 },
    ];
    const stroke: StrokeRecord = { id: 'A', width: 2.6, color: { red: 0, green: 0, blue: 0, alpha: 255 }, points: pts, bounds: engine.strokeBounds(pts, 2.6)! };
    const first = cache.get(stroke) as unknown as FakePath2D;
    expect(cache.get(stroke)).toBe(first);
    expect(builds).toBe(1);
    expect(first.ops.length).toBeGreaterThan(0);

    const moved: StrokeRecord = { ...stroke, points: pts.map((p) => ({ ...p, x: p.x + 5, y: p.y - 3 })) };
    const translated = cache.get(moved) as unknown as FakePath2D;
    expect(builds).toBe(1);
    expect(translated.added).toHaveLength(1);
    expect(translated.added[0].from).toBe(first);
    expect((translated.added[0].matrix as { values: number[] }).values).toEqual([1, 0, 0, 1, 5, -3]);

    const reshaped: StrokeRecord = { ...stroke, points: [...pts, { x: 30, y: 2, pressure: 0.5 }] };
    cache.get(reshaped);
    expect(builds).toBe(2);
  });
});
