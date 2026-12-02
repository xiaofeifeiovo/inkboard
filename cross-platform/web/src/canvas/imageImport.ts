/**
 * Turns pasted / dropped / picked files into what a `BoardImageRecord` stores (macOS
 * `ImageImport.prepare`): PNG and JPEG are kept byte for byte; anything else (GIF, WebP, HEIC,
 * BMP…), a JPEG with an EXIF rotation, or a picture larger than 4096 px is re-encoded upright —
 * JPEG for photos, PNG otherwise. Natural size honours a PNG's DPI (a Retina screenshot comes in at
 * the size it had on screen).
 */
import type { PreparedImage } from '../model/store';
import { bytesToBase64, sniffImageType } from './base64';

export const MAX_IMAGE_PIXELS = 4096;

export function isImageFile(file: File): boolean {
  if (file.type.startsWith('image/')) return true;
  return /\.(png|jpe?g|gif|webp|heic|heif|bmp|avif|tiff?)$/i.test(file.name);
}

/** EXIF orientation (1…8) of a JPEG, 1 when absent. */
export function jpegOrientation(bytes: Uint8Array): number {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return 1;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 2;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) return 1;
    const marker = bytes[offset + 1];
    const length = view.getUint16(offset + 2);
    if (marker === 0xe1 && offset + 10 <= bytes.length && view.getUint32(offset + 4) === 0x45786966) {
      const tiff = offset + 10;
      if (tiff + 8 > bytes.length) return 1;
      const little = view.getUint16(tiff) === 0x4949;
      const ifd = tiff + view.getUint32(tiff + 4, little);
      if (ifd + 2 > bytes.length) return 1;
      const entries = view.getUint16(ifd, little);
      for (let i = 0; i < entries; i++) {
        const entry = ifd + 2 + i * 12;
        if (entry + 10 > bytes.length) return 1;
        if (view.getUint16(entry, little) === 0x0112) return view.getUint16(entry + 8, little) || 1;
      }
      return 1;
    }
    if (marker === 0xda) return 1;
    offset += 2 + length;
  }
  return 1;
}

/** DPI from a PNG `pHYs` chunk (null when absent or not in metres). */
export function pngDpi(bytes: Uint8Array): number | null {
  if (bytes.length < 33) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 8;
  while (offset + 12 <= bytes.length) {
    const length = view.getUint32(offset);
    const type = String.fromCharCode(bytes[offset + 4], bytes[offset + 5], bytes[offset + 6], bytes[offset + 7]);
    if (type === 'pHYs' && length >= 9 && offset + 17 <= bytes.length) {
      const ppmX = view.getUint32(offset + 8);
      const unit = bytes[offset + 16];
      return unit === 1 ? ppmX * 0.0254 : null;
    }
    if (type === 'IDAT' || type === 'IEND') return null;
    offset += 12 + length;
  }
  return null;
}

async function decodeUpright(blob: Blob): Promise<ImageBitmap | HTMLImageElement> {
  if (typeof createImageBitmap === 'function') {
    try {
      return await createImageBitmap(blob, { imageOrientation: 'from-image' });
    } catch {
      // Some engines reject options or formats; try <img>, which also applies EXIF orientation.
    }
  }
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    return img;
  } finally {
    URL.revokeObjectURL(url);
  }
}

function sizeOf(image: ImageBitmap | HTMLImageElement): { width: number; height: number } {
  return 'naturalWidth' in image ? { width: image.naturalWidth, height: image.naturalHeight } : { width: image.width, height: image.height };
}

async function encode(image: ImageBitmap | HTMLImageElement, width: number, height: number, type: 'image/png' | 'image/jpeg'): Promise<Uint8Array> {
  let blob: Blob | null;
  if (typeof OffscreenCanvas !== 'undefined') {
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d')!;
    if (type === 'image/jpeg') {
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, width, height);
    }
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(image, 0, 0, width, height);
    blob = await canvas.convertToBlob({ type, quality: 0.9 });
  } else {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d')!;
    if (type === 'image/jpeg') {
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, width, height);
    }
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(image, 0, 0, width, height);
    blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, 0.9));
  }
  if (!blob) throw new Error('encode failed');
  return new Uint8Array(await blob.arrayBuffer());
}

/** Prepared picture, or null when `blob` isn't a readable image. */
export async function prepareImage(blob: Blob, maxPixels = MAX_IMAGE_PIXELS): Promise<PreparedImage | null> {
  try {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const sniffed = sniffImageType(bytes);
    const isPng = sniffed === 'image/png';
    const isJpeg = sniffed === 'image/jpeg';
    const orientation = isJpeg ? jpegOrientation(bytes) : 1;
    const image = await decodeUpright(blob);
    const { width, height } = sizeOf(image);
    if (!(width > 0 && height > 0)) return null;

    const dpi = isPng ? pngDpi(bytes) : null;
    const unit = dpi && dpi >= 72 && dpi <= 600 ? 72 / dpi : 1;
    const natural = { width: width * unit, height: height * unit };

    if ((isPng || isJpeg) && orientation === 1 && Math.max(width, height) <= maxPixels) {
      closeImage(image);
      return { dataBase64: bytesToBase64(bytes), ...natural };
    }

    const factor = Math.min(1, maxPixels / Math.max(width, height));
    const w = Math.max(1, Math.round(width * factor));
    const h = Math.max(1, Math.round(height * factor));
    const isPhoto = isJpeg || /heic|heif|jpe?g/i.test(blob.type);
    const encoded = await encode(image, w, h, isPhoto ? 'image/jpeg' : 'image/png');
    closeImage(image);
    return { dataBase64: bytesToBase64(encoded), ...natural };
  } catch {
    return null;
  }
}

function closeImage(image: ImageBitmap | HTMLImageElement): void {
  if ('close' in image) image.close();
}

/** Picture files carried by a paste or drop. */
export function imageFilesFrom(data: DataTransfer | null): File[] {
  if (!data) return [];
  const files: File[] = [];
  for (const item of Array.from(data.items ?? [])) {
    if (item.kind === 'file') {
      const file = item.getAsFile();
      if (file && isImageFile(file)) files.push(file);
    }
  }
  if (files.length === 0) for (const file of Array.from(data.files ?? [])) if (isImageFile(file)) files.push(file);
  return files;
}
