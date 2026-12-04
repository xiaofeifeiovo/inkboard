/**
 * TypeScript port of Swift `BoardStore` (`.sumink` / legacy `.inkboard` v1/v2 JSON + optional `autoCheck`).
 * Wave-1 dev bridge; Wave 2 delegates to `sumink-core` for byte-exact golden output.
 */
import type {
  AutoCheckStateRecord,
  BlockCheckRecord,
  BlockGroupRecord,
  BlockLabelRecord,
  BoardImageRecord,
  BoardState,
  CheckIssueRecord,
  FixedPageRecord,
  InkBlockKind,
  InkPoint,
  StrokeRecord,
} from '../contract';
import { BLACK, colorToHex, parseHexColor, sameColor } from '../../model/color';
import { isUuid } from '../../model/ids';
import { makeStroke } from './ops';

export const SUMINK_VERSION = 2;

const r2 = (v: number) => Math.round(v * 100) / 100;
const KINDS: readonly InkBlockKind[] = ['text', 'formula', 'drawing', 'diagram', 'image', 'figure'];
const GROUP_KINDS = ['text', 'formula', 'drawing', 'diagram'] as const;

const sortIds = (ids: Iterable<string>) => Array.from(new Set(Array.from(ids, (id) => id.toUpperCase()))).sort();

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function idList(v: unknown): string[] {
  return Array.isArray(v) ? v.filter(isUuid).map((id) => id.toUpperCase()) : [];
}

export function decodeSuminkJson(jsonText: string): BoardState {
  const file: unknown = JSON.parse(jsonText);
  if (!isRecord(file) || !Array.isArray(file.strokes)) throw new Error('Not a .sumink/.inkboard file: missing "strokes"');

  const strokes: StrokeRecord[] = [];
  for (const raw of file.strokes) {
    if (!isRecord(raw) || !isUuid(raw.id) || typeof raw.width !== 'number' || !Array.isArray(raw.points)) {
      throw new Error('Invalid stroke record');
    }
    const flat = raw.points as unknown[];
    if (flat.length < 3) continue;
    const points: InkPoint[] = [];
    for (let i = 0; i + 2 < flat.length; i += 3) {
      points.push({ x: Number(flat[i]), y: Number(flat[i + 1]), pressure: Number(flat[i + 2]) });
    }
    const color = (typeof raw.color === 'string' && parseHexColor(raw.color)) || { ...BLACK };
    strokes.push(makeStroke(raw.id.toUpperCase(), points, raw.width, color));
  }

  const images: BoardImageRecord[] = [];
  for (const raw of Array.isArray(file.images) ? file.images : []) {
    if (!isRecord(raw) || !isUuid(raw.id) || !Array.isArray(raw.frame) || typeof raw.data !== 'string') continue;
    const f = raw.frame.map(Number);
    if (f.length !== 4 || !(f[2] > 0) || !(f[3] > 0)) continue;
    images.push({ id: raw.id.toUpperCase(), frame: { x: f[0], y: f[1], width: f[2], height: f[3] }, dataBase64: raw.data });
  }

  const present = new Set(strokes.map((s) => s.id));
  const labelMap = new Map<string, BlockLabelRecord>();
  for (const raw of Array.isArray(file.labels) ? file.labels : []) {
    if (!isRecord(raw) || !KINDS.includes(raw.kind as InkBlockKind)) continue;
    const ids = sortIds(idList(raw.strokes));
    if (ids.length === 0 || !ids.every((id) => present.has(id))) continue;
    labelMap.set(ids.join(','), { strokes: ids, kind: raw.kind as InkBlockKind });
  }

  const groups: BlockGroupRecord[] = [];
  for (const raw of Array.isArray(file.groups) ? file.groups : []) {
    if (!isRecord(raw) || !(GROUP_KINDS as readonly string[]).includes(raw.kind as string)) continue;
    const ids = sortIds(idList(raw.strokes).filter((id) => present.has(id)));
    if (ids.length > 0) groups.push({ strokes: ids, kind: raw.kind as BlockGroupRecord['kind'] });
  }

  const board: BoardState = { strokes, images, labels: Array.from(labelMap.values()), groups };
  const autoCheck = decodeAutoCheck(file.autoCheck, board);
  if (autoCheck) board.autoCheck = autoCheck;
  return board;
}

function decodeAutoCheck(raw: unknown, board: BoardState): AutoCheckStateRecord | undefined {
  if (!isRecord(raw)) return undefined;
  const nextTag = Number(raw.nextTag);
  if (!Number.isInteger(nextTag) || nextTag <= 0 || !Array.isArray(raw.checks) || !Array.isArray(raw.pages)) return undefined;
  const checks: BlockCheckRecord[] = [];
  for (const c of raw.checks) {
    if (!isRecord(c) || typeof c.tag !== 'string') return undefined;
    const issues: CheckIssueRecord[] = Array.isArray(c.issues)
      ? c.issues.filter(isRecord).map((i) => ({
          severity: i.severity === 'error' ? 'error' : 'warning',
          summary: String(i.summary ?? ''),
          detail: String(i.detail ?? ''),
          related: Array.isArray(i.related) ? i.related.map(String) : [],
        }))
      : [];
    checks.push({
      tag: c.tag,
      strokes: idList(c.strokes),
      reading: String(c.reading ?? ''),
      dismissed: c.dismissed === true,
      issues,
    });
  }
  const pages: FixedPageRecord[] = [];
  for (const p of raw.pages) {
    if (!isRecord(p) || !Array.isArray(p.rect)) continue;
    const r = p.rect.map(Number);
    if (r.length !== 4 || !(r[2] > 0) || !(r[3] > 0)) continue;
    pages.push({
      ids: idList(p.ids),
      rect: [r[0], r[1], r[2], r[3]],
      tags: Array.isArray(p.tags) ? p.tags.map(String) : [],
      markdown: String(p.markdown ?? ''),
    });
  }
  return prune({ enabled: raw.enabled === true, nextTag, checks, pages }, board);
}

function prune(state: AutoCheckStateRecord, board: BoardState): AutoCheckStateRecord {
  const strokes = new Set(board.strokes.map((s) => s.id));
  const all = new Set([...strokes, ...board.images.map((i) => i.id)]);
  return {
    ...state,
    checks: state.checks.filter((c) => c.strokes.some((id) => strokes.has(id))),
    pages: state.pages.filter((p) => p.ids.some((id) => all.has(id))),
  };
}

function isEmptyAutoCheck(s: AutoCheckStateRecord): boolean {
  return !s.enabled && s.checks.length === 0 && s.pages.length === 0;
}

export function encodeSuminkJson(board: BoardState): string {
  const present = new Set(board.strokes.map((s) => s.id));
  const file: Record<string, unknown> = {
    version: SUMINK_VERSION,
    strokes: board.strokes.map((s) => {
      const record: Record<string, unknown> = {
        id: s.id.toUpperCase(),
        width: s.width,
        points: s.points.flatMap((p) => [r2(p.x), r2(p.y), r2(p.pressure)]),
      };
      if (!sameColor(s.color, BLACK)) record.color = colorToHex(s.color);
      return record;
    }),
    images: board.images.map((im) => ({
      id: im.id.toUpperCase(),
      frame: [r2(im.frame.x), r2(im.frame.y), r2(im.frame.width), r2(im.frame.height)],
      data: im.dataBase64,
    })),
  };

  const labels = board.labels
    .map((l) => ({ strokes: sortIds(l.strokes), kind: l.kind }))
    .filter((l) => l.strokes.length > 0 && l.strokes.every((id) => present.has(id)))
    .sort((a, b) => (a.strokes[0] < b.strokes[0] ? -1 : a.strokes[0] > b.strokes[0] ? 1 : 0));
  if (labels.length > 0) file.labels = labels;

  const groups = board.groups
    .map((g) => ({ strokes: sortIds(g.strokes.filter((id) => present.has(id.toUpperCase()))), kind: g.kind }))
    .filter((g) => g.strokes.length > 0);
  if (groups.length > 0) file.groups = groups;

  if (board.autoCheck) {
    const state = prune(board.autoCheck, board);
    if (!isEmptyAutoCheck(state)) {
      file.autoCheck = {
        enabled: state.enabled,
        nextTag: state.nextTag,
        checks: state.checks.map((c) => ({
          tag: c.tag,
          strokes: sortIds(c.strokes),
          reading: c.reading,
          dismissed: c.dismissed,
          issues: c.issues,
        })),
        pages: state.pages.map((p) => ({ ids: sortIds(p.ids), rect: p.rect, tags: p.tags, markdown: p.markdown })),
      };
    }
  }
  return JSON.stringify(file);
}
