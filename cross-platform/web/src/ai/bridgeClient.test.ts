import { describe, expect, it } from 'vitest';
import { BridgeClient, BridgeError, normalizeBridgeUrl } from './bridgeClient';
import { CancelledError } from './types';
import type { FetchLike } from '../platform/types';

const TOKEN = 'a'.repeat(64);

interface Call {
  method: string;
  url: string;
  auth: string | null;
  body: any;
}

/** A scripted Companion Bridge (STAGE3_CONTRACT §3) that checks the Bearer token. */
function fakeBridge(routes: Record<string, (body: any, url: string) => { status?: number; json: unknown }>) {
  const calls: Call[] = [];
  const fetchFn: FetchLike = async (url, init) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url, auth: headers.Authorization ?? null, body });
    const path = new URL(url).pathname;
    if (path.startsWith('/v1/') && headers.Authorization !== `Bearer ${TOKEN}`) {
      return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 });
    }
    const key = `${method} ${path.replace(/conversations\/[^/]+/, 'conversations/:id')}`;
    const handler = routes[key];
    if (!handler) return new Response(JSON.stringify({ error: 'not found' }), { status: 404 });
    const reply = handler(body, url);
    return new Response(JSON.stringify(reply.json), { status: reply.status ?? 200 });
  };
  return { fetchFn, calls };
}

const health = () => ({ json: { ok: true, name: 'Inkboard Bridge', version: '0.1.0', requiresAuth: true } });
const presets = [
  { id: 'acp.antigravity', name: 'Antigravity (ACP)', command: 'agy', arguments: 'acp', available: true, resolvedPath: '/opt/homebrew/bin/agy', isNpx: false },
  { id: 'acp.codex', name: 'Codex (ACP)', command: 'npx', arguments: '-y @agentclientprotocol/codex-acp', available: true, resolvedPath: null, isNpx: true },
];

describe('normalizeBridgeUrl', () => {
  it('adds http://, trims slashes and rejects non-http URLs', () => {
    expect(normalizeBridgeUrl(' 192.168.1.10:18420/ ')).toBe('http://192.168.1.10:18420');
    expect(normalizeBridgeUrl('https://bridge.local/')).toBe('https://bridge.local');
    expect(normalizeBridgeUrl('ftp://x')).toBeNull();
    expect(normalizeBridgeUrl('')).toBeNull();
  });
});

describe('BridgeClient', () => {
  it('health is unauthenticated; every /v1 call carries the Bearer token', async () => {
    const { fetchFn, calls } = fakeBridge({ 'GET /health': health, 'GET /v1/presets': () => ({ json: { presets } }) });
    const client = new BridgeClient({ url: 'http://127.0.0.1:18420/', token: ` ${TOKEN} `, fetchFn });
    expect(await client.health()).toEqual({ ok: true, name: 'Inkboard Bridge', version: '0.1.0', requiresAuth: true });
    expect(calls[0]).toMatchObject({ method: 'GET', url: 'http://127.0.0.1:18420/health', auth: null });

    const listed = await client.presets();
    expect(listed.map((p) => p.id)).toEqual(['acp.antigravity', 'acp.codex']);
    expect(calls[1].auth).toBe(`Bearer ${TOKEN}`);

    const verified = await client.verify();
    expect(verified.health.ok).toBe(true);
    expect(verified.presets).toHaveLength(2);
  });

  it('a wrong token is a clear 401 error (verify catches it even though /health passes)', async () => {
    const { fetchFn } = fakeBridge({ 'GET /health': health, 'GET /v1/presets': () => ({ json: { presets } }) });
    const client = new BridgeClient({ url: 'http://127.0.0.1:18420', token: 'wrong', fetchFn });
    await expect(client.health()).resolves.toMatchObject({ ok: true });
    const error = await client.verify().catch((e) => e);
    expect(error).toBeInstanceOf(BridgeError);
    expect(error).toMatchObject({ kind: 'unauthorized', status: 401 });
    expect(error.message).toContain('Token');
  });

  it('network failures and invalid URLs are reported without throwing raw TypeErrors', async () => {
    const down: FetchLike = async () => {
      throw new TypeError('Failed to fetch');
    };
    const error = await new BridgeClient({ url: 'http://10.0.0.9:18420', token: TOKEN, fetchFn: down }).health().catch((e) => e);
    expect(error).toMatchObject({ kind: 'network' });
    expect(error.message).toContain('Companion Bridge');
    expect(error.message).toContain('Failed to fetch');
    await expect(new BridgeClient({ url: 'nope://', token: TOKEN, fetchFn: down }).health()).rejects.toMatchObject({ kind: 'invalidUrl' });
  });

  it('ACP catalog and one-shot send', async () => {
    const { fetchFn, calls } = fakeBridge({
      'POST /v1/acp/catalog': () => ({
        json: { models: [{ value: 'alpha', name: 'Alpha' }], defaultModel: 'alpha', thoughtLevels: { alpha: [{ value: 'low', name: 'Low' }] } },
      }),
      'POST /v1/acp/send': (body) => ({ json: { text: `echo:${body.parts[0].text}` } }),
    });
    const client = new BridgeClient({ url: 'http://127.0.0.1:18420', token: TOKEN, fetchFn });
    const catalog = await client.acpCatalog({ command: 'agy', arguments: 'acp' });
    expect(catalog.defaultModel).toBe('alpha');
    expect(calls[0].body).toEqual({ command: 'agy', arguments: 'acp' });

    const text = await client.acpSend({
      command: 'agy',
      arguments: 'acp',
      model: 'alpha',
      thoughtLevel: 'low',
      parts: [{ type: 'text', text: 'hi' }, { type: 'png', dataBase64: 'AAAA' }],
    });
    expect(text).toBe('echo:hi');
    expect(calls[1].body.parts[1]).toEqual({ type: 'png', dataBase64: 'AAAA' });
  });

  it('multi-turn conversation: open, send twice, close', async () => {
    let turns = 0;
    const { fetchFn, calls } = fakeBridge({
      'POST /v1/acp/conversations': () => ({ json: { conversationId: 'conv 1' } }),
      'POST /v1/acp/conversations/:id/send': () => ({ json: { text: `turn ${++turns}` } }),
      'DELETE /v1/acp/conversations/:id': () => ({ json: { ok: true } }),
    });
    const client = new BridgeClient({ url: 'http://127.0.0.1:18420', token: TOKEN, fetchFn });
    const id = await client.acpConversationOpen({ command: 'agy', arguments: 'acp', model: 'alpha', thoughtLevel: '' });
    expect(id).toBe('conv 1');
    expect(await client.acpConversationSend(id, [{ type: 'text', text: 'a' }])).toBe('turn 1');
    expect(await client.acpConversationSend(id, [{ type: 'text', text: 'b' }])).toBe('turn 2');
    await client.acpConversationClose(id);
    expect(calls.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual([
      'POST /v1/acp/conversations',
      'POST /v1/acp/conversations/conv%201/send',
      'POST /v1/acp/conversations/conv%201/send',
      'DELETE /v1/acp/conversations/conv%201',
    ]);
    expect(calls[1].body).toEqual({ parts: [{ type: 'text', text: 'a' }] });
  });

  it('agent errors (502) and unknown conversations (404) carry the bridge message', async () => {
    const { fetchFn } = fakeBridge({
      'POST /v1/acp/send': () => ({ status: 502, json: { error: 'agent exited' } }),
    });
    const client = new BridgeClient({ url: 'http://127.0.0.1:18420', token: TOKEN, fetchFn });
    const error = await client.acpSend({ command: 'agy', arguments: 'acp', model: 'm', thoughtLevel: '', parts: [] }).catch((e) => e);
    expect(error).toMatchObject({ kind: 'upstream', status: 502 });
    expect(error.message).toContain('agent exited');
    await expect(client.acpConversationSend('gone', [])).rejects.toMatchObject({ kind: 'notFound', status: 404 });
  });

  it('OpenAI proxy passes upstream 401 / 429 through the 200 envelope (never a bridge 401)', async () => {
    const { fetchFn, calls } = fakeBridge({
      'POST /v1/openai/proxy': (body) => {
        if (body.apiKey === 'bad') return { json: { status: 401, contentType: 'application/json', body: '{"error":{"message":"bad key"}}' } };
        if (body.apiKey === 'busy') return { json: { status: 429, contentType: 'application/json', body: '{"error":"slow down"}' } };
        return { json: { status: 200, contentType: 'application/json', body: '{"data":[{"id":"m1"}]}' } };
      },
    });
    const client = new BridgeClient({ url: 'http://127.0.0.1:18420', token: TOKEN, fetchFn });
    const ok = await client.openAiProxy({ baseUrl: 'https://api.test/v1', path: 'models', method: 'GET', apiKey: 'k' });
    expect(ok).toEqual({ status: 200, contentType: 'application/json', body: '{"data":[{"id":"m1"}]}' });
    expect(calls[0].body).toEqual({ baseUrl: 'https://api.test/v1', path: 'models', method: 'GET', apiKey: 'k' });

    const unauthorized = await client.openAiProxy({ baseUrl: 'https://api.test/v1', path: 'models', method: 'GET', apiKey: 'bad' });
    expect(unauthorized.status).toBe(401);
    const limited = await client.openAiProxy({ baseUrl: 'https://api.test/v1', path: 'chat/completions', method: 'POST', apiKey: 'busy', body: {} });
    expect(limited.status).toBe(429);
  });

  it('aborting a request rejects with CancelledError', async () => {
    const hanging: FetchLike = (_url, init) =>
      new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
    const controller = new AbortController();
    const pending = new BridgeClient({ url: 'http://127.0.0.1:18420', token: TOKEN, fetchFn: hanging }).acpSend(
      { command: 'agy', arguments: 'acp', model: 'm', thoughtLevel: '', parts: [] },
      controller.signal,
    );
    controller.abort();
    await expect(pending).rejects.toBeInstanceOf(CancelledError);
  });
});
