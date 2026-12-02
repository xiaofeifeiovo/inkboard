import { useSyncExternalStore } from 'react';
import type { AppStore, UiSnapshot } from '../model/store';

/** React view of the store: re-renders when the UI snapshot changes. */
export function useStore(store: AppStore): UiSnapshot {
  return useSyncExternalStore(
    (onChange) => store.subscribe(onChange),
    () => store.snapshot(),
  );
}
