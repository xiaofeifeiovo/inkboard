/**
 * Simplified `InkLayout` + exact `PageAssembler` port for the Wave-1 dev bridge.
 *
 * The real segmentation (stroke classes, fraction / equals / tall-operator cues, column gutters,
 * enclosure detection, recursive XY-cut) lives in Swift `InkLayout` and is being ported to
 * `inkboard-core`; this heuristic version only needs to produce plausible blocks so the
 * "显示分块" overlay and pagination UI can be exercised before Wave 2.
 */
import type {
  BoardState,
  InkBlock,
  InkBlockKind,
  InkLine,
  InkPage,
  LayoutOptions,
  LayoutResult,
  PageOptions,
  Rect,
  StrokeRecord,
} from '../contract';
import { insetRect, integralRect, maxX, maxY, midX, midY, rectsIntersect, unionRect } from '../../model/rect';

const median = (values: number[]) => {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[sorted.length >> 1];
};

/** Typical letter height: median of small strokes, capped at 32 for sparse / drawing-only boards. */
export function estimateTextHeight(strokes: readonly StrokeRecord[]): number {
  const heights = strokes.map((s) => s.bounds.height).filter((h) => h > 2 && h < 120);
  if (heights.length === 0) return 24;
  const h = median(heights);
  const capped = strokes.length < 12 ? Math.min(h, 32) : h;
  return Math.max(8, Math.min(capped, 64));
}

const boundsOfStrokes = (strokes: readonly StrokeRecord[]): Rect | null =>
  strokes.reduce<Rect | null>((r, s) => unionRect(r, s.bounds), null);

const labelKey = (ids: readonly string[]) => [...ids].sort().join(',');

function verticalOverlap(a: Rect, b: Rect): number {
  return Math.min(maxY(a), maxY(b)) - Math.max(a.y, b.y);
}

function horizontalGap(a: Rect, b: Rect): number {
  return Math.max(0, Math.max(a.x, b.x) - Math.min(maxX(a), maxX(b)));
}

interface WorkLine {
  bounds: Rect;
  strokes: StrokeRecord[];
}

function buildLines(strokes: readonly StrokeRecord[], h: number): WorkLine[] {
  const ordered = [...strokes].sort((a, b) => midY(a.bounds) - midY(b.bounds) || a.bounds.x - b.bounds.x);
  const lines: WorkLine[] = [];
  for (const stroke of ordered) {
    const b = stroke.bounds;
    let best: WorkLine | null = null;
    let bestScore = -Infinity;
    for (const line of lines) {
      const overlap = verticalOverlap(line.bounds, b);
      const small = b.height < 0.6 * h && Math.abs(midY(b) - midY(line.bounds)) < line.bounds.height / 2 + 0.5 * h;
      if (overlap < 0.5 * Math.min(b.height, line.bounds.height) && !small) continue;
      if (Math.abs(midY(b) - midY(line.bounds)) > 0.75 * Math.max(b.height, line.bounds.height, h)) continue;
      const gap = horizontalGap(line.bounds, b);
      if (gap > 5 * h) continue;
      const score = overlap - gap;
      if (score > bestScore) {
        bestScore = score;
        best = line;
      }
    }
    if (best) {
      best.strokes.push(stroke);
      best.bounds = unionRect(best.bounds, b)!;
    } else {
      lines.push({ bounds: { ...b }, strokes: [stroke] });
    }
  }
  return lines;
}

function isFlat(s: StrokeRecord, h: number): boolean {
  return s.bounds.width >= 0.4 * h && s.bounds.height <= Math.max(0.25 * s.bounds.width, 0.3 * h);
}

function lineCues(line: WorkLine, h: number): { hasFraction: boolean; hasEquals: boolean } {
  let hasFraction = false;
  let hasEquals = false;
  const flats = line.strokes.filter((s) => isFlat(s, h));
  for (const bar of flats) {
    if (bar.bounds.width < 1.0 * h) continue;
    const inside = (s: StrokeRecord) => s !== bar && midX(s.bounds) >= bar.bounds.x - 0.3 * h && midX(s.bounds) <= maxX(bar.bounds) + 0.3 * h;
    const above = line.strokes.some((s) => inside(s) && maxY(s.bounds) <= midY(bar.bounds) + 0.1 * h);
    const below = line.strokes.some((s) => inside(s) && s.bounds.y >= midY(bar.bounds) - 0.1 * h);
    if (above && below) hasFraction = true;
  }
  for (let i = 0; i < flats.length && !hasEquals; i++) {
    for (let j = i + 1; j < flats.length; j++) {
      const a = flats[i].bounds;
      const b = flats[j].bounds;
      if (a.width > 2.5 * h || b.width > 2.5 * h) continue;
      const overlapX = Math.min(maxX(a), maxX(b)) - Math.max(a.x, b.x);
      const gap = Math.abs(midY(a) - midY(b));
      if (overlapX > 0.5 * Math.min(a.width, b.width) && gap > 0.12 * h && gap < 0.8 * h) {
        hasEquals = true;
        break;
      }
    }
  }
  return { hasFraction, hasEquals };
}

function toInkLine(line: WorkLine, h: number, labels: Map<string, InkBlockKind>, forced?: 'text' | 'formula'): InkLine {
  const ids = line.strokes.map((s) => s.id);
  const cues = lineCues(line, h);
  const label = labels.get(labelKey(ids));
  const kind: 'text' | 'formula' =
    forced ?? (label === 'text' || label === 'formula' ? label : cues.hasFraction || cues.hasEquals ? 'formula' : 'text');
  return { bounds: line.bounds, strokeIds: ids, kind, ...cues };
}

/** Reading order: rows of vertically overlapping blocks top-to-bottom, left-to-right within a row. */
function readingOrder<T extends { bounds: Rect }>(items: T[]): T[] {
  const sorted = [...items].sort((a, b) => a.bounds.y - b.bounds.y);
  const rows: { bottom: number; items: T[] }[] = [];
  for (const item of sorted) {
    const row = rows[rows.length - 1];
    if (row && item.bounds.y < row.bottom - 0.25 * item.bounds.height) {
      row.items.push(item);
      row.bottom = Math.max(row.bottom, maxY(item.bounds));
    } else {
      rows.push({ bottom: maxY(item.bounds), items: [item] });
    }
  }
  return rows.flatMap((row) => row.items.sort((a, b) => a.bounds.x - b.bounds.x));
}

function analyzeStrokes(strokes: readonly StrokeRecord[], h: number, labels: Map<string, InkBlockKind>): InkBlock[] {
  if (strokes.length === 0) return [];
  const isGraphic = (s: StrokeRecord) => {
    const b = s.bounds;
    return (b.height > 2.4 * h && b.width > 1.6 * h) || (b.width > 6 * h && b.height > 1.2 * h);
  };
  const graphics = strokes.filter(isGraphic);
  const text = strokes.filter((s) => !isGraphic(s));

  // Graphic strokes → drawings (union of strokes whose bounds come within h/2).
  const clusters: { bounds: Rect; strokes: StrokeRecord[] }[] = [];
  for (const s of graphics) {
    const grown = insetRect(s.bounds, -0.5 * h);
    const touching = clusters.filter((c) => rectsIntersect(c.bounds, grown));
    const merged = { bounds: s.bounds, strokes: [s] };
    for (const c of touching) {
      merged.bounds = unionRect(merged.bounds, c.bounds)!;
      merged.strokes.push(...c.strokes);
      clusters.splice(clusters.indexOf(c), 1);
    }
    clusters.push(merged);
  }

  let lines = buildLines(text, h);
  const blocks: InkBlock[] = [];
  for (const cluster of clusters) {
    const area = insetRect(cluster.bounds, -0.5 * h);
    const absorbed = lines.filter((l) => midX(l.bounds) >= area.x && midX(l.bounds) <= maxX(area) && midY(l.bounds) >= area.y && midY(l.bounds) <= maxY(area));
    lines = lines.filter((l) => !absorbed.includes(l));
    const all = [...cluster.strokes, ...absorbed.flatMap((l) => l.strokes)];
    const ids = all.map((s) => s.id);
    const label = labels.get(labelKey(ids));
    const straight = cluster.strokes.filter((s) => s.bounds.width < 0.15 * s.bounds.height || s.bounds.height < 0.15 * s.bounds.width).length;
    const guess: InkBlockKind = absorbed.length > 0 || straight * 2 >= cluster.strokes.length ? 'diagram' : 'drawing';
    blocks.push({
      kind: label ?? guess,
      bounds: boundsOfStrokes(all)!,
      strokeIds: ids,
      imageIds: [],
      lines: [],
      children: [],
    });
  }

  // Lines → paragraphs (same kind, aligned left edges, normal line spacing).
  const inkLines = readingOrder(lines).map((l) => toInkLine(l, h, labels));
  const byTop = [...inkLines].sort((a, b) => a.bounds.y - b.bounds.y);
  const paragraphs: InkLine[][] = [];
  for (const line of byTop) {
    let target: InkLine[] | null = null;
    for (const para of paragraphs) {
      const last = para[para.length - 1];
      const gap = line.bounds.y - maxY(last.bounds);
      const aligned = Math.abs(line.bounds.x - para[0].bounds.x) <= h;
      const overlapX = Math.min(maxX(line.bounds), maxX(last.bounds)) - Math.max(line.bounds.x, last.bounds.x) > 0;
      if (last.kind === line.kind && overlapX && gap <= (aligned ? 1.2 * h : 0.8 * h) && gap > -0.5 * h) {
        target = para;
        break;
      }
    }
    if (target) target.push(line);
    else paragraphs.push([line]);
  }
  for (const para of paragraphs) {
    blocks.push({
      kind: para[0].kind,
      bounds: para.reduce<Rect | null>((r, l) => unionRect(r, l.bounds), null)!,
      strokeIds: para.flatMap((l) => l.strokeIds),
      imageIds: [],
      lines: para,
      children: [],
    });
  }
  return readingOrder(blocks);
}

export function analyzeLayout(board: BoardState, options: LayoutOptions = {}): LayoutResult {
  const h = options.textHeight ?? estimateTextHeight(board.strokes);
  const labels = new Map<string, InkBlockKind>();
  for (const label of board.labels) labels.set(labelKey(label.strokes), label.kind);

  let free = board.strokes;
  const blocks: InkBlock[] = [];

  // Pictures; ink lying on a picture becomes the figure's children.
  for (const image of board.images) {
    const on = free.filter((s) => {
      const c = { x: midX(s.bounds), y: midY(s.bounds) };
      return c.x >= image.frame.x && c.x <= maxX(image.frame) && c.y >= image.frame.y && c.y <= maxY(image.frame);
    });
    const onIds = new Set(on.map((s) => s.id));
    free = free.filter((s) => !onIds.has(s.id));
    const children = analyzeStrokes(on, h, labels);
    blocks.push({
      kind: on.length > 0 ? 'figure' : 'image',
      bounds: on.length > 0 ? unionRect(image.frame, boundsOfStrokes(on))! : image.frame,
      strokeIds: on.map((s) => s.id),
      imageIds: [image.id],
      lines: [],
      children,
    });
  }

  // AI groups: each group is one block of its kind.
  if (options.useGroups) {
    for (const group of board.groups) {
      const ids = new Set(group.strokes);
      const members = free.filter((s) => ids.has(s.id));
      if (members.length === 0) continue;
      free = free.filter((s) => !ids.has(s.id));
      const isWriting = group.kind === 'text' || group.kind === 'formula';
      const lines = isWriting
        ? readingOrder(buildLines(members, h)).map((l) => toInkLine(l, h, labels, group.kind as 'text' | 'formula'))
        : [];
      blocks.push({
        kind: group.kind,
        bounds: boundsOfStrokes(members)!,
        strokeIds: members.map((s) => s.id),
        imageIds: [],
        lines,
        children: [],
      });
    }
  }

  blocks.push(...analyzeStrokes(free, h, labels));
  return { blocks: readingOrder(blocks), textHeight: h };
}

// MARK: - PageAssembler (exact port)

function blockIds(block: InkBlock, into: Set<string>): Set<string> {
  for (const id of block.strokeIds) into.add(id);
  for (const id of block.imageIds) into.add(id);
  for (const child of block.children) blockIds(child, into);
  return into;
}

export function assemblePages(blocks: InkBlock[], options: PageOptions = {}): InkPage[] {
  if (blocks.length === 0) return [];
  const aspect = options.aspect ?? 1.414;
  const minWidth = options.minWidth ?? 800;
  const maxSide = options.maxSide ?? 2000;
  const pad = options.padding ?? 24;

  const content = blocks.reduce<Rect | null>((r, b) => unionRect(r, b.bounds), null)!;
  const shared = content.width + 2 * pad <= maxSide ? { lo: content.x - pad, hi: maxX(content) + pad } : null;

  const fits = (r: Rect) => {
    const width = shared ? shared.hi - shared.lo : r.width + 2 * pad;
    const maxHeight = Math.min(Math.max(width, minWidth) * aspect, maxSide);
    return width <= maxSide + 0.5 && r.height + 2 * pad <= maxHeight + 0.5;
  };

  const units: InkBlock[] = [];
  for (const block of blocks) {
    if (fits(block.bounds) || block.lines.length < 2) units.push(block);
    else units.push(...splitByLines(block, fits));
  }

  const pages: InkPage[] = [];
  let current: InkBlock[] = [];
  let area: Rect | null = null;
  const finishPage = () => {
    if (current.length === 0 || !area) return;
    let rect = insetRect(area, -pad);
    if (shared) rect = { x: shared.lo, y: rect.y, width: shared.hi - shared.lo, height: rect.height };
    const ids = new Set<string>();
    for (const b of current) blockIds(b, ids);
    pages.push({ rect: integralRect(rect), blocks: current, ids: Array.from(ids) });
    current = [];
    area = null;
  };
  for (const unit of units) {
    if (current.length > 0 && !fits(unionRect(area, unit.bounds)!)) finishPage();
    current.push(unit);
    area = unionRect(area, unit.bounds);
  }
  finishPage();
  return pages;
}

function splitByLines(block: InkBlock, fits: (r: Rect) => boolean): InkBlock[] {
  const inLines = new Set(block.lines.flatMap((l) => l.strokeIds));
  const extra = block.strokeIds.filter((id) => !inLines.has(id));
  const parts: InkLine[][] = [];
  let area: Rect | null = null;
  for (const line of block.lines) {
    if (parts.length > 0 && parts[parts.length - 1].length > 0 && !fits(unionRect(area, line.bounds)!)) {
      parts.push([]);
      area = null;
    }
    if (parts.length === 0) parts.push([]);
    parts[parts.length - 1].push(line);
    area = unionRect(area, line.bounds);
  }
  return parts.map((lines) => {
    const ids = new Set(lines.flatMap((l) => l.strokeIds));
    return {
      kind: block.kind,
      bounds: lines.reduce<Rect | null>((r, l) => unionRect(r, l.bounds), null)!,
      strokeIds: [...block.strokeIds.filter((id) => ids.has(id)), ...extra],
      imageIds: [],
      lines,
      children: [],
    };
  });
}
