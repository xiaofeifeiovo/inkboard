# Inkboard Stage 2 Contract: Cross-Platform AI Pipeline & Vector PDF Export

## 1. Coexistence & Ownership (Zero File Overlap)
- Existing macOS AppKit backup (`Sources/`, `Package.swift`, `Support/`, `scripts/`, `test/`, `README.md`, `AGENTS.md`) remains 100% untouched.
- **GPT 6.2 Astra** (Math / Parsing / Vector PDF / Golden):
  - `cross-platform/golden/**` (add `export_stage2_golden.swift`, `run_stage2_export.sh`, `fixtures/stage2-vectors-golden.json`)
  - `cross-platform/crates/inkboard-core/**` (add `auto_check.rs`, `latex_mathml.rs`, `pdf.rs`, update `lib.rs` & `Cargo.toml`, add `tests/stage2_golden_tests.rs`)
- **Claude Opus 5.5** (Web AI + AutoCheck Scheduler + Settings + PDF UI + Wave 2 WASM bridge):
  - Wave 1: `cross-platform/web/**` EXCEPT `src/wasm/contract.ts`, `src/ui/copyTypes.ts`, `src/ui/copy.ts`
  - Wave 2: `cross-platform/crates/inkboard-wasm/**` + `cross-platform/web/src/wasm/**` + WASM golden tests
- **Gemini 4 Neon** (Stage 2 Chinese UI Copy & Docs):
  - `cross-platform/web/src/ui/copy.ts` (polish Stage 2 copy sections, preserving Stage 1 copy!)
  - `cross-platform/docs/ai-and-pdf-guide.md`, plus updates to `README.md`, `architecture.md`, `stage-roadmap.md`

## 2. Pure Rust Core Stage 2 Modules (`inkboard-core`)
1. **`auto_check.rs`** (exact port of `AutoCheck.swift`, `AutoCheckPrompts.swift`, `BlockLabeling.swift`, `BlockSegmentation.swift`, `BlockSegmentationPrompt.swift`, `Transcription.swift` cleanup + default prompts):
   - `CheckUnit`, `CheckUnitStatus` (`Unchecked`, `Checked { tag }`, `Modified { tag }`)
   - `auto_check_units(blocks)`, `auto_check_status(unit, checks)`, `is_continuation(unit, check, checks)`, `grown_from(unit, checks)`, `tag_number(tag)`
   - `WritingTracker` (`new`, `did_write_units`, `did_write`, `current_unit`, `reset`)
   - `fixed_page_index(block, fixed)`, `open_pages(blocks, fixed, options)`, `is_fixed_page_modified(page, index, blocks, fixed)`
   - `AutoCheckBlockResult`, `PAGE_MARKER`, `block_comment(tag)`, `parse_checks(reply, expected)`, `parse_page_check(reply, expected)`, `parse_transcription(reply)`, `strip_block_comments(markdown)`
   - `LabelingUnit`, `labeling_units(blocks)`, `parse_block_labels(reply, units)`, `parse_block_segmentation(reply, units)`
   - `clean_latex(reply)`, `clean_markdown(reply)`
   - Exact frozen prompt constants & builders matching Swift: `DEFAULT_FORMULA_PROMPT`, `DEFAULT_DOCUMENT_PROMPT`, `BLOCK_LABELING_PROMPT`, `BLOCK_SEGMENTATION_PROMPT`, `AUTO_CHECK_RULES`, `AUTO_CHECK_ANSWER_FORMAT`, `CONVERSATION_INTRO`, `PREVIOUS_PAGES_HEADING`, `CHECKED_BLOCKS_HEADING`, `NO_VERDICT_NOTE`, `PAGE_REQUEST_INTRO`, `TRANSCRIPTION_REQUIREMENTS`, `RECHECK_LATER_INTRO`, `READINGS_HEADING`, plus formatting helpers `block_label`, `previous_verdict`, `check_block`, `recheck_block`, `recheck_from`, `check_page`, `check_and_transcribe_page`, `recheck_later`.
2. **`latex_mathml.rs`** (exact port of `LatexMathML.swift`, zero third-party deps):
   - `render_latex_html(text: &str) -> String`
   - `latex_to_mathml(latex: &str, display: bool) -> String`
3. **`pdf.rs`** (exact vector PDF 1.4 generator matching `PDFExport.swift` layout & visual fidelity):
   - `export_pdf(board: &Board, options: PdfLayoutOptions) -> Option<Vec<u8>>`
   - Uses `pdf_layout(board, options)` (A4 portrait default `595.28 x 841.89`, margin `36`, minWidth `720`, padding `8`, optional `title`).
   - Renders images first (JPEG via `/DCTDecode` passthrough; PNG via pure-Rust `png` + `flate2` into `/FlateDecode` RGB + optional `/SMask` alpha), upright in y-down canvas transform, then vector strokes batched by consecutive `StrokeColor` via `StrokeGeometry::path_commands` → PDF `m`/`l`/`c`/`h`/`f` operators (non-zero fill) with `/ExtGState` alpha when `alpha < 255`.
   - Zero OS dependencies; MUST compile cleanly for `wasm32-unknown-unknown`.

## 3. Web Stage 2 AI & PDF Architecture
- **4 Independently Configurable AI Modules**: `formula` (局部转换), `document` (全局转换), `segmentation` (识别分块类型 / AI 识别分块), `check` (自动检查).
- **OpenAI-Compatible Multi-Provider Backend**: `POST {baseUrl}/chat/completions` (text + `data:image/png;base64,...`, optional `reasoning_effort` when non-empty) & `GET {baseUrl}/models`. Base URL normalizes trailing `/` and `/chat/completions` / `/completions`. Optional CORS proxy URL per provider. API keys stored locally in browser storage with explicit privacy notice. Injectable `fetch` transport for deterministic Mock HTTP testing.
- **AutoChecker Scheduler**: Serial queue, only new stroke commits advance `WritingTracker`, open/fixed page rollover, conversation loss rebuild, `recheckModified()`, `checkUnchecked()`, `recheckAll()`, `checkLatest()`, `dismiss(tag)`, `layoutDidChange()`, optional `autoRecheck` toggle, error banner + Retry.
- **AutoCheck Canvas Overlay & Details Popover**: Red (`error`) / amber (`warning`) / merged dashed gray (`modifiedBox`) boxes, single screen-sized `详情` button on red/yellow boxes (priority hit-test), native MathML rendering via Rust `renderLatexHtml`, highlight block & related blocks while open, 2s accent flash on jump, bottom `忽视` button.
