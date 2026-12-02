/**
 * Canvas 2D drawing in canvas coordinates (y down), shared by the on-screen layers and PNG export
 * — the web counterpart of Swift `InkRenderer`.
 */
import type { BoardImageRecord, Rect, StrokeColor, StrokeRecord } from '../wasm/contract';
import type { StrokePathCache } from '../wasm/path2d';
import { colorKey, colorToCss } from '../model/color';
import { rectsIntersect } from '../model/rect';
import type { ImageCache } from './imageCache';

/**
 * Fills strokes in array order, batching *consecutive* strokes of one colour into a single
 * non-zero fill: fewer draw calls with Z-order kept exactly (macOS `InkRenderer.fill`).
 */
export function fillStrokes(
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  strokes: readonly StrokeRecord[],
  paths: StrokePathCache,
  clip: Rect | null,
  exclude?: ReadonlySet<string> | null,
): void {
  let batch: Path2D | null = null;
  let batchKey = -1;
  let batchColor: StrokeColor | null = null;
  const flush = () => {
    if (batch && batchColor) {
      ctx.fillStyle = colorToCss(batchColor);
      ctx.fill(batch, 'nonzero');
    }
    batch = null;
    batchColor = null;
    batchKey = -1;
  };
  for (const stroke of strokes) {
    if (exclude?.has(stroke.id)) continue;
    if (clip && !rectsIntersect(stroke.bounds, clip)) continue;
    const key = colorKey(stroke.color);
    if (batch && key !== batchKey) flush();
    if (!batch) {
      batch = new Path2D();
      batchKey = key;
      batchColor = stroke.color;
    }
    batch.addPath(paths.get(stroke));
  }
  flush();
}

interface Chunk {
  key: number;
  css: string;
  path: Path2D;
  bounds: Rect;
  count: number;
}

const CHUNK_SIZE = 48;

/**
 * Cached batches for the static layer: consecutive same-colour strokes are merged into `Path2D`
 * chunks (≤ 48 strokes, with bounds for viewport culling). Rebuilt only when the stroke array or
 * the excluded set changes; appending strokes (writing) extends the last chunk in place.
 */
export class StrokeBatcher {
  private strokes: readonly StrokeRecord[] | null = null;
  private exclude: ReadonlySet<string> | null = null;
  private chunks: Chunk[] = [];

  constructor(private readonly paths: StrokePathCache) {}

  draw(
    ctx: CanvasRenderingContext2D,
    strokes: readonly StrokeRecord[],
    exclude: ReadonlySet<string> | null,
    clip: Rect,
  ): void {
    this.update(strokes, exclude);
    for (const chunk of this.chunks) {
      if (!rectsIntersect(chunk.bounds, clip)) continue;
      ctx.fillStyle = chunk.css;
      ctx.fill(chunk.path, 'nonzero');
    }
  }

  private update(strokes: readonly StrokeRecord[], exclude: ReadonlySet<string> | null): void {
    if (strokes === this.strokes && exclude === this.exclude) return;
    const previous = this.strokes;
    const extends_ =
      previous !== null && exclude === this.exclude && strokes.length >= previous.length && isPrefix(previous, strokes);
    if (!extends_) this.chunks = [];
    const start = extends_ ? previous!.length : 0;
    for (let i = start; i < strokes.length; i++) {
      const stroke = strokes[i];
      if (exclude?.has(stroke.id)) continue;
      const key = colorKey(stroke.color);
      let chunk = this.chunks[this.chunks.length - 1];
      if (!chunk || chunk.key !== key || chunk.count >= CHUNK_SIZE) {
        chunk = { key, css: colorToCss(stroke.color), path: new Path2D(), bounds: { ...stroke.bounds }, count: 0 };
        this.chunks.push(chunk);
      }
      chunk.path.addPath(this.paths.get(stroke));
      chunk.count += 1;
      const b = chunk.bounds;
      const x = Math.min(b.x, stroke.bounds.x);
      const y = Math.min(b.y, stroke.bounds.y);
      chunk.bounds = {
        x,
        y,
        width: Math.max(b.x + b.width, stroke.bounds.x + stroke.bounds.width) - x,
        height: Math.max(b.y + b.height, stroke.bounds.y + stroke.bounds.height) - y,
      };
    }
    this.strokes = strokes;
    this.exclude = exclude;
  }
}

function isPrefix(a: readonly StrokeRecord[], b: readonly StrokeRecord[]): boolean {
  for (let i = a.length - 1; i >= 0; i--) if (a[i] !== b[i]) return false;
  return true;
}

/** Fills strokes in one colour (selection accent). */
export function fillStrokesWithColor(
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  strokes: Iterable<StrokeRecord>,
  paths: StrokePathCache,
  css: string,
): void {
  const path = new Path2D();
  let any = false;
  for (const stroke of strokes) {
    path.addPath(paths.get(stroke));
    any = true;
  }
  if (!any) return;
  ctx.fillStyle = css;
  ctx.fill(path, 'nonzero');
}

/** Pictures back to front (they always sit under all ink). */
export function drawImages(
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  images: readonly BoardImageRecord[],
  cache: ImageCache,
  clip: Rect | null,
  exclude?: ReadonlySet<string> | null,
  placeholder = true,
): void {
  for (const image of images) {
    if (exclude?.has(image.id)) continue;
    drawImage(ctx, image, image.frame, cache, clip, placeholder);
  }
}

export function drawImage(
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  image: BoardImageRecord,
  frame: Rect,
  cache: ImageCache,
  clip: Rect | null,
  placeholder = true,
): void {
  if (clip && !rectsIntersect(frame, clip)) return;
  const decoded = cache.get(image);
  if (decoded) {
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(decoded, frame.x, frame.y, frame.width, frame.height);
  } else if (placeholder) {
    ctx.fillStyle = 'rgba(120, 120, 128, 0.08)';
    ctx.fillRect(frame.x, frame.y, frame.width, frame.height);
  }
}

/** Dot grid every 24 units, doubling the spacing when dots would get closer than 14 px on screen. */
export function drawDotGrid(ctx: CanvasRenderingContext2D, rect: Rect, scale: number): void {
  let spacing = 24;
  while (spacing * scale < 14) spacing *= 2;
  const size = 1.6 / scale;
  const half = size / 2;
  const x0 = Math.floor(rect.x / spacing) * spacing;
  const y0 = Math.floor(rect.y / spacing) * spacing;
  ctx.fillStyle = 'rgb(204 204 204)';
  ctx.beginPath();
  for (let x = x0; x <= rect.x + rect.width + spacing; x += spacing) {
    for (let y = y0; y <= rect.y + rect.height + spacing; y += spacing) {
      ctx.rect(x - half, y - half, size, size);
    }
  }
  ctx.fill();
}
