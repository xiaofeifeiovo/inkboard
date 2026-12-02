/** TypeScript port of Swift `InkOps` (Wave-1 dev bridge). */
import type {
  BoardState,
  EraseOutcome,
  Point,
  Rect,
  ResizeCorner,
  StrokeRecord,
} from '../contract';
import { boundingRectOfPoints, intersection, insetRect, rectsIntersect, unionRect } from '../../model/rect';
import { strokeBounds, strokeRadius } from './geometry';
import { newId } from '../../model/ids';

export function distanceToSegment(p: Point, a: Point, b: Point): number {
  const abx = b.x - a.x;
  const aby = b.y - a.y;
  const len2 = abx * abx + aby * aby;
  let t = 0;
  if (len2 > 0) {
    t = ((p.x - a.x) * abx + (p.y - a.y) * aby) / len2;
    t = Math.min(1, Math.max(0, t));
  }
  return Math.hypot(p.x - (a.x + t * abx), p.y - (a.y + t * aby));
}

export function makeStroke(id: string, points: StrokeRecord['points'], width: number, color: StrokeRecord['color']): StrokeRecord {
  return { id, width, color, points, bounds: strokeBounds(points, width) ?? { x: points[0].x, y: points[0].y, width: 0, height: 0 } };
}

export function erase(strokes: StrokeRecord[], a: Point, b: Point, radius: number): EraseOutcome {
  const sweep = insetRect(
    { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(b.x - a.x), height: Math.abs(b.y - a.y) },
    -radius,
  );
  const result: StrokeRecord[] = [];
  let dirty: Rect | null = null;
  for (const stroke of strokes) {
    if (!rectsIntersect(stroke.bounds, sweep)) {
      result.push(stroke);
      continue;
    }
    const keep = stroke.points.map(
      (p) => distanceToSegment(p, a, b) > radius + strokeRadius(p.pressure, stroke.width),
    );
    if (!keep.includes(false)) {
      result.push(stroke);
      continue;
    }
    dirty = unionRect(dirty, stroke.bounds);
    let run: StrokeRecord['points'] = [];
    const flush = () => {
      if (run.length >= 2) result.push(makeStroke(newId(), run, stroke.width, stroke.color));
      run = [];
    };
    stroke.points.forEach((p, i) => {
      if (keep[i]) run.push(p);
      else flush();
    });
    flush();
  }
  return dirty ? { changed: true, strokes: result, dirty } : { changed: false, strokes, dirty: null };
}

/** Even-odd ray casting. */
export function polygonContains(polygon: readonly Point[], p: Point): boolean {
  let inside = false;
  let j = polygon.length - 1;
  for (let i = 0; i < polygon.length; i++) {
    const a = polygon[i];
    const b = polygon[j];
    if ((a.y > p.y) !== (b.y > p.y) && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
    j = i;
  }
  return inside;
}

function fractionInside(stroke: StrokeRecord, contains: (p: Point) => boolean): number {
  const step = Math.max(1, Math.floor(stroke.points.length / 200));
  let inside = 0;
  let total = 0;
  for (let i = 0; i < stroke.points.length; i += step) {
    total += 1;
    if (contains(stroke.points[i])) inside += 1;
  }
  return total === 0 ? 0 : inside / total;
}

function inRect(r: Rect, p: Point): boolean {
  return p.x >= r.x && p.x <= r.x + r.width && p.y >= r.y && p.y <= r.y + r.height;
}

export function selectLasso(board: BoardState, polygon: Point[], threshold = 0.5): string[] {
  if (polygon.length < 3) return [];
  const lassoBounds = boundingRectOfPoints(polygon)!;
  const selected: string[] = [];
  for (const stroke of board.strokes) {
    if (rectsIntersect(stroke.bounds, lassoBounds) && fractionInside(stroke, (p) => polygonContains(polygon, p)) >= threshold) {
      selected.push(stroke.id);
    }
  }
  const n = 5;
  for (const image of board.images) {
    if (!rectsIntersect(image.frame, lassoBounds)) continue;
    let inside = 0;
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n; j++) {
        const p = {
          x: image.frame.x + (image.frame.width * (i + 0.5)) / n,
          y: image.frame.y + (image.frame.height * (j + 0.5)) / n,
        };
        if (polygonContains(polygon, p)) inside += 1;
      }
    }
    if (inside / (n * n) >= threshold) selected.push(image.id);
  }
  return selected;
}

export function selectRect(board: BoardState, rect: Rect, threshold = 0.5): string[] {
  const r = {
    x: Math.min(rect.x, rect.x + rect.width),
    y: Math.min(rect.y, rect.y + rect.height),
    width: Math.abs(rect.width),
    height: Math.abs(rect.height),
  };
  if (!(r.width > 0 && r.height > 0)) return [];
  const selected: string[] = [];
  for (const stroke of board.strokes) {
    const b = stroke.bounds;
    if (b.x + b.width < r.x || b.x > r.x + r.width || b.y + b.height < r.y || b.y > r.y + r.height) continue;
    const enclosed = b.x >= r.x && b.x + b.width <= r.x + r.width && b.y >= r.y && b.y + b.height <= r.y + r.height;
    if (enclosed || fractionInside(stroke, (p) => inRect(r, p)) >= threshold) selected.push(stroke.id);
  }
  for (const image of board.images) {
    const inter = intersection(image.frame, r);
    const area = image.frame.width * image.frame.height;
    if (inter && inter.width > 0 && inter.height > 0 && area > 0 && (inter.width * inter.height) / area >= threshold) {
      selected.push(image.id);
    }
  }
  return selected;
}

export function hitTest(board: BoardState, point: Point, tolerance: number): string | null {
  for (let s = board.strokes.length - 1; s >= 0; s--) {
    const stroke = board.strokes[s];
    if (!inRect(insetRect(stroke.bounds, -tolerance), point)) continue;
    for (const p of stroke.points) {
      if (Math.hypot(p.x - point.x, p.y - point.y) <= tolerance + strokeRadius(p.pressure, stroke.width)) return stroke.id;
    }
  }
  for (let i = board.images.length - 1; i >= 0; i--) {
    if (inRect(insetRect(board.images[i].frame, -tolerance), point)) return board.images[i].id;
  }
  return null;
}

export function translateStroke(stroke: StrokeRecord, dx: number, dy: number): StrokeRecord {
  if (dx === 0 && dy === 0) return stroke;
  return {
    ...stroke,
    points: stroke.points.map((p) => ({ x: p.x + dx, y: p.y + dy, pressure: p.pressure })),
    bounds: { ...stroke.bounds, x: stroke.bounds.x + dx, y: stroke.bounds.y + dy },
  };
}

export function translateBoard(board: BoardState, ids: string[], dx: number, dy: number): BoardState {
  const set = new Set(ids);
  return {
    ...board,
    strokes: board.strokes.map((s) => (set.has(s.id) ? translateStroke(s, dx, dy) : s)),
    images: board.images.map((im) =>
      set.has(im.id) ? { ...im, frame: { ...im.frame, x: im.frame.x + dx, y: im.frame.y + dy } } : im,
    ),
    // Like Swift `InkOps.translate` / Rust `translate_board`: moved ink invalidates labels and groups.
    labels: [],
    groups: [],
  };
}

export function resizeRect(frame: Rect, corner: ResizeCorner, to: Point, minSide: number): Rect {
  if (!(frame.width > 0 && frame.height > 0)) return frame;
  const isLeft = corner === 'topLeft' || corner === 'bottomLeft';
  const isTop = corner === 'topLeft' || corner === 'topRight';
  const anchor = { x: isLeft ? frame.x + frame.width : frame.x, y: isTop ? frame.y + frame.height : frame.y };
  const reachX = (to.x - anchor.x) * (isLeft ? -1 : 1);
  const reachY = (to.y - anchor.y) * (isTop ? -1 : 1);
  const scale = Math.max(reachX / frame.width, reachY / frame.height, minSide / Math.min(frame.width, frame.height));
  const w = frame.width * scale;
  const h = frame.height * scale;
  return { x: isLeft ? anchor.x - w : anchor.x, y: isTop ? anchor.y - h : anchor.y, width: w, height: h };
}

export function itemsBelow(board: BoardState, y: number): string[] {
  const ids: string[] = [];
  for (const s of board.strokes) if (s.bounds.y + s.bounds.height / 2 > y) ids.push(s.id);
  for (const im of board.images) if (im.frame.y + im.frame.height / 2 > y) ids.push(im.id);
  return ids;
}

export function boundsOf(board: BoardState, ids: ReadonlySet<string>): Rect | null {
  let r: Rect | null = null;
  for (const s of board.strokes) if (ids.has(s.id)) r = unionRect(r, s.bounds);
  for (const im of board.images) if (ids.has(im.id)) r = unionRect(r, im.frame);
  return r;
}

export function minimumSpaceDelta(board: BoardState, lineY: number, movingIds: string[]): number {
  const top = boundsOf(board, new Set(movingIds));
  if (!top) return 0;
  return Math.min(0, lineY - top.y);
}
