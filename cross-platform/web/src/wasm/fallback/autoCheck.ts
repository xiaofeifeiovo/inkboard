/**
 * Wave-1 dev bridge: TypeScript ports of the pure 自动检查 / AI-parsing helpers of macOS Inkboard
 * (`AutoCheck.swift`: `AutoCheckTracker`, `AutoCheckPages`, `AutoCheckReply`; `Transcription.swift`:
 * `TranscriptCleanup`; `BlockLabeling.units/parse`; `BlockSegmentation.parse`).
 * Wave 2 replaces them with `inkboard-core::auto_check` through WASM.
 */
import type {
  AutoCheckBlockResult,
  AutoCheckPageResult,
  BlockCheckRecord,
  BlockGroupRecord,
  BlockLabelRecord,
  CheckIssueRecord,
  CheckSeverity,
  CheckUnit,
  CheckUnitStatus,
  FixedPageRecord,
  InkBlock,
  InkBlockKind,
  InkPage,
  LabelingUnit,
  PageOptions,
} from '../contract';
import { PAGE_MARKER } from './prompts';

// MARK: - Small set helpers

function intersectionCount(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  let n = 0;
  for (const id of small) if (large.has(id)) n += 1;
  return n;
}

function sameSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  return a.size === b.size && intersectionCount(a, b) === a.size;
}

function isSubset(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size > b.size) return false;
  for (const id of a) if (!b.has(id)) return false;
  return true;
}

const setCache = new WeakMap<object, Set<string>>();
function cachedSet(owner: object, ids: () => Iterable<string>): Set<string> {
  let s = setCache.get(owner);
  if (!s) {
    s = new Set(ids());
    setCache.set(owner, s);
  }
  return s;
}

const unitSet = (u: CheckUnit) => cachedSet(u, () => u.strokeIds);
const checkSet = (c: BlockCheckRecord) => cachedSet(c, () => c.strokes);
const pageSet = (p: FixedPageRecord) => cachedSet(p, () => p.ids);
const blockSet = (b: InkBlock) => cachedSet(b, () => [...b.strokeIds, ...b.imageIds]);

// MARK: - Tags

/** "B12" → 12; null when it isn't a tag. */
export function tagNumber(tag: string): number | null {
  const t = tag.trim().toUpperCase();
  if (!/^B[0-9]+$/.test(t)) return null;
  const n = Number(t.slice(1));
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function normalizedTag(value: string): string | null {
  const n = tagNumber(value.trim());
  return n === null ? null : `B${n}`;
}

// MARK: - Check units (AutoCheckTracker)

export function autoCheckUnits(blocks: InkBlock[]): CheckUnit[] {
  const result: CheckUnit[] = [];
  const visit = (block: InkBlock, images: string[], index: number) => {
    if (block.kind === 'figure') {
      const background = [...images, ...block.imageIds.filter((id) => !images.includes(id))];
      for (const child of block.children) visit(child, background, index);
    } else if (block.kind !== 'image' && block.strokeIds.length > 0) {
      result.push({ strokeIds: [...block.strokeIds], bounds: { ...block.bounds }, kind: block.kind, imageIds: images, blockIndex: index });
    }
  };
  blocks.forEach((block, index) => visit(block, [], index));
  return result;
}

export function autoCheckStatus(unit: CheckUnit, checks: BlockCheckRecord[]): CheckUnitStatus {
  const ids = unitSet(unit);
  let best: BlockCheckRecord | null = null;
  let bestScore: [number, number, number] = [0, 0, -Infinity];
  for (const check of checks) {
    const overlap = intersectionCount(ids, checkSet(check));
    if (overlap === 0) continue;
    const score: [number, number, number] = [
      sameSet(ids, checkSet(check)) ? 1 : 0,
      overlap,
      -(tagNumber(check.tag) ?? Number.MAX_SAFE_INTEGER),
    ];
    if (compareScore(score, bestScore) > 0) {
      best = check;
      bestScore = score;
    }
  }
  if (!best) return { kind: 'unchecked' };
  return sameSet(checkSet(best), ids) ? { kind: 'checked', tag: best.tag } : { kind: 'modified', tag: best.tag };
}

function compareScore(a: [number, number, number], b: [number, number, number]): number {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}

/** Prior checks wholly contained in a growing or merged unit, in numeric tag order (null otherwise). */
export function autoCheckGrownFrom(unit: CheckUnit, checks: BlockCheckRecord[]): BlockCheckRecord[] | null {
  const ids = unitSet(unit);
  const overlaps = checks.filter((c) => intersectionCount(checkSet(c), ids) > 0);
  const first = overlaps[0];
  if (!first) return null;
  if (!overlaps.every((c) => isSubset(checkSet(c), ids))) return null;
  if (!(overlaps.length > 1 || !sameSet(checkSet(first), ids))) return null;
  return [...overlaps].sort(
    (a, b) => (tagNumber(a.tag) ?? Number.MAX_SAFE_INTEGER) - (tagNumber(b.tag) ?? Number.MAX_SAFE_INTEGER),
  );
}

// MARK: - Fixed and open pages (AutoCheckPages)

export function autoCheckFixedPageIndex(block: InkBlock, fixed: FixedPageRecord[]): number | null {
  const ids = blockSet(block);
  let best: number | null = null;
  let bestCount = 0;
  fixed.forEach((page, index) => {
    const count = intersectionCount(pageSet(page), ids);
    if (count > bestCount) {
      bestCount = count;
      best = index;
    }
  });
  if (best !== null) return best;
  let bestArea = 0;
  const b = block.bounds;
  const area = b.width * b.height;
  fixed.forEach((page, index) => {
    const [x, y, w, h] = page.rect;
    const ox = Math.min(x + w, b.x + b.width) - Math.max(x, b.x);
    const oy = Math.min(y + h, b.y + b.height) - Math.max(y, b.y);
    if (!(ox > 0 && oy > 0)) return;
    const shared = ox * oy;
    if (shared >= area / 2 && shared > bestArea) {
      bestArea = shared;
      best = index;
    }
  });
  return best;
}

export function autoCheckOpenPages(
  assemblePages: (blocks: InkBlock[], options?: PageOptions) => InkPage[],
  blocks: InkBlock[],
  fixed: FixedPageRecord[],
  options?: PageOptions,
): InkPage[] {
  return assemblePages(
    blocks.filter((b) => autoCheckFixedPageIndex(b, fixed) === null),
    options,
  );
}

export function autoCheckIsFixedPageModified(
  page: FixedPageRecord,
  index: number,
  blocks: InkBlock[],
  fixed: FixedPageRecord[],
): boolean {
  const current = new Set<string>();
  for (const block of blocks) {
    if (autoCheckFixedPageIndex(block, fixed) === index) for (const id of blockSet(block)) current.add(id);
  }
  return !sameSet(pageSet(page), current);
}

// MARK: - Reading the AI's answers (AutoCheckReply)

export class UnreadableReplyError extends Error {
  constructor(readonly reply: string) {
    super('模型的回答不是预期的 JSON 格式：\n\n' + Array.from(reply).slice(0, 300).join(''));
    this.name = 'UnreadableReplyError';
  }
}

type JsonObject = Record<string, unknown>;
const isObject = (v: unknown): v is JsonObject => typeof v === 'object' && v !== null && !Array.isArray(v);

function isJsonEscape(escape: string, tail: string[]): boolean {
  switch (escape) {
    case '\\':
    case '"':
    case '/':
      return true;
    case 'u':
      return tail.length >= 4 && tail.slice(0, 4).every((c) => /^[0-9A-Fa-f]$/.test(c));
    case 'b':
    case 'f':
    case 'n':
    case 'r':
    case 't':
      // A letter after \f in \frac, for example, indicates a raw LaTeX command.
      return !(tail.length > 0 && /^[A-Za-z]$/.test(tail[0]));
    default:
      return false;
  }
}

/** One balanced object at a time; ambiguous escapes are repaired only inside string literals. */
function replyBlocks(reply: string): JsonObject[] | null {
  const chars = Array.from(reply);
  let index = 0;
  while (index < chars.length) {
    if (chars[index] !== '{') {
      index += 1;
      continue;
    }
    let json = '';
    let depth = 0;
    let quoted = false;
    do {
      const char = chars[index];
      index += 1;
      json += char;
      if (quoted && char === '\\' && index < chars.length) {
        const escape = chars[index];
        if (!isJsonEscape(escape, chars.slice(index + 1, index + 5))) json += '\\';
        json += escape;
        index += 1;
      } else if (char === '"') {
        quoted = !quoted;
      } else if (!quoted) {
        if (char === '{') depth += 1;
        if (char === '}') depth -= 1;
      }
    } while (depth > 0 && index < chars.length);
    try {
      const object: unknown = JSON.parse(json);
      if (isObject(object) && Array.isArray(object.blocks)) return object.blocks.filter(isObject);
    } catch {
      // Not this one: keep scanning.
    }
  }
  return null;
}

export function autoCheckParseChecks(reply: string, expectedTags: string[]): AutoCheckBlockResult[] {
  const allowed = new Set(expectedTags.map(normalizedTag).filter((t): t is string => t !== null));
  const seen = new Set<string>();
  const blocks = replyBlocks(reply);
  if (!blocks) throw new UnreadableReplyError(reply);
  const results: AutoCheckBlockResult[] = [];
  for (const block of blocks) {
    if (typeof block.id !== 'string') continue;
    const tag = normalizedTag(block.id);
    if (!tag || !allowed.has(tag) || seen.has(tag)) continue;
    seen.add(tag);
    const issues: CheckIssueRecord[] = [];
    for (const value of Array.isArray(block.issues) ? block.issues : []) {
      if (!isObject(value) || typeof value.severity !== 'string' || typeof value.summary !== 'string') continue;
      const severity = value.severity.trim().toLowerCase();
      if (severity !== 'warning' && severity !== 'error') continue;
      const related = (Array.isArray(value.related) ? value.related : [])
        .map((r) => (typeof r === 'string' ? normalizedTag(r) : null))
        .filter((r): r is string => r !== null);
      issues.push({
        severity: severity as CheckSeverity,
        summary: value.summary,
        detail: typeof value.detail === 'string' ? value.detail : '',
        related,
      });
    }
    results.push({ tag, reading: typeof block.reading === 'string' ? block.reading : '', issues });
  }
  return results;
}

export function autoCheckParsePageCheck(reply: string, expectedTags: string[]): AutoCheckPageResult {
  const marker = reply.indexOf(PAGE_MARKER);
  if (marker < 0) return { checks: autoCheckParseChecks(reply, expectedTags), markdown: '' };
  const checks = autoCheckParseChecks(reply.slice(0, marker), expectedTags);
  return { checks, markdown: cleanMarkdown(reply.slice(marker + PAGE_MARKER.length)) };
}

export function stripBlockComments(markdown: string): string {
  const pattern = '<!--[ \\t]*B[0-9]+[ \\t]*-->';
  const paragraph = new RegExp('(?:(?<![\\s\\S])|(?<=\\n\\n)|(?<=\\r\\n\\r\\n))[ \\t]*' + pattern + '[ \\t]*\\r?\\n[ \\t]*\\r?\\n', 'g');
  const markerLine = new RegExp('^[ \\t]*' + pattern + '[ \\t]*(?:\\r?\\n|$)', 'gm');
  return markdown.replace(paragraph, '').replace(markerLine, '').replace(new RegExp(pattern, 'g'), '');
}

// MARK: - Transcript cleanup (TranscriptCleanup)

function unfence(s: string): string {
  if (!s.startsWith('```') || !s.endsWith('```') || s.length < 6) return s;
  const firstNewline = s.indexOf('\n');
  if (firstNewline < 0) return s;
  const body = s.slice(firstNewline + 1, s.length - 3);
  if (body.includes('\n```')) return s; // several blocks, not a wrapper
  return body.trim();
}

export function cleanLatex(reply: string): string {
  let s = unfence(reply.trim());
  for (const [open, close] of [
    ['$$', '$$'],
    ['\\[', '\\]'],
    ['\\(', '\\)'],
    ['$', '$'],
  ]) {
    if (!(s.length > open.length + close.length && s.startsWith(open) && s.endsWith(close))) continue;
    const inner = s.slice(open.length, s.length - close.length);
    if (!inner.includes(open) && !inner.includes(close)) s = inner.trim();
    break;
  }
  return s;
}

export function cleanMarkdown(reply: string): string {
  return unfence(reply.trim()) + '\n';
}

// MARK: - Block labeling & AI segmentation

export function labelingUnits(blocks: InkBlock[]): LabelingUnit[] {
  const units: LabelingUnit[] = [];
  let lines = 0;
  let graphics = 0;
  const visit = (block: InkBlock) => {
    if (block.lines.length > 0) {
      for (const line of block.lines) {
        lines += 1;
        units.push({ tag: `L${lines}`, ids: [...new Set(line.strokeIds)].sort(), bounds: { ...line.bounds }, isLine: true });
      }
    } else if (block.kind !== 'image' && block.kind !== 'figure') {
      graphics += 1;
      units.push({ tag: `G${graphics}`, ids: [...new Set(block.strokeIds)].sort(), bounds: { ...block.bounds }, isLine: false });
    }
    block.children.forEach(visit);
  };
  blocks.forEach(visit);
  return units;
}

/** The outermost `{…}` of a reply, parsed; null when there is none. */
function outerObject(reply: string): JsonObject | null {
  const start = reply.indexOf('{');
  const end = reply.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const object: unknown = JSON.parse(reply.slice(start, end + 1));
    return isObject(object) ? object : null;
  } catch {
    return null;
  }
}

const KINDS: readonly InkBlockKind[] = ['text', 'formula', 'drawing', 'diagram', 'image', 'figure'];

export function parseBlockLabels(reply: string, units: LabelingUnit[]): BlockLabelRecord[] {
  const object = outerObject(reply);
  if (!object) throw new UnreadableReplyError(reply);
  const byTag = new Map<string, LabelingUnit>();
  for (const unit of units) if (!byTag.has(unit.tag)) byTag.set(unit.tag, unit);
  const labels = new Map<LabelingUnit, InkBlockKind>();
  for (const [key, value] of Object.entries(object)) {
    const unit = byTag.get(key.trim().toUpperCase());
    if (!unit || typeof value !== 'string') continue;
    const kind = value.trim().toLowerCase() as InkBlockKind;
    if (!KINDS.includes(kind)) continue;
    const allowed: InkBlockKind[] = unit.isLine ? ['text', 'formula'] : ['drawing', 'diagram', 'formula', 'text'];
    if (allowed.includes(kind)) labels.set(unit, kind);
  }
  return units.filter((u) => labels.has(u)).map((u) => ({ strokes: [...u.ids], kind: labels.get(u)! }));
}

export function parseBlockSegmentation(reply: string, units: LabelingUnit[]): BlockGroupRecord[] {
  const object = outerObject(reply);
  if (!object) throw new UnreadableReplyError(reply);
  const byTag = new Map<string, string[]>();
  for (const unit of units) if (!byTag.has(unit.tag)) byTag.set(unit.tag, unit.ids);
  const claimed = new Set<string>();
  const groups: BlockGroupRecord[] = [];
  for (const block of Array.isArray(object.blocks) ? object.blocks : []) {
    if (!isObject(block) || typeof block.kind !== 'string' || !Array.isArray(block.units)) continue;
    const kind = block.kind.trim().toLowerCase();
    if (kind !== 'text' && kind !== 'formula' && kind !== 'diagram' && kind !== 'drawing') continue;
    const ids = new Set<string>();
    for (const raw of block.units) {
      if (typeof raw !== 'string') continue;
      const tag = raw.trim().toUpperCase();
      const strokes = byTag.get(tag);
      if (strokes && !claimed.has(tag)) {
        claimed.add(tag);
        strokes.forEach((id) => ids.add(id));
      }
    }
    if (ids.size > 0) groups.push({ strokes: [...ids].sort(), kind });
  }
  return groups;
}
