/**
 * PNG export (macOS `InkRenderer.renderImage`): white background, never the dot grid, 2 px per
 * canvas unit, content bounds plus 24 units of padding — only the selection when there is one.
 */
import type { Rect } from '../wasm/contract';
import type { StrokePathCache } from '../wasm/path2d';
import { contentBounds, subsetBoard, type Board } from '../model/board';
import { insetRect, integralRect } from '../model/rect';
import { drawImages, fillStrokes } from './draw';
import type { ImageCache } from './imageCache';

/** Browsers refuse canvases much beyond ~16k px a side or ~268M px in total. */
const MAX_SIDE = 16384;
const MAX_AREA = 120_000_000;

export interface PngExportOptions {
  selection?: ReadonlySet<string> | null;
  padding?: number;
  scale?: number;
}

export async function renderBoardPng(
  board: Board,
  paths: StrokePathCache,
  images: ImageCache,
  options: PngExportOptions = {},
): Promise<Blob | null> {
  const target = options.selection && options.selection.size > 0 ? subsetBoard(board, options.selection) : board;
  const bounds = contentBounds(target);
  if (!bounds) return null;
  const area: Rect = integralRect(insetRect(bounds, -(options.padding ?? 24)));
  let scale = options.scale ?? 2;
  scale = Math.min(scale, MAX_SIDE / area.width, MAX_SIDE / area.height, Math.sqrt(MAX_AREA / (area.width * area.height)));
  const width = Math.max(1, Math.floor(area.width * scale));
  const height = Math.max(1, Math.floor(area.height * scale));

  await Promise.all(target.images.map((im) => images.ensure(im)));

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, height);
  ctx.setTransform(scale, 0, 0, scale, -area.x * scale, -area.y * scale);
  drawImages(ctx, target.images, images, area, null, false);
  fillStrokes(ctx, target.strokes, paths, area);
  return new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
}
