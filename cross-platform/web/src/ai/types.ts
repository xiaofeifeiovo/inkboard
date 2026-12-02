/** Shared AI types (macOS `PromptPart`, `ModelConversation`, `AutoCheckService`, `AIModule`). */

/** One piece of a prompt: text, or a PNG image (base64, no `data:` prefix). */
export type PromptPart = { type: 'text'; text: string } | { type: 'png'; base64: string };

export const textPart = (text: string): PromptPart => ({ type: 'text', text });
export const pngPart = (base64: string): PromptPart => ({ type: 'png', base64 });

/** The four independently configured AI features. */
export type AIModule = 'formula' | 'document' | 'segmentation' | 'check';
export const AI_MODULES: readonly AIModule[] = ['formula', 'document', 'segmentation', 'check'];

/**
 * A multi-turn conversation: each `send` adds a user turn and returns the reply, which joins the
 * history. Unusable once closed or after a failed turn (open a new one).
 */
export interface ModelConversation {
  send(parts: PromptPart[], signal?: AbortSignal): Promise<string>;
  readonly isUsable: boolean;
  close(): void;
}

/** Models a service offers (`GET /models`, or an ACP agent's `configOptions`). */
export interface ModelCatalog {
  models: string[];
  /** Thinking levels offered for every model (OpenAI-compatible: the usual `reasoning_effort`s). */
  thoughtLevels: string[];
  /** ACP: display names by model id. */
  modelNames?: Record<string, string>;
  /** ACP: thinking levels per model (a model missing here offers none). */
  modelThoughtLevels?: Record<string, string[]>;
  /** ACP: the agent's current default model. */
  defaultModel?: string | null;
}

/**
 * One AI service (macOS `ModelBackend`): an OpenAI-compatible API or an ACP agent reached through
 * the desktop's native IPC or the Local Companion Bridge.
 */
export interface ModelBackend {
  readonly kind: 'openAI' | 'acp';
  send(parts: readonly PromptPart[], options: { model: string; thoughtLevel?: string; signal?: AbortSignal }): Promise<string>;
  openConversation(options: { model: string; thoughtLevel?: string; signal?: AbortSignal }): ModelConversation | Promise<ModelConversation>;
  fetchModels(signal?: AbortSignal): Promise<ModelCatalog>;
}

/** What `AutoChecker` needs from the AI (the transcriber implements it; tests script a fake). */
export interface AutoCheckService {
  openCheckConversation(signal?: AbortSignal): Promise<ModelConversation>;
  /** One independent request (a page request, a transcription, a text-only re-check). */
  sendCheckRequest(parts: PromptPart[], signal?: AbortSignal): Promise<string>;
  /** The 全局转换 prompt (from 设置): page transcriptions are built on it. */
  documentPrompt(): string;
}

/** Thrown when a run is cancelled (switched off, new document, user pressed 取消). */
export class CancelledError extends Error {
  constructor() {
    super('cancelled');
    this.name = 'CancelledError';
  }
}

export function isCancelled(error: unknown): boolean {
  return (
    error instanceof CancelledError ||
    (typeof error === 'object' && error !== null && (error as { name?: string }).name === 'AbortError')
  );
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
