/** Tool presets — identical to macOS Inkboard `Tool.swift` and ARCHITECTURE_CONTRACT §5. */
import type { StrokeColor } from '../wasm/contract';
import type { AppCopy } from '../ui/copyTypes';

export type ToolId = 'pen' | 'eraser' | 'lasso' | 'insertSpace';
export const TOOLS: readonly ToolId[] = ['pen', 'eraser', 'lasso', 'insertSpace'];

/** Single-key shortcuts handled by the canvas (never as menu shortcuts). */
export const TOOL_KEYS: Record<string, ToolId> = { p: 'pen', e: 'eraser', l: 'lasso', s: 'insertSpace' };

export type PenWidthId = 'fine' | 'medium' | 'bold';
export interface PenWidthPreset {
  id: PenWidthId;
  value: number;
  /** Swatch dot size in the popover (px). */
  dot: number;
}
export const PEN_WIDTHS: readonly PenWidthPreset[] = [
  { id: 'fine', value: 1.6, dot: 5 },
  { id: 'medium', value: 2.6, dot: 8 },
  { id: 'bold', value: 4.5, dot: 11 },
];
export const DEFAULT_PEN_WIDTH = 2.6;

export function penWidthPreset(value: number): PenWidthPreset | undefined {
  return PEN_WIDTHS.find((w) => Math.abs(w.value - value) < 0.001);
}

export type PenColorId = keyof AppCopy['penOptions']['colors'];
export interface PenColorPreset {
  id: PenColorId;
  hex: string;
  color: StrokeColor;
}
const rgb = (hex: string): StrokeColor => ({
  red: parseInt(hex.slice(1, 3), 16),
  green: parseInt(hex.slice(3, 5), 16),
  blue: parseInt(hex.slice(5, 7), 16),
  alpha: 255,
});
/** Seven inks that all reach WCAG AA contrast on the white canvas. */
export const PEN_COLORS: readonly PenColorPreset[] = (
  [
    ['black', '#000000'],
    ['blue', '#1D4ED8'],
    ['red', '#C81E1E'],
    ['green', '#157F3D'],
    ['orange', '#BF5300'],
    ['purple', '#7E22CE'],
    ['gray', '#6E6E73'],
  ] as const
).map(([id, hex]) => ({ id, hex, color: rgb(hex) }));

export type EraserPresetId = keyof AppCopy['eraserOptions']['presets'];
export interface EraserPreset {
  id: EraserPresetId;
  radius: number;
}
/** Eraser radius in screen px: the eraser keeps its on-screen size at every zoom. */
export const ERASER_PRESETS: readonly EraserPreset[] = [
  { id: 'small', radius: 5 },
  { id: 'medium', radius: 9 },
  { id: 'large', radius: 16 },
  { id: 'extraLarge', radius: 28 },
];
export const ERASER_RANGE = { min: 3, max: 40 } as const;
export const DEFAULT_ERASER_RADIUS = 9;

export function clampEraserRadius(radius: number): number {
  if (!Number.isFinite(radius)) return DEFAULT_ERASER_RADIUS;
  return Math.min(ERASER_RANGE.max, Math.max(ERASER_RANGE.min, radius));
}

export function eraserPreset(radius: number): EraserPreset | undefined {
  return ERASER_PRESETS.find((p) => Math.abs(p.radius - radius) < 0.5);
}

export type SelectionMode = 'freeform' | 'rectangle';
