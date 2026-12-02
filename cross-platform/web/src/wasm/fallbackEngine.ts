/**
 * Wave-1 dev bridge: a pure TypeScript `InkEngineApi` (ports of Swift `StrokeGeometry`,
 * `StrokeSmoother`, `InkOps`, `BoardStore`, `PageAssembler`, a simplified `InkLayout`, and the
 * Stage 2 cores: `LatexMathML`, `PDFExport`, the 自动检查 / AI-parsing helpers and frozen prompts).
 *
 * It exists so the whole Web UI runs and is testable before `inkboard-wasm` is built. Once the
 * compiled package is present under `src/wasm/pkg/`, `engine.ts` loads that instead; nothing in
 * the app imports this file directly. `createStage2Fallback` also backs the Stage 2 methods of the
 * WASM facade until Wave 2 exports them from Rust.
 */
import type { InkEngineApi, LiveSmootherSession } from './contract';
import { strokeBounds, strokeOutlineCommands, strokeRadius } from './fallback/geometry';
import { StrokeSmoother } from './fallback/smoother';
import {
  erase,
  hitTest,
  itemsBelow,
  minimumSpaceDelta,
  resizeRect,
  selectLasso,
  selectRect,
  translateBoard,
} from './fallback/ops';
import { analyzeLayout, assemblePages } from './fallback/layout';
import { decodeInkboardJson, encodeInkboardJson } from './fallback/store';
import { createStage2Fallback } from './fallback/stage2';
import type { PdfEngineCore } from './fallback/pdf';

export { createStage2Fallback, type Stage2Api } from './fallback/stage2';

export function createFallbackEngine(): InkEngineApi {
  const core: PdfEngineCore = {
    analyzeLayout,
    assemblePages,
    strokeOutlineCommands: (points, width) => strokeOutlineCommands(points, width),
  };
  return {
    // The frozen contract only names the WASM backend; `engine.ts` reports the real kind separately.
    backend: 'wasm',
    strokeRadius,
    strokeBounds: (points, width) => strokeBounds(points, width),
    strokeOutlineCommands: (points, width) => strokeOutlineCommands(points, width),
    createSmoother: (spacing, minInputDistance, pressureSmoothing): LiveSmootherSession =>
      new StrokeSmoother(spacing, minInputDistance, pressureSmoothing),
    erase,
    selectLasso,
    selectRect,
    hitTest,
    translateBoard,
    resizeRect,
    itemsBelow,
    minimumSpaceDelta,
    analyzeLayout,
    assemblePages,
    decodeInkboardJson,
    encodeInkboardJson,
    ...createStage2Fallback(core),
  };
}
