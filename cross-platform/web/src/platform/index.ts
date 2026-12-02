/**
 * The runtime's `PlatformAdapter`: Tauri v2 (desktop / mobile) when the webview exposes
 * `__TAURI_INTERNALS__`, else the browser adapter. Tests (and previews) override it with
 * `setPlatformAdapter`.
 */
import { createTauriAdapter, isTauriRuntime } from './tauriAdapter';
import type { PlatformAdapter, PlatformInfo } from './types';
import { createWebAdapter } from './webAdapter';

export * from './types';
export { createTauriAdapter, isTauriRuntime, internalsIpc, type TauriIpc } from './tauriAdapter';
export { createWebAdapter, detectMobileOs, type WebEnvironment } from './webAdapter';

let override: PlatformAdapter | null = null;
let cached: PlatformAdapter | null = null;

export function createPlatformAdapter(): PlatformAdapter {
  const web = createWebAdapter();
  return isTauriRuntime() ? createTauriAdapter({ fallback: web }) : web;
}

/** The adapter for this page load. */
export function platform(): PlatformAdapter {
  if (override) return override;
  if (!cached) cached = createPlatformAdapter();
  return cached;
}

/** Dependency injection for tests; `null` restores auto-detection. */
export function setPlatformAdapter(adapter: PlatformAdapter | null): void {
  override = adapter;
  cached = null;
}

/** What a plain browser offers — the default until `info()` resolves (and on failure). */
export const WEB_PLATFORM_INFO: PlatformInfo = {
  runtime: 'web',
  os: 'web',
  isMobile: false,
  supportsAcp: false,
  supportsKeychain: false,
  supportsBridgeServer: false,
  supportsNativeFiles: false,
};

/** `info()` that never rejects (a broken IPC falls back to browser capabilities). */
export async function resolvePlatformInfo(adapter: PlatformAdapter = platform()): Promise<PlatformInfo> {
  try {
    return await adapter.info();
  } catch (error) {
    console.warn('[inkboard] platform_info failed', error);
    return WEB_PLATFORM_INFO;
  }
}
