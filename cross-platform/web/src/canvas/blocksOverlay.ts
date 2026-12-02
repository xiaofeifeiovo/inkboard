/**
 * 显示分块 debug overlay: block outlines coloured by kind with numbered pill tags ("1 公式",
 * "3.1 文字", "… · AI"), faint per-line boxes, and dashed `PageAssembler` page frames ("第 1 页").
 * Mirrors `CanvasView.drawLayoutOverlay` on macOS.
 */
import type { InkBlock, InkBlockKind } from '../wasm/contract';
import type { LayoutOverlay } from '../model/store';
import { copy } from '../ui/copy';

export const BLOCK_COLORS: Record<InkBlockKind, [number, number, number]> = {
  text: [61, 120, 217],
  formula: [148, 82, 217],
  drawing: [237, 133, 31],
  diagram: [46, 158, 84],
  image: [20, 148, 173],
  figure: [217, 71, 128],
};

const rgba = ([r, g, b]: [number, number, number], a = 1) => `rgb(${r} ${g} ${b} / ${a})`;
const PAGE_GREY: [number, number, number] = [115, 115, 115];
const TAG_FONT = '500 10.5px -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Segoe UI", "Microsoft YaHei", system-ui, sans-serif';

export function blockTitle(kind: InkBlockKind): string {
  return copy.blockKinds[kind];
}

export function blockTag(label: string, kind: InkBlockKind, ai: boolean): string {
  return `${label} ${blockTitle(kind)}${ai ? ` · ${copy.blockKinds.aiGroupedBadge}` : ''}`;
}

/** Draws the overlay. `ctx` is in canvas coordinates; `scale` = screen px per unit. */
export function drawLayoutOverlay(ctx: CanvasRenderingContext2D, overlay: LayoutOverlay, scale: number): void {
  ctx.save();
  overlay.pages.forEach((page, i) => {
    ctx.strokeStyle = rgba(PAGE_GREY, 0.9);
    ctx.lineWidth = 1 / scale;
    ctx.setLineDash([8 / scale, 5 / scale]);
    ctx.strokeRect(page.rect.x, page.rect.y, page.rect.width, page.rect.height);
    ctx.setLineDash([]);
    drawTag(ctx, copy.blockKinds.pageLabel(i + 1), page.rect.x + page.rect.width, page.rect.y, true, PAGE_GREY, scale);
  });
  overlay.blocks.forEach((block, i) => {
    const label = `${i + 1}`;
    drawBlock(ctx, block, label, overlay.aiLabels.has(label), false, scale);
    block.children.forEach((child, j) => {
      const childLabel = `${i + 1}.${j + 1}`;
      drawBlock(ctx, child, childLabel, overlay.aiLabels.has(childLabel), true, scale);
    });
  });
  ctx.restore();
}

function drawBlock(
  ctx: CanvasRenderingContext2D,
  block: InkBlock,
  label: string,
  ai: boolean,
  dashed: boolean,
  scale: number,
): void {
  const color = BLOCK_COLORS[block.kind];
  const pad = 3 / scale;
  const f = { x: block.bounds.x - pad, y: block.bounds.y - pad, width: block.bounds.width + 2 * pad, height: block.bounds.height + 2 * pad };
  ctx.fillStyle = rgba(color, 0.07);
  ctx.fillRect(f.x, f.y, f.width, f.height);
  ctx.strokeStyle = rgba(color, 0.35);
  ctx.lineWidth = 0.75 / scale;
  for (const line of block.lines) ctx.strokeRect(line.bounds.x, line.bounds.y, line.bounds.width, line.bounds.height);
  ctx.strokeStyle = rgba(color, 1);
  ctx.lineWidth = 1.5 / scale;
  if (dashed) ctx.setLineDash([4 / scale, 3 / scale]);
  ctx.strokeRect(f.x, f.y, f.width, f.height);
  ctx.setLineDash([]);
  drawTag(ctx, blockTag(label, block.kind, ai), f.x, f.y, false, color, scale);
}

/** A pill sitting on a frame's corner, constant size on screen; drops inside the frame at the canvas top. */
function drawTag(
  ctx: CanvasRenderingContext2D,
  text: string,
  cornerX: number,
  cornerY: number,
  alignRight: boolean,
  color: [number, number, number],
  scale: number,
): void {
  ctx.save();
  // Draw the pill in screen units for crisp text at any zoom.
  ctx.translate(cornerX, cornerY);
  ctx.scale(1 / scale, 1 / scale);
  ctx.font = TAG_FONT;
  const textWidth = ctx.measureText(text).width;
  const padX = 5;
  const height = 16;
  const width = textWidth + padX * 2;
  const x = alignRight ? -width : 0;
  let y = -height - 1;
  if (cornerY - (height + 1) / scale < 0) y = 1;
  ctx.fillStyle = rgba(color, 1);
  roundRect(ctx, x, y, width, height, 4);
  ctx.fill();
  ctx.fillStyle = '#fff';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, x + padX, y + height / 2 + 0.5);
  ctx.restore();
}

export function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  ctx.beginPath();
  if (typeof ctx.roundRect === 'function') {
    ctx.roundRect(x, y, w, h, r);
    return;
  }
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}
