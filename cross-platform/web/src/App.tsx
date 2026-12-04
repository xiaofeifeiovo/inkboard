import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { InkEngineApi, Point, Rect } from './wasm/contract';
import type { EngineKind } from './wasm/engine';
import { StrokePathCache } from './wasm/path2d';
import { AppStore } from './model/store';
import { browserStorage } from './model/preferences';
import { createDocumentStorage } from './model/storage';
import { baseName, pickFilesWithInput, type FileHandleLike } from './model/fileIO';
import { WEB_PLATFORM_INFO, platform, type MenuAction, type PlatformAdapter, type PlatformInfo } from './platform';
import { CanvasStage, type CanvasServices } from './canvas/CanvasStage';
import { ImageCache } from './canvas/imageCache';
import { prepareImage } from './canvas/imageImport';
import { renderBoardPng } from './canvas/exportPng';
import { AppMenu, type AppActions } from './ui/AppMenu';
import { AiController } from './ai/controller';
import { AiMenu } from './ui/AiMenu';
import { AutoCheckButton } from './ui/AutoCheckMenu';
import { AutoCheckPopover } from './ui/AutoCheckPopover';
import { DocumentDialog } from './ui/DocumentDialog';
import { SettingsDialog } from './ui/SettingsDialog';
import { StatusBanner } from './ui/StatusBanner';
import { ShortcutsDialog } from './ui/ShortcutsDialog';
import { StatusBar } from './ui/StatusBar';
import { Toasts } from './ui/Toasts';
import { Toolbar } from './ui/Toolbar';
import { copy } from './ui/copy';
import { useStore } from './ui/useStore';

interface LaunchParams {
  files: FileHandleLike[];
}
interface LaunchQueue {
  setConsumer(consumer: (params: LaunchParams) => void): void;
}

export function createAppStore(engine: InkEngineApi, kind: EngineKind): AppStore {
  return new AppStore({ engine, engineKind: kind, storage: createDocumentStorage(), prefsStorage: browserStorage() });
}

/**
 * Canvas services and the AI controller, one set per store. Kept outside React state so StrictMode's
 * double render / effect passes never create a second controller hooked into the store.
 */
const runtimes = new WeakMap<AppStore, { services: CanvasServices; ai: AiController }>();
function runtimeFor(store: AppStore, engine: InkEngineApi, adapter: PlatformAdapter, info: PlatformInfo) {
  let runtime = runtimes.get(store);
  if (!runtime) {
    const services: CanvasServices = { paths: new StrokePathCache(engine), images: new ImageCache() };
    const ai = new AiController({ store, images: services.images, storage: browserStorage(), platform: adapter, platformInfo: info });
    runtime = { services, ai };
    runtimes.set(store, runtime);
  }
  return runtime;
}

const errorText = (error: unknown) => String(error instanceof Error ? error.message : error);

export function App({ store, engine, platformInfo = WEB_PLATFORM_INFO }: { store: AppStore; engine: InkEngineApi; platformInfo?: PlatformInfo }) {
  const ui = useStore(store);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const adapter = platform();
  const { services, ai } = runtimeFor(store, engine, adapter, platformInfo);

  /** Replacing a board with unsaved, non-empty content asks first. */
  const confirmDiscard = useCallback(
    () => store.snapshot().isEmpty || !store.fileDirty || window.confirm(copy.actions.confirmClearBoard),
    [store],
  );

  const loadText = useCallback(
    (text: string, fileName: string, handle: FileHandleLike | null, path: string | null = null) => {
      try {
        const { hasAutoCheck } = store.loadJson(text, baseName(fileName), handle, false, path);
        store.scheduleAutosave();
        store.fitContent();
        store.toast(copy.toasts.openedFile(fileName), 'success');
        if (hasAutoCheck) store.toast(copy.toasts.autoCheckPreservedHint, 'info', 4200);
      } catch (error) {
        console.error('[sumink] open failed', error);
        store.toast(copy.toasts.invalidFile, 'error');
      }
    },
    [store],
  );

  /** Desktop: a `.sumink` (or legacy `.inkboard`) opened from Finder / Explorer (double-click, 打开方式, drag onto the icon). */
  const openPath = useCallback(
    async (path: string) => {
      if (!confirmDiscard()) return;
      try {
        const file = await adapter.readBoardPath(path);
        loadText(file.content, file.name, null, file.path || path);
      } catch (error) {
        console.error('[sumink] open path failed', error);
        store.toast(copy.toasts.invalidFile, 'error');
      }
    },
    [adapter, store, confirmDiscard, loadText],
  );

  const insertImageFiles = useCallback(
    async (files: File[], center?: Point) => {
      const prepared = (await Promise.all(files.map((f) => prepareImage(f)))).filter((p) => p !== null);
      const count = store.insertImages(prepared, center);
      if (count > 0) store.toast(copy.toasts.insertedImages(count), 'success');
      else store.toast(copy.toasts.invalidImage, 'error');
    },
    [store],
  );

  const actions = useMemo<AppActions>(
    () => ({
      newBoard: () => {
        if (confirmDiscard()) store.newBoard();
      },
      openFile: async () => {
        if (!confirmDiscard()) return;
        try {
          const file = await adapter.openBoardFile();
          if (file) loadText(file.content, file.name, (file.handle as FileHandleLike | undefined) ?? null, file.path || null);
        } catch (error) {
          console.error('[sumink] open failed', error);
          store.toast(copy.toasts.invalidFile, 'error');
        }
      },
      saveFile: async (saveAs: boolean) => {
        try {
          const result = await adapter.saveBoardFile({
            path: store.filePath,
            handle: store.fileHandle,
            suggestedName: store.docName ?? copy.app.untitledBoard,
            content: store.serialize(),
            saveAs,
          });
          if (!result) return;
          store.markFileSaved(baseName(result.name), (result.handle as FileHandleLike | undefined) ?? null, result.path || null);
          store.toast(copy.toasts.savedFile(result.name), 'success');
        } catch (error) {
          console.error('[sumink] save failed', error);
          store.toast(errorText(error), 'error');
        }
      },
      exportPng: async () => {
        const blob = await renderBoardPng(store.board, services.paths, services.images, { selection: store.selection });
        if (!blob) {
          store.toast(copy.toasts.emptyExport, 'error');
          return;
        }
        try {
          const saved = await adapter.saveBinaryFile({
            suggestedName: `${store.docName ?? copy.app.untitledBoard}.png`,
            filterName: 'PNG',
            extensions: ['png'],
            bytes: new Uint8Array(await blob.arrayBuffer()),
            mimeType: 'image/png',
          });
          if (saved) store.toast(copy.toasts.exportedPng, 'success');
        } catch (error) {
          store.toast(errorText(error), 'error');
        }
      },
      exportPdf: async () => {
        const name = store.docName ?? copy.app.untitledBoard;
        let bytes: Uint8Array | null = null;
        // Desktop: the native Rust exporter; the WASM / TS engine everywhere else (and as fallback).
        if (platformInfo.supportsNativeFiles) {
          try {
            bytes = await adapter.exportPdfNative(store.serialize(), { title: name });
          } catch (error) {
            console.warn('[sumink] native PDF export failed, using the engine', error);
          }
        }
        if (!bytes) {
          try {
            bytes = engine.exportPdf(store.board, { title: name });
          } catch (error) {
            console.error('[sumink] PDF export failed', error);
          }
        }
        if (!bytes) {
          store.toast(copy.toasts.emptyExport, 'error');
          return;
        }
        try {
          const saved = await adapter.saveBinaryFile({ suggestedName: `${name}.pdf`, filterName: 'PDF', extensions: ['pdf'], bytes, mimeType: 'application/pdf' });
          if (saved) store.toast(copy.toasts.exportedPdf, 'success');
        } catch (error) {
          store.toast(errorText(error), 'error');
        }
      },
      openSettings: () => ai.openSettings(),
      insertImage: async () => {
        const files = await pickFilesWithInput('image/*', true);
        if (files.length > 0) void insertImageFiles(files);
      },
      clearBoard: () => {
        if (window.confirm(copy.actions.confirmClearBoard)) store.clearBoard();
      },
      showShortcuts: () => setShortcutsOpen(true),
    }),
    [store, engine, ai, services, adapter, platformInfo, confirmDiscard, loadText, insertImageFiles],
  );

  const commands = useMemo(
    () => ({
      openFile: () => void actions.openFile(),
      saveFile: (saveAs: boolean) => void actions.saveFile(saveAs),
      exportPng: () => void actions.exportPng(),
      exportPdf: () => void actions.exportPdf(),
      toggleFormulaCapture: () => {
        if (!store.capturingFormula && store.snapshot().isEmpty) return;
        store.setCapturingFormula(!store.capturingFormula);
      },
      captureFormula: (rect: Rect) => void ai.convertFormula(rect),
      checkLatest: () => void ai.checkLatest(),
      openSettings: () => ai.openSettings(),
      insertImageFiles: (files: File[], center?: Point) => void insertImageFiles(files, center),
      showShortcuts: () => setShortcutsOpen(true),
      openDroppedFile: async (file: File) => {
        if (confirmDiscard()) loadText(await file.text(), file.name, null);
      },
    }),
    [actions, ai, store, insertImageFiles, confirmDiscard, loadText],
  );

  // Installed PWA: files opened from the OS (manifest `file_handlers`).
  useEffect(() => {
    const queue = (window as unknown as { launchQueue?: LaunchQueue }).launchQueue;
    queue?.setConsumer(async ({ files }) => {
      const handle = files[0];
      if (!handle) return;
      const file = await handle.getFile();
      loadText(await file.text(), file.name, handle);
    });
  }, [loadText]);

  // Desktop: native menu commands and files opened from the OS (while running, or at launch).
  const menuRef = useRef<(action: MenuAction) => void>(() => undefined);
  menuRef.current = (action: MenuAction) => {
    switch (action) {
      case 'new':
        return actions.newBoard();
      case 'open':
        return void actions.openFile();
      case 'save':
        return void actions.saveFile(false);
      case 'save-as':
        return void actions.saveFile(true);
      case 'export-png':
        return void actions.exportPng();
      case 'export-pdf':
        return void actions.exportPdf();
      case 'settings':
        return ai.openSettings();
      case 'toggle-grid':
        return store.updatePrefs({ showDotGrid: !store.prefs.showDotGrid });
      case 'toggle-blocks':
        return store.updatePrefs({ showBlocks: !store.prefs.showBlocks });
      case 'formula':
        return commands.toggleFormulaCapture();
      case 'document':
        return void ai.convertDocument();
      case 'segment':
        return ai.recognizeBlocks();
      case 'toggle-autocheck':
        return ai.toggleAutoCheck();
      case 'shortcuts':
        return setShortcutsOpen(true);
    }
  };
  const openPathRef = useRef(openPath);
  openPathRef.current = openPath;
  useEffect(() => {
    if (platformInfo.runtime !== 'tauri') return;
    const off = adapter.subscribeEvents({
      openFile: (path) => void openPathRef.current(path),
      menuAction: (action) => menuRef.current(action),
    });
    let alive = true;
    adapter.takePendingOpenFiles().then(
      (paths) => {
        if (alive && paths.length > 0) void openPathRef.current(paths[paths.length - 1]);
      },
      (error) => console.warn('[sumink] take_pending_open_files failed', error),
    );
    return () => {
      alive = false;
      off();
    };
  }, [adapter, platformInfo.runtime]);

  // Never lose the last strokes: flush autosave when the tab is hidden or closed.
  useEffect(() => {
    const flush = () => void store.flushAutosave();
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') flush();
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', flush);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', flush);
    };
  }, [store]);

  useEffect(() => {
    document.title = `${ui.fileDirty ? '• ' : ''}${ui.docTitle} — ${copy.app.name}`;
  }, [ui.docTitle, ui.fileDirty]);

  return (
    <div className="app">
      <CanvasStage store={store} engine={engine} services={services} commands={commands} ai={ai} />

      {ui.isEmpty && (
        <div className="empty-hint" aria-hidden="true">
          <div className="empty-hint__title">{copy.status.emptyCanvasTitle}</div>
          <div className="empty-hint__text">{copy.status.emptyCanvasHint}</div>
        </div>
      )}

      {ui.tool === 'insertSpace' && <div className="mode-hint glass">{copy.status.insertSpaceHint}</div>}

      <header className="chrome chrome--top">
        <AppMenu store={store} ui={ui} actions={actions} />
        <Toolbar store={store} ui={ui} onInsertImage={() => void actions.insertImage()} />
        <div className="chrome__end">
          <div className="toolbar toolbar--ai glass" role="toolbar" aria-label={copy.ai.menuTitle}>
            <AutoCheckButton ai={ai} />
            <AiMenu ai={ai} store={store} ui={ui} />
          </div>
        </div>
      </header>

      <StatusBanner ai={ai} store={store} ui={ui} />

      <footer className="chrome chrome--bottom">
        <StatusBar store={store} ui={ui} onShowShortcuts={() => setShortcutsOpen(true)} />
      </footer>

      <Toasts store={store} toasts={ui.toasts} />
      <ShortcutsDialog open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />
      <AutoCheckPopover ai={ai} store={store} />
      <DocumentDialog ai={ai} />
      <SettingsDialog ai={ai} />
    </div>
  );
}
