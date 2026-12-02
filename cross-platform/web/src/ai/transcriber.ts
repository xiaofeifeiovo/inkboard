/**
 * Sends the four AI modules' requests to their configured service (macOS `AITranscriber`):
 * 局部转换 (formula crop → LaTeX), 全局转换 (pages → Markdown, reusing unchanged fixed-page
 * transcriptions of 自动检查), 识别分块类型 / AI 识别分块 (tagged pages → labels / groups), and the
 * 自动检查 service. Settings are resolved per request, so each module can use its own service:
 *
 * - OpenAI-compatible API — `fetch` in a browser (optional CORS proxy), the Tauri
 *   `openai_http_request` IPC on the desktop (no CORS), or the Companion Bridge's
 *   `/v1/openai/proxy` when 「同时通过桥接转发 OpenAI API」 is on.
 * - ACP agent — the desktop's native ACP client over IPC, or the desktop's agents through the
 *   Companion Bridge from Web / PWA / iPadOS / Android.
 *
 * Backends are pooled per connection (and rebuilt when it changes).
 */
import type { BlockGroupRecord, BlockLabelRecord, BoardState, InkEngineApi, LayoutOptions, LabelingUnit, PageOptions, Rect } from '../wasm/contract';
import { geometryView, type Board } from '../model/board';
import { WEB_PLATFORM_INFO } from '../platform';
import type { PlatformAdapter, PlatformInfo } from '../platform/types';
import { copy } from '../ui/copy';
import { AcpBackend, bridgeAcpTransport, nativeAcpTransport, type AcpTransport } from './acp';
import { BridgeClient, normalizeBridgeUrl } from './bridgeClient';
import { OpenAICompatibleClient, type FetchFn, type OpenAiEnvelopeTransport } from './openai';
import { pageCaption } from './prompts';
import type { AiImageRenderer } from './render';
import {
  FORMULA_MAX_PIXELS,
  connectionKey,
  isRouteConfigured,
  normalizeBaseUrl,
  pageOptions,
  providerById,
  type AIProvider,
  type AISettings,
} from './settings';
import {
  CancelledError,
  pngPart,
  textPart,
  type AIModule,
  type AutoCheckService,
  type ModelBackend,
  type ModelCatalog,
  type ModelConversation,
  type PromptPart,
} from './types';

export class AINotConfiguredError extends Error {
  constructor(readonly module: AIModule) {
    super(copy.toasts.aiNotConfigured);
    this.name = 'AINotConfiguredError';
  }
}

/** An ACP service was chosen where no agent can run (a browser without the Companion Bridge). */
export class AcpUnavailableError extends Error {
  constructor() {
    super(copy.settings.providers.acpUnavailableWebHint);
    this.name = 'AcpUnavailableError';
  }
}

export interface TranscriberOptions {
  engine: InkEngineApi;
  settings: () => AISettings;
  renderer: AiImageRenderer;
  fetchFn?: FetchFn;
  /** Runtime services (Tauri IPC); the browser adapter when omitted. */
  platform?: PlatformAdapter | null;
  platformInfo?: PlatformInfo;
  /** API key of a service (desktop: lazily from the keychain); `provider.apiKey` when omitted. */
  apiKey?: (providerId: string) => Promise<string>;
}

export interface DocumentProgress {
  phase: 'rendering' | 'sending';
  /** 1-based page being rendered, or the page count while sending. */
  current: number;
  total: number;
}

export interface DocumentResult {
  markdown: string;
  /** Leading fixed pages whose 自动检查 transcription was reused (not sent again). */
  reusedFixedPages: number;
  /** Reused pages + pages sent. */
  totalPages: number;
}

export interface LabelingRequest {
  units: LabelingUnit[];
  parts: PromptPart[];
}

interface Resolved {
  backend: ModelBackend;
  model: string;
  thoughtLevel: string;
}

/** How ACP calls reach an agent here: the desktop's native client, the Bridge, or nowhere. */
export type AcpRoute = 'native' | 'bridge' | null;

/** The fields of a service a connection test needs (Stage 2 callers pass only the URL fields). */
export type ProviderConnection = Pick<AIProvider, 'baseUrl' | 'apiKey' | 'corsProxy'> & Partial<AIProvider>;

export class AITranscriber implements AutoCheckService {
  readonly engine: InkEngineApi;
  private readonly settings: () => AISettings;
  private readonly renderer: AiImageRenderer;
  private readonly fetchFn: FetchFn | undefined;
  private readonly platform: PlatformAdapter | null;
  private readonly platformInfo: PlatformInfo;
  private readonly apiKeyFn: ((providerId: string) => Promise<string>) | null;
  private readonly backends = new Map<string, ModelBackend>();
  private bridge: { key: string; client: BridgeClient } | null = null;

  constructor(options: TranscriberOptions) {
    this.engine = options.engine;
    this.settings = options.settings;
    this.renderer = options.renderer;
    this.fetchFn = options.fetchFn;
    this.platform = options.platform ?? null;
    this.platformInfo = options.platformInfo ?? WEB_PLATFORM_INFO;
    this.apiKeyFn = options.apiKey ?? null;
  }

  // MARK: - Routing

  /** ACP route of this runtime (desktop native client, else an enabled Companion Bridge). */
  acpRoute(): AcpRoute {
    if (this.platformInfo.supportsAcp && this.platform) return 'native';
    const bridge = this.settings().bridge;
    if (bridge.enabled && normalizeBridgeUrl(bridge.url)) return 'bridge';
    return null;
  }

  /** The Companion Bridge client for the current settings (null when disabled). */
  bridgeClient(): BridgeClient | null {
    const bridge = this.settings().bridge;
    if (!bridge.enabled || !normalizeBridgeUrl(bridge.url)) return null;
    const key = JSON.stringify([normalizeBridgeUrl(bridge.url), bridge.token.trim()]);
    if (this.bridge?.key !== key) this.bridge = { key, client: new BridgeClient({ url: bridge.url, token: bridge.token, fetchFn: this.fetchFn }) };
    return this.bridge.client;
  }

  /** CORS-free OpenAI route: Tauri IPC, or the Bridge when it forwards OpenAI; null = `fetch`. */
  private openAiEnvelope(): { key: string; transport: OpenAiEnvelopeTransport } | null {
    const platform = this.platform;
    if (this.platformInfo.runtime === 'tauri' && platform) return { key: 'ipc', transport: (request) => platform.openAiRequest(request) };
    const bridge = this.settings().bridge;
    const client = bridge.routeOpenAi ? this.bridgeClient() : null;
    if (client) return { key: 'bridge:' + this.bridge!.key, transport: (request, signal) => client.openAiProxy(request, signal) };
    return null;
  }

  /** True when OpenAI-compatible requests skip the browser's CORS checks. */
  get openAiBypassesCors(): boolean {
    return this.openAiEnvelope() !== null;
  }

  private acpTransport(): { key: string; transport: AcpTransport } {
    const route = this.acpRoute();
    if (route === 'native') return { key: 'native', transport: nativeAcpTransport(this.platform!) };
    const client = route === 'bridge' ? this.bridgeClient() : null;
    if (!client) throw new AcpUnavailableError();
    return { key: 'bridge:' + this.bridge!.key, transport: bridgeAcpTransport(client) };
  }

  /** The pooled backend of a service (rebuilt when its connection, key or route changes). */
  backendFor(provider: ProviderConnection, apiKey = provider.apiKey): ModelBackend {
    if (provider.kind === 'acp') {
      const { key: via, transport } = this.acpTransport();
      const target = { command: provider.command ?? '', arguments: provider.arguments ?? '' };
      const key = JSON.stringify(['acp', target.command.trim(), target.arguments.trim(), via]);
      let backend = this.backends.get(key);
      if (!backend) {
        backend = new AcpBackend(target, transport);
        this.backends.set(key, backend);
      }
      return backend;
    }
    const envelope = this.openAiEnvelope();
    const key = JSON.stringify(['openAI', normalizeBaseUrl(provider.baseUrl) ?? provider.baseUrl, apiKey, envelope ? '' : provider.corsProxy, envelope?.key ?? 'fetch']);
    let backend = this.backends.get(key);
    if (!backend) {
      backend = new OpenAICompatibleClient({
        baseUrl: provider.baseUrl,
        apiKey,
        corsProxy: provider.corsProxy,
        fetchFn: this.fetchFn,
        envelope: envelope?.transport,
      });
      this.backends.set(key, backend);
    }
    return backend;
  }

  /** Stage 2 name: the OpenAI-compatible client of a service. */
  clientFor(provider: ProviderConnection): ModelBackend {
    return this.backendFor({ ...provider, kind: 'openAI' });
  }

  private async keyFor(provider: ProviderConnection): Promise<string> {
    if (provider.kind === 'acp') return '';
    if (provider.id && this.apiKeyFn) return this.apiKeyFn(provider.id);
    return provider.apiKey;
  }

  /** 测试连接并获取模型 / 刷新模型. */
  async fetchModels(provider: ProviderConnection, signal?: AbortSignal): Promise<ModelCatalog> {
    const apiKey = await this.keyFor(provider);
    return this.backendFor(provider, apiKey).fetchModels(signal);
  }

  isConfigured(module: AIModule): boolean {
    const settings = this.settings();
    if (!isRouteConfigured(settings, module)) return false;
    const provider = providerById(settings, settings.routes[module].providerId);
    return provider?.kind !== 'acp' || this.acpRoute() !== null;
  }

  /** Backends of services no module uses any more are dropped (ACP processes: see `acp_prune`). */
  pruneBackends(): void {
    const settings = this.settings();
    const keep = new Set(settings.providers.map(connectionKey));
    for (const [key, backend] of this.backends) {
      const parsed = JSON.parse(key) as string[];
      const connection = backend.kind === 'acp' ? JSON.stringify(['acp', parsed[1], parsed[2]]) : JSON.stringify(['openAI', parsed[1]]);
      if (!keep.has(connection)) this.backends.delete(key);
    }
  }

  private async resolve(module: AIModule): Promise<Resolved> {
    const settings = this.settings();
    const route = settings.routes[module];
    const provider = providerById(settings, route.providerId);
    if (!provider || !isRouteConfigured(settings, module)) throw new AINotConfiguredError(module);
    const apiKey = await this.keyFor(provider);
    return { backend: this.backendFor(provider, apiKey), model: route.model.trim(), thoughtLevel: route.thoughtLevel };
  }

  /** Throws `AINotConfiguredError` / `AcpUnavailableError` before any rendering work. */
  private ensureReady(module: AIModule): void {
    const settings = this.settings();
    const route = settings.routes[module];
    const provider = providerById(settings, route.providerId);
    if (!provider || !isRouteConfigured(settings, module)) throw new AINotConfiguredError(module);
    if (provider.kind === 'acp' && this.acpRoute() === null) throw new AcpUnavailableError();
  }

  private async send(module: AIModule, parts: PromptPart[], signal?: AbortSignal): Promise<string> {
    const r = await this.resolve(module);
    return r.backend.send(parts, { model: r.model, thoughtLevel: r.thoughtLevel, signal });
  }

  // MARK: - 局部转换

  /** LaTeX (no delimiters) for the handwriting in `rect`; null when the box holds no ink. */
  async transcribeFormula(board: Board, rect: Rect, signal?: AbortSignal): Promise<string | null> {
    this.ensureReady('formula');
    const image = await this.renderer.formulaCrop(board, rect, FORMULA_MAX_PIXELS);
    if (!image) return null;
    checkAborted(signal);
    const reply = await this.send('formula', [textPart(this.settings().formulaPrompt), pngPart(image.base64)], signal);
    return this.engine.cleanLatex(reply);
  }

  // MARK: - 全局转换

  /**
   * Markdown for the whole board. Fixed pages of 自动检查 that are unchanged, from the first page
   * on, are not sent again: their transcription is reused (without block comments); only the rest
   * is rendered and sent, all pages in one request (macOS `conversionPlan`).
   */
  async transcribeDocument(
    board: BoardState,
    layoutOptions: LayoutOptions,
    options: { signal?: AbortSignal; onProgress?: (progress: DocumentProgress) => void } = {},
  ): Promise<DocumentResult> {
    const settings = this.settings();
    const pageOpts = pageOptions(settings);
    const fixed = board.autoCheck?.pages ?? [];
    const blocks = this.engine.analyzeLayout(geometryView(board), layoutOptions).blocks;
    let count = 0;
    while (
      count < fixed.length &&
      fixed[count].markdown.trim() !== '' &&
      !this.engine.autoCheckIsFixedPageModified(fixed[count], count, blocks, fixed)
    ) {
      count += 1;
    }
    const reused = fixed
      .slice(0, count)
      .map((p) => this.engine.stripBlockComments(p.markdown).trim())
      .filter((m) => m !== '')
      .join('\n\n');
    const reusedText = reused ? reused + '\n' : '';
    const pages = this.engine.autoCheckOpenPages(blocks, fixed.slice(0, count), pageOpts);
    if (pages.length === 0) return { markdown: reusedText, reusedFixedPages: count, totalPages: count };

    this.ensureReady('document');
    const images: string[] = [];
    for (let i = 0; i < pages.length; i++) {
      options.onProgress?.({ phase: 'rendering', current: i + 1, total: pages.length });
      const image = await this.renderer.documentPage(board, pages[i], pageOpts.maxSide ?? settings.maxImagePixels);
      checkAborted(options.signal);
      if (image) images.push(image.base64);
    }
    if (images.length === 0) return { markdown: reusedText, reusedFixedPages: count, totalPages: count };
    const parts: PromptPart[] = [textPart(settings.documentPrompt)];
    images.forEach((image, i) => parts.push(textPart(pageCaption(i, images.length)), pngPart(image)));
    options.onProgress?.({ phase: 'sending', current: images.length, total: images.length });
    const converted = this.engine.cleanMarkdown(await this.send('document', parts, options.signal));
    return {
      markdown: reusedText ? reusedText + '\n' + converted : converted,
      reusedFixedPages: count,
      totalPages: count + images.length,
    };
  }

  // MARK: - 识别分块类型 / AI 识别分块

  /** The tagged pages (`BlockLabeling.request`): units in reading order, pages with room for tags. */
  async labelingRequest(board: Board, layoutOptions: LayoutOptions, prompt: string, signal?: AbortSignal): Promise<LabelingRequest> {
    const settings = this.settings();
    const options: PageOptions = { ...pageOptions(settings) };
    options.padding = Math.max(options.padding ?? 24, 40); // room for the tags left of the lines
    const blocks = this.engine.analyzeLayout(geometryView(board), layoutOptions).blocks;
    const units = this.engine.labelingUnits(blocks);
    if (units.length === 0) return { units, parts: [] };
    const pages = this.engine.assemblePages(blocks, options);
    const images = await this.renderer.labelingPages(board, units, pages, options.maxSide ?? settings.maxImagePixels);
    checkAborted(signal);
    const parts: PromptPart[] = [textPart(prompt)];
    images.forEach((image, i) => parts.push(textPart(pageCaption(i, images.length)), pngPart(image.base64)));
    return { units, parts };
  }

  /** 识别分块类型: a type for every line / drawing, keyed by its strokes (`Board.labels`). */
  async labelBlocks(board: Board, layoutOptions: LayoutOptions, signal?: AbortSignal): Promise<BlockLabelRecord[]> {
    this.ensureReady('segmentation');
    const request = await this.labelingRequest(board, layoutOptions, this.engine.aiPrompts().blockLabeling, signal);
    if (request.units.length === 0) return [];
    const reply = await this.send('segmentation', request.parts, signal);
    return this.engine.parseBlockLabels(reply, request.units);
  }

  /** AI 识别分块: units grouped into blocks with kinds (`Board.groups`). */
  async segmentBlocks(board: Board, layoutOptions: LayoutOptions, signal?: AbortSignal): Promise<BlockGroupRecord[]> {
    this.ensureReady('segmentation');
    const request = await this.labelingRequest(board, layoutOptions, this.engine.aiPrompts().blockSegmentation, signal);
    if (request.units.length === 0) return [];
    const reply = await this.send('segmentation', request.parts, signal);
    return this.engine.parseBlockSegmentation(reply, request.units);
  }

  // MARK: - 自动检查 (AutoCheckService)

  async openCheckConversation(signal?: AbortSignal): Promise<ModelConversation> {
    this.ensureReady('check');
    const r = await this.resolve('check');
    return r.backend.openConversation({ model: r.model, thoughtLevel: r.thoughtLevel, signal });
  }

  sendCheckRequest(parts: PromptPart[], signal?: AbortSignal): Promise<string> {
    return this.send('check', parts, signal);
  }

  documentPrompt(): string {
    return this.settings().documentPrompt;
  }
}

function checkAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new CancelledError();
}
