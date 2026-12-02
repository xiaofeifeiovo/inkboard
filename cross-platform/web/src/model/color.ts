import type { StrokeColor } from '../wasm/contract';

export const BLACK: StrokeColor = Object.freeze({ red: 0, green: 0, blue: 0, alpha: 255 });

/** `#RRGGBB` / `#RRGGBBAA` (leading `#` optional) → colour, or null. */
export function parseHexColor(hex: string): StrokeColor | null {
  const trimmed = hex.trim();
  const digits = trimmed.startsWith('#') ? trimmed.slice(1) : trimmed;
  if ((digits.length !== 6 && digits.length !== 8) || !/^[0-9a-fA-F]+$/.test(digits)) return null;
  const v = (i: number) => parseInt(digits.slice(i, i + 2), 16);
  return { red: v(0), green: v(2), blue: v(4), alpha: digits.length === 8 ? v(6) : 255 };
}

const h2 = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0').toUpperCase();

/** `#RRGGBB`, plus `AA` when not opaque (Swift `StrokeColor.hexString`). */
export function colorToHex(c: StrokeColor): string {
  const rgb = `#${h2(c.red)}${h2(c.green)}${h2(c.blue)}`;
  return c.alpha === 255 ? rgb : rgb + h2(c.alpha);
}

/** Opaque `#RRGGBB` for `<input type="color">`. */
export function colorToRgbHex(c: StrokeColor): string {
  return `#${h2(c.red)}${h2(c.green)}${h2(c.blue)}`.toLowerCase();
}

export function colorToCss(c: StrokeColor): string {
  return c.alpha === 255 ? `rgb(${c.red} ${c.green} ${c.blue})` : `rgb(${c.red} ${c.green} ${c.blue} / ${(c.alpha / 255).toFixed(3)})`;
}

export function sameColor(a: StrokeColor, b: StrokeColor): boolean {
  return a.red === b.red && a.green === b.green && a.blue === b.blue && a.alpha === b.alpha;
}

/** Packed 32-bit key for batching and caches. */
export function colorKey(c: StrokeColor): number {
  return ((c.red << 24) | (c.green << 16) | (c.blue << 8) | c.alpha) >>> 0;
}

/** WCAG relative luminance (0 black … 1 white). */
export function luminance(c: StrokeColor): number {
  const ch = (v: number) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * ch(c.red) + 0.7152 * ch(c.green) + 0.0722 * ch(c.blue);
}

/** Light inks get a contrast outline wherever they are shown. */
export function isLightColor(c: StrokeColor): boolean {
  return luminance(c) > 0.7;
}
