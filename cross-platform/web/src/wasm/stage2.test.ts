/**
 * Stage 2 behaviour (Swift-parity parsing, cleanup, LaTeX → MathML, vector PDF export), run against
 * BOTH the compiled Rust/WASM binary (`npm run build:wasm` first) and the TypeScript dev bridge.
 * Ids are real UUIDs (the Rust core stores ids as `Uuid`); `U('a') < U('b') < …` keeps sort order.
 */
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { beforeAll, describe, expect, it } from 'vitest';
import type { BlockCheckRecord, CheckUnit, InkBlock, InkEngineApi, InkPoint, StrokeRecord } from './contract';
import { loadWasmEngineFromBytes } from './engine';
import { createFallbackEngine } from './fallbackEngine';
import { inflateZlib } from './fallback/inflate';
import { operators, parsePdf } from './pdfTestUtils';

const BLACK = { red: 0, green: 0, blue: 0, alpha: 255 };
const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
/** Letter-named stroke ids as UUIDs ordered like the letters. */
const U = (name: string) => `00000000-0000-4000-8000-${name.charCodeAt(0).toString(16).toUpperCase().padStart(12, '0')}`;
const Us = (names: string[]) => names.map(U);

const WASM_PATH = fileURLToPath(new URL('./pkg/inkboard_wasm_bg.wasm', import.meta.url));
let wasm: InkEngineApi | null = null;
beforeAll(async () => {
  if (!existsSync(WASM_PATH)) throw new Error(`compiled core missing at ${WASM_PATH}; run \`npm run build:wasm\` first`);
  wasm = await loadWasmEngineFromBytes(readFileSync(WASM_PATH));
});
const fallbackEngine = createFallbackEngine();

defineStage2Suite('wasm', () => {
  if (!wasm) throw new Error('WASM engine not loaded');
  return wasm;
});
defineStage2Suite('ts bridge', () => fallbackEngine);

function unit(ids: string[], blockIndex = 0): CheckUnit {
  return { strokeIds: Us(ids), bounds: { x: 0, y: 0, width: 10, height: 10 }, kind: 'text', imageIds: [], blockIndex };
}
function check(tag: string, strokes: string[]): BlockCheckRecord {
  return { tag, strokes: Us(strokes).sort(), reading: '', dismissed: false, issues: [] };
}
function textBlock(names: string[], y: number): InkBlock {
  const bounds = { x: 0, y, width: 100, height: 20 };
  const ids = Us(names);
  return { kind: 'text', bounds, strokeIds: ids, imageIds: [], lines: [{ bounds, strokeIds: ids, kind: 'text', hasFraction: false, hasEquals: false }], children: [] };
}

function defineStage2Suite(name: string, getEngine: () => InkEngineApi): void {
  // Resolved lazily: the WASM engine only exists once `beforeAll` has run.
  const engine = new Proxy({} as InkEngineApi, { get: (_, key) => Reflect.get(getEngine(), key) });

  describe(`${name}: auto-check reply parsing`, () => {
    it('reads verdicts leniently: fences, prose, tag case, unescaped LaTeX, duplicates', () => {
      const reply = [
        '好的，结果如下：',
        '```json',
        '{"blocks": [',
        ' {"id": "b2", "reading": "\\frac{a}{b} \\theta \\n", "issues": [{"severity": " ERROR ", "summary": "错", "detail": "d", "related": ["b1", "x"]}]},',
        ' {"id": "B2", "reading": "dup", "issues": []},',
        ' {"id": "B7", "reading": "unexpected", "issues": []},',
        ' {"id": "B3", "issues": [{"severity": "fatal", "summary": "skip"}, {"severity": "warning", "summary": "w"}]}',
        ']}',
        '```',
      ].join('\n');
      const results = engine.autoCheckParseChecks(reply, ['B2', 'B3']);
      expect(results).toEqual([
        {
          tag: 'B2',
          reading: '\\frac{a}{b} \\theta \n',
          issues: [{ severity: 'error', summary: '错', detail: 'd', related: ['B1'] }],
        },
        { tag: 'B3', reading: '', issues: [{ severity: 'warning', summary: 'w', detail: '', related: [] }] },
      ]);
      expect(() => engine.autoCheckParseChecks('no json here', ['B1'])).toThrow('模型的回答不是预期的 JSON 格式');
    });

    it('splits a page answer at the marker and cleans the Markdown', () => {
      const marker = engine.aiPrompts().pageMarker;
      const page = engine.autoCheckParsePageCheck(`{"blocks": [{"id": "B1", "reading": "x", "issues": []}]}${marker}\n\`\`\`markdown\n<!-- B1 -->\n内容\n\`\`\``, ['B1']);
      expect(page.checks.map((c) => c.tag)).toEqual(['B1']);
      expect(page.markdown).toBe('<!-- B1 -->\n内容\n');
      expect(engine.autoCheckParsePageCheck('{"blocks": []}', []).markdown).toBe('');
    });

    it('strips block comments and the blank lines they leave', () => {
      expect(engine.stripBlockComments('<!-- B1 -->\n# 标题\n\n<!-- B12 -->\n\n段落 <!-- B3 --> 尾\n')).toBe('# 标题\n\n段落  尾\n');
    });

    it('cleans LaTeX and Markdown answers like TranscriptCleanup', () => {
      expect(engine.cleanLatex('```latex\n$$ x^2 $$\n```')).toBe('x^2');
      expect(engine.cleanLatex('\\[a+b\\]')).toBe('a+b');
      expect(engine.cleanLatex('$a$ + $b$')).toBe('$a$ + $b$');
      expect(engine.cleanMarkdown('```md\n# T\n```')).toBe('# T\n');
      expect(engine.cleanMarkdown('```a\n1\n```\n\n```b\n2\n```')).toBe('```a\n1\n```\n\n```b\n2\n```\n');
    });
  });

  describe(`${name}: auto-check tracking helpers`, () => {
    const checks = [check('B1', ['a', 'b']), check('B2', ['c'])];

    it('status: unchecked, checked, modified (most overlap, then lower tag)', () => {
      expect(engine.autoCheckStatus(unit(['x']), checks)).toEqual({ kind: 'unchecked' });
      expect(engine.autoCheckStatus(unit(['a', 'b']), checks)).toEqual({ kind: 'checked', tag: 'B1' });
      expect(engine.autoCheckStatus(unit(['a', 'b', 'c']), checks)).toEqual({ kind: 'modified', tag: 'B1' });
      expect(engine.autoCheckStatus(unit(['b', 'c']), checks)).toEqual({ kind: 'modified', tag: 'B1' });
    });

    it('grownFrom: only units that wholly contain every check they touch', () => {
      expect(engine.autoCheckGrownFrom(unit(['a', 'b', 'z']), checks)?.map((c) => c.tag)).toEqual(['B1']);
      expect(engine.autoCheckGrownFrom(unit(['a', 'b', 'c']), checks)?.map((c) => c.tag)).toEqual(['B1', 'B2']);
      expect(engine.autoCheckGrownFrom(unit(['a']), checks)).toBeNull();
      expect(engine.autoCheckGrownFrom(unit(['a', 'b']), checks)).toBeNull();
    });

    it('units skip bare pictures and carry figure backgrounds', () => {
      const figure: InkBlock = {
        kind: 'figure',
        bounds: { x: 0, y: 0, width: 100, height: 100 },
        strokeIds: [U('s')],
        imageIds: [U('i')],
        lines: [],
        children: [textBlock(['s'], 10)],
      };
      const image: InkBlock = { ...figure, kind: 'image', strokeIds: [], children: [] };
      const units = engine.autoCheckUnits([image, textBlock(['t'], 200), figure]);
      expect(units.map((u) => [u.strokeIds, u.imageIds, u.blockIndex])).toEqual([
        [[U('t')], [], 1],
        [[U('s')], [U('i')], 2],
      ]);
    });

    it('fixed pages: shared ids first, else at least half the area; modified pages detected', () => {
      const fixed = [{ ids: [U('a')], rect: [0, 0, 200, 100] as [number, number, number, number], tags: ['B1'], markdown: '' }];
      expect(engine.autoCheckFixedPageIndex(textBlock(['a', 'n'], 500), fixed)).toBe(0);
      expect(engine.autoCheckFixedPageIndex(textBlock(['n'], 10), fixed)).toBe(0);
      expect(engine.autoCheckFixedPageIndex(textBlock(['n'], 95), fixed)).toBeNull();
      expect(engine.autoCheckIsFixedPageModified(fixed[0], 0, [textBlock(['a'], 10)], fixed)).toBe(false);
      expect(engine.autoCheckIsFixedPageModified(fixed[0], 0, [textBlock(['a', 'n'], 10)], fixed)).toBe(true);
      expect(engine.autoCheckOpenPages([textBlock(['a'], 10), textBlock(['n'], 900)], fixed).flatMap((p) => p.ids)).toEqual([U('n')]);
    });

    it('labeling units, labels and AI groups', () => {
      const drawing: InkBlock = { ...textBlock(['g'], 300), kind: 'diagram', lines: [] };
      const units = engine.labelingUnits([textBlock(['b', 'a'], 0), drawing]);
      expect(units.map((u) => [u.tag, u.ids, u.isLine])).toEqual([
        ['L1', Us(['a', 'b']), true],
        ['G1', [U('g')], false],
      ]);
      expect(engine.parseBlockLabels('{"L1": "formula", "G1": "Text", "L2": "x"}', units)).toEqual([
        { strokes: Us(['a', 'b']), kind: 'formula' },
        { strokes: [U('g')], kind: 'text' },
      ]);
      expect(engine.parseBlockLabels('{"L1": "diagram"}', units)).toEqual([]);
      expect(engine.parseBlockSegmentation('{"blocks": [{"units": ["L1", "G1"], "kind": "text"}, {"units": ["G1"], "kind": "image"}]}', units)).toEqual([
        { strokes: Us(['a', 'b', 'g']), kind: 'text' },
      ]);
      expect(() => engine.parseBlockSegmentation('nothing', units)).toThrow();
    });
  });

  describe(`${name}: LaTeX → MathML`, () => {
    it('renders delimited math as MathML and escapes everything else', () => {
      const html = engine.renderLatexHtml('设 $x^2$ 与 <b>粗</b>\n$$\\frac{a}{b}$$');
      expect(html).toContain('设 <math xmlns="http://www.w3.org/1998/Math/MathML" display="inline"><msup><mi>x</mi><mn>2</mn></msup></math>');
      expect(html).toContain('&lt;b&gt;粗&lt;/b&gt;');
      expect(html).toContain('display="block"><mfrac><mi>a</mi><mi>b</mi></mfrac></math>');
      expect(html).not.toContain('<b>');
    });

    it('handles prices, escapes and \\( \\) delimiters', () => {
      expect(engine.renderLatexHtml('花了 $5 和 $6')).toBe('花了 $5 和 $6');
      expect(engine.renderLatexHtml('\\$ 美元')).toBe('$ 美元');
      expect(engine.renderLatexHtml('\\(\\alpha\\)')).toBe('<math xmlns="http://www.w3.org/1998/Math/MathML" display="inline"><mi>α</mi></math>');
    });

    it('covers sums, integrals, roots, fonts, fences, matrices and cases', () => {
      const m = (s: string) => engine.latexToMathMl(s, false);
      expect(m('\\sum_{i=1}^n i')).toContain('<munderover><mo>∑</mo>');
      expect(m('\\int_0^{+\\infty} f')).toContain('<msubsup><mo>∫</mo><mn>0</mn>');
      expect(m('\\sqrt[3]{x}')).toBe('<math xmlns="http://www.w3.org/1998/Math/MathML" display="inline"><mroot><mi>x</mi><mn>3</mn></mroot></math>');
      expect(m('\\mathbb{R}')).toContain('<mi>ℝ</mi>');
      expect(m('\\mathbf{x}')).toContain('<mi>𝐱</mi>');
      expect(m('\\left( a \\right)')).toContain('<mo stretchy="true">(</mo>');
      expect(m('\\begin{pmatrix}1&2\\\\3&4\\end{pmatrix}')).toContain('<mtable><mtr><mtd><mn>1</mn></mtd><mtd><mn>2</mn></mtd></mtr>');
      expect(m('f(x)=\\begin{cases}1 & x>0\\\\0\\end{cases}')).toContain('<mtd style="text-align:left">');
      expect(m('\\text{if } x')).toContain('<mtext style="white-space:pre-wrap">if </mtext>');
      expect(m('\\sin x')).toContain('<mi mathvariant="normal">sin</mi>');
      expect(m('a - b')).toContain('<mo>−</mo>');
      expect(m("f''")).toContain('<mo>″</mo>');
    });
  });

  describe(`${name}: vector PDF export`, () => {
    const line = (y: number): InkPoint[] => Array.from({ length: 30 }, (_, i) => ({ x: 10 + i * 4, y, pressure: 0.6 }));
    const strokeAt = (n: number, y: number, color = BLACK): StrokeRecord => {
      const points = line(y);
      return { id: ID(n), width: 2.6, color, points, bounds: engine.strokeBounds(points, 2.6)! };
    };
    const PNG_RGBA_1PX = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

    it('returns null for an empty board', () => {
      expect(engine.exportPdf({ strokes: [], images: [], labels: [], groups: [] })).toBeNull();
    });

    it('writes a valid PDF 1.4 with vector fills, alpha states, an embedded picture and a title', () => {
      const pdf = engine.exportPdf(
        {
          strokes: [strokeAt(1, 20), strokeAt(2, 60, { red: 29, green: 78, blue: 216, alpha: 128 })],
          images: [{ id: ID(9), frame: { x: 0, y: 100, width: 40, height: 40 }, dataBase64: PNG_RGBA_1PX }],
          labels: [],
          groups: [],
        },
        { title: '我的笔记' },
      )!;
      // Structure (xref offsets, trailer) is validated by `parsePdf`; content streams are decoded
      // (Rust deflates them, the TS bridge writes them raw).
      const { text, pages, pageCount } = parsePdf(pdf);
      expect(pageCount).toBe(1);
      expect(text).toMatch(/\/Type \/Page /);
      expect(text).toContain('/MediaBox [0 0 595.28 841.89]');
      const ops = operators(pages[0]);
      for (const op of ['m', 'l', 'c', 'h', 'f', 'rg']) expect(ops.has(op), `operator ${op}`).toBe(true);
      expect(pages[0]).toMatch(/\/GS\w+ gs\b/); // alpha graphics state
      expect(pages[0]).toMatch(/\/Im\d+ Do\b/); // the picture is drawn
      // TS bridge rounds the alpha (0.502); Rust / Swift print it in full (0.5019607843137255).
      expect(text).toMatch(/\/ca 0\.50(2|19607843137255) /);
      expect(text).toContain('/Subtype /Image');
      expect(text).toContain('/SMask');
      expect(text).toContain('/Title <FEFF621176847B148BB0>');
    });

  });
}

describe('zlib inflate (dev PDF image decoder)', () => {
  it('decodes zlib streams (stored, fixed and dynamic Huffman blocks)', () => {
    const text = Array.from({ length: 4000 }, (_, i) => `行 ${i % 97} ${'abc'.repeat(i % 7)}`).join('\n');
    const input = new TextEncoder().encode(text);
    for (const level of [0, 1, 9]) {
      expect(new TextDecoder().decode(inflateZlib(new Uint8Array(deflateSync(input, { level }))))).toBe(text);
    }
    expect(new TextDecoder().decode(inflateZlib(new Uint8Array(deflateSync(new TextEncoder().encode('abc')))))).toBe('abc');
  });
});
