/**
 * Stage 2 methods of `InkEngineApi` in TypeScript (dev bridge). Used by the fallback engine and,
 * until Wave 2 exports them from Rust, by the WASM facade (`wasmAdapter.ts`).
 */
import type { InkEngineApi } from '../contract';
import { latexToMathMl, renderLatexHtml } from './latexMathMl';
import { exportPdf, type PdfEngineCore } from './pdf';
import { aiPromptBundle } from './prompts';
import {
  autoCheckFixedPageIndex,
  autoCheckGrownFrom,
  autoCheckIsFixedPageModified,
  autoCheckOpenPages,
  autoCheckParseChecks,
  autoCheckParsePageCheck,
  autoCheckStatus,
  autoCheckUnits,
  cleanLatex,
  cleanMarkdown,
  labelingUnits,
  parseBlockLabels,
  parseBlockSegmentation,
  stripBlockComments,
} from './autoCheck';

/** The Stage 2 part of the contract (everything after `encodeInkboardJson`). */
export type Stage2Api = Pick<
  InkEngineApi,
  | 'exportPdf'
  | 'renderLatexHtml'
  | 'latexToMathMl'
  | 'cleanLatex'
  | 'cleanMarkdown'
  | 'stripBlockComments'
  | 'labelingUnits'
  | 'parseBlockLabels'
  | 'parseBlockSegmentation'
  | 'autoCheckUnits'
  | 'autoCheckStatus'
  | 'autoCheckGrownFrom'
  | 'autoCheckFixedPageIndex'
  | 'autoCheckOpenPages'
  | 'autoCheckIsFixedPageModified'
  | 'autoCheckParseChecks'
  | 'autoCheckParsePageCheck'
  | 'aiPrompts'
>;

/**
 * Stage 2 methods built on a Stage 1 core (layout, pagination and stroke outlines come from
 * `core`, so the WASM facade gets PDFs and open pages laid out by the Rust `InkLayout`).
 */
export function createStage2Fallback(core: PdfEngineCore): Stage2Api {
  return {
    exportPdf: (board, options) => exportPdf(core, board, options),
    renderLatexHtml,
    latexToMathMl,
    cleanLatex,
    cleanMarkdown,
    stripBlockComments,
    labelingUnits,
    parseBlockLabels,
    parseBlockSegmentation,
    autoCheckUnits,
    autoCheckStatus,
    autoCheckGrownFrom,
    autoCheckFixedPageIndex,
    autoCheckOpenPages: (blocks, fixed, options) => autoCheckOpenPages((b, o) => core.assemblePages(b, o), blocks, fixed, options),
    autoCheckIsFixedPageModified,
    autoCheckParseChecks,
    autoCheckParsePageCheck,
    aiPrompts: aiPromptBundle,
  };
}

