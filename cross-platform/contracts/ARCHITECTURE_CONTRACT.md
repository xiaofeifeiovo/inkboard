# Sumink Cross-Platform Architecture Contract (Stage 0 & Stage 1)

## 1. Coexistence with AppKit Backup
- The original macOS AppKit implementation at repository root (`Sources/`, `Package.swift`, `Support/`, `scripts/`, `test/`) MUST remain completely unmodified and continue passing `INKBOARD_BUILD_DIR=/tmp/x scripts/build.sh check`.
- All cross-platform work lives inside `cross-platform/`.

## 2. File Ownership (Zero Overlap)
- **GPT 6.2 Astra** (Math / Algorithm / Core):
  - `cross-platform/golden/**` (frozen schemas, Swift golden extractor script, extracted golden JSON fixtures)
  - `cross-platform/crates/sumink-core/**` (pure Rust core library + golden regression tests)
- **Claude Opus 5.5** (WASM Bridge + Web/PWA App):
  - `cross-platform/web/**` EXCEPT `cross-platform/web/src/ui/copy.ts`, `cross-platform/web/src/ui/copyTypes.ts`, and `cross-platform/web/src/wasm/contract.ts`
  - `cross-platform/crates/sumink-wasm/**` (wired in Wave 2 once `sumink-core` is complete)
- **Gemini 4 Neon** (Docs + Chinese UI Copy):
  - `cross-platform/docs/**`
  - `cross-platform/web/src/ui/copy.ts` (implementing `AppCopy` from `copyTypes.ts`)

## 3. Shared Data & Numeric Conventions
- Canvas coordinate space: `f64`, origin top-left, y-axis pointing downward (`y down`).
- UUID formatting in `.sumink` (and legacy `.inkboard`) JSON v2: canonical uppercase hyphenated UUID strings (`XXXXXXXX-XXXX-XXXX-XXXX-XXXXXXXXXXXX`), sorted lexicographically in uppercase when persisting `labels`, `groups`, and `autoCheck` ID arrays.
- Rounding on save: `(v * 100.0).round() / 100.0`.
- `StrokeColor`: sRGB 8-bit `(red, green, blue, alpha)`. Opaque black (`#000000`, alpha 255) is omitted (`null`/absent) on write; missing or invalid color defaults to opaque black on read.
- `BoardImage`: pure core stores `{ id, frame, data: Vec<u8> }` (or base64 in JSON); core never decodes PNG/JPEG pixels.
- `autoCheck`: optional top-level JSON field preserved losslessly on load/save, pruning checks disjoint from surviving strokes and fixed pages disjoint from surviving strokes+images.

## 4. Path Command Stream Encoding (`StrokeGeometry`)
Flat `Vec<f64>` / `Float64Array`:
- `0.0, x, y` -> `MoveTo(x, y)`
- `1.0, x, y` -> `LineTo(x, y)`
- `2.0, c1x, c1y, c2x, c2y, x, y` -> `CubicTo((c1x, c1y), (c2x, c2y), (x, y))`
- `3.0` -> `Close`
All subpaths are wound counter-clockwise in y-down canvas coordinates so a single non-zero fill (`fill('nonzero')`) produces clean unions with no self-intersection holes.

## 5. Pen, Eraser, Lasso Presets (Matching macOS reference)
- `PenWidth`: fine `1.6`, medium `2.6` (default), bold `4.5`.
- `PenColorPreset`:
  - black `#000000`, blue `#1D4ED8`, red `#C81E1E`, green `#157F3D`, orange `#BF5300`, purple `#7E22CE`, gray `#6E6E73`.
- `EraserSizePreset`: small `5`, medium `9` (default), large `16`, extraLarge `28` (screen px/pt range `3..40`).
- `SelectionMode`: `freeform` (default) | `rectangle`.
