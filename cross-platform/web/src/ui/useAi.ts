import { useEffect, useReducer, useSyncExternalStore } from 'react';
import type { AiController, AiSnapshot } from '../ai/controller';
import type { AISettings } from '../ai/settings';
import { Change, type AppStore } from '../model/store';

/** React view of the AI controller (jobs, 自动检查 display, dialogs). */
export function useAi(ai: AiController): AiSnapshot {
  return useSyncExternalStore(ai.subscribe, ai.snapshot);
}

/** React view of the AI settings. */
export function useAiSettings(ai: AiController): AISettings {
  return useSyncExternalStore(ai.settings.subscribe, ai.settings.getSnapshot);
}

/** Re-renders on the given store change flags (e.g. viewport for anchored overlays). */
export function useStoreChanges(store: AppStore, mask: number = Change.viewport): void {
  const [, bump] = useReducer((n: number) => n + 1, 0);
  useEffect(() => store.subscribe((changes) => changes & mask && bump()), [store, mask]);
}
