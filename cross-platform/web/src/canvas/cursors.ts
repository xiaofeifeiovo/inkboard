/**
 * Tool cursors as SVG data URLs (cached): a pen dot in the ink colour inside a white ring with a
 * faint dark halo (light inks get an outline), and an eraser ring at the exact screen radius.
 * They are set on the stage element only, so the default cursor returns as soon as the pointer
 * leaves the canvas.
 */
import type { ResizeCorner, StrokeColor } from '../wasm/contract';
import { colorToRgbHex, isLightColor } from '../model/color';

const penCursors = new Map<string, string>();
const eraserCursors = new Map<number, string>();

const svgUrl = (svg: string) => `url("data:image/svg+xml;utf8,${encodeURIComponent(svg)}")`;

export function penCursor(color: StrokeColor): string {
  const hex = colorToRgbHex(color);
  let cursor = penCursors.get(hex);
  if (!cursor) {
    const outline = isLightColor(color) ? ' stroke="rgba(0,0,0,0.45)" stroke-width="0.75"' : '';
    const svg =
      `<svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 13 13">` +
      `<circle cx="6.5" cy="6.5" r="6" fill="rgba(0,0,0,0.35)"/>` +
      `<circle cx="6.5" cy="6.5" r="5" fill="#fff"/>` +
      `<circle cx="6.5" cy="6.5" r="3.2" fill="${hex}"${outline}/>` +
      `</svg>`;
    cursor = `${svgUrl(svg)} 6 6, crosshair`;
    penCursors.set(hex, cursor);
  }
  return cursor;
}

/** Eraser ring; browsers cap cursor images at 128 px, and the radius range is 3…40 px. */
export function eraserCursor(radius: number): string {
  const r = Math.max(2, Math.min(60, Math.round(radius)));
  let cursor = eraserCursors.get(r);
  if (!cursor) {
    const d = r * 2 + 2;
    const svg =
      `<svg xmlns="http://www.w3.org/2000/svg" width="${d}" height="${d}" viewBox="0 0 ${d} ${d}">` +
      `<circle cx="${d / 2}" cy="${d / 2}" r="${r}" fill="rgba(255,255,255,0.55)" stroke="rgba(77,77,77,0.95)" stroke-width="1"/>` +
      `</svg>`;
    cursor = `${svgUrl(svg)} ${d / 2} ${d / 2}, crosshair`;
    eraserCursors.set(r, cursor);
  }
  return cursor;
}

export function resizeCursor(corner: ResizeCorner): string {
  return corner === 'topLeft' || corner === 'bottomRight' ? 'nwse-resize' : 'nesw-resize';
}
