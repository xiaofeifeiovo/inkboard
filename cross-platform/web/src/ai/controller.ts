/**
 * Glue between the document (`AppStore`), the AI settings, the transcriber and the 自动检查
 * scheduler — the web counterpart of the AI parts of macOS `MainWindowController`. Framework-free:
 * React reads `snapshot()` through `useSyncExternalStore`; the canvas reads marks / highlights.
 *
 * Board edits go to the checker through `store.onCommit` (only a new pen stroke advances the
 * writing tracker); checker state flows back through `store.setAutoCheckState` (never undo).
 */
import type { CheckUnit, InkBlockKind, Rect } from '../wasm/contract';
import { Change, type AppStore } from '../model/store';
import type { ImageCache } from '../canvas/imageCache';
import type { KeyValueStorage } from '../model/preferences';
import { copy } from '../ui/copy';
import { AutoChecker, type AutoCheckMark } from './autoChecker';
import { createCanvasAiRenderer, type AiImageRenderer } from './render';
import { AISettingsStore, activeAcpTargets, checkSignature, pageOptions, type AISettings, type SegmentationMode } from './settings';
import { AITranscriber, AINotConfiguredError, AcpUnavailableError, type DocumentResult } from './transcriber';
import { errorMessage, isCancelled } from './types';
import type { FetchFn } from './openai';
import { unitIds } from './sets';
import { WEB_PLATFORM_INFO, createWebAdapter } from '../platform';
import { BRIDGE_TOKEN_ACCOUNT, fileNameOfPath, type AcpPresetDto, type BridgeStatusDto, type PlatformAdapter, type PlatformInfo } from '../platform/types';
import type { BridgeHealth } from './bridgeClient';

export type AiJobKind = 'formula' | 'document' | 'labeling' | 'segmentation';

export interface AiJob {
  kind: AiJobKind;
  message: string;
  /** The segmentation runs before switching 自动检查 on (AI 辅助 分块方式). */
  enablingAutoCheck: boolean;
}

export interface DetailsState {
  tag: string;
  /** The 详情 button, in client (viewport) px: the popover's anchor. */
  anchor: Rect;
}

export interface FlashState {
  rect: Rect;
  startedAt: number;
}

export interface AiSnapshot {
  version: number;
  job: AiJob | null;
  details: DetailsState | null;
  documentResult: { result: DocumentResult; name: string; savedTo: string | null } | null;
  settingsOpen: boolean;
  autoCheckEnabled: boolean;
  /** Desktop: the embedded Companion Bridge server (null until first queried). */
  bridgeServer: BridgeStatusDto | null;
  /** Web / mobile: the last 测试桥接连接 result (null = never tested since the config changed). */
  bridgeConnection: BridgeConnectionState | null;
}

export type BridgeConnectionState =
  | { state: 'testing' }
  | { state: 'connected'; health: BridgeHealth; presets: AcpPresetDto[] }
  | { state: 'failed'; message: string };

export const FLASH_HOLD_MS = 1400;
export const FLASH_FADE_MS = 600;

const KIND_LABELS: Record<InkBlockKind, string> = copy.blockKinds;

export interface AiControllerOptions {
  store: AppStore;
  images: ImageCache;
  storage: KeyValueStorage | null;
  renderer?: AiImageRenderer;
  fetchFn?: FetchFn;
  /** Clipboard writer (injectable for tests). */
  writeClipboard?: (text: string) => Promise<void>;
  /** Runtime services (Tauri IPC / browser); the browser adapter when omitted. */
  platform?: PlatformAdapter;
  /** Resolved `platform.info()` (resolved before the controller is built). */
  platformInfo?: PlatformInfo;
}

export class AiController {
  readonly store: AppStore;
  readonly settings: AISettingsStore;
  readonly transcriber: AITranscriber;
  readonly checker: AutoChecker;
  readonly platform: PlatformAdapter;
  readonly platformInfo: PlatformInfo;

  private snapshotCache: AiSnapshot | null = null;
  private listeners = new Set<() => void>();
  private version = 0;
  private job: AiJob | null = null;
  private jobController: AbortController | null = null;
  private details: DetailsState | null = null;
  private documentResult: AiSnapshot['documentResult'] = null;
  private settingsOpen = false;
  private flash: FlashState | null = null;
  private lastSignature: string;
  private lastPixels: number;
  private lastUseGroups: boolean;
  private readonly writeClipboard: (text: string) => Promise<void>;
  private disposers: Array<() => void> = [];
  private bridgeServer: BridgeStatusDto | null = null;
  private bridgeConnection: BridgeConnectionState | null = null;
  private lastBridgeKey: string;
  private lastAcpTargets: string;

  constructor(options: AiControllerOptions) {
    const store = options.store;
    this.store = store;
    const engine = store.engine;
    const prompts = engine.aiPrompts();
    this.platform = options.platform ?? createWebAdapter();
    this.platformInfo = options.platformInfo ?? WEB_PLATFORM_INFO;
    const info = this.platformInfo;
    this.settings = new AISettingsStore(
      options.storage,
      { formulaPrompt: prompts.defaultFormula, documentPrompt: prompts.defaultDocument },
      { keychain: info.supportsKeychain ? this.platform : null, acpPresets: info.supportsAcp },
    );
    // 分块方式 lives in both places (the 显示 menu toggle and the settings): the preference wins.
    const mode: SegmentationMode = store.prefs.useAiGroups ? 'aiAssisted' : 'geometric';
    if (this.settings.settings.segmentationMode !== mode) this.settings.update((s) => ({ ...s, segmentationMode: mode }));
    const renderer = options.renderer ?? createCanvasAiRenderer(engine, options.images);
    this.transcriber = new AITranscriber({
      engine,
      settings: () => this.settings.settings,
      renderer,
      fetchFn: options.fetchFn,
      platform: this.platform,
      platformInfo: info,
      apiKey: (id) => this.settings.apiKey(id),
    });
    this.checker = new AutoChecker({
      engine,
      service: this.transcriber,
      renderer,
      layoutOptions: () => ({ useGroups: this.store.prefs.useAiGroups }),
      pageOptions: () => pageOptions(this.settings.settings),
    });
    this.writeClipboard =
      options.writeClipboard ?? ((text) => (typeof navigator !== 'undefined' && navigator.clipboard ? navigator.clipboard.writeText(text) : Promise.reject(new Error('clipboard unavailable'))));
    this.checker.autoRecheck = this.settings.settings.autoRecheck;
    this.lastSignature = checkSignature(this.settings.settings);
    this.lastPixels = this.settings.settings.maxImagePixels;
    this.lastUseGroups = store.prefs.useAiGroups;
    this.lastBridgeKey = bridgeKey(this.settings.settings);
    this.lastAcpTargets = JSON.stringify(activeAcpTargets(this.settings.settings));

    this.checker.onStateChange = (state) => store.setAutoCheckState(state);
    this.checker.onDisplayChange = () => {
      if (this.details && !this.checker.result(this.details.tag)) this.details = null;
      this.changed();
      store.emit(Change.autoCheck);
    };
    store.onCommit = (board, added) => this.checker.boardDidChange(board, added);
    store.onDocumentReplaced = () => {
      this.cancelJob();
      this.details = null;
      this.flash = null;
      this.checker.load(store.board, store.autoCheck);
    };
    this.disposers.push(
      store.subscribe((changes) => {
        if (changes & Change.prefs && store.prefs.useAiGroups !== this.lastUseGroups) {
          this.lastUseGroups = store.prefs.useAiGroups;
          const next: SegmentationMode = this.lastUseGroups ? 'aiAssisted' : 'geometric';
          if (this.settings.settings.segmentationMode !== next) this.settings.update((s) => ({ ...s, segmentationMode: next }));
          this.checker.layoutDidChange();
          this.changed();
        }
      }),
      this.settings.subscribe(() => this.settingsChanged(this.settings.settings)),
    );
    this.checker.load(store.board, store.autoCheck);
    // Desktop: the host's ACP presets (resolved commands, e.g. a local `claude-agent-acp`).
    if (info.supportsAcp) {
      this.platform.acpPresets().then(
        (presets) => this.settings.mergePresets(presets),
        (error) => console.warn('[inkboard] acp_presets failed', error),
      );
    }
  }

  dispose(): void {
    this.cancelJob();
    this.checker.shutdown();
    this.disposers.forEach((d) => d());
    if (this.store.onCommit) this.store.onCommit = null;
    if (this.store.onDocumentReplaced) this.store.onDocumentReplaced = null;
  }

  // MARK: - Observation

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  snapshot = (): AiSnapshot => {
    if (!this.snapshotCache) {
      this.snapshotCache = {
        version: this.version,
        job: this.job,
        details: this.details,
        documentResult: this.documentResult,
        settingsOpen: this.settingsOpen,
        autoCheckEnabled: this.checker.state.enabled,
        bridgeServer: this.bridgeServer,
        bridgeConnection: this.bridgeConnection,
      };
    }
    return this.snapshotCache;
  };

  private changed(): void {
    this.version += 1;
    this.snapshotCache = null;
    for (const listener of this.listeners) listener();
  }

  private settingsChanged(settings: AISettings): void {
    this.checker.autoRecheck = settings.autoRecheck;
    const signature = checkSignature(settings);
    if (signature !== this.lastSignature) {
      this.lastSignature = signature;
      this.checker.settingsDidChange();
    }
    if (settings.maxImagePixels !== this.lastPixels) {
      this.lastPixels = settings.maxImagePixels;
      this.checker.pageOptionsDidChange();
    }
    const useGroups = settings.segmentationMode === 'aiAssisted';
    if (useGroups !== this.store.prefs.useAiGroups) this.store.updatePrefs({ useAiGroups: useGroups });
    const bridge = bridgeKey(settings);
    if (bridge !== this.lastBridgeKey) {
      this.lastBridgeKey = bridge;
      this.bridgeConnection = null;
    }
    const targets = JSON.stringify(activeAcpTargets(settings));
    if (targets !== this.lastAcpTargets) {
      this.lastAcpTargets = targets;
      this.transcriber.pruneBackends();
      // Desktop: stop agent processes no module routes to any more (macOS `pruneACPBackends`).
      if (this.platformInfo.supportsAcp) void this.platform.acpPrune(activeAcpTargets(settings)).catch(() => undefined);
    }
    this.changed();
  }

  // MARK: - Local Companion Bridge

  /** Desktop: refreshes the embedded bridge server's status. */
  async refreshBridgeServer(): Promise<BridgeStatusDto | null> {
    if (!this.platformInfo.supportsBridgeServer) return null;
    try {
      this.bridgeServer = await this.platform.bridgeStatus();
    } catch (error) {
      console.warn('[inkboard] bridge_status failed', error);
    }
    this.changed();
    return this.bridgeServer;
  }

  /** Desktop: starts the bridge with the saved port / LAN choice and the token kept in the keychain. */
  async startBridgeServer(): Promise<BridgeStatusDto | null> {
    if (!this.platformInfo.supportsBridgeServer) return null;
    const { port, lan } = this.settings.settings.bridge;
    try {
      const saved = await this.platform.getSecret(BRIDGE_TOKEN_ACCOUNT).catch(() => null);
      const status = await this.platform.bridgeStart({ port, lan, token: saved || null });
      if (status.token && status.token !== saved) await this.platform.setSecret(BRIDGE_TOKEN_ACCOUNT, status.token).catch(() => undefined);
      this.bridgeServer = status;
      this.store.toast(copy.toasts.bridgeStarted(status.localUrl ?? status.bindAddress ?? ''), 'success');
    } catch (error) {
      this.store.toast(copy.settings.bridge.connectionFailed(errorMessage(error).split('\n')[0]), 'error', 6000);
    }
    this.changed();
    return this.bridgeServer;
  }

  async stopBridgeServer(): Promise<BridgeStatusDto | null> {
    if (!this.platformInfo.supportsBridgeServer) return null;
    try {
      this.bridgeServer = await this.platform.bridgeStop();
      this.store.toast(copy.toasts.bridgeStopped, 'info');
    } catch (error) {
      this.store.toast(copy.settings.bridge.connectionFailed(errorMessage(error).split('\n')[0]), 'error', 6000);
    }
    this.changed();
    return this.bridgeServer;
  }

  /**
   * Web / mobile 测试桥接连接: health + an authenticated call. On success the host's built-in ACP
   * presets join the service list.
   */
  async testBridgeConnection(): Promise<BridgeConnectionState> {
    const client = this.transcriber.bridgeClient();
    if (!client) {
      this.bridgeConnection = { state: 'failed', message: '桥接地址无效，请填写如 http://192.168.1.10:18420 的地址。' };
      this.changed();
      return this.bridgeConnection;
    }
    this.bridgeConnection = { state: 'testing' };
    this.changed();
    const key = this.lastBridgeKey;
    let result: BridgeConnectionState;
    try {
      const { health, presets } = await client.verify();
      result = { state: 'connected', health, presets };
    } catch (error) {
      result = { state: 'failed', message: errorMessage(error).split('\n')[0] };
    }
    if (key !== bridgeKey(this.settings.settings)) return result; // config changed meanwhile
    this.bridgeConnection = result;
    if (result.state === 'connected') {
      this.settings.mergePresets(result.presets);
      this.store.toast(copy.toasts.bridgeConnected, 'success');
    }
    this.changed();
    return result;
  }

  /** ACP services can run here (desktop native client, or the Bridge is enabled). */
  get acpAvailable(): boolean {
    return this.transcriber.acpRoute() !== null;
  }

  // MARK: - Canvas data

  /** Marks shown on the canvas (none while 自动检查 is off). */
  get marks(): readonly AutoCheckMark[] {
    return this.checker.state.enabled ? this.checker.marks : [];
  }

  /** Blocks highlighted while 详情 is open: the block itself and its related blocks. */
  get highlights(): Array<{ tag: string; rect: Rect }> {
    const details = this.details;
    if (!details) return [];
    const check = this.checker.result(details.tag);
    if (!check) return [];
    const tags = [details.tag, ...new Set(check.issues.flatMap((i) => i.related))].filter((t, i, all) => all.indexOf(t) === i);
    return tags.flatMap((tag) => {
      const rect = this.checker.boundsOfTag(tag);
      return rect ? [{ tag, rect }] : [];
    });
  }

  /** The block picked in the menu, outlined and fading out (alpha 0…1), or null when done. */
  flashAt(now: number): { rect: Rect; alpha: number } | null {
    const flash = this.flash;
    if (!flash) return null;
    const t = now - flash.startedAt;
    if (t <= FLASH_HOLD_MS) return { rect: flash.rect, alpha: 1 };
    const alpha = 1 - (t - FLASH_HOLD_MS) / FLASH_FADE_MS;
    if (alpha <= 0) {
      this.flash = null;
      return null;
    }
    return { rect: flash.rect, alpha };
  }

  get isFlashing(): boolean {
    return this.flash !== null;
  }

  // MARK: - Details popover

  openDetails(tag: string, anchor: Rect): void {
    if (!this.checker.result(tag)) return;
    this.details = { tag, anchor };
    this.changed();
    this.store.emit(Change.autoCheck);
  }

  closeDetails(): void {
    if (!this.details) return;
    this.details = null;
    this.changed();
    this.store.emit(Change.autoCheck);
  }

  dismiss(tag: string): void {
    this.checker.dismiss(tag);
    this.closeDetails();
  }

  /** Scrolls to a block and outlines it for ~2 s (menu items, related tags). */
  revealUnit(unit: CheckUnit): void {
    const current = this.checker.unitSharing(unitIds(unit)) ?? unit;
    this.store.reveal(current.bounds);
    this.flash = { rect: current.bounds, startedAt: now() };
    this.changed();
    this.store.emit(Change.autoCheck);
  }

  revealTag(tag: string): void {
    const rect = this.checker.boundsOfTag(tag);
    if (!rect) return;
    this.store.reveal(rect);
    this.flash = { rect, startedAt: now() };
    this.changed();
    this.store.emit(Change.autoCheck);
  }

  /** 第 3 块 · 公式, plus the start of what the AI read (tags are never shown to the user). */
  blockTitle(unit: CheckUnit): { title: string; reading: string } {
    const title = copy.autoCheck.blockTitle(this.checker.position(unit), KIND_LABELS[unit.kind] ?? unit.kind);
    const status = this.checker.status(unit);
    const reading = status.kind === 'unchecked' ? '' : this.checker.result(status.tag)?.reading ?? '';
    const flat = reading.replace(/\s+/g, ' ').trim();
    return { title, reading: flat.length > 24 ? flat.slice(0, 24) + '…' : flat };
  }

  // MARK: - 自动检查

  hasUngroupedInk(): boolean {
    const grouped = new Set(this.store.board.groups.flatMap((g) => g.strokes));
    return this.store.board.strokes.some((s) => !grouped.has(s.id));
  }

  /** The toolbar switch. AI 辅助 分块方式: AI 识别分块 runs first when some ink has no group. */
  toggleAutoCheck(): void {
    if (this.job?.enablingAutoCheck) {
      this.cancelJob();
      return;
    }
    const on = !this.checker.state.enabled;
    if (on && !this.transcriber.isConfigured('check')) {
      this.store.toast(copy.toasts.aiNotConfigured, 'error', 4200);
      this.openSettings();
      return;
    }
    if (on && this.settings.settings.segmentationMode === 'aiAssisted' && this.hasUngroupedInk() && !this.job && this.transcriber.isConfigured('segmentation')) {
      void this.runSegmentation(true);
      return;
    }
    this.checker.setEnabled(on);
    this.changed();
  }

  setAutoCheckEnabled(on: boolean): void {
    if (on !== this.checker.state.enabled) this.toggleAutoCheck();
  }

  setAutoRecheck(on: boolean): void {
    this.settings.update((s) => ({ ...s, autoRecheck: on }));
  }

  checkLatest(): boolean {
    const done = this.checker.checkLatest();
    this.changed();
    return done;
  }

  // MARK: - Jobs (局部转换, 全局转换, 识别分块)

  private startJob(kind: AiJobKind, message: string, enablingAutoCheck = false): AbortSignal | null {
    if (this.job) return null;
    this.jobController = new AbortController();
    this.job = { kind, message, enablingAutoCheck };
    this.changed();
    return this.jobController.signal;
  }

  private updateJob(message: string): void {
    if (!this.job) return;
    this.job = { ...this.job, message };
    this.changed();
  }

  private endJob(signal: AbortSignal): void {
    if (this.jobController?.signal !== signal) return;
    this.job = null;
    this.jobController = null;
    this.changed();
  }

  cancelJob(): void {
    if (!this.job) return;
    this.jobController?.abort();
    this.job = null;
    this.jobController = null;
    this.changed();
  }

  private fail(error: unknown): void {
    if (isCancelled(error)) return;
    if (error instanceof AINotConfiguredError) {
      this.store.toast(copy.toasts.aiNotConfigured, 'error', 4200);
      return;
    }
    if (error instanceof AcpUnavailableError) {
      this.store.toast(error.message, 'error', 6000);
      return;
    }
    this.store.toast(copy.toasts.aiRequestFailed(errorMessage(error).split('\n')[0]), 'error', 6000);
  }

  /** 局部转换: LaTeX of the formula in `rect`, copied to the clipboard. */
  async convertFormula(rect: Rect): Promise<string | null> {
    if (!this.transcriber.isConfigured('formula')) {
      this.store.toast(copy.toasts.aiNotConfigured, 'error', 4200);
      return null;
    }
    const signal = this.startJob('formula', copy.ai.formulaWorking);
    if (!signal) return null;
    try {
      const latex = await this.transcriber.transcribeFormula(this.store.board, rect, signal);
      if (signal.aborted) return null;
      if (latex === null) {
        this.store.toast(copy.toasts.formulaEmptyBox, 'info');
        return null;
      }
      await this.writeClipboard(latex).catch(() => undefined);
      const preview = latex.length > 48 ? latex.slice(0, 48) + '…' : latex;
      this.store.toast(copy.toasts.formulaCopied(preview), 'success', 4200);
      return latex;
    } catch (error) {
      this.fail(error);
      return null;
    } finally {
      this.endJob(signal);
    }
  }

  /** 全局转换: Markdown of the whole board, shown in the result dialog. */
  async convertDocument(): Promise<DocumentResult | null> {
    if (this.store.snapshot().isEmpty) {
      this.store.toast(copy.toasts.emptyExport, 'error');
      return null;
    }
    const signal = this.startJob('document', copy.ai.documentWorking(1, 1));
    if (!signal) return null;
    try {
      const board = { ...this.store.board, ...(this.store.autoCheck ? { autoCheck: this.store.autoCheck } : {}) };
      const result = await this.transcriber.transcribeDocument(board, { useGroups: this.store.prefs.useAiGroups }, {
        signal,
        onProgress: (p) => this.updateJob(copy.ai.documentWorking(p.current, p.total)),
      });
      if (signal.aborted) return null;
      // Desktop: a saved board also gets `<name>.md` next to it (macOS behaviour).
      let savedTo: string | null = null;
      const path = this.store.filePath;
      if (path && this.platformInfo.supportsNativeFiles && result.markdown.trim()) {
        try {
          const saved = await this.platform.saveSiblingMarkdown(path, result.markdown);
          savedTo = saved.path;
          this.store.toast(copy.toasts.markdownSavedSibling(saved.name || fileNameOfPath(saved.path)), 'success');
        } catch (error) {
          this.store.toast(copy.toasts.aiRequestFailed(errorMessage(error).split('\n')[0]), 'error', 6000);
        }
      }
      this.documentResult = { result, name: this.store.docName ?? copy.app.untitledBoard, savedTo };
      if (!savedTo) this.store.toast(copy.toasts.documentConverted, 'success');
      this.changed();
      return result;
    } catch (error) {
      this.fail(error);
      return null;
    } finally {
      this.endJob(signal);
    }
  }

  closeDocumentResult(): void {
    this.documentResult = null;
    this.changed();
  }

  /** The 转换 menu item: 识别分块类型 (本地计算) or AI 识别分块 (AI 辅助). */
  recognizeBlocks(): void {
    if (this.settings.settings.segmentationMode === 'aiAssisted') void this.runSegmentation(false);
    else void this.runLabeling();
  }

  async runLabeling(): Promise<void> {
    if (!this.transcriber.isConfigured('segmentation')) {
      this.store.toast(copy.toasts.aiNotConfigured, 'error', 4200);
      return;
    }
    const signal = this.startJob('labeling', copy.ai.segmentationWorking);
    if (!signal) return;
    try {
      const board = this.store.board;
      const labels = await this.transcriber.labelBlocks(board, { useGroups: this.store.prefs.useAiGroups }, signal);
      if (signal.aborted) return;
      this.store.setLabels(labels);
      this.store.toast(copy.toasts.labelsApplied(labels.length), 'success');
    } catch (error) {
      this.fail(error);
    } finally {
      this.endJob(signal);
    }
  }

  async runSegmentation(enablingAutoCheck: boolean): Promise<void> {
    if (!this.transcriber.isConfigured('segmentation')) {
      this.store.toast(copy.toasts.aiNotConfigured, 'error', 4200);
      return;
    }
    const signal = this.startJob('segmentation', copy.ai.segmentationWorking, enablingAutoCheck);
    if (!signal) return;
    try {
      // AI segmentation always starts from the geometric units (groups replace the old ones).
      const groups = await this.transcriber.segmentBlocks(this.store.board, { useGroups: false }, signal);
      if (signal.aborted) return;
      this.store.setGroups(groups);
      this.store.toast(copy.toasts.groupsApplied(groups.length), 'success');
    } catch (error) {
      if (!isCancelled(error) && !signal.aborted) this.fail(error);
    } finally {
      const cancelled = signal.aborted;
      this.endJob(signal);
      // Cancelled: 自动检查 stays off. Failed: switched on with local segmentation.
      if (enablingAutoCheck && !cancelled) {
        this.checker.setEnabled(true);
        this.changed();
      }
    }
  }

  // MARK: - Settings dialog

  openSettings(): void {
    this.settingsOpen = true;
    this.changed();
  }

  closeSettings(): void {
    this.settingsOpen = false;
    this.changed();
  }
}

/** The Bridge client configuration (a change invalidates the last connection test). */
function bridgeKey(settings: AISettings): string {
  const b = settings.bridge;
  return JSON.stringify([b.enabled, b.url.trim(), b.token.trim(), b.routeOpenAi]);
}

const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
