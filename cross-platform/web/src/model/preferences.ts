/** App-wide preferences persisted in `localStorage` (mirrors macOS `ToolPreferences` + 显示 menu toggles). */
import type { StrokeColor } from '../wasm/contract';
import { BLACK, colorToHex, parseHexColor } from './color';
import {
  DEFAULT_ERASER_RADIUS,
  DEFAULT_PEN_WIDTH,
  clampEraserRadius,
  penWidthPreset,
  type SelectionMode,
} from './tools';

export interface Preferences {
  penWidth: number;
  penColor: StrokeColor;
  eraserRadius: number;
  selectionMode: SelectionMode;
  showDotGrid: boolean;
  showBlocks: boolean;
  useAiGroups: boolean;
  palmRejection: boolean;
}

/** Minimal `Storage` surface, so tests can inject an in-memory store. */
export type KeyValueStorage = Pick<Storage, 'getItem' | 'setItem'>;

export const PREF_KEYS = {
  penWidth: 'inkboard.tools.penWidth',
  penColor: 'inkboard.tools.penColor',
  eraserRadius: 'inkboard.tools.eraserRadius',
  selectionMode: 'inkboard.tools.selectionMode',
  showDotGrid: 'inkboard.canvas.showsDotGrid',
  showBlocks: 'inkboard.canvas.showsBlocks',
  useAiGroups: 'inkboard.layout.useAiGroups',
  palmRejection: 'inkboard.input.palmRejection',
} as const satisfies Record<keyof Preferences, string>;

/** Coarse primary pointer (tablet / phone): palm rejection starts on. */
export function prefersPalmRejection(): boolean {
  try {
    return typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
  } catch {
    return false;
  }
}

export function defaultPreferences(touchDevice = prefersPalmRejection()): Preferences {
  return {
    penWidth: DEFAULT_PEN_WIDTH,
    penColor: { ...BLACK },
    eraserRadius: DEFAULT_ERASER_RADIUS,
    selectionMode: 'freeform',
    showDotGrid: true,
    showBlocks: false,
    useAiGroups: false,
    palmRejection: touchDevice,
  };
}

function read(storage: KeyValueStorage, key: string): string | null {
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

function readBool(storage: KeyValueStorage, key: string, fallback: boolean): boolean {
  const v = read(storage, key);
  return v === 'true' ? true : v === 'false' ? false : fallback;
}

export function loadPreferences(storage: KeyValueStorage | null, defaults = defaultPreferences()): Preferences {
  if (!storage) return defaults;
  const widthRaw = Number(read(storage, PREF_KEYS.penWidth));
  const color = parseHexColor(read(storage, PREF_KEYS.penColor) ?? '');
  const eraserRaw = read(storage, PREF_KEYS.eraserRadius);
  const mode = read(storage, PREF_KEYS.selectionMode);
  return {
    penWidth: penWidthPreset(widthRaw)?.value ?? defaults.penWidth,
    // Pen ink is always opaque.
    penColor: color ? { ...color, alpha: 255 } : defaults.penColor,
    eraserRadius: eraserRaw === null ? defaults.eraserRadius : clampEraserRadius(Number(eraserRaw)),
    selectionMode: mode === 'rectangle' || mode === 'freeform' ? mode : defaults.selectionMode,
    showDotGrid: readBool(storage, PREF_KEYS.showDotGrid, defaults.showDotGrid),
    showBlocks: readBool(storage, PREF_KEYS.showBlocks, defaults.showBlocks),
    useAiGroups: readBool(storage, PREF_KEYS.useAiGroups, defaults.useAiGroups),
    palmRejection: readBool(storage, PREF_KEYS.palmRejection, defaults.palmRejection),
  };
}

export function savePreferences(storage: KeyValueStorage | null, prefs: Preferences): void {
  if (!storage) return;
  const entries: [string, string][] = [
    [PREF_KEYS.penWidth, String(prefs.penWidth)],
    [PREF_KEYS.penColor, colorToHex({ ...prefs.penColor, alpha: 255 })],
    [PREF_KEYS.eraserRadius, String(clampEraserRadius(prefs.eraserRadius))],
    [PREF_KEYS.selectionMode, prefs.selectionMode],
    [PREF_KEYS.showDotGrid, String(prefs.showDotGrid)],
    [PREF_KEYS.showBlocks, String(prefs.showBlocks)],
    [PREF_KEYS.useAiGroups, String(prefs.useAiGroups)],
    [PREF_KEYS.palmRejection, String(prefs.palmRejection)],
  ];
  for (const [key, value] of entries) {
    try {
      storage.setItem(key, value);
    } catch {
      // Private mode / quota: preferences are a convenience, never fatal.
    }
  }
}

/** `localStorage` when usable, else null. */
export function browserStorage(): KeyValueStorage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}
