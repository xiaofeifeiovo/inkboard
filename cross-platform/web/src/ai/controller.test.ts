import { describe, expect, it } from 'vitest';
import { AppStore } from '../model/store';
import { defaultPreferences } from '../model/preferences';
import { ImageCache } from '../canvas/imageCache';
import { AiController } from './controller';
import { CONFIG_KEY } from './settings';
import { fakeRenderer, testEngine } from './testHarness';
import type { FetchFn } from './openai';
import { createWebAdapter } from '../platform/webAdapter';
import type { AcpPresetDto, BridgeStartRequest, PlatformAdapter, PlatformInfo } from '../platform/types';

class MemoryKV {
  map = new Map<string, string>();
  getItem(key: string) {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    this.map.set(key, value);
  }
}

const reply = (content: string) => new Response(JSON.stringify({ choices: [{ message: { content } }] }));

function setup(fetchFn: FetchFn, platform?: { adapter: PlatformAdapter; info: PlatformInfo }) {
  const engine = testEngine();
  const store = new AppStore({ engine, initialPreferences: defaultPreferences(false) });
  const storage = new MemoryKV();
  const clipboard: string[] = [];
  const ai = new AiController({
    store,
    images: new ImageCache(),
    storage,
    renderer: fakeRenderer(),
    fetchFn,
    writeClipboard: async (text) => {
      clipboard.push(text);
    },
    platform: platform?.adapter,
    platformInfo: platform?.info,
  });
  ai.settings.updateProvider('openai-default', { baseUrl: 'https://api.test/v1' });
  for (const m of ['formula', 'document', 'segmentation', 'check'] as const) ai.settings.updateRoute(m, { model: 'm' });
  const point = (x: number, y: number) => [
    { x, y, pressure: 0.6 },
    { x: x + 40, y: y + 20, pressure: 0.6 },
  ];
  return { engine, store, storage, ai, clipboard, point };
}

describe('AiController', () => {
  it('feeds new strokes to 自动检查 and stores results out of the undo stack', async () => {
    const t = setup(async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      const texts = (body.messages.at(-1).content as Array<{ type: string; text?: string }>).filter((c) => c.type === 'text').map((c) => c.text!);
      const tag = /新写完的块 (B\d+)/.exec(texts.at(-1) ?? '')?.[1] ?? 'B1';
      return reply(JSON.stringify({ blocks: [{ id: tag, reading: 'x', issues: [{ severity: 'error', summary: 's', detail: '', related: [] }] }] }));
    });
    t.ai.toggleAutoCheck();
    await t.ai.checker.waitUntilIdle();
    expect(t.store.autoCheck?.enabled).toBe(true);

    t.store.addStroke(t.point(0, 0), 2.6, { red: 0, green: 0, blue: 0, alpha: 255 });
    t.store.addStroke(t.point(0, 200), 2.6, { red: 0, green: 0, blue: 0, alpha: 255 });
    await t.ai.checker.waitUntilIdle();
    expect(t.store.autoCheck?.checks.map((c) => c.tag)).toEqual(['B1']);
    expect(t.ai.marks).toHaveLength(1);
    expect(t.store.history.canUndo).toBe(true);

    // ⌘Z undoes the stroke, never the check result.
    t.store.undo();
    expect(t.store.autoCheck?.checks.map((c) => c.tag)).toEqual(['B1']);
    // The saved document carries the state.
    expect(JSON.parse(t.store.serialize()).autoCheck.checks[0].tag).toBe('B1');

    // 详情 highlights the block; 忽视 hides the box.
    t.ai.openDetails('B1', { x: 0, y: 0, width: 10, height: 10 });
    expect(t.ai.highlights.map((h) => h.tag)).toEqual(['B1']);
    t.ai.dismiss('B1');
    expect(t.ai.snapshot().details).toBeNull();
    expect(t.ai.marks).toHaveLength(0);
  });

  it('局部转换 copies cleaned LaTeX; 全局转换 opens the result', async () => {
    const replies = ['```\n$x^2$\n```', '# 标题'];
    const t = setup(async () => reply(replies.shift()!));
    t.store.addStroke(t.point(10, 10), 2.6, { red: 0, green: 0, blue: 0, alpha: 255 });
    expect(await t.ai.convertFormula({ x: 0, y: 0, width: 100, height: 100 })).toBe('x^2');
    expect(t.clipboard).toEqual(['x^2']);
    const result = await t.ai.convertDocument();
    expect(result?.markdown).toBe('# 标题\n');
    expect(t.ai.snapshot().documentResult?.result.markdown).toBe('# 标题\n');
    expect(t.ai.snapshot().job).toBeNull();
  });

  it('AI 识别分块 replaces groups as one undoable step', async () => {
    const t = setup(async () => reply('{"blocks": [{"units": ["L1", "L2"], "kind": "formula"}]}'));
    t.store.addStroke(t.point(0, 0), 2.6, { red: 0, green: 0, blue: 0, alpha: 255 });
    t.store.addStroke(t.point(0, 200), 2.6, { red: 0, green: 0, blue: 0, alpha: 255 });
    await t.ai.runSegmentation(false);
    expect(t.store.board.groups).toHaveLength(1);
    expect(t.store.board.groups[0].kind).toBe('formula');
    t.store.undo();
    expect(t.store.board.groups).toHaveLength(0);
  });

  it('keeps 分块方式 and the AI-groups preference in sync, and persists settings', () => {
    const t = setup(async () => reply(''));
    t.ai.settings.update((s) => ({ ...s, segmentationMode: 'aiAssisted' }));
    expect(t.store.prefs.useAiGroups).toBe(true);
    t.store.updatePrefs({ useAiGroups: false });
    expect(t.ai.settings.settings.segmentationMode).toBe('geometric');
    expect(JSON.parse(t.storage.getItem(CONFIG_KEY)!).segmentationMode).toBe('geometric');
  });

  it('refuses to switch 自动检查 on without a configured model and opens 设置', () => {
    const t = setup(async () => reply(''));
    t.ai.settings.updateRoute('check', { model: '' });
    t.ai.toggleAutoCheck();
    expect(t.ai.checker.state.enabled).toBe(false);
    expect(t.ai.snapshot().settingsOpen).toBe(true);
  });

  it('desktop 全局转换 also writes <name>.md next to a saved board', async () => {
    const saved: Array<{ boardPath: string; content: string }> = [];
    const pruned: unknown[] = [];
    const adapter: PlatformAdapter = {
      ...createWebAdapter({ storage: null }),
      acpPresets: async () => [],
      acpPrune: async (active) => void pruned.push(active),
      openAiRequest: async () => ({ status: 200, contentType: 'application/json', body: JSON.stringify({ choices: [{ message: { content: '# 笔记' } }] }) }),
      saveSiblingMarkdown: async (boardPath, content) => {
        saved.push({ boardPath, content });
        return { path: boardPath.replace(/\.inkboard$/, '.md'), name: 'notes.md' };
      },
      getSecret: async () => null,
      setSecret: async () => undefined,
      deleteSecret: async () => undefined,
    };
    const info: PlatformInfo = { runtime: 'tauri', os: 'macos', isMobile: false, supportsAcp: true, supportsKeychain: true, supportsBridgeServer: true, supportsNativeFiles: true };
    const t = setup(async () => {
      throw new Error('fetch must not be used on the desktop');
    }, { adapter, info });
    t.store.addStroke(t.point(10, 10), 2.6, { red: 0, green: 0, blue: 0, alpha: 255 });
    t.store.markFileSaved('notes', null, '/Users/me/notes.inkboard');
    const result = await t.ai.convertDocument();
    expect(result?.markdown).toBe('# 笔记\n');
    expect(saved).toEqual([{ boardPath: '/Users/me/notes.inkboard', content: '# 笔记\n' }]);
    expect(t.ai.snapshot().documentResult?.savedTo).toBe('/Users/me/notes.md');
    expect(t.store.snapshot().toasts.some((toast) => toast.message.includes('notes.md'))).toBe(true);
    // Desktop lists the built-in ACP presets; routing a module to one prunes the other agents.
    expect(t.ai.settings.settings.providers.some((p) => p.id === 'acp.antigravity')).toBe(true);
    t.ai.settings.updateRoute('check', { providerId: 'acp.antigravity' });
    expect(pruned.at(-1)).toEqual([{ command: 'agy', arguments: 'acp' }]);
  });

  it('desktop Bridge server keeps its token in the keychain across restarts', async () => {
    const secrets = new Map<string, string>();
    const starts: BridgeStartRequest[] = [];
    const adapter: PlatformAdapter = {
      ...createWebAdapter({ storage: null }),
      getSecret: async (a) => secrets.get(a) ?? null,
      setSecret: async (a, s) => void secrets.set(a, s),
      bridgeStart: async (request) => {
        starts.push(request);
        return { running: true, bindAddress: '0.0.0.0:18421', localUrl: 'http://127.0.0.1:18421', lanUrls: ['http://192.168.1.10:18421'], lanEnabled: true, token: request.token ?? 'f'.repeat(64) };
      },
      bridgeStop: async () => ({ running: false, lanUrls: [], lanEnabled: false }),
    };
    const info: PlatformInfo = { runtime: 'tauri', os: 'windows', isMobile: false, supportsAcp: false, supportsKeychain: true, supportsBridgeServer: true, supportsNativeFiles: true };
    const t = setup(async () => reply(''), { adapter, info });
    t.ai.settings.updateBridge({ port: 18421, lan: true });
    await t.ai.startBridgeServer();
    expect(starts[0]).toEqual({ port: 18421, lan: true, token: null });
    expect(secrets.get('bridge:token')).toBe('f'.repeat(64));
    expect(t.ai.snapshot().bridgeServer?.running).toBe(true);
    await t.ai.stopBridgeServer();
    await t.ai.startBridgeServer();
    expect(starts[1].token).toBe('f'.repeat(64));
  });

  it('web 测试桥接连接 merges the host ACP presets and enables ACP routes', async () => {
    const presets: AcpPresetDto[] = [{ id: 'acp.claude-code', name: 'Claude Code (ACP)', command: 'claude-agent-acp', arguments: '', available: true, isNpx: false }];
    const t = setup(async (url, init) => {
      const path = new URL(url).pathname;
      if (path === '/health') return Response.json({ ok: true, name: 'Inkboard Bridge', version: '0.1.0', requiresAuth: true });
      if (path === '/v1/presets') {
        const auth = (init?.headers as Record<string, string>).Authorization;
        return auth === 'Bearer good' ? Response.json({ presets }) : Response.json({ error: 'unauthorized' }, { status: 401 });
      }
      return reply('');
    });
    expect(t.ai.acpAvailable).toBe(false);
    t.ai.settings.updateBridge({ enabled: true, url: 'http://127.0.0.1:18420', token: 'bad' });
    expect(t.ai.acpAvailable).toBe(true);
    const failed = await t.ai.testBridgeConnection();
    expect(failed).toMatchObject({ state: 'failed' });
    expect(t.ai.settings.settings.providers.some((p) => p.kind === 'acp')).toBe(false);

    t.ai.settings.updateBridge({ token: 'good' });
    expect(t.ai.snapshot().bridgeConnection).toBeNull(); // a config change clears the last result
    expect(await t.ai.testBridgeConnection()).toMatchObject({ state: 'connected' });
    expect(t.ai.settings.settings.providers.find((p) => p.id === 'acp.claude-code')).toMatchObject({ kind: 'acp', command: 'claude-agent-acp' });
    expect(t.ai.settings.settings.providers.map((p) => p.id)).toContain('acp.antigravity');
  });
});
