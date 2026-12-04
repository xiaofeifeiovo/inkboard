/**
 * Application state and every document-level action. Framework-free (React reads it through
 * `useStore`, the canvas through `subscribe` change flags), so it is fully unit-testable in Node.
 *
 * Undo keeps whole `Board` snapshots. `autoCheck` lives beside the board, out of the undo stack —
 * ⌘Z must undo the last stroke, never an AI check result (same rule as macOS Sumink).
 */
import type {
  AutoCheckStateRecord,
  BoardImageRecord,
  InkBlock,
  InkEngineApi,
  InkPage,
  Point,
  Rect,
  StrokeColor,
  StrokeRecord,
} from '../wasm/contract';
import type { EngineKind } from '../wasm/engine';
import { copy } from '../ui/copy';
import {
  boardIds,
  boundsOfIds,
  contentBounds,
  emptyBoard,
  geometryView,
  isBoardEmpty,
  removeItems,
  type Board,
} from './board';
import { UndoHistory } from './history';
import { newId } from './ids';
import { loadPreferences, savePreferences, type KeyValueStorage, type Preferences } from './preferences';
import { insetRect, maxX, maxY } from './rect';
import type { DocumentStorage } from './storage';
import { clampEraserRadius, type SelectionMode, type ToolId } from './tools';
import type { FileHandleLike } from './fileIO';

/** Change flags passed to subscribers. */
export const Change = {
  board: 1,
  selection: 2,
  viewport: 4,
  prefs: 8,
  tool: 16,
  ui: 32,
  layout: 64,
  world: 128,
  images: 256,
  /** 自动检查 state or display (marks, menu) changed; never undoable. */
  autoCheck: 512,
} as const;
export const ALL_CHANGES = 0x3ff;

export const MIN_CANVAS = { width: 3000, height: 4000 } as const;
export const CANVAS_MARGIN = 1500;
export const ZOOM_RANGE = { min: 0.25, max: 5 } as const;

export interface Viewport {
  /** Canvas coordinate at the stage's top-left corner. */
  x: number;
  y: number;
  /** Screen px per canvas unit. */
  scale: number;
  /** Stage size in CSS px. */
  width: number;
  height: number;
}

export interface LayoutOverlay {
  blocks: InkBlock[];
  pages: InkPage[];
  /** Labels ("3", "3.1") of blocks built from an AI group (>50% of their ink in one `groups` entry). */
  aiLabels: Set<string>;
  textHeight: number;
}

export type SaveStatus = 'saved' | 'saving' | 'unsaved';
export type ToastTone = 'info' | 'success' | 'error';
export interface Toast {
  id: number;
  message: string;
  tone: ToastTone;
}

/** A picture ready to place: encoded bytes plus natural size in canvas units. */
export interface PreparedImage {
  dataBase64: string;
  width: number;
  height: number;
}

/** What React renders; rebuilt once per emitted change. */
export interface UiSnapshot {
  tool: ToolId;
  prefs: Preferences;
  selectionCount: number;
  singleImageSelected: boolean;
  canUndo: boolean;
  canRedo: boolean;
  strokeCount: number;
  imageCount: number;
  blockCount: number | null;
  zoom: number;
  saveStatus: SaveStatus;
  docTitle: string;
  fileDirty: boolean;
  isEmpty: boolean;
  engineKind: EngineKind;
  toasts: readonly Toast[];
  /** 局部转换 capture mode (drag a box around a formula). */
  capturingFormula: boolean;
}

/** A committed board change: `addedStroke` is set only when a new pen stroke was written. */
export type CommitListener = (board: Board, addedStroke: string | null) => void;

export interface AppStoreOptions {
  engine: InkEngineApi;
  engineKind?: EngineKind;
  storage?: DocumentStorage | null;
  prefsStorage?: KeyValueStorage | null;
  /** Debounce for IndexedDB autosave (ms). */
  autosaveDelay?: number;
  initialPreferences?: Preferences;
}

export class AppStore {
  readonly engine: InkEngineApi;
  readonly engineKind: EngineKind;

  board: Board = emptyBoard();
  autoCheck: AutoCheckStateRecord | undefined;
  selection: ReadonlySet<string> = new Set();
  tool: ToolId = 'pen';
  prefs: Preferences;
  viewport: Viewport = { x: 0, y: 0, scale: 1, width: 1024, height: 768 };
  /** Scrollable canvas area; only ever grows while a document is open (macOS behaviour). */
  world: { width: number; height: number } = { width: MIN_CANVAS.width, height: MIN_CANVAS.height };
  docName: string | null = null;
  fileHandle: FileHandleLike | null = null;
  /** Desktop (Tauri): the `.sumink` (or `.inkboard`) file's absolute path — 保存 rewrites it, 全局转换 writes a sibling `.md`. */
  filePath: string | null = null;
  fileDirty = false;
  saveStatus: SaveStatus = 'saved';
  layout: LayoutOverlay | null = null;
  toasts: Toast[] = [];
  /** 局部转换: dragging a box converts the formula inside; any tool choice or Esc ends it. */
  capturingFormula = false;
  /** Every committed change (commit, undo, redo, erase end) — the auto-checker listens here. */
  onCommit: CommitListener | null = null;
  /** The whole document was replaced (open, new, restore). */
  onDocumentReplaced: (() => void) | null = null;

  readonly history = new UndoHistory<Board>(100);

  private readonly storage: DocumentStorage | null;
  private readonly prefsStorage: KeyValueStorage | null;
  private readonly autosaveDelay: number;
  private autosaveTimer: ReturnType<typeof setTimeout> | null = null;
  private layoutTimer: ReturnType<typeof setTimeout> | null = null;
  private layoutBoard: Board | null = null;
  private layoutGroups: boolean | null = null;
  private listeners = new Set<(changes: number) => void>();
  private snapshotCache: UiSnapshot | null = null;
  private toastSeq = 0;

  constructor(options: AppStoreOptions) {
    this.engine = options.engine;
    this.engineKind = options.engineKind ?? 'wasm';
    this.storage = options.storage ?? null;
    this.prefsStorage = options.prefsStorage ?? null;
    this.autosaveDelay = options.autosaveDelay ?? 600;
    this.prefs = options.initialPreferences ?? loadPreferences(this.prefsStorage);
  }

  // MARK: - Subscription

  subscribe(listener: (changes: number) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(changes: number): void {
    const uiFlags = Change.board | Change.selection | Change.prefs | Change.tool | Change.ui | Change.layout;
    // Panning doesn't touch the UI snapshot (only zoom does), so React stays idle while scrolling.
    if (changes & uiFlags || (changes & Change.viewport && this.snapshotCache?.zoom !== this.viewport.scale)) {
      this.snapshotCache = null;
    }
    if (changes & (Change.board | Change.prefs)) this.scheduleLayout();
    for (const listener of this.listeners) listener(changes);
  }

  snapshot(): UiSnapshot {
    if (!this.snapshotCache) {
      const selected = this.selection;
      const single = selected.size === 1 ? [...selected][0] : null;
      this.snapshotCache = {
        tool: this.tool,
        prefs: this.prefs,
        selectionCount: selected.size,
        singleImageSelected: single !== null && this.board.images.some((im) => im.id === single),
        canUndo: this.history.canUndo,
        canRedo: this.history.canRedo,
        strokeCount: this.board.strokes.length,
        imageCount: this.board.images.length,
        blockCount: this.prefs.showBlocks && this.layout ? this.layout.blocks.length : null,
        zoom: this.viewport.scale,
        saveStatus: this.saveStatus,
        docTitle: this.docName ?? copy.app.untitledBoard,
        fileDirty: this.fileDirty,
        isEmpty: isBoardEmpty(this.board),
        engineKind: this.engineKind,
        toasts: this.toasts,
        capturingFormula: this.capturingFormula,
      };
    }
    return this.snapshotCache;
  }

  // MARK: - Editing (undoable)

  /** Replaces the board as one undoable step. */
  commit(next: Board, actionName: string, selection?: ReadonlySet<string>, addedStroke: string | null = null): void {
    if (next === this.board) return;
    this.history.record(this.board, actionName);
    this.applyBoard(next, selection, addedStroke);
  }

  /** Live change without an undo step (eraser drag). Pair with `recordUndo` when the gesture ends. */
  setBoardLive(next: Board): void {
    this.board = next;
    this.growWorld();
    this.emit(Change.board);
  }

  /** Registers `previous` as an undo step for changes already applied live. */
  recordUndo(previous: Board, actionName: string): void {
    if (previous === this.board) return;
    this.history.record(previous, actionName);
    this.applyBoard(this.board, undefined);
  }

  undo(): boolean {
    const entry = this.history.undo(this.board);
    if (!entry) return false;
    this.applyBoard(entry.state, undefined);
    return true;
  }

  redo(): boolean {
    const entry = this.history.redo(this.board);
    if (!entry) return false;
    this.applyBoard(entry.state, undefined);
    return true;
  }

  private applyBoard(next: Board, selection: ReadonlySet<string> | undefined, addedStroke: string | null = null): void {
    this.board = next;
    if (selection) {
      this.selection = selection;
    } else if (this.selection.size > 0) {
      const ids = boardIds(next);
      const kept = [...this.selection].filter((id) => ids.has(id));
      if (kept.length !== this.selection.size) this.selection = new Set(kept);
    }
    this.fileDirty = true;
    this.growWorld();
    this.scheduleAutosave();
    this.emit(Change.board | Change.selection | Change.ui);
    this.onCommit?.(next, addedStroke);
  }

  addStroke(points: StrokeRecord['points'], width: number, color: StrokeColor): StrokeRecord | null {
    if (points.length === 0) return null;
    const bounds = this.engine.strokeBounds(points, width);
    if (!bounds) return null;
    const stroke: StrokeRecord = { id: newId(), width, color: { ...color }, points, bounds };
    this.commit({ ...this.board, strokes: [...this.board.strokes, stroke] }, 'write', undefined, stroke.id);
    return stroke;
  }

  deleteSelection(): boolean {
    if (this.selection.size === 0) return false;
    this.commit(removeItems(this.board, this.selection), 'delete', new Set());
    return true;
  }

  clearBoard(): void {
    if (isBoardEmpty(this.board)) return;
    this.commit(emptyBoard(), 'clear', new Set());
  }

  setSelection(ids: Iterable<string>): void {
    const next = new Set(ids);
    if (next.size === 0 && this.selection.size === 0) return;
    this.selection = next;
    this.emit(Change.selection);
  }

  clearSelection(): void {
    this.setSelection([]);
  }

  selectAll(): void {
    this.tool = 'lasso';
    this.selection = boardIds(this.board);
    this.emit(Change.selection | Change.tool);
  }

  selectionBounds(): Rect | null {
    return boundsOfIds(this.board, this.selection);
  }

  /** The selected picture when it is the whole selection (gets resize handles). */
  resizableImage(): BoardImageRecord | null {
    if (this.selection.size !== 1) return null;
    const id = [...this.selection][0];
    return this.board.images.find((im) => im.id === id) ?? null;
  }

  /**
   * Places pictures as one undoable step: natural size, scaled to fit 80% of the visible area,
   * cascaded, then selected with the lasso tool active (macOS `insertImages`).
   */
  insertImages(prepared: readonly PreparedImage[], center?: Point): number {
    if (prepared.length === 0) return 0;
    const visible = this.visibleRect();
    const fit = { width: visible.width * 0.8, height: visible.height * 0.8 };
    const step = 24 / this.viewport.scale;
    const c = center ? { ...center } : { x: visible.x + visible.width / 2, y: visible.y + visible.height / 2 };
    const added: BoardImageRecord[] = [];
    for (const item of prepared) {
      if (!(item.width > 0 && item.height > 0)) continue;
      const scale = Math.min(1, fit.width / item.width, fit.height / item.height);
      const width = item.width * scale;
      const height = item.height * scale;
      added.push({
        id: newId(),
        frame: { x: Math.max(0, c.x - width / 2), y: Math.max(0, c.y - height / 2), width, height },
        dataBase64: item.dataBase64,
      });
      c.x += step;
      c.y += step;
    }
    if (added.length === 0) return 0;
    this.tool = 'lasso';
    this.commit({ ...this.board, images: [...this.board.images, ...added] }, 'insertImage', new Set(added.map((im) => im.id)));
    this.emit(Change.tool | Change.images);
    return added.length;
  }

  // MARK: - Tools & preferences

  setTool(tool: ToolId): void {
    // Picking any tool (even the current one) ends formula capture (macOS behaviour).
    if (this.capturingFormula) {
      this.capturingFormula = false;
      this.emit(Change.tool | Change.ui);
    }
    if (tool === this.tool) return;
    this.tool = tool;
    if (tool !== 'lasso' && this.selection.size > 0) this.selection = new Set();
    this.emit(Change.tool | Change.selection);
  }

  setCapturingFormula(on: boolean): void {
    if (on === this.capturingFormula) return;
    this.capturingFormula = on;
    if (on && this.selection.size > 0) this.selection = new Set();
    this.emit(Change.tool | Change.ui | Change.selection);
  }

  // MARK: - AI results (labels / groups are undoable board edits; auto-check state is not)

  /** 识别分块类型: replaces `labels` as one undoable step. */
  setLabels(labels: Board['labels'], actionName = 'labelBlocks'): void {
    this.commit({ ...this.board, labels }, actionName);
  }

  /** AI 识别分块: replaces `groups` as one undoable step. */
  setGroups(groups: Board['groups'], actionName = 'segmentBlocks'): void {
    this.commit({ ...this.board, groups }, actionName);
  }

  /**
   * Out-of-band 自动检查 state (results, fixed pages, switch). Never in the undo stack — ⌘Z must
   * undo the last stroke, not an AI result — but it marks the document edited and autosaves.
   */
  setAutoCheckState(state: AutoCheckStateRecord | undefined): void {
    const empty = !state || (!state.enabled && state.checks.length === 0 && state.pages.length === 0);
    this.autoCheck = empty ? undefined : state;
    this.fileDirty = true;
    this.scheduleAutosave();
    this.emit(Change.autoCheck | Change.ui);
  }

  updatePrefs(patch: Partial<Preferences>): void {
    const next = { ...this.prefs, ...patch };
    next.eraserRadius = clampEraserRadius(next.eraserRadius);
    next.penColor = { ...next.penColor, alpha: 255 };
    this.prefs = next;
    savePreferences(this.prefsStorage, next);
    this.emit(Change.prefs);
  }

  setPenWidth(width: number): void {
    this.updatePrefs({ penWidth: width });
    this.setTool('pen');
  }

  setPenColor(color: StrokeColor): void {
    this.updatePrefs({ penColor: color });
    this.setTool('pen');
  }

  setEraserRadius(radius: number): void {
    this.updatePrefs({ eraserRadius: radius });
    this.setTool('eraser');
  }

  setSelectionMode(mode: SelectionMode): void {
    this.updatePrefs({ selectionMode: mode });
    this.setTool('lasso');
  }

  /** 防误触 only changes touch handling, so confirm every toggle with a toast (desktop users see no other effect). */
  setPalmRejection(on: boolean): void {
    this.updatePrefs({ palmRejection: on });
    this.toast(on ? copy.toasts.palmRejectionOn : copy.toasts.palmRejectionOff, 'info', 2800);
  }

  // MARK: - Viewport

  visibleRect(): Rect {
    const v = this.viewport;
    return { x: v.x, y: v.y, width: v.width / v.scale, height: v.height / v.scale };
  }

  screenToCanvas(p: Point): Point {
    const v = this.viewport;
    return { x: v.x + p.x / v.scale, y: v.y + p.y / v.scale };
  }

  canvasToScreen(p: Point): Point {
    const v = this.viewport;
    return { x: (p.x - v.x) * v.scale, y: (p.y - v.y) * v.scale };
  }

  setViewportSize(width: number, height: number): void {
    if (width === this.viewport.width && height === this.viewport.height) return;
    this.setViewport({ ...this.viewport, width, height });
  }

  panBy(dxScreen: number, dyScreen: number): void {
    const v = this.viewport;
    this.setViewport({ ...v, x: v.x - dxScreen / v.scale, y: v.y - dyScreen / v.scale });
  }

  /** Zooms by `factor` keeping the canvas point under `anchor` (screen px) fixed. */
  zoomAt(factor: number, anchor?: Point): void {
    const v = this.viewport;
    const scale = clamp(v.scale * factor, ZOOM_RANGE.min, ZOOM_RANGE.max);
    if (scale === v.scale) return;
    const a = anchor ?? { x: v.width / 2, y: v.height / 2 };
    const focus = this.screenToCanvas(a);
    this.setViewport({ ...v, scale, x: focus.x - a.x / scale, y: focus.y - a.y / scale });
  }

  setZoom(scale: number, anchor?: Point): void {
    this.zoomAt(scale / this.viewport.scale, anchor);
  }

  /** Scales and scrolls so all content is visible (at most 100%). */
  fitContent(): void {
    const bounds = contentBounds(this.board);
    const v = this.viewport;
    if (!bounds) {
      this.setViewport({ ...v, scale: 1, x: 0, y: 0 });
      return;
    }
    const pad = insetRect(bounds, -48);
    const scale = clamp(Math.min(v.width / pad.width, v.height / pad.height, 1), ZOOM_RANGE.min, ZOOM_RANGE.max);
    this.setViewport({
      ...v,
      scale,
      x: pad.x + pad.width / 2 - v.width / scale / 2,
      y: pad.y + pad.height / 2 - v.height / scale / 2,
    });
  }

  /** Scrolls so `rect` is visible (keeps the current zoom). */
  reveal(rect: Rect): void {
    const visible = this.visibleRect();
    let { x, y } = this.viewport;
    if (rect.x < visible.x || maxX(rect) > maxX(visible)) x = rect.x + rect.width / 2 - visible.width / 2;
    if (rect.y < visible.y || maxY(rect) > maxY(visible)) y = rect.y + rect.height / 2 - visible.height / 2;
    this.setViewport({ ...this.viewport, x, y });
  }

  setViewport(next: Viewport): void {
    const clamped = this.clampViewport(next);
    const v = this.viewport;
    if (clamped.x === v.x && clamped.y === v.y && clamped.scale === v.scale && clamped.width === v.width && clamped.height === v.height) return;
    this.viewport = clamped;
    this.emit(Change.viewport);
  }

  /** Keeps the view inside the canvas; a canvas narrower than the view is centred horizontally. */
  clampViewport(v: Viewport): Viewport {
    const visW = v.width / v.scale;
    const visH = v.height / v.scale;
    const x = visW >= this.world.width ? -(visW - this.world.width) / 2 : clamp(v.x, 0, this.world.width - visW);
    const y = visH >= this.world.height ? 0 : clamp(v.y, 0, this.world.height - visH);
    return { ...v, x, y };
  }

  /** Grows the canvas so content keeps `CANVAS_MARGIN` to the right and below. */
  growWorld(extra?: Rect | null): void {
    const bounds = extra ?? contentBounds(this.board);
    if (!bounds) return;
    const width = Math.max(this.world.width, Math.ceil(maxX(bounds) + CANVAS_MARGIN));
    const height = Math.max(this.world.height, Math.ceil(maxY(bounds) + CANVAS_MARGIN));
    if (width !== this.world.width || height !== this.world.height) {
      this.world = { width, height };
      this.emit(Change.world);
    }
  }

  // MARK: - Documents

  /** `.sumink` JSON of the board plus the preserved `autoCheck` state. */
  serialize(): string {
    const view = { ...this.board, ...(this.autoCheck ? { autoCheck: this.autoCheck } : {}) };
    return this.engine.encodeSuminkJson(view);
  }

  /** Replaces the document with parsed `.sumink` / legacy `.inkboard` JSON. Throws when it can't be read. */
  loadJson(
    jsonText: string,
    name: string | null,
    handle: FileHandleLike | null = null,
    markDirty = false,
    path: string | null = null,
  ): { hasAutoCheck: boolean } {
    const state = this.engine.decodeSuminkJson(jsonText);
    const { autoCheck, ...board } = state;
    this.board = board;
    this.autoCheck = autoCheck;
    this.selection = new Set();
    this.history.clear();
    this.docName = name;
    this.fileHandle = handle;
    this.filePath = path;
    this.fileDirty = markDirty;
    this.world = { width: MIN_CANVAS.width, height: MIN_CANVAS.height };
    this.growWorld();
    this.layout = null;
    this.viewport = this.clampViewport({ ...this.viewport, x: 0, y: 0 });
    this.capturingFormula = false;
    this.emit(ALL_CHANGES);
    this.onDocumentReplaced?.();
    return { hasAutoCheck: autoCheck !== undefined };
  }

  newBoard(): void {
    this.board = emptyBoard();
    this.autoCheck = undefined;
    this.selection = new Set();
    this.history.clear();
    this.docName = null;
    this.fileHandle = null;
    this.filePath = null;
    this.fileDirty = false;
    this.world = { width: MIN_CANVAS.width, height: MIN_CANVAS.height };
    this.layout = null;
    this.viewport = this.clampViewport({ ...this.viewport, x: 0, y: 0, scale: 1 });
    this.capturingFormula = false;
    this.scheduleAutosave();
    this.emit(ALL_CHANGES);
    this.onDocumentReplaced?.();
  }

  markFileSaved(name: string, handle: FileHandleLike | null, path: string | null = null): void {
    this.docName = name;
    this.fileHandle = handle;
    this.filePath = path;
    this.fileDirty = false;
    this.scheduleAutosave();
    this.emit(Change.ui);
  }

  // MARK: - Autosave

  /** Restores the autosaved board; false when there is none (or it can't be read). */
  async restoreAutosave(): Promise<boolean> {
    if (!this.storage) return false;
    try {
      const doc = await this.storage.load();
      if (!doc) return false;
      this.loadJson(doc.json, doc.name || null, null, doc.fileDirty === true, doc.path || null);
      this.saveStatus = 'saved';
      this.emit(Change.ui);
      return true;
    } catch {
      return false;
    }
  }

  scheduleAutosave(): void {
    if (!this.storage) return;
    this.saveStatus = 'unsaved';
    if (this.autosaveTimer) clearTimeout(this.autosaveTimer);
    this.autosaveTimer = setTimeout(() => void this.flushAutosave(), this.autosaveDelay);
  }

  /** Writes pending changes now (also called when the page is hidden). */
  async flushAutosave(): Promise<void> {
    if (!this.storage) return;
    if (this.autosaveTimer) {
      clearTimeout(this.autosaveTimer);
      this.autosaveTimer = null;
    } else if (this.saveStatus === 'saved') {
      return;
    }
    this.saveStatus = 'saving';
    this.emit(Change.ui);
    try {
      await this.storage.save({
        json: this.serialize(),
        name: this.docName ?? '',
        updatedAt: Date.now(),
        fileDirty: this.fileDirty,
        ...(this.filePath ? { path: this.filePath } : {}),
      });
      if (!this.autosaveTimer) this.saveStatus = 'saved';
    } catch {
      this.saveStatus = 'unsaved';
    }
    this.emit(Change.ui);
  }

  // MARK: - Layout overlay (显示分块)

  private scheduleLayout(): void {
    if (!this.prefs.showBlocks) {
      if (this.layout) {
        this.layout = null;
        this.layoutBoard = null;
        this.emit(Change.layout);
      }
      return;
    }
    if (this.layoutBoard === this.board && this.layoutGroups === this.prefs.useAiGroups) return;
    if (this.layoutTimer) return;
    // First computation runs right away; later ones are debounced so writing stays smooth.
    const delay = this.layout ? 120 : 0;
    this.layoutTimer = setTimeout(() => {
      this.layoutTimer = null;
      this.computeLayout();
    }, delay);
  }

  computeLayout(): LayoutOverlay | null {
    if (!this.prefs.showBlocks) return null;
    const board = this.board;
    const useGroups = this.prefs.useAiGroups;
    try {
      const view = geometryView(board);
      const result = this.engine.analyzeLayout(view, { useGroups });
      const pages = this.engine.assemblePages(result.blocks);
      const aiLabels = new Set<string>();
      if (useGroups) {
        result.blocks.forEach((block, i) => {
          if (isAiGrouped(block, board)) aiLabels.add(`${i + 1}`);
          block.children.forEach((child, j) => {
            if (isAiGrouped(child, board)) aiLabels.add(`${i + 1}.${j + 1}`);
          });
        });
      }
      this.layout = { blocks: result.blocks, pages, aiLabels, textHeight: result.textHeight };
    } catch (error) {
      console.error('[sumink] layout failed', error);
      this.layout = null;
    }
    this.layoutBoard = board;
    this.layoutGroups = useGroups;
    this.emit(Change.layout);
    return this.layout;
  }

  // MARK: - Toasts

  toast(message: string, tone: ToastTone = 'info', duration = 2600): void {
    const toast = { id: ++this.toastSeq, message, tone };
    this.toasts = [...this.toasts.slice(-2), toast];
    this.emit(Change.ui);
    setTimeout(() => this.dismissToast(toast.id), duration);
  }

  dismissToast(id: number): void {
    const next = this.toasts.filter((t) => t.id !== id);
    if (next.length === this.toasts.length) return;
    this.toasts = next;
    this.emit(Change.ui);
  }

  dispose(): void {
    if (this.autosaveTimer) clearTimeout(this.autosaveTimer);
    if (this.layoutTimer) clearTimeout(this.layoutTimer);
    this.listeners.clear();
  }
}

/** A block made from an AI group: more than half of its ink is in one `groups` entry. */
export function isAiGrouped(block: InkBlock, board: Board): boolean {
  if (block.imageIds.length > 0 || block.strokeIds.length === 0) return false;
  const ids = new Set(block.strokeIds);
  return board.groups.some((g) => g.strokes.filter((id) => ids.has(id)).length * 2 > ids.size);
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

export { isBoardEmpty };
