/**
 * Runtime abstraction shared by the Web / PWA build and the Tauri v2 desktop & mobile shells.
 * Wire DTOs mirror `cross-platform/contracts/STAGE3_CONTRACT.md` §2 verbatim (JSON camelCase), so
 * the same shapes travel over Tauri IPC (`invoke`) and the Local Companion Bridge REST API.
 */
import type { PdfExportOptions } from '../wasm/contract';

// MARK: - Platform

export type PlatformRuntime = 'web' | 'tauri';
export type PlatformOs = 'macos' | 'windows' | 'linux' | 'ios' | 'android' | 'web';

export interface PlatformInfo {
  runtime: PlatformRuntime;
  os: PlatformOs;
  /** iPadOS / Android (Tauri mobile), or a touch-first mobile browser. */
  isMobile: boolean;
  /** Local ACP agents can be spawned by this runtime (Tauri desktop). */
  supportsAcp: boolean;
  /** API keys live in the OS keychain (never in `localStorage`). */
  supportsKeychain: boolean;
  /** This runtime can host the Local Companion Bridge (Tauri desktop). */
  supportsBridgeServer: boolean;
  /** Native open / save dialogs with real file paths (Tauri desktop). */
  supportsNativeFiles: boolean;
}

/** `platform_info` IPC reply (contract §4). */
export interface PlatformInfoDto {
  platform: 'macos' | 'windows' | 'linux' | 'ios' | 'android';
  isMobile: boolean;
  supportsAcp: boolean;
  supportsKeychain: boolean;
  supportsBridgeServer: boolean;
}

// MARK: - Wire DTOs (contract §2)

/** §2.1 — a prompt piece on the wire (the app's internal `PromptPart` uses `base64`). */
export type PromptPart = { type: 'text'; text: string } | { type: 'png'; dataBase64: string };

/** §2.2 */
export interface AcpConfigValue {
  value: string;
  name: string;
}

/** §2.2 */
export interface AcpModelCatalog {
  models: AcpConfigValue[];
  defaultModel?: string | null;
  thoughtLevels?: Record<string, AcpConfigValue[]>;
}

/** §2.3 */
export interface AcpPresetDto {
  id: string;
  name: string;
  command: string;
  arguments: string;
  available: boolean;
  resolvedPath?: string | null;
  isNpx: boolean;
}

/** §2.4 */
export interface AcpTargetRequest {
  command: string;
  arguments: string;
}

export interface AcpSendRequest extends AcpTargetRequest {
  model: string;
  thoughtLevel: string;
  parts: PromptPart[];
}

export interface AcpConversationOpenRequest extends AcpTargetRequest {
  model: string;
  thoughtLevel: string;
}

export interface AcpConversationSendRequest {
  conversationId: string;
  parts: PromptPart[];
}

/** §2.5 */
export interface OpenAiProxyRequest {
  baseUrl: string;
  path: string;
  method: 'GET' | 'POST';
  apiKey?: string | null;
  body?: unknown;
}

/** §2.5 — always delivered as HTTP 200 by the Bridge; `status` is the upstream status. */
export interface OpenAiProxyResponse {
  status: number;
  contentType?: string | null;
  body: string;
}

/** §2.6 */
export interface BridgeStartRequest {
  port: number;
  lan: boolean;
  token: string | null;
}

export interface BridgeStatusDto {
  running: boolean;
  bindAddress?: string | null;
  localUrl?: string | null;
  lanUrls: string[];
  lanEnabled: boolean;
  token?: string | null;
}

// MARK: - Files (contract §4)

export interface NativeFile {
  /** Absolute path on desktop; "" in the browser. */
  path: string;
  name: string;
  content: string;
  /** Browser File System Access handle ("保存" rewrites the same file), when available. */
  handle?: unknown;
}

export interface SavedFile {
  path: string;
  name: string;
  handle?: unknown;
}

export interface SaveBoardOptions {
  /** Existing file path (desktop) — written in place unless `saveAs`. */
  path?: string | null;
  /** Existing browser handle — written in place unless `saveAs`. */
  handle?: unknown;
  suggestedName: string;
  content: string;
  saveAs: boolean;
}

export interface SaveBinaryOptions {
  suggestedName: string;
  filterName: string;
  extensions: string[];
  bytes: Uint8Array;
  mimeType: string;
}

export interface SaveTextOptions {
  suggestedName: string;
  filterName: string;
  extensions: string[];
  content: string;
  mimeType: string;
}

export type MenuAction =
  | 'new'
  | 'open'
  | 'save'
  | 'save-as'
  | 'export-png'
  | 'export-pdf'
  | 'settings'
  | 'toggle-grid'
  | 'toggle-blocks'
  | 'formula'
  | 'document'
  | 'segment'
  | 'toggle-autocheck'
  | 'shortcuts';

export const MENU_ACTIONS: readonly MenuAction[] = [
  'new',
  'open',
  'save',
  'save-as',
  'export-png',
  'export-pdf',
  'settings',
  'toggle-grid',
  'toggle-blocks',
  'formula',
  'document',
  'segment',
  'toggle-autocheck',
  'shortcuts',
];

export interface PlatformEventHandlers {
  /** `sumink://open-file` — a `.sumink` or legacy `.inkboard` opened from Finder / Explorer while running. */
  openFile?(path: string): void;
  /** `sumink://menu-action` — a native menu command. */
  menuAction?(action: MenuAction): void;
}

export const OPEN_FILE_EVENT = 'sumink://open-file';
export const MENU_ACTION_EVENT = 'sumink://menu-action';

// MARK: - Adapter

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface PlatformAdapter {
  info(): Promise<PlatformInfo>;

  // Secrets (Tauri → OS keychain; Web → localStorage fallback).
  getSecret(account: string): Promise<string | null>;
  setSecret(account: string, secret: string): Promise<void>;
  deleteSecret(account: string): Promise<void>;

  /** One OpenAI-compatible HTTP call, returned as the contract envelope (never throws on 4xx/5xx). */
  openAiRequest(request: OpenAiProxyRequest, fetchFn?: FetchLike): Promise<OpenAiProxyResponse>;

  // ACP (desktop only).
  acpPresets(): Promise<AcpPresetDto[]>;
  acpCatalog(target: AcpTargetRequest): Promise<AcpModelCatalog>;
  acpSend(request: AcpSendRequest): Promise<string>;
  acpConversationOpen(request: AcpConversationOpenRequest): Promise<string>;
  acpConversationSend(request: AcpConversationSendRequest): Promise<string>;
  acpConversationClose(conversationId: string): Promise<void>;
  acpPrune(active: AcpTargetRequest[]): Promise<void>;

  // Local Companion Bridge server (desktop only).
  bridgeStatus(): Promise<BridgeStatusDto>;
  bridgeStart(request: BridgeStartRequest): Promise<BridgeStatusDto>;
  bridgeStop(): Promise<BridgeStatusDto>;

  // Files.
  openBoardFile(): Promise<NativeFile | null>;
  readBoardPath(path: string): Promise<NativeFile>;
  saveBoardFile(options: SaveBoardOptions): Promise<SavedFile | null>;
  saveSiblingMarkdown(boardPath: string, content: string): Promise<SavedFile>;
  saveTextFile(options: SaveTextOptions): Promise<SavedFile | null>;
  saveBinaryFile(options: SaveBinaryOptions): Promise<SavedFile | null>;
  exportPdfNative(boardJson: string, options?: PdfExportOptions): Promise<Uint8Array | null>;
  takePendingOpenFiles(): Promise<string[]>;
  subscribeEvents(handlers: PlatformEventHandlers): () => void;
}

/** Thrown by an adapter for a capability its runtime does not have (e.g. ACP in a browser). */
export class PlatformUnsupportedError extends Error {
  constructor(readonly capability: string) {
    super(`当前运行环境不支持：${capability}`);
    this.name = 'PlatformUnsupportedError';
  }
}

/** Keychain account of a service's API key (macOS `APIKeychain`: `provider:<providerID>`). */
export const providerSecretAccount = (providerId: string): string => `provider:${providerId}`;
/** Keychain account of the desktop Bridge's Bearer token (kept so paired devices survive restarts). */
export const BRIDGE_TOKEN_ACCOUNT = 'bridge:token';

/** Board file name for a path ("/a/b/notes.sumink" → "notes.sumink"). */
export function fileNameOfPath(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] || path;
}
