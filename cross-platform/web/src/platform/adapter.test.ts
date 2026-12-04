import { afterEach, describe, expect, it } from 'vitest';
import { AISettingsStore, CONFIG_KEY } from '../ai/settings';
import { baseName, isBoardFileName, normalizeSuminkFileName } from '../model/fileIO';
import { createPlatformAdapter, platform, resolvePlatformInfo, setPlatformAdapter, WEB_PLATFORM_INFO } from './index';
import { createTauriAdapter, internalsIpc, isTauriRuntime, type TauriIpc } from './tauriAdapter';
import { MENU_ACTION_EVENT, OPEN_FILE_EVENT, type MenuAction, type PlatformInfoDto } from './types';
import { SECRET_PREFIX, createWebAdapter, detectMobileOs, type WebEnvironment } from './webAdapter';

class MemoryKV {
  map = new Map<string, string>();
  getItem(key: string) {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    this.map.set(key, value);
  }
  removeItem(key: string) {
    this.map.delete(key);
  }
}

const desktopInfo: PlatformInfoDto = { platform: 'macos', isMobile: false, supportsAcp: true, supportsKeychain: true, supportsBridgeServer: true };
const mobileInfo: PlatformInfoDto = { platform: 'android', isMobile: true, supportsAcp: false, supportsKeychain: false, supportsBridgeServer: false };

/** Scripted Tauri IPC: records every `invoke` and lets tests emit window events. */
function fakeIpc(info: PlatformInfoDto = desktopInfo, replies: Record<string, (args: any) => unknown> = {}) {
  const calls: Array<{ command: string; args: Record<string, unknown> | undefined }> = [];
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const keychain = new Map<string, string>();
  const defaults: Record<string, (args: any) => unknown> = {
    platform_info: () => info,
    keychain_get: (a) => keychain.get(a.account) ?? null,
    keychain_set: (a) => void keychain.set(a.account, a.secret),
    keychain_delete: (a) => void keychain.delete(a.account),
  };
  const ipc: TauriIpc = {
    async invoke<T>(command: string, args?: Record<string, unknown>) {
      calls.push({ command, args });
      const handler = replies[command] ?? defaults[command];
      return (handler ? handler(args ?? {}) : null) as T;
    },
    async listen<T>(event: string, handler: (payload: T) => void) {
      const set = listeners.get(event) ?? new Set();
      set.add(handler as (payload: unknown) => void);
      listeners.set(event, set);
      return () => set.delete(handler as (payload: unknown) => void);
    },
  };
  const emit = (event: string, payload: unknown) => listeners.get(event)?.forEach((h) => h(payload));
  return { ipc, calls, emit, keychain, listeners };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

afterEach(() => {
  delete (globalThis as { window?: unknown }).window;
  setPlatformAdapter(null);
});

describe('runtime detection', () => {
  it('uses the web adapter outside Tauri and the Tauri adapter when __TAURI_INTERNALS__ exists', async () => {
    expect(isTauriRuntime()).toBe(false);
    expect((await createPlatformAdapter().info()).runtime).toBe('web');

    const invoked: string[] = [];
    (globalThis as { window?: unknown }).window = {
      __TAURI_INTERNALS__: {
        invoke: async (command: string) => {
          invoked.push(command);
          return command === 'platform_info' ? desktopInfo : null;
        },
        transformCallback: () => 1,
      },
    };
    expect(isTauriRuntime()).toBe(true);
    const info = await createPlatformAdapter().info();
    expect(info).toEqual({
      runtime: 'tauri',
      os: 'macos',
      isMobile: false,
      supportsAcp: true,
      supportsKeychain: true,
      supportsBridgeServer: true,
      supportsNativeFiles: true,
    });
    expect(invoked).toEqual(['platform_info']);
  });

  it('setPlatformAdapter overrides detection; a failing platform_info falls back to web capabilities', async () => {
    const custom = createWebAdapter({ storage: null });
    setPlatformAdapter(custom);
    expect(platform()).toBe(custom);
    const { ipc } = fakeIpc(desktopInfo, {
      platform_info: () => {
        throw new Error('ipc down');
      },
    });
    const broken = createTauriAdapter({ ipc, fallback: custom });
    expect(await resolvePlatformInfo(broken)).toEqual(WEB_PLATFORM_INFO);
  });

  it('internalsIpc speaks the Tauri v2 invoke / event-plugin protocol', async () => {
    const invokes: Array<[string, unknown]> = [];
    const callbacks: Array<(message: unknown) => void> = [];
    const unregistered: Array<[string, number]> = [];
    (globalThis as { window?: unknown }).window = {
      __TAURI_INTERNALS__: {
        invoke: async (command: string, args: unknown) => {
          invokes.push([command, args]);
          return command === 'plugin:event|listen' ? 7 : 'ok';
        },
        transformCallback: (cb: (message: unknown) => void) => callbacks.push(cb) - 1,
      },
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: (event: string, id: number) => unregistered.push([event, id]) },
    };
    const ipc = internalsIpc();
    expect(await ipc.invoke('keychain_get', { account: 'provider:x' })).toBe('ok');
    const payloads: unknown[] = [];
    const off = await ipc.listen(MENU_ACTION_EVENT, (p) => payloads.push(p));
    expect(invokes[1]).toEqual(['plugin:event|listen', { event: MENU_ACTION_EVENT, target: { kind: 'Any' }, handler: 0 }]);
    callbacks[0]({ event: MENU_ACTION_EVENT, id: 7, payload: { action: 'save' } });
    expect(payloads).toEqual([{ action: 'save' }]);
    off();
    expect(unregistered).toEqual([[MENU_ACTION_EVENT, 7]]);
    expect(invokes.at(-1)).toEqual(['plugin:event|unlisten', { event: MENU_ACTION_EVENT, eventId: 7 }]);
  });
});

describe('Tauri adapter IPC payloads (STAGE3_CONTRACT §4)', () => {
  it('sends the contract command names and argument shapes', async () => {
    const { ipc, calls } = fakeIpc(desktopInfo, {
      openai_http_request: () => ({ status: 200, contentType: 'application/json', body: '{}' }),
      acp_presets: () => [],
      acp_send: () => 'text',
      acp_conversation_open: () => 'conv',
      bridge_start: () => ({ running: true, lanUrls: [], lanEnabled: false, token: 't' }),
      file_save_text: (a) => ({ path: '/tmp/' + a.suggestedName, name: a.suggestedName }),
      file_save_bytes: (a) => ({ path: '/tmp/' + a.suggestedName, name: a.suggestedName }),
      export_pdf_native: () => [37, 80, 68, 70],
      take_pending_open_files: () => ['/a/b.sumink'],
    });
    const adapter = createTauriAdapter({ ipc, fallback: createWebAdapter({ storage: null }) });
    await adapter.openAiRequest({ baseUrl: 'https://api.test/v1', path: 'models', method: 'GET', apiKey: 'k' });
    await adapter.acpSend({ command: 'agy', arguments: 'acp', model: 'm', thoughtLevel: '', parts: [] });
    await adapter.acpConversationOpen({ command: 'agy', arguments: 'acp', model: 'm', thoughtLevel: 'low' });
    await adapter.acpConversationSend({ conversationId: 'conv', parts: [{ type: 'text', text: 'x' }] });
    await adapter.acpConversationClose('conv');
    await adapter.acpPrune([{ command: 'agy', arguments: 'acp' }]);
    await adapter.bridgeStart({ port: 18420, lan: true, token: null });
    const saved = await adapter.saveBoardFile({ path: '/docs/a.sumink', suggestedName: 'a', content: '{}', saveAs: false });
    await adapter.saveBoardFile({ path: '/docs/a.sumink', suggestedName: 'a', content: '{}', saveAs: true });
    await adapter.saveBinaryFile({ suggestedName: 'a.png', filterName: 'PNG', extensions: ['png'], bytes: new Uint8Array([1, 2]), mimeType: 'image/png' });
    const pdf = await adapter.exportPdfNative('{"version":2}', { title: 'A' });
    expect(Array.from(pdf!)).toEqual([37, 80, 68, 70]);
    expect(await adapter.takePendingOpenFiles()).toEqual(['/a/b.sumink']);
    expect(saved).toEqual({ path: '/tmp/a.sumink', name: 'a.sumink' });

    const byCommand = (name: string) => calls.filter((c) => c.command === name).map((c) => c.args);
    expect(byCommand('openai_http_request')).toEqual([{ request: { baseUrl: 'https://api.test/v1', path: 'models', method: 'GET', apiKey: 'k' } }]);
    expect(byCommand('acp_send')[0]).toEqual({ request: { command: 'agy', arguments: 'acp', model: 'm', thoughtLevel: '', parts: [] } });
    expect(byCommand('acp_conversation_send')[0]).toEqual({ request: { conversationId: 'conv', parts: [{ type: 'text', text: 'x' }] } });
    expect(byCommand('acp_conversation_close')[0]).toEqual({ conversationId: 'conv' });
    expect(byCommand('acp_prune')[0]).toEqual({ active: [{ command: 'agy', arguments: 'acp' }] });
    expect(byCommand('bridge_start')[0]).toEqual({ request: { port: 18420, lan: true, token: null } });
    expect(byCommand('file_save_text')).toEqual([
      { path: '/docs/a.sumink', suggestedName: 'a.sumink', filterName: 'Sumink', extensions: ['sumink'], content: '{}' },
      { path: null, suggestedName: 'a.sumink', filterName: 'Sumink', extensions: ['sumink'], content: '{}' },
    ]);
    expect(byCommand('file_save_bytes')[0]).toEqual({ suggestedName: 'a.png', filterName: 'PNG', extensions: ['png'], bytes: [1, 2] });
    expect(byCommand('export_pdf_native')[0]).toEqual({ boardJson: '{"version":2}', options: { title: 'A' } });
  });

  it('dispatches menu and open-file events, ignoring malformed payloads, and unsubscribes', async () => {
    const { ipc, emit, listeners } = fakeIpc();
    const adapter = createTauriAdapter({ ipc, fallback: createWebAdapter({ storage: null }) });
    const actions: MenuAction[] = [];
    const opened: string[] = [];
    const off = adapter.subscribeEvents({ menuAction: (a) => actions.push(a), openFile: (p) => opened.push(p) });
    await flush();
    expect(OPEN_FILE_EVENT).toBe('sumink://open-file');
    expect(MENU_ACTION_EVENT).toBe('sumink://menu-action');
    emit(MENU_ACTION_EVENT, { action: 'export-pdf' });
    emit(MENU_ACTION_EVENT, { action: 'rm -rf' });
    emit(MENU_ACTION_EVENT, null);
    emit(OPEN_FILE_EVENT, { path: '/Users/me/notes.sumink' });
    emit(OPEN_FILE_EVENT, { path: '/Users/me/legacy.inkboard' });
    emit(OPEN_FILE_EVENT, { path: 42 });
    expect(actions).toEqual(['export-pdf']);
    expect(opened).toEqual(['/Users/me/notes.sumink', '/Users/me/legacy.inkboard']);
    off();
    expect([...listeners.values()].every((s) => s.size === 0)).toBe(true);
    emit(MENU_ACTION_EVENT, { action: 'save' });
    expect(actions).toEqual(['export-pdf']);
  });

  it('mobile shells fall back to the web adapter for dialogs and secrets', async () => {
    const { ipc, calls } = fakeIpc(mobileInfo);
    const storage = new MemoryKV();
    const downloads: string[] = [];
    const fallback = createWebAdapter({ storage, env: { userAgent: 'Android', maxTouchPoints: 5 }, download: (_b, n) => downloads.push(n) });
    const adapter = createTauriAdapter({ ipc, fallback });
    const info = await adapter.info();
    expect(info).toMatchObject({ runtime: 'tauri', os: 'android', isMobile: true, supportsNativeFiles: false, supportsKeychain: false });
    expect(SECRET_PREFIX).toBe('sumink.secret.');
    await adapter.setSecret('provider:x', 's');
    expect(storage.getItem(SECRET_PREFIX + 'provider:x')).toBe('s');
    await adapter.saveBinaryFile({ suggestedName: 'a.pdf', filterName: 'PDF', extensions: ['pdf'], bytes: new Uint8Array([1]), mimeType: 'application/pdf' });
    expect(downloads).toEqual(['a.pdf']);
    expect(calls.map((c) => c.command)).toEqual(['platform_info']);
  });

  it('keeps .inkboard compatibility on open/in-place save and normalizes new saves to .sumink', async () => {
    expect(baseName('notes.sumink')).toBe('notes');
    expect(baseName('notes.inkboard')).toBe('notes');
    expect(baseName('NOTES.INKBOARD')).toBe('NOTES');
    expect(isBoardFileName('notes.sumink')).toBe(true);
    expect(isBoardFileName('notes.inkboard')).toBe(true);
    expect(isBoardFileName('notes.png')).toBe(false);
    expect(normalizeSuminkFileName('notes')).toBe('notes.sumink');
    expect(normalizeSuminkFileName('notes.sumink')).toBe('notes.sumink');
    expect(normalizeSuminkFileName('notes.SUMINK')).toBe('notes.SUMINK');
    expect(normalizeSuminkFileName('notes.inkboard')).toBe('notes.sumink');
    expect(normalizeSuminkFileName('notes.INKBOARD')).toBe('notes.sumink');

    const { ipc, calls } = fakeIpc(desktopInfo, {
      file_save_text: (a) => ({ path: a.path ?? '/tmp/' + a.suggestedName, name: a.suggestedName }),
    });
    const downloads: string[] = [];
    const web = createWebAdapter({ storage: null, env: { userAgent: 'Windows NT 10.0', maxTouchPoints: 0 }, download: (_b, n) => downloads.push(n) });
    const tauri = createTauriAdapter({ ipc, fallback: web });

    await tauri.saveBoardFile({ path: '/docs/old.inkboard', suggestedName: 'old.inkboard', content: '{}', saveAs: false });
    await tauri.saveBoardFile({ path: '/docs/old.inkboard', suggestedName: 'old.inkboard', content: '{}', saveAs: true });
    expect(calls.filter((c) => c.command === 'file_save_text').map((c) => c.args)).toEqual([
      { path: '/docs/old.inkboard', suggestedName: 'old.sumink', filterName: 'Sumink', extensions: ['sumink'], content: '{}' },
      { path: null, suggestedName: 'old.sumink', filterName: 'Sumink', extensions: ['sumink'], content: '{}' },
    ]);

    await web.saveBoardFile({ suggestedName: 'old.inkboard', content: '{}', saveAs: false });
    await web.saveBoardFile({ suggestedName: 'fresh', content: '{}', saveAs: false });
    expect(downloads).toEqual(['old.sumink', 'fresh.sumink']);
  });
});

describe('API keys on the desktop live only in the keychain', () => {
  it('writes keys to the keychain and never to localStorage', async () => {
    const { ipc, keychain } = fakeIpc();
    const adapter = createTauriAdapter({ ipc, fallback: createWebAdapter({ storage: null }) });
    const storage = new MemoryKV();
    const store = new AISettingsStore(storage, { formulaPrompt: 'F', documentPrompt: 'D' }, { keychain: adapter, acpPresets: true, secretWriteDelay: 0 });
    const added = store.addProvider('openAI');
    store.updateProvider(added.id, { baseUrl: 'https://api.test/v1', apiKey: 'sk-secret-1' });
    store.updateProvider('openai-default', { apiKey: 'sk-secret-0' });
    await store.flushSecrets();

    expect(keychain.get(`provider:${added.id}`)).toBe('sk-secret-1');
    expect(keychain.get('provider:openai-default')).toBe('sk-secret-0');
    const saved = storage.getItem(CONFIG_KEY)!;
    expect(saved).not.toContain('sk-secret');
    expect(JSON.parse(saved).providers.every((p: Record<string, unknown>) => !('apiKey' in p))).toBe(true);
    // The built-in ACP presets are listed on the desktop.
    expect(store.settings.providers.filter((p) => p.kind === 'acp').map((p) => p.id)).toEqual(['acp.antigravity', 'acp.claude-code', 'acp.codex']);

    // Clearing a key deletes it; removing a service deletes its key.
    store.updateProvider('openai-default', { apiKey: '' });
    store.removeProvider(added.id);
    await store.flushSecrets();
    expect(keychain.size).toBe(0);
  });

  it('loads keys lazily and migrates a Stage 2 plaintext key on first desktop run', async () => {
    const { ipc, keychain, calls } = fakeIpc();
    const adapter = createTauriAdapter({ ipc, fallback: createWebAdapter({ storage: null }) });
    const storage = new MemoryKV();
    storage.setItem(
      CONFIG_KEY,
      JSON.stringify({ version: 2, providers: [{ id: 'openai-default', name: 'OpenAI', baseUrl: 'https://api.test/v1', apiKey: 'sk-legacy', corsProxy: '' }] }),
    );
    const store = new AISettingsStore(storage, { formulaPrompt: 'F', documentPrompt: 'D' }, { keychain: adapter, secretWriteDelay: 0 });
    await store.flushSecrets();
    expect(keychain.get('provider:openai-default')).toBe('sk-legacy');
    expect(storage.getItem(CONFIG_KEY)).not.toContain('sk-legacy');

    // A fresh run: nothing in memory until the key is needed, then one keychain read.
    const second = new AISettingsStore(storage, { formulaPrompt: 'F', documentPrompt: 'D' }, { keychain: adapter });
    expect(second.settings.providers[0].apiKey).toBe('');
    expect(second.isApiKeyLoaded('openai-default')).toBe(false);
    const before = calls.filter((c) => c.command === 'keychain_get').length;
    expect(await second.apiKey('openai-default')).toBe('sk-legacy');
    expect(await second.apiKey('openai-default')).toBe('sk-legacy');
    expect(calls.filter((c) => c.command === 'keychain_get').length - before).toBe(1);
    expect(second.settings.providers[0].apiKey).toBe('sk-legacy');
  });

  it('browsers keep the Stage 2 behaviour (key in the saved JSON)', () => {
    const storage = new MemoryKV();
    const store = new AISettingsStore(storage, { formulaPrompt: 'F', documentPrompt: 'D' });
    store.updateProvider('openai-default', { apiKey: 'sk-web' });
    expect(JSON.parse(storage.getItem(CONFIG_KEY)!).providers[0].apiKey).toBe('sk-web');
    expect(store.usesKeychain).toBe(false);
  });
});

describe('web adapter: Web Share fallback', () => {
  const ipadEnv = (share: WebEnvironment['share'], canShare: WebEnvironment['canShare'] = () => true): WebEnvironment => ({
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15',
    maxTouchPoints: 5,
    share,
    canShare,
  });
  const png = { suggestedName: 'board.png', filterName: 'PNG', extensions: ['png'], bytes: new Uint8Array([137, 80]), mimeType: 'image/png' };

  it('detects iPadOS, iPhone and Android', () => {
    expect(detectMobileOs({ userAgent: 'Macintosh', maxTouchPoints: 5 })).toBe('ios');
    expect(detectMobileOs({ userAgent: 'Macintosh', maxTouchPoints: 0 })).toBeNull();
    expect(detectMobileOs({ userAgent: 'iPhone', maxTouchPoints: 5 })).toBe('ios');
    expect(detectMobileOs({ userAgent: 'Linux; Android 15', maxTouchPoints: 5 })).toBe('android');
  });

  it('shares files on mobile instead of downloading', async () => {
    const shared: File[][] = [];
    const downloads: string[] = [];
    const adapter = createWebAdapter({ storage: null, env: ipadEnv(async (data) => void shared.push(data.files ?? [])), download: (_b, n) => downloads.push(n) });
    expect((await adapter.info()).isMobile).toBe(true);
    expect(await adapter.saveBinaryFile(png)).toEqual({ path: '', name: 'board.png' });
    expect(shared[0][0].name).toBe('board.png');
    expect(shared[0][0].type).toBe('image/png');
    expect(downloads).toEqual([]);
    await adapter.saveTextFile({ suggestedName: 'notes.md', filterName: 'Markdown', extensions: ['md'], content: '# Hi', mimeType: 'text/markdown' });
    expect(await shared[1][0].text()).toBe('# Hi');
  });

  it('falls back to a download when sharing is cancelled, refused or unsupported', async () => {
    const downloads: string[] = [];
    const download = (_b: Blob, n: string) => void downloads.push(n);
    const cancelled = createWebAdapter({
      storage: null,
      env: ipadEnv(async () => {
        throw new DOMException('Share canceled', 'AbortError');
      }),
      download,
    });
    await cancelled.saveBinaryFile(png);
    const cannot = createWebAdapter({ storage: null, env: ipadEnv(async () => undefined, () => false), download });
    await cannot.saveBinaryFile({ ...png, suggestedName: 'b.png' });
    const desktop = createWebAdapter({ storage: null, env: { userAgent: 'Windows NT 10.0', maxTouchPoints: 0, share: async () => undefined, canShare: () => true }, download });
    await desktop.saveBinaryFile({ ...png, suggestedName: 'c.png' });
    expect(downloads).toEqual(['board.png', 'b.png', 'c.png']);
  });

  it('keeps secrets in localStorage and reports ACP / Bridge server as unsupported', async () => {
    const storage = new MemoryKV();
    const adapter = createWebAdapter({ storage, env: { userAgent: '', maxTouchPoints: 0 } });
    await adapter.setSecret('provider:a', 'k');
    expect(await adapter.getSecret('provider:a')).toBe('k');
    await adapter.deleteSecret('provider:a');
    expect(await adapter.getSecret('provider:a')).toBeNull();
    expect(await adapter.acpPresets()).toEqual([]);
    await expect(adapter.acpSend({ command: 'agy', arguments: '', model: 'm', thoughtLevel: '', parts: [] })).rejects.toMatchObject({ name: 'PlatformUnsupportedError' });
    expect(await adapter.bridgeStatus()).toEqual({ running: false, lanUrls: [], lanEnabled: false });
    expect(await adapter.exportPdfNative('{}')).toBeNull();
  });

  it('openAiRequest returns the contract envelope for direct fetches', async () => {
    const seen: Array<[string, RequestInit | undefined]> = [];
    const adapter = createWebAdapter({
      storage: null,
      fetchFn: async (url, init) => {
        seen.push([url, init]);
        return new Response('{"error":"nope"}', { status: 429, headers: { 'content-type': 'application/json' } });
      },
    });
    const reply = await adapter.openAiRequest({ baseUrl: 'https://api.test/v1/', path: '/chat/completions', method: 'POST', apiKey: 'k', body: { a: 1 } });
    expect(reply).toEqual({ status: 429, contentType: 'application/json', body: '{"error":"nope"}' });
    expect(seen[0][0]).toBe('https://api.test/v1/chat/completions');
    expect((seen[0][1]?.headers as Record<string, string>).Authorization).toBe('Bearer k');
  });
});
