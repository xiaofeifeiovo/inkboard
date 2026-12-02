/**
 * Tauri v2 adapter (desktop: macOS / Windows / Linux; mobile: iPadOS / Android). Talks to the Rust
 * side through the IPC command names of STAGE3_CONTRACT §4.
 *
 * No `@tauri-apps/api` dependency: a tiny typed helper over `window.__TAURI_INTERNALS__` (the same
 * primitives `@tauri-apps/api/core#invoke` and `@tauri-apps/api/event#listen` use) keeps the Web
 * build free of Tauri code paths and avoids the tauri-cli JS ↔ Rust version-match check.
 *
 * Mobile shells have no native dialogs or keychain in the contract, so those calls fall back to the
 * web adapter (Web Share sheet, `localStorage`).
 */
import type { PdfExportOptions } from '../wasm/contract';
import {
  MENU_ACTION_EVENT,
  MENU_ACTIONS,
  OPEN_FILE_EVENT,
  type AcpConversationOpenRequest,
  type AcpConversationSendRequest,
  type AcpModelCatalog,
  type AcpPresetDto,
  type AcpSendRequest,
  type AcpTargetRequest,
  type BridgeStartRequest,
  type BridgeStatusDto,
  type MenuAction,
  type NativeFile,
  type OpenAiProxyRequest,
  type OpenAiProxyResponse,
  type PlatformAdapter,
  type PlatformEventHandlers,
  type PlatformInfo,
  type PlatformInfoDto,
  type SaveBinaryOptions,
  type SaveBoardOptions,
  type SavedFile,
  type SaveTextOptions,
} from './types';

// MARK: - IPC helper

export interface TauriIpc {
  invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>;
  /** Subscribes to an app-wide event; resolves with an unlisten function. */
  listen<T>(event: string, handler: (payload: T) => void): Promise<() => void>;
}

interface TauriInternals {
  invoke(command: string, args?: Record<string, unknown>, options?: unknown): Promise<unknown>;
  transformCallback(callback: (message: unknown) => void, once?: boolean): number;
  unregisterCallback?(id: number): void;
}

interface TauriWindow {
  __TAURI_INTERNALS__?: TauriInternals;
  __TAURI_EVENT_PLUGIN_INTERNALS__?: { unregisterListener?(event: string, eventId: number): void };
}

const tauriWindow = (): TauriWindow | null => (typeof window === 'undefined' ? null : (window as unknown as TauriWindow));

/** True inside a Tauri v2 webview (desktop or mobile). */
export function isTauriRuntime(): boolean {
  const w = tauriWindow();
  return !!w && '__TAURI_INTERNALS__' in w && !!w.__TAURI_INTERNALS__;
}

/** The IPC bridge of the current webview (throws outside Tauri). */
export function internalsIpc(): TauriIpc {
  const w = tauriWindow();
  const internals = w?.__TAURI_INTERNALS__;
  if (!w || !internals) throw new Error('Tauri runtime not available');
  return {
    invoke: <T>(command: string, args?: Record<string, unknown>) => internals.invoke(command, args ?? {}) as Promise<T>,
    async listen<T>(event: string, handler: (payload: T) => void) {
      const callbackId = internals.transformCallback((message) => handler((message as { payload: T }).payload));
      const eventId = (await internals.invoke('plugin:event|listen', { event, target: { kind: 'Any' }, handler: callbackId })) as number;
      return () => {
        w.__TAURI_EVENT_PLUGIN_INTERNALS__?.unregisterListener?.(event, eventId);
        void internals.invoke('plugin:event|unlisten', { event, eventId }).catch(() => undefined);
      };
    },
  };
}

// MARK: - Adapter

const INKBOARD_FILTER = { filterName: 'Inkboard', extensions: ['inkboard'] };

function isMenuAction(value: unknown): value is MenuAction {
  return typeof value === 'string' && (MENU_ACTIONS as readonly string[]).includes(value);
}

export interface TauriAdapterOptions {
  ipc?: TauriIpc;
  /** Used for what a mobile shell has no native command for (dialogs, keychain). */
  fallback: PlatformAdapter;
}

export function createTauriAdapter(options: TauriAdapterOptions): PlatformAdapter {
  const ipc = options.ipc ?? internalsIpc();
  const web = options.fallback;
  let infoPromise: Promise<PlatformInfo> | null = null;

  const info = (): Promise<PlatformInfo> => {
    if (!infoPromise) {
      infoPromise = ipc.invoke<PlatformInfoDto>('platform_info').then(
        (dto): PlatformInfo => ({
          runtime: 'tauri',
          os: dto.platform,
          isMobile: dto.isMobile,
          supportsAcp: dto.supportsAcp,
          supportsKeychain: dto.supportsKeychain,
          supportsBridgeServer: dto.supportsBridgeServer,
          supportsNativeFiles: !dto.isMobile,
        }),
      );
      infoPromise.catch(() => {
        infoPromise = null;
      });
    }
    return infoPromise;
  };
  const keychain = async () => (await info()).supportsKeychain;
  const nativeFiles = async () => (await info()).supportsNativeFiles;
  const toBytes = (value: number[] | Uint8Array | null): Uint8Array | null =>
    value === null || value === undefined ? null : value instanceof Uint8Array ? value : Uint8Array.from(value);

  return {
    info,

    async getSecret(account) {
      if (!(await keychain())) return web.getSecret(account);
      return (await ipc.invoke<string | null>('keychain_get', { account })) ?? null;
    },
    async setSecret(account, secret) {
      if (!(await keychain())) return web.setSecret(account, secret);
      await ipc.invoke<void>('keychain_set', { account, secret });
    },
    async deleteSecret(account) {
      if (!(await keychain())) return web.deleteSecret(account);
      await ipc.invoke<void>('keychain_delete', { account });
    },

    openAiRequest: (request: OpenAiProxyRequest) => ipc.invoke<OpenAiProxyResponse>('openai_http_request', { request }),

    acpPresets: () => ipc.invoke<AcpPresetDto[]>('acp_presets'),
    acpCatalog: (request: AcpTargetRequest) => ipc.invoke<AcpModelCatalog>('acp_catalog', { request }),
    acpSend: (request: AcpSendRequest) => ipc.invoke<string>('acp_send', { request }),
    acpConversationOpen: (request: AcpConversationOpenRequest) => ipc.invoke<string>('acp_conversation_open', { request }),
    acpConversationSend: (request: AcpConversationSendRequest) => ipc.invoke<string>('acp_conversation_send', { request }),
    acpConversationClose: (conversationId: string) => ipc.invoke<void>('acp_conversation_close', { conversationId }),
    acpPrune: (active: AcpTargetRequest[]) => ipc.invoke<void>('acp_prune', { active }),

    bridgeStatus: () => ipc.invoke<BridgeStatusDto>('bridge_status'),
    bridgeStart: (request: BridgeStartRequest) => ipc.invoke<BridgeStatusDto>('bridge_start', { request }),
    bridgeStop: () => ipc.invoke<BridgeStatusDto>('bridge_stop'),

    async openBoardFile() {
      if (!(await nativeFiles())) return web.openBoardFile();
      return ipc.invoke<NativeFile | null>('file_open_dialog');
    },
    async readBoardPath(path) {
      return ipc.invoke<NativeFile>('file_read_path', { path });
    },
    async saveBoardFile(opts: SaveBoardOptions) {
      if (!(await nativeFiles())) return web.saveBoardFile(opts);
      const suggestedName = opts.suggestedName.toLowerCase().endsWith('.inkboard') ? opts.suggestedName : `${opts.suggestedName}.inkboard`;
      return ipc.invoke<SavedFile | null>('file_save_text', {
        path: opts.saveAs ? null : opts.path ?? null,
        suggestedName,
        ...INKBOARD_FILTER,
        content: opts.content,
      });
    },
    saveSiblingMarkdown: (boardPath: string, content: string) => ipc.invoke<SavedFile>('file_save_sibling_markdown', { boardPath, content }),
    async saveTextFile(opts: SaveTextOptions) {
      if (!(await nativeFiles())) return web.saveTextFile(opts);
      return ipc.invoke<SavedFile | null>('file_save_text', {
        path: null,
        suggestedName: opts.suggestedName,
        filterName: opts.filterName,
        extensions: opts.extensions,
        content: opts.content,
      });
    },
    async saveBinaryFile(opts: SaveBinaryOptions) {
      if (!(await nativeFiles())) return web.saveBinaryFile(opts);
      return ipc.invoke<SavedFile | null>('file_save_bytes', {
        suggestedName: opts.suggestedName,
        filterName: opts.filterName,
        extensions: opts.extensions,
        bytes: Array.from(opts.bytes),
      });
    },
    async exportPdfNative(boardJson: string, options?: PdfExportOptions) {
      return toBytes(await ipc.invoke<number[] | null>('export_pdf_native', { boardJson, options: options ?? null }));
    },
    takePendingOpenFiles: () => ipc.invoke<string[]>('take_pending_open_files'),

    subscribeEvents(handlers: PlatformEventHandlers) {
      let disposed = false;
      const unlisteners: Array<() => void> = [];
      const add = (pending: Promise<() => void>) =>
        pending.then(
          (off) => (disposed ? off() : unlisteners.push(off)),
          (error) => console.warn('[inkboard] tauri listen failed', error),
        );
      if (handlers.openFile) {
        const onOpen = handlers.openFile;
        add(ipc.listen<{ path?: unknown }>(OPEN_FILE_EVENT, (payload) => typeof payload?.path === 'string' && onOpen(payload.path)));
      }
      if (handlers.menuAction) {
        const onMenu = handlers.menuAction;
        add(ipc.listen<{ action?: unknown }>(MENU_ACTION_EVENT, (payload) => isMenuAction(payload?.action) && onMenu(payload.action)));
      }
      return () => {
        disposed = true;
        unlisteners.splice(0).forEach((off) => off());
      };
    },
  };
}
