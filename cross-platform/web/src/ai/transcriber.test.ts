import { describe, expect, it } from 'vitest';
import type { BoardState } from '../wasm/contract';
import type { FetchFn } from './openai';
import { defaultSettings, DEFAULT_PROVIDER_ID, type AISettings } from './settings';
import { AINotConfiguredError, AITranscriber, AcpUnavailableError } from './transcriber';
import { pngPart, textPart, type AIModule } from './types';
import { createWebAdapter } from '../platform/webAdapter';
import type { PlatformAdapter, PlatformInfo } from '../platform/types';
import { board, fakeRenderer, stroke, testEngine } from './testHarness';

const engine = testEngine();
const prompts = engine.aiPrompts();

interface Sent {
  model: string;
  texts: string[];
  images: string[];
  reasoning?: string;
}

function setup(replies: string[], configure: (s: AISettings) => AISettings = (s) => s) {
  const sent: Sent[] = [];
  const fetchFn: FetchFn = async (url, init) => {
    if (url.endsWith('/models')) return new Response(JSON.stringify({ data: [{ id: 'vision-1' }] }));
    const body = JSON.parse(String(init?.body));
    const content = body.messages[body.messages.length - 1].content as Array<Record<string, any>>;
    sent.push({
      model: body.model,
      reasoning: body.reasoning_effort,
      texts: content.filter((c) => c.type === 'text').map((c) => c.text),
      images: content.filter((c) => c.type === 'image_url').map((c) => String(c.image_url.url).replace('data:image/png;base64,', '')),
    });
    return new Response(JSON.stringify({ choices: [{ message: { content: replies.shift() ?? '' } }] }));
  };
  let settings = defaultSettings({ formulaPrompt: prompts.defaultFormula, documentPrompt: prompts.defaultDocument });
  settings = { ...settings, providers: [{ ...settings.providers[0], baseUrl: 'https://api.test/v1', apiKey: 'k' }] };
  for (const m of ['formula', 'document', 'segmentation', 'check'] as const) {
    settings.routes[m] = { providerId: DEFAULT_PROVIDER_ID, model: `${m}-model`, thoughtLevel: m === 'document' ? 'medium' : '' };
  }
  settings = configure(settings);
  const log: string[] = [];
  const transcriber = new AITranscriber({ engine, settings: () => settings, renderer: fakeRenderer(log), fetchFn });
  return { transcriber, sent, log, settings, fetchFn };
}

describe('AITranscriber: 局部转换', () => {
  it('sends the formula crop with the formula prompt and cleans the LaTeX', async () => {
    const t = setup(['```latex\n$$\\frac{a}{b}$$\n```']);
    const latex = await t.transcriber.transcribeFormula(board([stroke('s1', 10, 10)]), { x: 0, y: 0, width: 100, height: 100 });
    expect(latex).toBe('\\frac{a}{b}');
    expect(t.sent[0]).toMatchObject({ model: 'formula-model', texts: [prompts.defaultFormula], images: ['FORMULA:s1'] });
    expect(t.sent[0].reasoning).toBeUndefined();
  });

  it('returns null for an empty box and refuses when the module is not configured', async () => {
    const t = setup([]);
    expect(await t.transcriber.transcribeFormula(board([stroke('s1', 500, 500)]), { x: 0, y: 0, width: 100, height: 100 })).toBeNull();
    expect(t.sent).toHaveLength(0);
    const u = setup([], (s) => ({ ...s, routes: { ...s.routes, formula: { ...s.routes.formula, model: '' } } }));
    await expect(u.transcriber.transcribeFormula(board([stroke('s1', 10, 10)]), { x: 0, y: 0, width: 100, height: 100 })).rejects.toBeInstanceOf(
      AINotConfiguredError,
    );
    expect(u.transcriber.isConfigured('formula')).toBe(false);
    expect(u.transcriber.isConfigured('document')).toBe(true);
  });
});

describe('AITranscriber: 全局转换', () => {
  const strokes = [stroke('a1', 0, 0), stroke('b1', 0, 200), stroke('c1', 0, 1100)];

  it('sends every page in one request when nothing is fixed', async () => {
    const t = setup(['# 笔记\n\n正文']);
    const result = await t.transcriber.transcribeDocument({ ...board(strokes) }, {});
    expect(result).toEqual({ markdown: '# 笔记\n\n正文\n', reusedFixedPages: 0, totalPages: 2 });
    expect(t.sent[0].texts).toEqual([prompts.defaultDocument, '第 1/2 页：', '第 2/2 页：']);
    expect(t.sent[0].images).toEqual(['DOC:a1,b1', 'DOC:c1']);
    expect(t.sent[0]).toMatchObject({ model: 'document-model', reasoning: 'medium' });
  });

  it('reuses unchanged fixed-page transcriptions (without block comments) and sends only the rest', async () => {
    const fixed: BoardState = {
      ...board(strokes),
      autoCheck: {
        enabled: true,
        nextTag: 3,
        checks: [],
        pages: [{ ids: ['a1', 'b1'], rect: [-24, -24, 88, 268], tags: ['B1', 'B2'], markdown: '<!-- B1 -->\n第一段\n\n<!-- B2 -->\n第二段\n' }],
      },
    };
    const t = setup(['第三段']);
    const progress: string[] = [];
    const result = await t.transcriber.transcribeDocument(fixed, {}, { onProgress: (p) => progress.push(`${p.phase}:${p.current}/${p.total}`) });
    expect(result.reusedFixedPages).toBe(1);
    expect(result.totalPages).toBe(2);
    expect(result.markdown).toBe('第一段\n\n第二段\n\n第三段\n');
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0].images).toEqual(['DOC:c1']);
    expect(progress).toEqual(['rendering:1/1', 'sending:1/1']);
  });

  it('sends nothing when every page is a reusable fixed page', async () => {
    const t = setup([]);
    const result = await t.transcriber.transcribeDocument(
      {
        ...board(strokes.slice(0, 2)),
        autoCheck: { enabled: true, nextTag: 3, checks: [], pages: [{ ids: ['a1', 'b1'], rect: [-24, -24, 88, 268], tags: ['B1'], markdown: '<!-- B1 -->\n全部\n' }] },
      },
      {},
    );
    expect(result).toEqual({ markdown: '全部\n', reusedFixedPages: 1, totalPages: 1 });
    expect(t.sent).toHaveLength(0);
  });

  it('re-sends a modified fixed page and everything after it', async () => {
    const t = setup(['新的转写']);
    const modified: BoardState = {
      ...board([...strokes, stroke('a2', 60, 0)]),
      autoCheck: { enabled: true, nextTag: 3, checks: [], pages: [{ ids: ['a1', 'b1'], rect: [-24, -24, 88, 268], tags: ['B1'], markdown: '旧' }] },
    };
    const result = await t.transcriber.transcribeDocument(modified, {});
    expect(result.reusedFixedPages).toBe(0);
    expect(result.markdown).toBe('新的转写\n');
    expect(t.sent[0].images).toEqual(['DOC:a1,a2,b1', 'DOC:c1']);
  });
});

describe('AITranscriber: 识别分块', () => {
  const strokes = [stroke('a1', 0, 0), stroke('b1', 0, 200)];

  it('识别分块类型 sends tagged pages with the fixed prompt and parses labels', async () => {
    const t = setup(['```json\n{"l1": "formula", "L2": "drawing", "L9": "text"}\n```']);
    const labels = await t.transcriber.labelBlocks(board(strokes), {});
    expect(t.sent[0].texts).toEqual([prompts.blockLabeling, '第 1/1 页：']);
    expect(t.sent[0].model).toBe('segmentation-model');
    expect(t.log).toContain('labeling:L1,L2');
    // L2 is a line: "drawing" doesn't fit a line and is skipped; L9 is unknown.
    expect(labels).toEqual([{ strokes: ['a1'], kind: 'formula' }]);
  });

  it('AI 识别分块 groups units into blocks', async () => {
    const t = setup(['好的：{"blocks": [{"units": ["L1", "l2"], "kind": "formula"}, {"units": ["L1"], "kind": "text"}]}']);
    const groups = await t.transcriber.segmentBlocks(board(strokes), {});
    expect(t.sent[0].texts[0]).toBe(prompts.blockSegmentation);
    expect(groups).toEqual([{ strokes: ['a1', 'b1'], kind: 'formula' }]);
  });

  it('rejects an unreadable reply and skips the request on an empty board', async () => {
    const t = setup(['没有 JSON']);
    await expect(t.transcriber.segmentBlocks(board(strokes), {})).rejects.toThrow('模型的回答不是预期的 JSON 格式');
    expect(await t.transcriber.labelBlocks(board([]), {})).toEqual([]);
    expect(t.sent).toHaveLength(1);
  });
});

describe('AITranscriber: 自动检查 service', () => {
  it('opens conversations and sends independent requests with the check route', async () => {
    const t = setup(['{"blocks": []}', '一', '二']);
    expect(await t.transcriber.sendCheckRequest([{ type: 'text', text: 'page' }])).toBe('{"blocks": []}');
    const conversation = await t.transcriber.openCheckConversation();
    await conversation.send([{ type: 'text', text: 'turn 1' }]);
    await conversation.send([{ type: 'text', text: 'turn 2' }]);
    expect(t.sent.map((s) => s.model)).toEqual(['check-model', 'check-model', 'check-model']);
    expect(t.transcriber.documentPrompt()).toBe(prompts.defaultDocument);
    const models = await t.transcriber.fetchModels({ baseUrl: 'https://api.test/v1', apiKey: '', corsProxy: '' });
    expect(models.models).toEqual(['vision-1']);
  });
});

describe('AITranscriber: mixed ACP + OpenAI routing (Stage 3)', () => {
  const desktopInfo: PlatformInfo = {
    runtime: 'tauri',
    os: 'macos',
    isMobile: false,
    supportsAcp: true,
    supportsKeychain: true,
    supportsBridgeServer: true,
    supportsNativeFiles: true,
  };

  function routed(base: AISettings, routes: Partial<Record<AIModule, string>>): AISettings {
    const next = { ...base, routes: { ...base.routes } };
    for (const [module, providerId] of Object.entries(routes) as Array<[AIModule, string]>) next.routes[module] = { ...next.routes[module], providerId };
    return next;
  }

  /** A desktop adapter recording ACP / OpenAI IPC calls. */
  function desktop() {
    const ipc: Array<{ command: string; payload: any }> = [];
    let conversation = 0;
    const adapter: PlatformAdapter = {
      ...createWebAdapter({ storage: null }),
      info: async () => desktopInfo,
      acpSend: async (request) => {
        ipc.push({ command: 'acp_send', payload: request });
        return 'acp reply';
      },
      acpConversationOpen: async (request) => {
        ipc.push({ command: 'acp_conversation_open', payload: request });
        return `c${++conversation}`;
      },
      acpConversationSend: async (request) => {
        ipc.push({ command: 'acp_conversation_send', payload: request });
        return 'acp turn';
      },
      acpCatalog: async (request) => {
        ipc.push({ command: 'acp_catalog', payload: request });
        return { models: [{ value: 'gemini', name: 'Gemini' }], defaultModel: 'gemini', thoughtLevels: {} };
      },
      openAiRequest: async (request) => {
        ipc.push({ command: 'openai_http_request', payload: request });
        return { status: 200, contentType: 'application/json', body: JSON.stringify({ choices: [{ message: { content: 'ipc reply' } }] }) };
      },
    };
    return { adapter, ipc };
  }

  const withAgent = (s: AISettings): AISettings => ({
    ...s,
    providers: [...s.providers, { ...s.providers[0], id: 'acp.antigravity', kind: 'acp', name: 'Antigravity', baseUrl: '', apiKey: '', command: 'agy', arguments: 'acp' }],
  });

  it('desktop: formula via the OpenAI IPC (no fetch, keychain key), 自动检查 via the native ACP client', async () => {
    const { adapter, ipc } = desktop();
    let fetched = 0;
    let settings = withAgent(setup([]).settings);
    settings = routed(settings, { check: 'acp.antigravity' });
    const keys: string[] = [];
    const transcriber = new AITranscriber({
      engine,
      settings: () => settings,
      renderer: fakeRenderer(),
      fetchFn: async () => {
        fetched += 1;
        return new Response('{}');
      },
      platform: adapter,
      platformInfo: desktopInfo,
      apiKey: async (id) => {
        keys.push(id);
        return 'sk-from-keychain';
      },
    });
    expect(transcriber.acpRoute()).toBe('native');
    expect(transcriber.openAiBypassesCors).toBe(true);

    const latex = await transcriber.transcribeFormula(board([stroke('s1', 10, 10)]), { x: 0, y: 0, width: 100, height: 100 });
    expect(latex).toBe('ipc reply');
    expect(fetched).toBe(0);
    expect(keys).toEqual([DEFAULT_PROVIDER_ID]);
    expect(ipc[0]).toMatchObject({ command: 'openai_http_request', payload: { baseUrl: 'https://api.test/v1', path: 'chat/completions', method: 'POST', apiKey: 'sk-from-keychain' } });
    expect(ipc[0].payload.body.model).toBe('formula-model');

    expect(await transcriber.sendCheckRequest([textPart('page')])).toBe('acp reply');
    expect(ipc[1]).toEqual({
      command: 'acp_send',
      payload: { command: 'agy', arguments: 'acp', model: 'check-model', thoughtLevel: '', parts: [{ type: 'text', text: 'page' }] },
    });
    const conversation = await transcriber.openCheckConversation();
    expect(await conversation.send([pngPart('QQ==')])).toBe('acp turn');
    expect(ipc.slice(2)).toEqual([
      { command: 'acp_conversation_open', payload: { command: 'agy', arguments: 'acp', model: 'check-model', thoughtLevel: '' } },
      { command: 'acp_conversation_send', payload: { conversationId: 'c1', parts: [{ type: 'png', dataBase64: 'QQ==' }] } },
    ]);
    const catalog = await transcriber.fetchModels(settings.providers[1]);
    expect(catalog).toMatchObject({ models: ['gemini'], defaultModel: 'gemini', modelNames: { gemini: 'Gemini' } });
  });

  it('web without a Bridge: ACP routes are not configured and refuse with the web hint; OpenAI still works', async () => {
    const t = setup(['latex']);
    const settings = routed(withAgent(t.settings), { document: 'acp.antigravity' });
    const transcriber = new AITranscriber({ engine, settings: () => settings, renderer: fakeRenderer(), fetchFn: t.fetchFn });
    expect(transcriber.acpRoute()).toBeNull();
    expect(transcriber.isConfigured('document')).toBe(false);
    expect(transcriber.isConfigured('formula')).toBe(true);
    await expect(transcriber.transcribeDocument(board([stroke('a1', 0, 0)]), {})).rejects.toBeInstanceOf(AcpUnavailableError);
    expect(await transcriber.transcribeFormula(board([stroke('s1', 10, 10)]), { x: 0, y: 0, width: 100, height: 100 })).toBe('latex');
  });

  it('web with a Bridge: ACP through REST, OpenAI through the bridge proxy only when routed', async () => {
    const t = setup(['direct reply']);
    const bridgeCalls: Array<{ path: string; auth: string | undefined; body: any }> = [];
    const fetchFn: FetchFn = async (url, init) => {
      if (!url.startsWith('http://192.168.1.10:18420')) return t.fetchFn(url, init);
      const path = new URL(url).pathname;
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      bridgeCalls.push({ path, auth: (init?.headers as Record<string, string>).Authorization, body });
      if (path === '/v1/acp/send') return Response.json({ text: `bridge acp ${body.model}` });
      if (path === '/v1/openai/proxy') {
        return Response.json({ status: 200, contentType: 'application/json', body: JSON.stringify({ choices: [{ message: { content: 'proxied' } }] }) });
      }
      return Response.json({ error: 'x' }, { status: 404 });
    };
    let settings = routed(withAgent(t.settings), { segmentation: 'acp.antigravity' });
    settings = { ...settings, bridge: { ...settings.bridge, enabled: true, url: '192.168.1.10:18420', token: 'tok' } };
    const transcriber = new AITranscriber({ engine, settings: () => settings, renderer: fakeRenderer(), fetchFn });
    expect(transcriber.acpRoute()).toBe('bridge');
    expect(transcriber.isConfigured('segmentation')).toBe(true);

    const reply = await transcriber.labelBlocks(board([stroke('a1', 0, 0)]), {}).catch((e) => e);
    expect(bridgeCalls[0]).toMatchObject({ path: '/v1/acp/send', auth: 'Bearer tok' });
    expect(bridgeCalls[0].body).toMatchObject({ command: 'agy', arguments: 'acp', model: 'segmentation-model' });
    expect(bridgeCalls[0].body.parts.some((p: { type: string }) => p.type === 'png')).toBe(true);
    expect(reply).toBeInstanceOf(Error); // "bridge acp …" is not JSON — parsed by the engine like any reply

    // OpenAI goes direct until 「同时通过桥接转发 OpenAI API」 is on.
    expect(transcriber.openAiBypassesCors).toBe(false);
    expect(await transcriber.transcribeFormula(board([stroke('s1', 10, 10)]), { x: 0, y: 0, width: 100, height: 100 })).toBe('direct reply');
    settings = { ...settings, bridge: { ...settings.bridge, routeOpenAi: true } };
    expect(transcriber.openAiBypassesCors).toBe(true);
    expect(await transcriber.sendCheckRequest([textPart('x')])).toBe('proxied');
    expect(bridgeCalls.at(-1)).toMatchObject({ path: '/v1/openai/proxy', body: { baseUrl: 'https://api.test/v1', path: 'chat/completions', method: 'POST', apiKey: 'k' } });
  });
});
