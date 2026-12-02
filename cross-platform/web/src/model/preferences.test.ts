import { describe, expect, it } from 'vitest';
import { PREF_KEYS, defaultPreferences, loadPreferences, savePreferences, type KeyValueStorage } from './preferences';

class MemoryKV implements KeyValueStorage {
  map = new Map<string, string>();
  getItem(key: string) {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    this.map.set(key, value);
  }
}

describe('preferences', () => {
  it('defaults match macOS Inkboard', () => {
    const d = defaultPreferences(false);
    expect(d.penWidth).toBe(2.6);
    expect(d.penColor).toEqual({ red: 0, green: 0, blue: 0, alpha: 255 });
    expect(d.eraserRadius).toBe(9);
    expect(d.selectionMode).toBe('freeform');
    expect(d.showDotGrid).toBe(true);
    expect(d.showBlocks).toBe(false);
    expect(d.palmRejection).toBe(false);
    expect(defaultPreferences(true).palmRejection).toBe(true);
  });

  it('round-trips every preference', () => {
    const kv = new MemoryKV();
    const prefs = {
      ...defaultPreferences(false),
      penWidth: 4.5,
      penColor: { red: 0x1d, green: 0x4e, blue: 0xd8, alpha: 255 },
      eraserRadius: 16,
      selectionMode: 'rectangle' as const,
      showDotGrid: false,
      showBlocks: true,
      useAiGroups: true,
      palmRejection: true,
    };
    savePreferences(kv, prefs);
    expect(kv.getItem(PREF_KEYS.penColor)).toBe('#1D4ED8');
    expect(loadPreferences(kv, defaultPreferences(false))).toEqual(prefs);
  });

  it('falls back on invalid values and clamps the eraser', () => {
    const kv = new MemoryKV();
    kv.setItem(PREF_KEYS.penWidth, '3.3');
    kv.setItem(PREF_KEYS.penColor, 'not-a-colour');
    kv.setItem(PREF_KEYS.eraserRadius, '400');
    kv.setItem(PREF_KEYS.selectionMode, 'magic');
    kv.setItem(PREF_KEYS.showDotGrid, 'maybe');
    const prefs = loadPreferences(kv, defaultPreferences(false));
    expect(prefs.penWidth).toBe(2.6);
    expect(prefs.penColor).toEqual({ red: 0, green: 0, blue: 0, alpha: 255 });
    expect(prefs.eraserRadius).toBe(40);
    expect(prefs.selectionMode).toBe('freeform');
    expect(prefs.showDotGrid).toBe(true);
  });

  it('forces pen ink opaque', () => {
    const kv = new MemoryKV();
    kv.setItem(PREF_KEYS.penColor, '#C81E1E80');
    expect(loadPreferences(kv, defaultPreferences(false)).penColor).toEqual({ red: 0xc8, green: 0x1e, blue: 0x1e, alpha: 255 });
  });

  it('survives a throwing storage', () => {
    const broken: KeyValueStorage = {
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => {
        throw new Error('denied');
      },
    };
    expect(loadPreferences(broken, defaultPreferences(false))).toEqual(defaultPreferences(false));
    expect(() => savePreferences(broken, defaultPreferences(false))).not.toThrow();
  });
});
