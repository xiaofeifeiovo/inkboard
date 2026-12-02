/** TypeScript port of Swift `StrokeSmoother` (centripetal Catmull-Rom, incremental). */
import type { InkPoint, LiveSmootherSession } from '../contract';
import { CommandBuffer, Stamper } from './geometry';

function dist(a: InkPoint, b: InkPoint): number {
  return Math.hypot(b.x - a.x, b.y - a.y);
}

function reflect(p: InkPoint, c: InkPoint): InkPoint {
  return { x: 2 * c.x - p.x, y: 2 * c.y - p.y, pressure: c.pressure };
}

function centripetalCatmullRom(
  p0: InkPoint, p1: InkPoint, p2: InkPoint, p3: InkPoint, t: number,
): { x: number; y: number } {
  const knot = (a: InkPoint, b: InkPoint) => Math.max(1e-4, Math.pow(Math.hypot(b.x - a.x, b.y - a.y), 0.5));
  const t0 = 0;
  const t1 = t0 + knot(p0, p1);
  const t2 = t1 + knot(p1, p2);
  const t3 = t2 + knot(p2, p3);
  const tt = t1 + (t2 - t1) * t;
  const lerp = (a: { x: number; y: number }, b: { x: number; y: number }, ta: number, tb: number) => {
    const w = (tt - ta) / (tb - ta);
    return { x: a.x + (b.x - a.x) * w, y: a.y + (b.y - a.y) * w };
  };
  const a1 = lerp(p0, p1, t0, t1);
  const a2 = lerp(p1, p2, t1, t2);
  const a3 = lerp(p2, p3, t2, t3);
  const b1 = lerp(a1, a2, t0, t2);
  const b2 = lerp(a2, a3, t1, t3);
  return lerp(b1, b2, t1, t2);
}

export class StrokeSmoother implements LiveSmootherSession {
  readonly spacing: number;
  private raw: InkPoint[] = [];
  private smoothedPressure: number | null = null;
  private emitted = 0;
  private out: InkPoint[] = [];

  constructor(
    spacing = 1,
    private readonly minInputDistance = 0.5,
    private readonly pressureSmoothing = 0.45,
  ) {
    this.spacing = Math.max(0.05, spacing);
  }

  add(point: InkPoint): InkPoint[] {
    const sample = { ...point };
    if (this.smoothedPressure !== null) {
      sample.pressure = this.smoothedPressure + this.pressureSmoothing * (sample.pressure - this.smoothedPressure);
    }
    const start = this.out.length;
    const previous = this.raw[this.raw.length - 1];
    if (!previous) {
      this.smoothedPressure = sample.pressure;
      this.raw.push(sample);
      this.out.push(sample);
      return this.out.slice(start);
    }
    if (dist(previous, sample) < this.minInputDistance) return [];
    this.smoothedPressure = sample.pressure;
    this.raw.push(sample);
    while (this.emitted + 2 < this.raw.length) {
      this.emitSegment(this.emitted);
      this.emitted += 1;
    }
    return this.out.slice(start);
  }

  output(): InkPoint[] {
    return this.out.slice();
  }

  tail(): InkPoint[] {
    if (this.raw.length <= this.emitted + 1) return [];
    return this.raw.slice(this.emitted + 1);
  }

  livePathCommands(width: number): Float64Array {
    const buffer = new CommandBuffer();
    const stamper = new Stamper(width);
    for (const p of this.out) stamper.append(p, buffer);
    for (const p of this.tail()) stamper.append(p, buffer);
    stamper.finish(buffer);
    return buffer.toArray();
  }

  finish(): InkPoint[] {
    while (this.emitted + 1 < this.raw.length) {
      this.emitSegment(this.emitted);
      this.emitted += 1;
    }
    return this.out.slice();
  }

  dispose(): void {
    this.raw = [];
    this.out = [];
  }

  private emitSegment(i: number): void {
    const raw = this.raw;
    const p1 = raw[i];
    const p2 = raw[i + 1];
    const p0 = i > 0 ? raw[i - 1] : reflect(p2, p1);
    const p3 = i + 2 < raw.length ? raw[i + 2] : reflect(p1, p2);
    const steps = Math.max(1, Math.ceil(dist(p1, p2) / this.spacing));
    for (let k = 1; k <= steps; k++) {
      const t = k / steps;
      const pos = centripetalCatmullRom(p0, p1, p2, p3, t);
      this.out.push({ x: pos.x, y: pos.y, pressure: p1.pressure + (p2.pressure - p1.pressure) * t });
    }
  }
}
