/**
 * Decoded pictures, shared by every board snapshot (undo history, exports). A picture is decoded
 * once per payload into an `ImageBitmap` (off-main-thread decode) or, where unavailable, an
 * `HTMLImageElement`. `onDecoded` lets the renderer repaint when a picture becomes ready.
 */
import type { BoardImageRecord } from '../wasm/contract';
import { base64ToBytes, sniffImageType } from './base64';

export type DecodedImage = ImageBitmap | HTMLImageElement;

interface Entry {
  data: string;
  image: DecodedImage | null;
  failed: boolean;
  promise: Promise<DecodedImage | null>;
}

export class ImageCache {
  private entries = new Map<string, Entry>();
  onDecoded: (() => void) | null = null;

  /** The decoded picture, or null while it is still decoding (decoding starts on first request). */
  get(record: BoardImageRecord): DecodedImage | null {
    return this.entry(record).image;
  }

  /** Resolves once the picture is decoded (null if it can't be). */
  ensure(record: BoardImageRecord): Promise<DecodedImage | null> {
    return this.entry(record).promise;
  }

  /** Releases pictures no longer referenced by any of `liveIds`. */
  prune(liveIds: ReadonlySet<string>): void {
    for (const [id, entry] of this.entries) {
      if (!liveIds.has(id)) {
        if (entry.image && 'close' in entry.image) entry.image.close();
        this.entries.delete(id);
      }
    }
  }

  private entry(record: BoardImageRecord): Entry {
    const existing = this.entries.get(record.id);
    if (existing && existing.data === record.dataBase64) return existing;
    const entry: Entry = { data: record.dataBase64, image: null, failed: false, promise: Promise.resolve(null) };
    entry.promise = decode(record.dataBase64).then(
      (image) => {
        entry.image = image;
        entry.failed = image === null;
        if (image && this.entries.get(record.id) === entry) this.onDecoded?.();
        return image;
      },
      () => {
        entry.failed = true;
        return null;
      },
    );
    this.entries.set(record.id, entry);
    return entry;
  }
}

async function decode(base64: string): Promise<DecodedImage | null> {
  if (!base64) return null;
  const bytes = base64ToBytes(base64);
  const type = sniffImageType(bytes) ?? 'image/png';
  const blob = new Blob([bytes as BlobPart], { type });
  if (typeof createImageBitmap === 'function') {
    try {
      return await createImageBitmap(blob);
    } catch {
      // Fall through to <img> (e.g. older Safari with some JPEGs).
    }
  }
  if (typeof Image === 'undefined') return null;
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.decoding = 'async';
    img.src = url;
    await img.decode();
    return img;
  } catch {
    return null;
  } finally {
    // Safe: a decoded <img> keeps its pixels.
    URL.revokeObjectURL(url);
  }
}
