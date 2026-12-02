/**
 * Tells when a block is finished: only when the user starts writing in another block (no pause
 * timer — the user may be thinking). macOS `WritingTracker` (docs/auto-check.md §3).
 */
import type { CheckUnit } from '../wasm/contract';
import { intersects, overlapCount, unitIds } from './sets';

export class WritingTracker {
  /** The stroke written last; null before any writing. */
  lastStroke: string | null = null;
  /** Strokes of the block being written (as of the last stroke). */
  writingIds: ReadonlySet<string> = new Set();

  /**
   * Call after a stroke is committed. Returns the surviving parts of the previous writing block
   * outside the new stroke's unit (they are finished), in the units' reading order.
   */
  didWriteUnits(stroke: string, units: readonly CheckUnit[]): CheckUnit[] {
    const previous = this.writingIds;
    const current = units.find((u) => unitIds(u).has(stroke)) ?? null;
    this.lastStroke = stroke;
    this.writingIds = current ? unitIds(current) : new Set();
    if (!current || previous.size === 0) return [];
    return units.filter((u) => !unitIds(u).has(stroke) && intersects(unitIds(u), previous));
  }

  /** The unit being written: the one holding the last stroke, else the largest surviving fragment. */
  currentUnit(units: readonly CheckUnit[]): CheckUnit | null {
    if (this.lastStroke) {
      const last = this.lastStroke;
      const current = units.find((u) => unitIds(u).has(last));
      if (current) return current;
    }
    if (this.writingIds.size === 0) return null;
    let best: CheckUnit | null = null;
    let bestCount = 0;
    for (const unit of units) {
      const count = overlapCount(unitIds(unit), this.writingIds);
      if (count > bestCount) {
        best = unit;
        bestCount = count;
      }
    }
    return best;
  }

  reset(): void {
    this.lastStroke = null;
    this.writingIds = new Set();
  }
}
