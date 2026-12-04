import { useEffect, useRef, useState } from 'react';
import type { InkEngineApi } from '../wasm/contract';
import type { StrokePathCache } from '../wasm/path2d';
import { boardIds } from '../model/board';
import { isBoardFileName } from '../model/fileIO';
import { Change, type AppStore } from '../model/store';
import type { ImageCache } from './imageCache';
import { isImageFile } from './imageImport';
import { InputController, type InputCommands } from './input';
import { createInteractionState } from './interaction';
import { CanvasRenderer, Layer } from './renderer';
import { detailsButtonAt } from './autoCheckOverlay';
import type { AiController } from '../ai/controller';

export interface CanvasServices {
  paths: StrokePathCache;
  images: ImageCache;
}

interface Props {
  store: AppStore;
  engine: InkEngineApi;
  services: CanvasServices;
  commands: InputCommands & { openDroppedFile(file: File): void };
  ai?: AiController | null;
}

/** Layers that must repaint for each kind of store change. */
function layersFor(changes: number): number {
  let layers = 0;
  if (changes & (Change.board | Change.images)) layers |= Layer.static | Layer.overlay;
  if (changes & Change.selection) layers |= Layer.static | Layer.overlay;
  if (changes & (Change.viewport | Change.world)) layers |= Layer.all;
  if (changes & Change.prefs) layers |= Layer.static | Layer.overlay;
  if (changes & (Change.tool | Change.layout | Change.autoCheck)) layers |= Layer.overlay;
  return layers;
}

export function CanvasStage({ store, engine, services, commands, ai = null }: Props) {
  const stageRef = useRef<HTMLDivElement>(null);
  const staticRef = useRef<HTMLCanvasElement>(null);
  const liveRef = useRef<HTMLCanvasElement>(null);
  const overlayRef = useRef<HTMLCanvasElement>(null);
  const commandsRef = useRef(commands);
  commandsRef.current = commands;
  const [dropActive, setDropActive] = useState(false);

  useEffect(() => {
    const stage = stageRef.current!;
    const interaction = createInteractionState();
    const renderer = new CanvasRenderer(
      { static: staticRef.current!, live: liveRef.current!, overlay: overlayRef.current! },
      store,
      interaction,
      engine,
      services.images,
      services.paths,
      ai,
    );
    const input = new InputController(stage, store, engine, renderer, interaction, {
      openFile: () => commandsRef.current.openFile(),
      saveFile: (saveAs) => commandsRef.current.saveFile(saveAs),
      exportPng: () => commandsRef.current.exportPng(),
      insertImageFiles: (files, center) => commandsRef.current.insertImageFiles(files, center),
      showShortcuts: () => commandsRef.current.showShortcuts(),
      exportPdf: () => commandsRef.current.exportPdf?.(),
      toggleFormulaCapture: () => commandsRef.current.toggleFormulaCapture?.(),
      captureFormula: (rect) => commandsRef.current.captureFormula?.(rect),
      checkLatest: () => commandsRef.current.checkLatest?.(),
      openSettings: () => commandsRef.current.openSettings?.(),
      autoCheckButtonAt: (point) => {
        if (!ai) return null;
        const hit = detailsButtonAt(ai.marks, point, store.viewport.scale);
        return hit ? { tag: hit.mark.tag, rect: hit.rect } : null;
      },
      openAutoCheckDetails: (tag, anchor) => ai?.openDetails(tag, anchor),
    });
    const detach = input.attach();

    let pruneTimer: ReturnType<typeof setTimeout> | null = null;
    const unsubscribe = store.subscribe((changes) => {
      renderer.invalidate(layersFor(changes));
      input.onStoreChange(changes);
      if (changes & Change.board && !pruneTimer) {
        // Drop decoded pictures / outlines of items gone from the board (undo keeps snapshots
        // referencing them via WeakMap-able records; this only trims the id indexes).
        pruneTimer = setTimeout(() => {
          pruneTimer = null;
          const ids = boardIds(store.board);
          services.paths.prune(ids);
          services.images.prune(ids);
        }, 4000);
      }
    });

    const measure = () => {
      const rect = stage.getBoundingClientRect();
      store.setViewportSize(rect.width, rect.height);
      renderer.resize(rect.width, rect.height, window.devicePixelRatio || 1);
      input.measure();
    };
    const observer = new ResizeObserver(measure);
    observer.observe(stage);
    window.addEventListener('resize', measure);
    measure();
    // First paint after the restored document lands in the store.
    renderer.invalidate(Layer.all);

    return () => {
      observer.disconnect();
      window.removeEventListener('resize', measure);
      unsubscribe();
      detach();
      renderer.dispose();
      if (pruneTimer) clearTimeout(pruneTimer);
    };
  }, [store, engine, services, ai]);

  const hasFiles = (e: React.DragEvent) => Array.from(e.dataTransfer.types).includes('Files');

  return (
    <div
      ref={stageRef}
      className={`stage${dropActive ? ' stage--drop' : ''}`}
      onDragEnter={(e) => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        setDropActive(true);
      }}
      onDragOver={(e) => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target || !e.currentTarget.contains(e.relatedTarget as Node | null)) setDropActive(false);
      }}
      onDrop={(e) => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        setDropActive(false);
        const files = Array.from(e.dataTransfer.files);
        const board = files.find((f) => isBoardFileName(f.name));
        if (board) {
          commandsRef.current.openDroppedFile(board);
          return;
        }
        const images = files.filter(isImageFile);
        if (images.length === 0) return;
        const rect = e.currentTarget.getBoundingClientRect();
        const center = store.screenToCanvas({ x: e.clientX - rect.left, y: e.clientY - rect.top });
        commandsRef.current.insertImageFiles(images, center);
      }}
    >
      <canvas ref={staticRef} className="layer layer--static" aria-hidden="true" />
      <canvas ref={liveRef} className="layer layer--live" aria-hidden="true" />
      <canvas ref={overlayRef} className="layer layer--overlay" aria-hidden="true" />
    </div>
  );
}
