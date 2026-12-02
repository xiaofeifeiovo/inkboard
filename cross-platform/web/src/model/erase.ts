import type { InkEngineApi, Point, Rect, StrokeRecord } from '../wasm/contract';
import { insetRect, rectFromPoints, rectsIntersect } from './rect';

export interface EraseStep {
  strokes: StrokeRecord[];
  dirty: Rect | null;
}

/**
 * Erases along a→b. Only strokes near the sweep are handed to the engine (cheap boundary
 * crossings while dragging over a dense board); results are spliced back in Z-order, and
 * untouched records keep their identity so render caches stay valid.
 */
export function eraseStrokes(
  engine: InkEngineApi,
  strokes: readonly StrokeRecord[],
  a: Point,
  b: Point,
  radius: number,
  maxInkRadius: number,
): EraseStep | null {
  const sweep = insetRect(rectFromPoints(a, b), -(radius + maxInkRadius));
  const candidates: StrokeRecord[] = [];
  for (const s of strokes) if (rectsIntersect(s.bounds, sweep)) candidates.push(s);
  if (candidates.length === 0) return null;

  const outcome = engine.erase(candidates, a, b, radius);
  if (!outcome.changed) return null;

  const candidateIds = new Set(candidates.map((s) => s.id));
  const out = outcome.strokes;
  const result: StrokeRecord[] = [];
  let k = 0;
  for (const stroke of strokes) {
    if (!candidateIds.has(stroke.id)) {
      result.push(stroke);
      continue;
    }
    if (out[k]?.id === stroke.id) {
      result.push(stroke);
      k += 1;
      continue;
    }
    // Cut (fragments carry new ids) or erased completely (nothing to consume).
    while (k < out.length && !candidateIds.has(out[k].id)) {
      result.push(out[k]);
      k += 1;
    }
  }
  while (k < out.length) result.push(out[k++]);
  return { strokes: result, dirty: outcome.dirty };
}
