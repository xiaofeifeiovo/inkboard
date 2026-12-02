/** Board snapshot helpers. The undoable document is `Board` (`BoardState` minus `autoCheck`). */
import type { BoardImageRecord, BoardState, InkEngineApi, Rect } from '../wasm/contract';
import { unionRect } from './rect';

export type Board = Omit<BoardState, 'autoCheck'>;

export function emptyBoard(): Board {
  return { strokes: [], images: [], labels: [], groups: [] };
}

export function isBoardEmpty(board: Board): boolean {
  return board.strokes.length === 0 && board.images.length === 0;
}

/** Union of all ink and pictures, or null. */
export function contentBounds(board: Board): Rect | null {
  let r: Rect | null = null;
  for (const s of board.strokes) r = unionRect(r, s.bounds);
  for (const im of board.images) r = unionRect(r, im.frame);
  return r;
}

export function boundsOfIds(board: Board, ids: ReadonlySet<string>): Rect | null {
  let r: Rect | null = null;
  if (ids.size === 0) return r;
  for (const s of board.strokes) if (ids.has(s.id)) r = unionRect(r, s.bounds);
  for (const im of board.images) if (ids.has(im.id)) r = unionRect(r, im.frame);
  return r;
}

export function boardIds(board: Board): Set<string> {
  const ids = new Set<string>();
  for (const s of board.strokes) ids.add(s.id);
  for (const im of board.images) ids.add(im.id);
  return ids;
}

/** Only the items in `ids` (original order); labels / groups restricted like Swift `Board.subset`. */
export function subsetBoard(board: Board, ids: ReadonlySet<string>): Board {
  return {
    strokes: board.strokes.filter((s) => ids.has(s.id)),
    images: board.images.filter((im) => ids.has(im.id)),
    labels: board.labels.filter((l) => l.strokes.every((id) => ids.has(id))),
    groups: board.groups
      .map((g) => ({ ...g, strokes: g.strokes.filter((id) => ids.has(id)) }))
      .filter((g) => g.strokes.length > 0),
  };
}

/** Everything except `ids`; like Swift `Board.removing`. */
export function removeItems(board: Board, ids: ReadonlySet<string>): Board {
  return {
    strokes: board.strokes.filter((s) => !ids.has(s.id)),
    images: board.images.filter((im) => !ids.has(im.id)),
    labels: board.labels.filter((l) => l.strokes.every((id) => !ids.has(id))),
    groups: board.groups
      .map((g) => ({ ...g, strokes: g.strokes.filter((id) => !ids.has(id)) }))
      .filter((g) => g.strokes.length > 0),
  };
}

// MARK: - Lightweight engine views
//
// Geometry operations never need picture bytes. Handing the engine a view without base64 payloads
// keeps WASM boundary copies proportional to ink, not to pasted photos.

const geometryViews = new WeakMap<Board, BoardState>();

export function geometryView(board: Board): BoardState {
  let view = geometryViews.get(board);
  if (!view) {
    view = {
      strokes: board.strokes,
      images: board.images.map((im) => ({ id: im.id, frame: im.frame, dataBase64: '' })),
      labels: board.labels,
      groups: board.groups,
    };
    geometryViews.set(board, view);
  }
  return view;
}

/** Translates items through the engine, restoring picture payloads from `board`. */
export function translateItems(engine: InkEngineApi, board: Board, ids: readonly string[], dx: number, dy: number): Board {
  if (ids.length === 0 || (dx === 0 && dy === 0)) return board;
  const moved = engine.translateBoard(geometryView(board), [...ids], dx, dy);
  // Keep untouched records by identity (a WASM round-trip returns fresh objects), so per-stroke
  // render caches keyed by record stay warm.
  const moving = new Set(ids);
  const strokeById = new Map(board.strokes.map((s) => [s.id, s]));
  const strokes = moved.strokes.map((s) => (moving.has(s.id) ? s : strokeById.get(s.id) ?? s));
  const originals = new Map(board.images.map((im) => [im.id, im]));
  const images: BoardImageRecord[] = moved.images.map((im) => {
    const original = originals.get(im.id);
    if (!original) return im;
    const same = original.frame.x === im.frame.x && original.frame.y === im.frame.y &&
      original.frame.width === im.frame.width && original.frame.height === im.frame.height;
    return same ? original : { ...original, frame: im.frame };
  });
  return { strokes, images, labels: board.labels, groups: board.groups };
}
