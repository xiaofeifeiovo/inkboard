/**
 * 自动检查 on the canvas (macOS `CanvasView.drawAutoCheckOverlay`): red (error) / amber (warning)
 * boxes with one screen-fixed 详情 button right-aligned under the box, a grey dashed box for an
 * edited flagged block (no button), accent highlights for the block whose 详情 is open and its
 * related blocks, and the fading accent outline of a block picked in the 自动检查 menu.
 * Everything is in canvas coordinates; sizes are divided by the zoom so they stay constant on screen.
 */
import type { Rect } from '../wasm/contract';
import type { AutoCheckMark } from '../ai/autoChecker';
import type { AiController } from '../ai/controller';
import { copy } from '../ui/copy';
import { insetRect, rectContains, rectsIntersect } from '../model/rect';

export const CHECK_COLORS = {
  error: 'rgb(215 0 21)',
  warning: 'rgb(214 120 0)',
  modified: 'rgb(142 142 147)',
  accent: 'rgb(0 122 255)',
} as const;

const BUTTON_FONT_PX = 11;
const BUTTON_HEIGHT_PX = 19;
const BUTTON_PAD_X_PX = 6;

const buttonFont = (size: number) => `500 ${size}px -apple-system, BlinkMacSystemFont, "PingFang SC", "Segoe UI", system-ui, sans-serif`;

let measureCtx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null = null;
let titleWidthPx: number | null = null;

/** Width of the 详情 title at 11 px (measured once). */
function detailsTitleWidth(): number {
  if (titleWidthPx !== null) return titleWidthPx;
  try {
    if (!measureCtx) {
      const canvas = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(1, 1) : document.createElement('canvas');
      measureCtx = canvas.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
    }
    if (measureCtx) {
      measureCtx.font = buttonFont(BUTTON_FONT_PX);
      titleWidthPx = measureCtx.measureText(copy.autoCheck.canvasDetailsButton).width;
      return titleWidthPx;
    }
  } catch {
    // No canvas (tests): estimate.
  }
  return copy.autoCheck.canvasDetailsButton.length * BUTTON_FONT_PX;
}

export function markColor(mark: AutoCheckMark): string {
  if (mark.kind === 'modifiedBox') return CHECK_COLORS.modified;
  return mark.severity === 'error' ? CHECK_COLORS.error : CHECK_COLORS.warning;
}

/** The box around a mark (its bounds plus 4 screen px). */
export function markBox(mark: AutoCheckMark, scale: number): Rect {
  return insetRect(mark.bounds, -4 / scale);
}

/** The 详情 button of a red / yellow box, in canvas coordinates; null for dashed boxes. */
export function detailsButtonRect(mark: AutoCheckMark, scale: number): Rect | null {
  if (mark.kind !== 'issue') return null;
  const box = markBox(mark, scale);
  const width = (detailsTitleWidth() + 2 * BUTTON_PAD_X_PX) / scale;
  // Right-aligned with the box; a button wider than the box starts at its left edge instead.
  const right = Math.max(box.x + box.width, box.x + width);
  return { x: right - width, y: box.y + box.height + 3 / scale, width, height: BUTTON_HEIGHT_PX / scale };
}

/** The mark whose 详情 button is under `point` (canvas coordinates), topmost first. */
export function detailsButtonAt(marks: readonly AutoCheckMark[], point: { x: number; y: number }, scale: number): { mark: AutoCheckMark; rect: Rect } | null {
  for (let i = marks.length - 1; i >= 0; i--) {
    const rect = detailsButtonRect(marks[i], scale);
    if (rect && rectContains(rect, point)) return { mark: marks[i], rect };
  }
  return null;
}

function roundRect(ctx: CanvasRenderingContext2D, r: Rect, radius: number): void {
  ctx.beginPath();
  if (typeof ctx.roundRect === 'function') ctx.roundRect(r.x, r.y, r.width, r.height, radius);
  else ctx.rect(r.x, r.y, r.width, r.height);
}

function withAlpha(rgb: string, alpha: number): string {
  return rgb.replace(')', ` / ${alpha})`);
}

function drawHighlight(ctx: CanvasRenderingContext2D, rect: Rect, tag: string | null, alpha: number, scale: number): void {
  const frame = insetRect(rect, -6 / scale);
  ctx.fillStyle = withAlpha(CHECK_COLORS.accent, 0.12 * alpha);
  ctx.fillRect(frame.x, frame.y, frame.width, frame.height);
  ctx.strokeStyle = withAlpha(CHECK_COLORS.accent, alpha);
  ctx.lineWidth = 1.5 / scale;
  ctx.strokeRect(frame.x, frame.y, frame.width, frame.height);
  if (tag) {
    const size = 11 / scale;
    ctx.font = buttonFont(size);
    const pad = 4 / scale;
    const width = ctx.measureText(tag).width + 2 * pad;
    const height = size + 2 * pad;
    ctx.fillStyle = withAlpha(CHECK_COLORS.accent, alpha);
    roundRect(ctx, { x: frame.x, y: frame.y - height, width, height }, 3 / scale);
    ctx.fill();
    ctx.fillStyle = '#ffffff';
    ctx.textBaseline = 'middle';
    ctx.fillText(tag, frame.x + pad, frame.y - height / 2);
    ctx.textBaseline = 'alphabetic';
  }
}

/** Draws the whole 自动检查 overlay; returns true while an animation (flash fade) is running. */
export function drawAutoCheckOverlay(ctx: CanvasRenderingContext2D, ai: AiController, scale: number, visible: Rect, now: number): boolean {
  const marks = ai.marks;
  const highlights = ai.highlights;
  const flash = ai.flashAt(now);
  if (marks.length === 0 && highlights.length === 0 && !flash) return false;
  ctx.save();
  for (const h of highlights) drawHighlight(ctx, h.rect, h.tag, 1, scale);
  if (flash) drawHighlight(ctx, flash.rect, null, flash.alpha, scale);

  for (const mark of marks) {
    const box = markBox(mark, scale);
    const button = detailsButtonRect(mark, scale);
    const area = button ? { x: box.x, y: box.y, width: Math.max(box.width, button.x + button.width - box.x), height: button.y + button.height - box.y } : box;
    if (!rectsIntersect(insetRect(area, -4 / scale), visible)) continue;
    const color = markColor(mark);
    ctx.save();
    if (mark.kind === 'issue') {
      ctx.fillStyle = withAlpha(color, 0.05);
      ctx.fillRect(box.x, box.y, box.width, box.height);
      ctx.strokeStyle = color;
      ctx.lineWidth = 2 / scale;
      ctx.strokeRect(box.x, box.y, box.width, box.height);
    } else {
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.5 / scale;
      ctx.setLineDash([5 / scale, 4 / scale]);
      ctx.strokeRect(box.x, box.y, box.width, box.height);
    }
    ctx.restore();
    if (button) {
      roundRect(ctx, button, 4 / scale);
      ctx.fillStyle = 'rgb(255 255 255 / 0.97)';
      ctx.fill();
      ctx.strokeStyle = withAlpha(color, 0.85);
      ctx.lineWidth = 1 / scale;
      ctx.stroke();
      ctx.font = buttonFont(BUTTON_FONT_PX / scale);
      ctx.fillStyle = color;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(copy.autoCheck.canvasDetailsButton, button.x + button.width / 2, button.y + button.height / 2 + 0.5 / scale);
      ctx.textAlign = 'start';
      ctx.textBaseline = 'alphabetic';
    }
  }
  ctx.restore();
  return ai.isFlashing;
}
