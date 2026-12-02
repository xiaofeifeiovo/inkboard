/**
 * Decodes the flat `StrokeGeometry` command stream (see `contract.ts`) into canvas paths, with
 * per-stroke caching so redrawing thousands of strokes only replays already-built `Path2D`s.
 */
import {
  PATH_CMD_CLOSE,
  PATH_CMD_CUBIC_TO,
  PATH_CMD_LINE_TO,
  PATH_CMD_MOVE_TO,
  type InkEngineApi,
  type StrokeRecord,
} from './contract';

/** The subset of `CanvasPath` the decoder needs (implemented by `Path2D` and `CanvasRenderingContext2D`). */
export interface PathSink {
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  bezierCurveTo(c1x: number, c1y: number, c2x: number, c2y: number, x: number, y: number): void;
  closePath(): void;
}

/**
 * Replays `commands` into `sink`. Returns the number of commands decoded.
 * Throws on an unknown opcode or a truncated stream, so a broken engine never draws garbage silently.
 */
export function replayPathCommands(commands: ArrayLike<number>, sink: PathSink): number {
  const n = commands.length;
  let i = 0;
  let count = 0;
  while (i < n) {
    const op = commands[i];
    switch (op) {
      case PATH_CMD_MOVE_TO:
        if (i + 3 > n) throw new RangeError(`Truncated moveTo at ${i}`);
        sink.moveTo(commands[i + 1], commands[i + 2]);
        i += 3;
        break;
      case PATH_CMD_LINE_TO:
        if (i + 3 > n) throw new RangeError(`Truncated lineTo at ${i}`);
        sink.lineTo(commands[i + 1], commands[i + 2]);
        i += 3;
        break;
      case PATH_CMD_CUBIC_TO:
        if (i + 7 > n) throw new RangeError(`Truncated cubicTo at ${i}`);
        sink.bezierCurveTo(
          commands[i + 1], commands[i + 2],
          commands[i + 3], commands[i + 4],
          commands[i + 5], commands[i + 6],
        );
        i += 7;
        break;
      case PATH_CMD_CLOSE:
        sink.closePath();
        i += 1;
        break;
      default:
        throw new RangeError(`Unknown path opcode ${op} at ${i}`);
    }
    count += 1;
  }
  return count;
}

/** True when the environment has a `Path2D` (browsers; not plain Node test runs). */
export const hasPath2D = typeof Path2D !== 'undefined';

/** Builds a fresh `Path2D` from a command stream. */
export function commandsToPath2D(commands: ArrayLike<number>): Path2D {
  const path = new Path2D();
  replayPathCommands(commands, path);
  return path;
}

/**
 * Caches one `Path2D` per stroke record. Stroke records are immutable snapshots (a moved stroke is
 * a new object), so a `WeakMap` keyed by the record is both exact and garbage-collected with undo
 * history. Strokes translated by a move reuse the old outline through a translated `addPath`.
 */
export class StrokePathCache {
  private readonly paths = new WeakMap<StrokeRecord, Path2D>();
  /** Outline by stroke id + first point: lets a translated copy reuse its source outline. */
  private readonly byId = new Map<string, { record: StrokeRecord; path: Path2D }>();

  constructor(private readonly engine: Pick<InkEngineApi, 'strokeOutlineCommands'>) {}

  get(stroke: StrokeRecord): Path2D {
    let path = this.paths.get(stroke);
    if (path) return path;

    const previous = this.byId.get(stroke.id);
    if (previous && sameShapeTranslated(previous.record, stroke)) {
      const dx = stroke.points[0].x - previous.record.points[0].x;
      const dy = stroke.points[0].y - previous.record.points[0].y;
      path = new Path2D();
      path.addPath(previous.path, new DOMMatrix([1, 0, 0, 1, dx, dy]));
    } else {
      path = commandsToPath2D(this.engine.strokeOutlineCommands(stroke.points, stroke.width));
    }
    this.paths.set(stroke, path);
    this.byId.set(stroke.id, { record: stroke, path });
    return path;
  }

  /** Drops id entries for strokes that no longer exist (keeps the id map bounded). */
  prune(liveIds: ReadonlySet<string>): void {
    for (const id of this.byId.keys()) {
      if (!liveIds.has(id)) this.byId.delete(id);
    }
  }
}

/** Same width, same point count and every point offset by the same vector (cheap check on a few samples). */
function sameShapeTranslated(a: StrokeRecord, b: StrokeRecord): boolean {
  if (a.width !== b.width || a.points.length !== b.points.length || a.points.length === 0) return false;
  const dx = b.points[0].x - a.points[0].x;
  const dy = b.points[0].y - a.points[0].y;
  const n = a.points.length;
  const probes = [n - 1, n >> 1, n >> 2, (3 * n) >> 2];
  for (const i of probes) {
    const p = a.points[i];
    const q = b.points[i];
    if (Math.abs(q.x - p.x - dx) > 1e-6 || Math.abs(q.y - p.y - dy) > 1e-6 || q.pressure !== p.pressure) return false;
  }
  return true;
}
