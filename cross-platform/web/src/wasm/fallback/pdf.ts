/**
 * Wave-1 dev bridge: vector PDF 1.4 export matching macOS `PDFExport` (A4 portrait, pages built
 * like 全局转换 — blocks packed by `PageAssembler`, never cut — one scale and left edge for every
 * page, a block taller than a page shrunk onto its own page). Ink stays vector (non-zero fills of
 * the `StrokeGeometry` outlines, batched by consecutive colour), pictures are embedded upright
 * under the ink (JPEG passed through as `/DCTDecode`, PNG decoded into RGB + `/SMask` alpha).
 *
 * Pure TypeScript (no DOM): it runs in Node tests. Wave 2 replaces it with `inkboard-core::pdf`.
 */
import type { BoardState, InkBlock, InkPage, LayoutOptions, LayoutResult, PageOptions, PdfExportOptions, Rect, StrokeRecord } from '../contract';
import { PATH_CMD_CLOSE, PATH_CMD_CUBIC_TO, PATH_CMD_LINE_TO, PATH_CMD_MOVE_TO } from '../contract';
import { inflateZlib } from './inflate';

export interface PdfEngineCore {
  analyzeLayout(board: BoardState, options?: LayoutOptions): LayoutResult;
  assemblePages(blocks: InkBlock[], options?: PageOptions): InkPage[];
  strokeOutlineCommands(points: StrokeRecord['points'], width: number): Float64Array;
}

export interface PdfPageLayout {
  rect: Rect;
  /** Points per canvas unit. */
  scale: number;
  ids: string[];
}

const DEFAULTS = { pageWidth: 595.28, pageHeight: 841.89, margin: 36, minWidth: 720, padding: 8 } as const;

function resolved(options: PdfExportOptions | undefined) {
  return {
    pageWidth: options?.pageWidth ?? DEFAULTS.pageWidth,
    pageHeight: options?.pageHeight ?? DEFAULTS.pageHeight,
    margin: options?.margin ?? DEFAULTS.margin,
    minWidth: options?.minWidth ?? DEFAULTS.minWidth,
    padding: options?.padding ?? DEFAULTS.padding,
    title: options?.title ?? null,
  };
}

/** `PDFExport.layout`: one column of A4 pages, each with its own scale. */
export function pdfLayout(core: PdfEngineCore, board: BoardState, options?: PdfExportOptions): PdfPageLayout[] {
  const o = resolved(options);
  const printable = { width: o.pageWidth - 2 * o.margin, height: o.pageHeight - 2 * o.margin };
  const view: BoardState = { ...board, images: board.images.map((im) => ({ id: im.id, frame: im.frame, dataBase64: '' })) };
  delete view.autoCheck;
  const blocks = core.analyzeLayout(view).blocks;
  const pages = core.assemblePages(blocks, {
    aspect: printable.height / printable.width,
    minWidth: o.minWidth,
    // One column: wide boards are scaled down, not tiled.
    maxSide: Number.MAX_VALUE,
    padding: o.padding,
  });
  return pages.map((page) => ({
    rect: page.rect,
    scale: Math.min(printable.width / Math.max(page.rect.width, o.minWidth), printable.height / page.rect.height),
    ids: page.ids,
  }));
}

// MARK: - Pictures

interface PdfImage {
  width: number;
  height: number;
  /** Image dictionary entries besides size / type. */
  dict: string;
  data: Uint8Array;
  /** Optional soft mask (alpha) as raw 8-bit gray. */
  alpha: Uint8Array | null;
}

function base64ToBytes(base64: string): Uint8Array {
  if (typeof atob === 'function') {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }
  // Node without atob (very old): Buffer is always there.
  return new Uint8Array((globalThis as unknown as { Buffer: { from(s: string, e: string): Uint8Array } }).Buffer.from(base64, 'base64'));
}

function jpegInfo(bytes: Uint8Array): { width: number; height: number; components: number } | null {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let i = 2;
  while (i + 9 < bytes.length) {
    if (bytes[i] !== 0xff) {
      i += 1;
      continue;
    }
    const marker = bytes[i + 1];
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2;
      continue;
    }
    const length = (bytes[i + 2] << 8) | bytes[i + 3];
    // SOF0..SOF15 except DHT (C4), JPG (C8), DAC (CC).
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return {
        height: (bytes[i + 5] << 8) | bytes[i + 6],
        width: (bytes[i + 7] << 8) | bytes[i + 8],
        components: bytes[i + 9],
      };
    }
    i += 2 + length;
  }
  return null;
}

function decodePng(bytes: Uint8Array): PdfImage | null {
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  if (!sig.every((b, i) => bytes[i] === b)) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 8;
  let width = 0;
  let height = 0;
  let depth = 0;
  let colorType = 0;
  let interlace = 0;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  while (pos + 8 <= bytes.length) {
    const length = view.getUint32(pos);
    const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
    const body = bytes.subarray(pos + 8, pos + 8 + length);
    if (type === 'IHDR') {
      width = view.getUint32(pos + 8);
      height = view.getUint32(pos + 12);
      depth = bytes[pos + 16];
      colorType = bytes[pos + 17];
      interlace = bytes[pos + 20];
    } else if (type === 'PLTE') palette = body;
    else if (type === 'tRNS') trns = body;
    else if (type === 'IDAT') idat.push(body);
    else if (type === 'IEND') break;
    pos += 12 + length;
  }
  if (!width || !height || interlace !== 0) return null;
  const channels = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 3 ? 1 : colorType === 4 ? 2 : colorType === 6 ? 4 : 0;
  if (!channels || (depth !== 8 && depth !== 16 && !(depth < 8 && (colorType === 0 || colorType === 3)))) return null;
  const total = idat.reduce((n, c) => n + c.length, 0);
  const compressed = new Uint8Array(total);
  let offset = 0;
  for (const c of idat) {
    compressed.set(c, offset);
    offset += c.length;
  }

  // Opaque 8-bit gray / RGB: pass the zlib stream through with the PNG predictor.
  if (depth === 8 && (colorType === 0 || colorType === 2) && !trns) {
    const colors = colorType === 0 ? 1 : 3;
    return {
      width,
      height,
      dict: `/ColorSpace /${colors === 1 ? 'DeviceGray' : 'DeviceRGB'} /BitsPerComponent 8 /Filter /FlateDecode /DecodeParms << /Predictor 15 /Colors ${colors} /BitsPerComponent 8 /Columns ${width} >>`,
      data: compressed,
      alpha: null,
    };
  }

  const bitsPerPixel = channels * depth;
  const stride = Math.ceil((width * bitsPerPixel) / 8);
  const bpp = Math.max(1, bitsPerPixel >> 3);
  let raw: Uint8Array;
  try {
    raw = inflateZlib(compressed, (stride + 1) * height);
  } catch {
    return null;
  }
  if (raw.length < (stride + 1) * height) return null;
  const pixels = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? pixels[dst + x - bpp] : 0;
      const b = y > 0 ? pixels[dst - stride + x] : 0;
      const c = x >= bpp && y > 0 ? pixels[dst - stride + x - bpp] : 0;
      let v = raw[src + x];
      switch (filter) {
        case 1:
          v += a;
          break;
        case 2:
          v += b;
          break;
        case 3:
          v += (a + b) >> 1;
          break;
        case 4: {
          const p = a + b - c;
          const pa = Math.abs(p - a);
          const pb = Math.abs(p - b);
          const pc = Math.abs(p - c);
          v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
          break;
        }
        default:
          break;
      }
      pixels[dst + x] = v & 255;
    }
  }

  const rgb = new Uint8Array(width * height * 3);
  let alpha: Uint8Array | null = colorType === 4 || colorType === 6 || trns ? new Uint8Array(width * height).fill(255) : null;
  const sample = (row: number, index: number): number => {
    // index-th sample of the row, scaled to 8 bits.
    if (depth === 8) return pixels[row * stride + index];
    if (depth === 16) return pixels[row * stride + index * 2];
    const perByte = 8 / depth;
    const byte = pixels[row * stride + Math.floor(index / perByte)];
    const shift = 8 - depth * ((index % perByte) + 1);
    return (byte >> shift) & ((1 << depth) - 1);
  };
  const maxLow = (1 << depth) - 1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = y * width + x;
      let r: number;
      let g: number;
      let b: number;
      if (colorType === 3) {
        const idx = sample(y, x);
        r = palette?.[idx * 3] ?? 0;
        g = palette?.[idx * 3 + 1] ?? 0;
        b = palette?.[idx * 3 + 2] ?? 0;
        if (alpha && trns) alpha[p] = idx < trns.length ? trns[idx] : 255;
      } else if (colorType === 0 || colorType === 4) {
        let v = sample(y, x * channels);
        if (depth < 8) v = Math.round((v * 255) / maxLow);
        r = g = b = v;
        if (colorType === 4 && alpha) alpha[p] = sample(y, x * channels + 1);
        else if (alpha && trns && trns.length >= 2) {
          const key = depth === 16 ? trns[0] : (trns[0] << 8) | trns[1];
          if (sample(y, x) === (depth === 16 ? key : key & maxLow)) alpha[p] = 0;
        }
      } else {
        r = sample(y, x * channels);
        g = sample(y, x * channels + 1);
        b = sample(y, x * channels + 2);
        if (colorType === 6 && alpha) alpha[p] = sample(y, x * channels + 3);
      }
      rgb[p * 3] = r;
      rgb[p * 3 + 1] = g;
      rgb[p * 3 + 2] = b;
    }
  }
  if (alpha && alpha.every((v) => v === 255)) alpha = null;
  return { width, height, dict: '/ColorSpace /DeviceRGB /BitsPerComponent 8', data: rgb, alpha };
}

function decodeImage(base64: string): PdfImage | null {
  if (!base64) return null;
  let bytes: Uint8Array;
  try {
    bytes = base64ToBytes(base64);
  } catch {
    return null;
  }
  const jpeg = jpegInfo(bytes);
  if (jpeg) {
    const space = jpeg.components === 1 ? 'DeviceGray' : jpeg.components === 4 ? 'DeviceCMYK' : 'DeviceRGB';
    const decode = jpeg.components === 4 ? ' /Decode [1 0 1 0 1 0 1 0]' : '';
    return { width: jpeg.width, height: jpeg.height, dict: `/ColorSpace /${space} /BitsPerComponent 8 /Filter /DCTDecode${decode}`, data: bytes, alpha: null };
  }
  return decodePng(bytes);
}

// MARK: - Writer

const encoder = new TextEncoder();

function num(v: number): string {
  if (!Number.isFinite(v)) return '0';
  const r = Math.round(v * 1000) / 1000;
  return Object.is(r, -0) ? '0' : String(r);
}

/** PDF text string: ASCII as a literal, anything else as UTF-16BE hex with BOM. */
function pdfString(s: string): string {
  if (/^[\x20-\x7e]*$/.test(s)) return `(${s.replace(/[\\()]/g, (c) => '\\' + c)})`;
  let hex = 'FEFF';
  for (let i = 0; i < s.length; i++) hex += s.charCodeAt(i).toString(16).padStart(4, '0').toUpperCase();
  return `<${hex}>`;
}

class PdfWriter {
  private chunks: Uint8Array[] = [];
  private length = 0;
  private offsets: number[] = [];

  /** Reserves object numbers (1-based). */
  objectCount = 0;
  reserve(): number {
    return ++this.objectCount;
  }

  write(s: string | Uint8Array): void {
    const bytes = typeof s === 'string' ? encoder.encode(s) : s;
    this.chunks.push(bytes);
    this.length += bytes.length;
  }

  object(id: number, body: string): void {
    this.offsets[id] = this.length;
    this.write(`${id} 0 obj\n${body}\nendobj\n`);
  }

  stream(id: number, dict: string, data: Uint8Array): void {
    this.offsets[id] = this.length;
    this.write(`${id} 0 obj\n<< ${dict} /Length ${data.length} >>\nstream\n`);
    this.write(data);
    this.write('\nendstream\nendobj\n');
  }

  finish(rootId: number, infoId: number): Uint8Array {
    const xref = this.length;
    let table = `xref\n0 ${this.objectCount + 1}\n0000000000 65535 f \n`;
    for (let i = 1; i <= this.objectCount; i++) table += `${String(this.offsets[i] ?? 0).padStart(10, '0')} 00000 n \n`;
    this.write(table);
    this.write(`trailer\n<< /Size ${this.objectCount + 1} /Root ${rootId} 0 R /Info ${infoId} 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
    const out = new Uint8Array(this.length);
    let offset = 0;
    for (const c of this.chunks) {
      out.set(c, offset);
      offset += c.length;
    }
    return out;
  }
}

function pathOps(commands: Float64Array): string {
  let s = '';
  for (let i = 0; i < commands.length; ) {
    switch (commands[i]) {
      case PATH_CMD_MOVE_TO:
        s += `${num(commands[i + 1])} ${num(commands[i + 2])} m\n`;
        i += 3;
        break;
      case PATH_CMD_LINE_TO:
        s += `${num(commands[i + 1])} ${num(commands[i + 2])} l\n`;
        i += 3;
        break;
      case PATH_CMD_CUBIC_TO:
        s += `${num(commands[i + 1])} ${num(commands[i + 2])} ${num(commands[i + 3])} ${num(commands[i + 4])} ${num(commands[i + 5])} ${num(commands[i + 6])} c\n`;
        i += 7;
        break;
      case PATH_CMD_CLOSE:
        s += 'h\n';
        i += 1;
        break;
      default:
        return s;
    }
  }
  return s;
}

const intersects = (a: Rect, b: Rect) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

/** `PDFExport.data`: null for an empty board. */
export function exportPdf(core: PdfEngineCore, board: BoardState, options?: PdfExportOptions): Uint8Array | null {
  const o = resolved(options);
  const pages = pdfLayout(core, board, options);
  if (pages.length === 0) return null;

  const w = new PdfWriter();
  w.write('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n');
  const catalogId = w.reserve();
  const pagesId = w.reserve();
  const infoId = w.reserve();
  const resourcesId = w.reserve();

  // Pictures, decoded once and shared by every page.
  const imageNames = new Map<string, string>();
  const imageObjects: string[] = [];
  for (const image of board.images) {
    if (!pages.some((p) => p.ids.includes(image.id))) continue;
    const decoded = decodeImage(image.dataBase64);
    if (!decoded) continue;
    const name = `Im${imageNames.size}`;
    const id = w.reserve();
    let smask = '';
    if (decoded.alpha) {
      const maskId = w.reserve();
      w.stream(maskId, `/Type /XObject /Subtype /Image /Width ${decoded.width} /Height ${decoded.height} /ColorSpace /DeviceGray /BitsPerComponent 8`, decoded.alpha);
      smask = ` /SMask ${maskId} 0 R`;
    }
    w.stream(id, `/Type /XObject /Subtype /Image /Width ${decoded.width} /Height ${decoded.height} ${decoded.dict}${smask}`, decoded.data);
    imageNames.set(image.id, name);
    imageObjects.push(`/${name} ${id} 0 R`);
  }

  // Alpha states for translucent ink.
  const alphas = new Map<number, string>();
  for (const stroke of board.strokes) {
    if (stroke.color.alpha < 255 && !alphas.has(stroke.color.alpha)) alphas.set(stroke.color.alpha, `GS${alphas.size}`);
  }
  const gsEntries = [...alphas].map(([a, name]) => `/${name} << /Type /ExtGState /ca ${num(a / 255)} /CA ${num(a / 255)} >>`);
  w.object(
    resourcesId,
    `<< /ProcSet [/PDF /ImageB /ImageC] /XObject << ${imageObjects.join(' ')} >> /ExtGState << ${gsEntries.join(' ')} >> >>`,
  );

  const pageIds: number[] = [];
  for (const page of pages) {
    const ids = new Set(page.ids);
    const r = page.rect;
    let content = 'q\n';
    // PDF space is y-up from the bottom-left corner; canvas coordinates are y-down.
    content += `${num(page.scale)} 0 0 ${num(-page.scale)} ${num(o.margin)} ${num(o.pageHeight - o.margin)} cm\n`;
    content += `1 0 0 1 ${num(-r.x)} ${num(-r.y)} cm\n`;
    content += `${num(r.x)} ${num(r.y)} ${num(r.width)} ${num(r.height)} re W n\n`;
    for (const image of board.images) {
      const name = imageNames.get(image.id);
      if (!name || !ids.has(image.id) || !intersects(image.frame, r)) continue;
      const f = image.frame;
      // Upright in the y-down space: the image's bottom row lands at the frame's bottom edge.
      content += `q ${num(f.width)} 0 0 ${num(-f.height)} ${num(f.x)} ${num(f.y + f.height)} cm /${name} Do Q\n`;
    }
    // Ink: consecutive strokes of one colour in one non-zero fill (Z-order kept).
    let batchKey = '';
    let batch = '';
    const flush = () => {
      if (batch) content += batch + 'f\n';
      batch = '';
      batchKey = '';
    };
    for (const stroke of board.strokes) {
      if (!ids.has(stroke.id) || !intersects(stroke.bounds, r)) continue;
      const c = stroke.color;
      const key = `${c.red},${c.green},${c.blue},${c.alpha}`;
      if (key !== batchKey) {
        flush();
        batchKey = key;
        const gs = alphas.get(c.alpha);
        content += `${gs ? `/${gs} gs ` : ''}${num(c.red / 255)} ${num(c.green / 255)} ${num(c.blue / 255)} rg\n`;
      }
      batch += pathOps(core.strokeOutlineCommands(stroke.points, stroke.width));
    }
    flush();
    content += 'Q\n';
    const contentId = w.reserve();
    w.stream(contentId, '', encoder.encode(content));
    const pageId = w.reserve();
    w.object(
      pageId,
      `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${num(o.pageWidth)} ${num(o.pageHeight)}] /Resources ${resourcesId} 0 R /Contents ${contentId} 0 R >>`,
    );
    pageIds.push(pageId);
  }

  w.object(pagesId, `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`);
  w.object(catalogId, `<< /Type /Catalog /Pages ${pagesId} 0 R >>`);
  w.object(infoId, `<< /Creator (Inkboard)${o.title ? ` /Title ${pdfString(o.title)}` : ''} >>`);
  return w.finish(catalogId, infoId);
}
