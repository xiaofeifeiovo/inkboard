/**
 * Images sent to vision models (macOS `InkImage`, `BlockLabeling` page rendering and
 * `AutoCheckRender`): black-on-white ink from `engine.strokeOutlineCommands` (non-zero fills,
 * batched by consecutive colour), pictures upright under the ink, never the dot grid. Red boxes
 * and white-on-red tags (`L1`, `G1`, `B1`) are drawn at a fixed pixel size so they stay readable
 * however much a page is scaled down.
 *
 * The scheduler and transcriber depend only on the `AiImageRenderer` interface; Node tests pass a
 * deterministic fake, the app passes `createCanvasAiRenderer` (OffscreenCanvas / <canvas>).
 */
import type { CheckUnit, InkEngineApi, InkPage, LabelingUnit, Rect } from '../wasm/contract';
import { StrokePathCache } from '../wasm/path2d';
import { subsetBoard, type Board } from '../model/board';
import { insetRect, integralRect, intersection, rectsIntersect, unionRect } from '../model/rect';
import { bytesToBase64 } from '../canvas/base64';
import { drawImages, fillStrokes } from '../canvas/draw';
import type { ImageCache } from '../canvas/imageCache';

export interface RenderedImage {
  /** PNG bytes, base64 (no `data:` prefix). */
  base64: string;
  width: number;
  height: number;
  /** Canvas area covered by the image. */
  rect: Rect;
}

/** A unit on a tagged page image: its tag and where to draw its box. */
export interface TaggedBox {
  tag: string;
  bounds: Rect;
}

export interface AiImageRenderer {
  formulaCrop(board: Board, rect: Rect, maxPixels?: number): Promise<RenderedImage | null>;
  documentPage(board: Board, page: InkPage, maxPixels: number): Promise<RenderedImage | null>;
  labelingPages(board: Board, units: readonly LabelingUnit[], pages: readonly InkPage[], maxPixels: number): Promise<RenderedImage[]>;
  blockImage(unit: CheckUnit, board: Board, padding?: number, maxPixels?: number): Promise<RenderedImage | null>;
  pageImage(board: Board, rect: Rect, ids: Iterable<string>, tagged: readonly TaggedBox[], maxPixels: number): Promise<RenderedImage | null>;
}

export const BLOCK_PADDING = 16;
export const BLOCK_MAX_PIXELS = 1600;
export const FORMULA_PADDING = 12;
/** Tag height in pixels of the sent image (before the model scales it). */
export const TAG_PIXELS = 18;
const TAG_RED = 'rgb(230 31 26)';

type Ctx2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
type AnyCanvas = HTMLCanvasElement | OffscreenCanvas;

const pathCaches = new WeakMap<object, StrokePathCache>();
function pathsFor(engine: Pick<InkEngineApi, 'strokeOutlineCommands'>): StrokePathCache {
  let cache = pathCaches.get(engine);
  if (!cache) {
    cache = new StrokePathCache(engine);
    pathCaches.set(engine, cache);
  }
  return cache;
}

function createCanvas(width: number, height: number): AnyCanvas {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(width, height);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

async function encodePng(canvas: AnyCanvas): Promise<string | null> {
  let blob: Blob | null;
  if ('convertToBlob' in canvas) blob = await canvas.convertToBlob({ type: 'image/png' });
  else blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
  if (!blob) return null;
  return bytesToBase64(new Uint8Array(await blob.arrayBuffer()));
}

// MARK: - Tags

let measureCtx: Ctx2D | null = null;
function measuring(): Ctx2D {
  if (!measureCtx) {
    const ctx = createCanvas(1, 1).getContext('2d') as Ctx2D | null;
    if (!ctx) throw new Error('Canvas 2D is not available');
    measureCtx = ctx;
  }
  return measureCtx;
}

const tagFont = (size: number) => `bold ${size}px "Helvetica Neue", Helvetica, Arial, sans-serif`;

interface TagMetrics {
  width: number;
  height: number;
  ascent: number;
  pad: number;
}

function tagMetrics(text: string, fontSize: number): TagMetrics {
  const ctx = measuring();
  ctx.font = tagFont(fontSize);
  const m = ctx.measureText(text);
  const ascent = m.fontBoundingBoxAscent || fontSize * 0.77;
  const descent = m.fontBoundingBoxDescent || fontSize * 0.23;
  const pad = fontSize * 0.25;
  return { width: m.width + 2 * pad, height: ascent + descent + 2 * pad, ascent, pad };
}

/** A filled label with white text, top-left at `origin` (y-down canvas coordinates). */
function drawTag(ctx: Ctx2D, text: string, x: number, y: number, fontSize: number, color: string): void {
  const m = tagMetrics(text, fontSize);
  ctx.fillStyle = color;
  ctx.fillRect(x, y, m.width, m.height);
  ctx.font = tagFont(fontSize);
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = '#ffffff';
  ctx.fillText(text, x + m.pad, y + m.pad + m.ascent);
}

// MARK: - Core

/**
 * `InkRenderer.renderImage`: `area` (already integral) at `scale` px per canvas unit onto white,
 * then `overlay` in canvas coordinates.
 */
async function renderArea(
  board: Board,
  area: Rect,
  scale: number,
  engine: Pick<InkEngineApi, 'strokeOutlineCommands'>,
  images: ImageCache,
  overlay?: (ctx: Ctx2D, scale: number) => void,
): Promise<RenderedImage | null> {
  if (!(area.width > 0 && area.height > 0) || !(scale > 0)) return null;
  const width = Math.max(1, Math.floor(area.width * scale));
  const height = Math.max(1, Math.floor(area.height * scale));
  const visible = board.images.filter((im) => rectsIntersect(im.frame, area));
  await Promise.all(visible.map((im) => images.ensure(im)));
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d') as Ctx2D | null;
  if (!ctx) return null;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, height);
  ctx.setTransform(scale, 0, 0, scale, -area.x * scale, -area.y * scale);
  drawImages(ctx, visible, images, area, null, false);
  fillStrokes(ctx, board.strokes, pathsFor(engine), area);
  overlay?.(ctx, scale);
  const base64 = await encodePng(canvas);
  return base64 ? { base64, width, height, rect: area } : null;
}

/** `InkImage.render`: nil when no ink or picture touches `rect`. */
async function renderInk(
  board: Board,
  rect: Rect,
  maxPixels: number,
  engine: Pick<InkEngineApi, 'strokeOutlineCommands'>,
  images: ImageCache,
  maxScale = 2,
): Promise<RenderedImage | null> {
  const area = integralRect(rect);
  if (!(area.width > 0 && area.height > 0)) return null;
  const touched = board.strokes.some((s) => rectsIntersect(s.bounds, area)) || board.images.some((im) => rectsIntersect(im.frame, area));
  if (!touched) return null;
  const scale = Math.min(maxScale, maxPixels / Math.max(area.width, area.height));
  return renderArea(board, area, scale, engine, images);
}

// MARK: - Requests

/**
 * 局部转换: the ink touching the capture box, cropped to that ink (plus a little padding) inside
 * the box. Strokes only — pictures under a formula are not sent (macOS behaviour).
 */
export async function renderFormulaCrop(
  board: Board,
  rect: Rect,
  engine: Pick<InkEngineApi, 'strokeOutlineCommands'>,
  images: ImageCache,
  maxPixels = BLOCK_MAX_PIXELS,
): Promise<RenderedImage | null> {
  const strokes = board.strokes.filter((s) => rectsIntersect(s.bounds, rect));
  let ink: Rect | null = null;
  for (const s of strokes) ink = unionRect(ink, s.bounds);
  if (!ink) return null;
  const area = intersection(insetRect(ink, -FORMULA_PADDING), rect) ?? rect;
  return renderInk({ strokes, images: [], labels: [], groups: [] }, area, maxPixels, engine, images);
}

/** 全局转换: one page with only its own blocks. */
export function renderDocumentPage(
  board: Board,
  page: InkPage,
  engine: Pick<InkEngineApi, 'strokeOutlineCommands'>,
  images: ImageCache,
  maxPixels: number,
): Promise<RenderedImage | null> {
  return renderInk(subsetBoard(board, new Set(page.ids)), page.rect, maxPixels, engine, images);
}

/** 识别分块类型 / AI 识别分块: each page with its units boxed and tagged (`BlockLabeling.render`). */
export async function renderLabelingPages(
  board: Board,
  units: readonly LabelingUnit[],
  pages: readonly InkPage[],
  engine: Pick<InkEngineApi, 'strokeOutlineCommands'>,
  images: ImageCache,
  maxPixels: number,
): Promise<RenderedImage[]> {
  const out: RenderedImage[] = [];
  for (const page of pages) {
    const ids = new Set(page.ids);
    const marked = units.filter((u) => u.ids.every((id) => ids.has(id)));
    const area = integralRect(page.rect);
    if (!(area.width > 0 && area.height > 0)) continue;
    const scale = Math.min(2, maxPixels / Math.max(area.width, area.height));
    const image = await renderArea(subsetBoard(board, ids), area, scale, engine, images, (ctx, s) => {
      for (const unit of marked) {
        const box = insetRect(unit.bounds, -2 / s);
        ctx.strokeStyle = TAG_RED;
        ctx.lineWidth = 1.5 / s;
        ctx.strokeRect(box.x, box.y, box.width, box.height);
        // Lines: tag in the margin to the left; drawings: inside the top-left corner.
        const size = TAG_PIXELS / s;
        const tag = tagMetrics(unit.tag, size);
        let x = unit.isLine ? box.x - tag.width - 2 / s : box.x;
        const y = unit.isLine ? box.y + box.height / 2 - tag.height / 2 : box.y;
        if (x < area.x) x = box.x;
        drawTag(ctx, unit.tag, x, y, size, TAG_RED);
      }
    });
    if (image) out.push(image);
  }
  return out;
}

/** 自动检查: one unit with a margin — its strokes and the pictures under it. */
export function renderAutoCheckBlockImage(
  unit: CheckUnit,
  board: Board,
  engine: Pick<InkEngineApi, 'strokeOutlineCommands'>,
  images: ImageCache,
  padding = BLOCK_PADDING,
  maxPixels = BLOCK_MAX_PIXELS,
): Promise<RenderedImage | null> {
  const ids = new Set([...unit.strokeIds, ...unit.imageIds]);
  return renderInk(subsetBoard(board, ids), insetRect(unit.bounds, -padding), maxPixels, engine, images);
}

/**
 * 自动检查: the page `rect` with only `ids` drawn, every tagged unit boxed in red with its tag above
 * the box's top-left corner; the area grows where a tag would stick out (`AutoCheckRender.pageImage`).
 */
export function renderAutoCheckPageImage(
  board: Board,
  rect: Rect,
  ids: Iterable<string>,
  tagged: readonly TaggedBox[],
  engine: Pick<InkEngineApi, 'strokeOutlineCommands'>,
  images: ImageCache,
  maxPixels: number,
): Promise<RenderedImage | null> {
  if (!(rect.width > 0 && rect.height > 0)) return Promise.resolve(null);
  // First guess of the scale, to size the tags; then grow the area to hold them.
  let scale = Math.min(2, maxPixels / Math.max(rect.width, rect.height));
  let area = rect;
  for (let pass = 0; pass < 2; pass++) {
    area = rect;
    for (const unit of tagged) {
      const box = insetRect(unit.bounds, -3 / scale);
      const tag = tagMetrics(unit.tag, TAG_PIXELS / scale);
      area = unionRect(area, { x: box.x, y: box.y - tag.height, width: tag.width, height: tag.height })!;
      area = unionRect(area, box)!;
    }
    area = integralRect(area);
    scale = Math.min(2, maxPixels / Math.max(area.width, area.height));
  }
  const finalArea = area;
  return renderArea(subsetBoard(board, new Set(ids)), finalArea, scale, engine, images, (ctx, s) => {
    for (const unit of tagged) {
      const box = insetRect(unit.bounds, -3 / s);
      ctx.strokeStyle = TAG_RED;
      ctx.lineWidth = 2 / s;
      ctx.strokeRect(box.x, box.y, box.width, box.height);
      const size = TAG_PIXELS / s;
      const tag = tagMetrics(unit.tag, size);
      // Above the box's top-left corner; inside it when that would leave the image.
      let x = box.x;
      let y = box.y - tag.height;
      if (y < finalArea.y) y = box.y;
      if (x + tag.width > finalArea.x + finalArea.width) x = finalArea.x + finalArea.width - tag.width;
      drawTag(ctx, unit.tag, x, y, size, TAG_RED);
    }
  });
}

/** The browser renderer used by the app. */
export function createCanvasAiRenderer(engine: Pick<InkEngineApi, 'strokeOutlineCommands'>, images: ImageCache): AiImageRenderer {
  return {
    formulaCrop: (board, rect, maxPixels) => renderFormulaCrop(board, rect, engine, images, maxPixels),
    documentPage: (board, page, maxPixels) => renderDocumentPage(board, page, engine, images, maxPixels),
    labelingPages: (board, units, pages, maxPixels) => renderLabelingPages(board, units, pages, engine, images, maxPixels),
    blockImage: (unit, board, padding, maxPixels) => renderAutoCheckBlockImage(unit, board, engine, images, padding, maxPixels),
    pageImage: (board, rect, ids, tagged, maxPixels) => renderAutoCheckPageImage(board, rect, ids, tagged, engine, images, maxPixels),
  };
}
