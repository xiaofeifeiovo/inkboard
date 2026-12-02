import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PEN_PRESSURE,
  MIN_PEN_PRESSURE,
  MOUSE_PRESSURE,
  NATIVE_UP_GRACE_MS,
  normalizeWebkitForce,
  pointerPressure,
  resolveSamplePressure,
  type NativePressureState,
} from './pressure';

describe('normalizeWebkitForce', () => {
  it('returns null below the click threshold or for non-finite input', () => {
    expect(normalizeWebkitForce(0, 1, 2)).toBeNull();
    expect(normalizeWebkitForce(0.99, 1, 2)).toBeNull();
    expect(normalizeWebkitForce(Number.NaN, 1, 2)).toBeNull();
  });

  it('matches the native macOS CanvasView piecewise linear curve', () => {
    expect(normalizeWebkitForce(1.0, 1, 2)).toBeCloseTo(0.25, 6);
    expect(normalizeWebkitForce(1.5, 1, 2)).toBeCloseTo(0.55, 6);
    expect(normalizeWebkitForce(2.0, 1, 2)).toBeCloseTo(0.85, 6);
    expect(normalizeWebkitForce(2.5, 1, 2)).toBeCloseTo(0.925, 6);
    expect(normalizeWebkitForce(3.0, 1, 2)).toBeCloseTo(1.0, 6);
    expect(normalizeWebkitForce(4.0, 1, 2)).toBeCloseTo(1.0, 6);
  });
});

describe('resolveSamplePressure', () => {
  it('uses WebKit Force Touch pressure for mouse pointers on macOS browsers', () => {
    const p = resolveSamplePressure({
      pointerType: 'mouse',
      samplePressure: 0.5,
      webkitForcePressure: 0.91,
    });
    expect(p).toBeCloseTo(0.91, 6);
  });

  it('keeps constant 0.6 for plain mice without Force Touch or native pressure', () => {
    expect(
      resolveSamplePressure({
        pointerType: 'mouse',
        samplePressure: 0.5,
      }),
    ).toBe(MOUSE_PRESSURE);
  });

  it('recovers macOS native tablet pressure even when WKWebView reports mouse or flat pen 0.5', () => {
    const nativeTablet: NativePressureState = {
      pressure: 0.22,
      source: 'tablet',
      down: true,
      seq: 1,
      updatedAt: 1000,
    };

    expect(
      resolveSamplePressure({
        pointerType: 'mouse',
        samplePressure: 0.5,
        nativeState: nativeTablet,
        isDownEvent: true,
        now: 1005,
      }),
    ).toBeCloseTo(0.22, 6);

    expect(
      resolveSamplePressure({
        pointerType: 'pen',
        samplePressure: 0.5,
        parentPressure: 0.5,
        nativeState: nativeTablet,
        isDownEvent: false,
        now: 1010,
      }),
    ).toBeCloseTo(0.22, 6);
  });

  it('uses macOS native Force Touch trackpad pressure on mouse pointers', () => {
    const nativeTrackpad: NativePressureState = {
      pressure: 0.88,
      source: 'trackpad',
      down: true,
      seq: 2,
      updatedAt: 2000,
    };

    expect(
      resolveSamplePressure({
        pointerType: 'mouse',
        samplePressure: 0.5,
        webkitForcePressure: 0.4,
        nativeState: nativeTrackpad,
        now: 2010,
      }),
    ).toBeCloseTo(0.88, 6);

    // Native trackpad reading does not override a genuine touch event.
    expect(
      resolveSamplePressure({
        pointerType: 'touch',
        samplePressure: 0.35,
        nativeState: nativeTrackpad,
        now: 2010,
      }),
    ).toBeCloseTo(0.35, 6);
  });

  it('keeps native pressure during the short post-up grace window for trailing moves only', () => {
    const lifted: NativePressureState = {
      pressure: 0.18,
      source: 'tablet',
      down: false,
      seq: 5,
      updatedAt: 5000,
    };

    // Trailing pointermove within grace window keeps the tapered pressure.
    expect(
      resolveSamplePressure({
        pointerType: 'mouse',
        samplePressure: 0.5,
        nativeState: lifted,
        isDownEvent: false,
        now: 5000 + NATIVE_UP_GRACE_MS - 10,
      }),
    ).toBeCloseTo(0.18, 6);

    // Brand new pointerdown ignores a lifted native state.
    expect(
      resolveSamplePressure({
        pointerType: 'mouse',
        samplePressure: 0.5,
        nativeState: lifted,
        isDownEvent: true,
        now: 5010,
      }),
    ).toBe(MOUSE_PRESSURE);

    // Expired post-up reading falls back cleanly.
    expect(
      resolveSamplePressure({
        pointerType: 'mouse',
        samplePressure: 0.5,
        nativeState: lifted,
        isDownEvent: false,
        now: 5000 + NATIVE_UP_GRACE_MS + 50,
      }),
    ).toBe(MOUSE_PRESSURE);
  });

  it('does not time out while native button/pen remains continuously held down', () => {
    const held: NativePressureState = {
      pressure: 0.77,
      source: 'tablet',
      down: true,
      seq: 3,
      updatedAt: 1000,
    };
    expect(
      resolveSamplePressure({
        pointerType: 'mouse',
        samplePressure: 0.5,
        nativeState: held,
        isDownEvent: false,
        now: 12_000,
      }),
    ).toBeCloseTo(0.77, 6);
  });

  it('falls back from zero coalesced pen samples to parent event pressure then lastPressure', () => {
    expect(
      resolveSamplePressure({
        pointerType: 'pen',
        samplePressure: 0,
        parentPressure: 0.64,
        lastPressure: 0.3,
      }),
    ).toBeCloseTo(0.64, 6);

    expect(
      resolveSamplePressure({
        pointerType: 'pen',
        samplePressure: 0,
        parentPressure: 0,
        lastPressure: 0.3,
      }),
    ).toBeCloseTo(0.3, 6);

    expect(
      resolveSamplePressure({
        pointerType: 'pen',
        samplePressure: 0,
        parentPressure: 0,
        lastPressure: null,
      }),
    ).toBe(DEFAULT_PEN_PRESSURE);
  });

  it('clamps pen pressure floor and preserves pointerPressure helper compatibility', () => {
    expect(pointerPressure('pen', 0.001)).toBe(MIN_PEN_PRESSURE);
    expect(pointerPressure('pen', 0)).toBe(DEFAULT_PEN_PRESSURE);
    expect(pointerPressure('touch', 0)).toBe(MOUSE_PRESSURE);
    expect(pointerPressure('mouse', 0.9)).toBe(MOUSE_PRESSURE);
  });
});
