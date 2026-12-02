/** Id-set helpers for check units, checks and pages (all identified by their stroke ids). */
import type { BlockCheckRecord, CheckUnit, FixedPageRecord, InkPage } from '../wasm/contract';

const cache = new WeakMap<object, ReadonlySet<string>>();

function cached(owner: object, ids: () => Iterable<string>): ReadonlySet<string> {
  let s = cache.get(owner);
  if (!s) {
    s = new Set(ids());
    cache.set(owner, s);
  }
  return s;
}

export const unitIds = (u: CheckUnit): ReadonlySet<string> => cached(u, () => u.strokeIds);
export const checkIds = (c: BlockCheckRecord): ReadonlySet<string> => cached(c, () => c.strokes);
export const pageIds = (p: InkPage | FixedPageRecord): ReadonlySet<string> => cached(p, () => p.ids);

export function overlapCount(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  let n = 0;
  for (const id of small) if (large.has(id)) n += 1;
  return n;
}

export const intersects = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean => {
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const id of small) if (large.has(id)) return true;
  return false;
};

export const disjoint = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean => !intersects(a, b);

export function sameIds(a: ReadonlySet<string> | null | undefined, b: ReadonlySet<string> | null | undefined): boolean {
  if (!a || !b) return false;
  return a.size === b.size && overlapCount(a, b) === a.size;
}

export function isSubset(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size > b.size) return false;
  for (const id of a) if (!b.has(id)) return false;
  return true;
}

export function union(sets: Iterable<ReadonlySet<string>>): Set<string> {
  const out = new Set<string>();
  for (const s of sets) for (const id of s) out.add(id);
  return out;
}

/** Sorted array form (stored in `.inkboard` like Swift: ids sorted). */
export const sortedIds = (ids: Iterable<string>): string[] => [...ids].sort();
