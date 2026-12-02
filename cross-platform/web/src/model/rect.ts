import type { Point, Rect } from '../wasm/contract';

/** Small rectangle helpers (canvas units, y down). `null` plays the role of `CGRect.null`. */

export function rectFromPoints(a: Point, b: Point): Rect {
  return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(b.x - a.x), height: Math.abs(b.y - a.y) };
}

export function unionRect(a: Rect | null, b: Rect | null): Rect | null {
  if (!a) return b;
  if (!b) return a;
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return {
    x,
    y,
    width: Math.max(a.x + a.width, b.x + b.width) - x,
    height: Math.max(a.y + a.height, b.y + b.height) - y,
  };
}

export function insetRect(r: Rect, dx: number, dy: number = dx): Rect {
  return { x: r.x + dx, y: r.y + dy, width: r.width - 2 * dx, height: r.height - 2 * dy };
}

export function offsetRect(r: Rect, dx: number, dy: number): Rect {
  return { x: r.x + dx, y: r.y + dy, width: r.width, height: r.height };
}

/** Overlap test with touching edges counting as intersecting (like `CGRect.intersects` for non-empty rects). */
export function rectsIntersect(a: Rect, b: Rect): boolean {
  return a.x <= b.x + b.width && b.x <= a.x + a.width && a.y <= b.y + b.height && b.y <= a.y + a.height;
}

export function intersection(a: Rect, b: Rect): Rect | null {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const maxX = Math.min(a.x + a.width, b.x + b.width);
  const maxY = Math.min(a.y + a.height, b.y + b.height);
  if (maxX < x || maxY < y) return null;
  return { x, y, width: maxX - x, height: maxY - y };
}

export function rectContains(r: Rect, p: Point): boolean {
  return p.x >= r.x && p.x <= r.x + r.width && p.y >= r.y && p.y <= r.y + r.height;
}

export function midX(r: Rect): number {
  return r.x + r.width / 2;
}

export function midY(r: Rect): number {
  return r.y + r.height / 2;
}

export function maxX(r: Rect): number {
  return r.x + r.width;
}

export function maxY(r: Rect): number {
  return r.y + r.height;
}

/** Smallest integer rect containing `r` (`CGRect.integral`). */
export function integralRect(r: Rect): Rect {
  const x = Math.floor(r.x);
  const y = Math.floor(r.y);
  return { x, y, width: Math.ceil(r.x + r.width) - x, height: Math.ceil(r.y + r.height) - y };
}

export function boundingRectOfPoints(points: readonly Point[]): Rect | null {
  if (points.length === 0) return null;
  let minX = points[0].x;
  let minY = points[0].y;
  let maxXv = minX;
  let maxYv = minY;
  for (let i = 1; i < points.length; i++) {
    const p = points[i];
    if (p.x < minX) minX = p.x;
    if (p.x > maxXv) maxXv = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxYv) maxYv = p.y;
  }
  return { x: minX, y: minY, width: maxXv - minX, height: maxYv - minY };
}
