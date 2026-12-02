/**
 * Client of the Local Companion Bridge (`inkboard-bridge`, or the bridge embedded in Inkboard
 * Desktop) — STAGE3_CONTRACT §3. Lets Web / PWA / iPadOS / Android call the desktop's local ACP
 * agents and forward OpenAI-compatible requests without browser CORS limits.
 *
 * Every `/v1/*` call carries `Authorization: Bearer <token>`. The transport is injectable so tests
 * run against a scripted fetch.
 */
import type {
  AcpConversationOpenRequest,
  AcpModelCatalog,
  AcpPresetDto,
  AcpSendRequest,
  AcpTargetRequest,
  FetchLike,
  OpenAiProxyRequest,
  OpenAiProxyResponse,
  PromptPart,
} from '../platform/types';
import { CancelledError } from './types';

export const DEFAULT_BRIDGE_PORT = 18420;
export const DEFAULT_BRIDGE_URL = `http://127.0.0.1:${DEFAULT_BRIDGE_PORT}`;

export interface BridgeHealth {
  ok: boolean;
  name: string;
  version: string;
  requiresAuth: boolean;
}

export type BridgeErrorKind = 'invalidUrl' | 'unauthorized' | 'network' | 'timeout' | 'upstream' | 'notFound' | 'badResponse';

export class BridgeError extends Error {
  constructor(
    readonly kind: BridgeErrorKind,
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'BridgeError';
  }
}

/** "192.168.1.10:18420/" → "http://192.168.1.10:18420"; null when it is not an http(s) URL. */
export function normalizeBridgeUrl(raw: string): string | null {
  let text = raw.trim();
  if (!text) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = 'http://' + text;
  while (text.endsWith('/')) text = text.slice(0, -1);
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !url.hostname) return null;
  return text;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Mixed content: an https page can only reach an http bridge on the same machine. */
function mixedContentHint(url: string): string {
  if (typeof location === 'undefined' || location.protocol !== 'https:') return '';
  try {
    const target = new URL(url);
    const local = target.hostname === '127.0.0.1' || target.hostname === 'localhost' || target.hostname === '[::1]';
    if (target.protocol === 'http:' && !local) return '\n\n当前页面通过 HTTPS 打开，浏览器会拦截 http 局域网地址（混合内容）。请改用 http 方式打开 Inkboard 网页版，或使用桌面端 / 本机地址。';
  } catch {
    // Ignore.
  }
  return '';
}

export interface BridgeClientOptions {
  url: string;
  token: string;
  fetchFn?: FetchLike;
  /** ACP turns can take minutes (whole-board transcriptions). */
  timeoutMs?: number;
}

export class BridgeClient {
  readonly url: string | null;
  private readonly token: string;
  private readonly fetchFn: FetchLike;
  private readonly timeoutMs: number;

  constructor(options: BridgeClientOptions) {
    this.url = normalizeBridgeUrl(options.url);
    this.token = options.token.trim();
    this.fetchFn = options.fetchFn ?? ((input, init) => globalThis.fetch(input, init));
    this.timeoutMs = options.timeoutMs ?? 600_000;
  }

  /** `GET /health` (unauthenticated). */
  async health(signal?: AbortSignal): Promise<BridgeHealth> {
    const json = await this.request('GET', '/health', undefined, signal, false);
    if (!isObject(json) || json.ok !== true) throw new BridgeError('badResponse', '桥接服务的回应无法识别，请确认地址指向 Inkboard Bridge。');
    return {
      ok: true,
      name: typeof json.name === 'string' ? json.name : 'Inkboard Bridge',
      version: typeof json.version === 'string' ? json.version : '',
      requiresAuth: json.requiresAuth !== false,
    };
  }

  /** 测试桥接连接: reachable *and* the token is accepted (health + an authenticated call). */
  async verify(signal?: AbortSignal): Promise<{ health: BridgeHealth; presets: AcpPresetDto[] }> {
    const health = await this.health(signal);
    const presets = await this.presets(signal);
    return { health, presets };
  }

  async presets(signal?: AbortSignal): Promise<AcpPresetDto[]> {
    const json = await this.request('GET', '/v1/presets', undefined, signal);
    if (!isObject(json) || !Array.isArray(json.presets)) throw new BridgeError('badResponse', '桥接服务返回的 ACP 预设无法识别。');
    return json.presets.filter((p): p is AcpPresetDto => isObject(p) && typeof p.id === 'string' && typeof p.command === 'string');
  }

  async acpCatalog(target: AcpTargetRequest, signal?: AbortSignal): Promise<AcpModelCatalog> {
    const json = await this.request('POST', '/v1/acp/catalog', target, signal);
    if (!isObject(json) || !Array.isArray(json.models)) throw new BridgeError('badResponse', '桥接服务返回的模型列表无法识别。');
    return json as unknown as AcpModelCatalog;
  }

  async acpSend(request: AcpSendRequest, signal?: AbortSignal): Promise<string> {
    return textOf(await this.request('POST', '/v1/acp/send', request, signal));
  }

  async acpConversationOpen(request: AcpConversationOpenRequest, signal?: AbortSignal): Promise<string> {
    const json = await this.request('POST', '/v1/acp/conversations', request, signal);
    if (!isObject(json) || typeof json.conversationId !== 'string') throw new BridgeError('badResponse', '桥接服务没有返回会话编号。');
    return json.conversationId;
  }

  async acpConversationSend(conversationId: string, parts: PromptPart[], signal?: AbortSignal): Promise<string> {
    return textOf(await this.request('POST', `/v1/acp/conversations/${encodeURIComponent(conversationId)}/send`, { parts }, signal));
  }

  async acpConversationClose(conversationId: string, signal?: AbortSignal): Promise<void> {
    await this.request('DELETE', `/v1/acp/conversations/${encodeURIComponent(conversationId)}`, undefined, signal);
  }

  /** `POST /v1/openai/proxy`: the upstream status rides inside the 200 envelope. */
  async openAiProxy(request: OpenAiProxyRequest, signal?: AbortSignal): Promise<OpenAiProxyResponse> {
    const json = await this.request('POST', '/v1/openai/proxy', request, signal);
    if (!isObject(json) || typeof json.status !== 'number' || typeof json.body !== 'string') {
      throw new BridgeError('badResponse', '桥接服务转发 OpenAI 请求的回应无法识别。');
    }
    return { status: json.status, contentType: typeof json.contentType === 'string' ? json.contentType : null, body: json.body };
  }

  private async request(method: 'GET' | 'POST' | 'DELETE', path: string, body: unknown, signal?: AbortSignal, auth = true): Promise<unknown> {
    if (!this.url) throw new BridgeError('invalidUrl', '桥接地址无效，请填写如 http://192.168.1.10:18420 的地址。');
    if (signal?.aborted) throw new CancelledError();
    const url = this.url + path;
    const headers: Record<string, string> = {};
    if (auth) headers.Authorization = `Bearer ${this.token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';

    const controller = new AbortController();
    const onAbort = () => controller.abort();
    signal?.addEventListener('abort', onAbort);
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let response: Response;
    let text: string;
    try {
      response = await this.fetchFn(url, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
      text = await response.text();
    } catch (error) {
      if (signal?.aborted) throw new CancelledError();
      if (controller.signal.aborted) throw new BridgeError('timeout', '桥接请求超时，请稍后重试。');
      const detail = error instanceof Error ? error.message : String(error);
      throw new BridgeError(
        'network',
        `无法连接到 Companion Bridge。请确认桌面端桥接服务已启动、地址正确，且设备与电脑在同一网络。${mixedContentHint(url)}\n\n${detail}`,
      );
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }

    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (response.status === 401) {
      throw new BridgeError('unauthorized', '桥接 Token 无效或缺失（401），请粘贴桌面端显示的配对 Token。', 401);
    }
    if (response.status < 200 || response.status >= 300) {
      const detail = isObject(json) && typeof json.error === 'string' ? json.error : text.slice(0, 300);
      if (response.status === 404) throw new BridgeError('notFound', `桥接服务找不到该资源（404）。${detail ? '\n\n' + detail : ''}`, 404);
      throw new BridgeError('upstream', `桥接服务返回错误（${response.status}）。${detail ? '\n\n' + detail : ''}`, response.status);
    }
    return json;
  }
}

function textOf(json: unknown): string {
  if (!isObject(json) || typeof json.text !== 'string') throw new BridgeError('badResponse', '桥接服务没有返回文字。');
  return json.text;
}
