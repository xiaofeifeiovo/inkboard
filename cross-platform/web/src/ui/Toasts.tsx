import type { AppStore, Toast } from '../model/store';

export function Toasts({ store, toasts }: { store: AppStore; toasts: readonly Toast[] }) {
  return (
    <div className="toasts" aria-live="polite" aria-atomic="false">
      {toasts.map((toast) => (
        <button
          key={toast.id}
          type="button"
          className={`toast glass toast--${toast.tone}`}
          onClick={() => store.dismissToast(toast.id)}
        >
          <span className="toast__dot" aria-hidden="true" />
          {toast.message}
        </button>
      ))}
    </div>
  );
}
