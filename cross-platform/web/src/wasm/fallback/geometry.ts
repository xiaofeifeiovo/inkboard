/**
 * TypeScript port of Swift `StrokeGeometry` (Wave-1 dev bridge; Wave 2 uses `inkboard-core`).
 * Emits the frozen numeric command stream: 0 M, 1 L, 2 C, 3 Z, every subpath counter-clockwise
 * in y-down canvas space so one non-zero fill renders the union cleanly.
 */
import type { InkPoint, Rect } from '../contract';

export function strokeRadius(pressure: number, width: number): number {
  const p = Math.min(Math.max(pressure, 0), 1);
  const factor = 0.3 + 1.0 * Math.pow(p, 0.8);
  return Math.max(0.35, width * 0.5 * factor);
}

export function maxStrokeRadius(width: number): number {
  return strokeRadius(1, width);
}

export function strokeBounds(points: readonly InkPoint[], width: number): Rect | null {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of points) {
    const r = strokeRadius(p.pressure, width);
    if (p.x - r < minX) minX = p.x - r;
    if (p.x + r > maxX) maxX = p.x + r;
    if (p.y - r < minY) minY = p.y - r;
    if (p.y + r > maxY) maxY = p.y + r;
  }
  if (!(minX <= maxX)) return null;
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

/** Growable Float64 command buffer. */
export class CommandBuffer {
  private data = new Float64Array(256);
  length = 0;

  private reserve(extra: number): void {
    if (this.length + extra <= this.data.length) return;
    let size = this.data.length * 2;
    while (size < this.length + extra) size *= 2;
    const next = new Float64Array(size);
    next.set(this.data.subarray(0, this.length));
    this.data = next;
  }

  push3(a: number, b: number, c: number): void {
    this.reserve(3);
    this.data[this.length++] = a;
    this.data[this.length++] = b;
    this.data[this.length++] = c;
  }

  push7(a: number, b: number, c: number, d: number, e: number, f: number, g: number): void {
    this.reserve(7);
    const o = this.length;
    this.data[o] = a; this.data[o + 1] = b; this.data[o + 2] = c; this.data[o + 3] = d;
    this.data[o + 4] = e; this.data[o + 5] = f; this.data[o + 6] = g;
    this.length += 7;
  }

  push1(a: number): void {
    this.reserve(1);
    this.data[this.length++] = a;
  }

  toArray(): Float64Array {
    return this.data.slice(0, this.length);
  }
}

const KAPPA = 0.5522847498;

export function addCircle(out: CommandBuffer, cx: number, cy: number, r: number): void {
  const k = KAPPA * r;
  out.push3(0, cx + r, cy);
  out.push7(2, cx + r, cy + k, cx + k, cy + r, cx, cy + r);
  out.push7(2, cx - k, cy + r, cx - r, cy + k, cx - r, cy);
  out.push7(2, cx - r, cy - k, cx - k, cy - r, cx, cy - r);
  out.push7(2, cx + k, cy - r, cx + r, cy - k, cx + r, cy);
  out.push1(3);
}

/** Quad spanned by the outer tangents of circle(c0, r0) and circle(c1, r1). Precondition d > |r0 - r1|. */
function addTaperedQuad(
  out: CommandBuffer,
  c0x: number, c0y: number, r0: number,
  c1x: number, c1y: number, r1: number,
  ux: number, uy: number, d: number,
): void {
  const s = (r0 - r1) / d;
  const h = Math.sqrt(Math.max(0, 1 - s * s));
  const nx = -uy;
  const ny = ux;
  const vpx = s * ux + h * nx;
  const vpy = s * uy + h * ny;
  const vmx = s * ux - h * nx;
  const vmy = s * uy - h * ny;
  // e → c → b → a is counter-clockwise (same winding as addCircle).
  out.push3(0, c0x + r0 * vmx, c0y + r0 * vmy);
  out.push3(1, c1x + r1 * vmx, c1y + r1 * vmy);
  out.push3(1, c1x + r1 * vpx, c1y + r1 * vpy);
  out.push3(1, c0x + r0 * vpx, c0y + r0 * vpy);
  out.push1(3);
}

const JOIN_COSINE = Math.cos((6 * Math.PI) / 180);

/** Incremental outline builder (value-like: `clone()` to draw a provisional tail). */
export class Stamper {
  private last: { x: number; y: number; r: number } | null = null;
  private lastDir: { x: number; y: number } | null = null;

  constructor(readonly width: number) {}

  clone(): Stamper {
    const s = new Stamper(this.width);
    s.last = this.last ? { ...this.last } : null;
    s.lastDir = this.lastDir ? { ...this.lastDir } : null;
    return s;
  }

  append(sample: InkPoint, out: CommandBuffer): void {
    const r = strokeRadius(sample.pressure, this.width);
    const last = this.last;
    if (!last) {
      addCircle(out, sample.x, sample.y, r);
      this.last = { x: sample.x, y: sample.y, r };
      return;
    }
    const dx = sample.x - last.x;
    const dy = sample.y - last.y;
    const d = Math.sqrt(dx * dx + dy * dy);
    if (d < 1e-6) {
      if (r > last.r) addCircle(out, sample.x, sample.y, r);
      this.last = { x: sample.x, y: sample.y, r: Math.max(r, last.r) };
      return;
    }
    const ux = dx / d;
    const uy = dy / d;
    if (this.lastDir && this.lastDir.x * ux + this.lastDir.y * uy < JOIN_COSINE) {
      addCircle(out, last.x, last.y, last.r);
    }
    if (d > Math.abs(r - last.r)) {
      addTaperedQuad(out, last.x, last.y, last.r, sample.x, sample.y, r, ux, uy, d);
    } else if (r > last.r) {
      addCircle(out, sample.x, sample.y, r);
    } else {
      addCircle(out, last.x, last.y, last.r);
    }
    this.lastDir = { x: ux, y: uy };
    this.last = { x: sample.x, y: sample.y, r };
  }

  finish(out: CommandBuffer): void {
    if (this.last) addCircle(out, this.last.x, this.last.y, this.last.r);
  }
}

export function strokeOutlineCommands(points: readonly InkPoint[], width: number): Float64Array {
  const out = new CommandBuffer();
  const stamper = new Stamper(width);
  for (const p of points) stamper.append(p, out);
  stamper.finish(out);
  return out.toArray();
}
