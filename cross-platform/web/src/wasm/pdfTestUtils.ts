/**
 * Test-only PDF 1.4 reader (mirrors `ParsedPdf` in `crates/inkboard-core/tests/stage2_golden_tests.rs`):
 * objects are located through the xref table, streams by `/Length` (compressed bytes may contain
 * object delimiters), and `/FlateDecode` streams are inflated with Node's zlib.
 */
import { inflateSync } from 'node:zlib';

export interface ParsedPdf {
  /** Whole file as latin1 (one char per byte, so string offsets are byte offsets). */
  text: string;
  /** Raw bytes of object `n` live at `objects[n - 1]` (from `n 0 obj` to the next object). */
  objects: Uint8Array[];
  /** Decoded content stream of each page, in page-tree order. */
  pages: string[];
  /** `/Count` of the page tree. */
  pageCount: number;
}

const latin1 = new TextDecoder('latin1');

export function objectHeader(obj: Uint8Array): string {
  const text = latin1.decode(obj);
  const end = text.indexOf('\nstream\n');
  return end < 0 ? text : text.slice(0, end);
}

function field(header: string, key: string): string {
  const at = header.indexOf(key);
  if (at < 0) throw new Error(`missing ${key} in ${header.slice(0, 120)}`);
  return header.slice(at + key.length).trim().split(/\s+/)[0];
}

export function objectStream(obj: Uint8Array): Uint8Array {
  const header = objectHeader(obj);
  const length = Number(field(header, '/Length '));
  const start = header.length + '\nstream\n'.length;
  const end = latin1.decode(obj.subarray(start + length, start + length + 10));
  if (end !== '\nendstream') throw new Error(`stream /Length ${length} does not end at endstream`);
  return obj.subarray(start, start + length);
}

/** Stream bytes, inflated when the object declares `/Filter /FlateDecode`. */
export function decodedStream(obj: Uint8Array): Uint8Array {
  const raw = objectStream(obj);
  return objectHeader(obj).includes('/Filter /FlateDecode') ? new Uint8Array(inflateSync(raw)) : raw;
}

/** Parses and validates the structure (header, xref offsets, trailer); throws on any mismatch. */
export function parsePdf(pdf: Uint8Array): ParsedPdf {
  const text = latin1.decode(pdf);
  if (!text.startsWith('%PDF-1.4\n')) throw new Error('missing %PDF-1.4 header');
  if (!text.endsWith('%%EOF\n')) throw new Error('missing %%EOF trailer');
  const start = Number(/startxref\n(\d+)\n%%EOF\n$/.exec(text)?.[1]);
  const lines = text.slice(start).split('\n');
  if (lines[0] !== 'xref') throw new Error(`startxref ${start} does not point at the xref table`);
  const count = Number(/^0 (\d+)$/.exec(lines[1])?.[1]);
  if (lines[2] !== '0000000000 65535 f ') throw new Error('bad free-list head');
  const offsets: number[] = [];
  for (let n = 1; n < count; n++) {
    const row = /^(\d{10}) 00000 n $/.exec(lines[2 + n]);
    if (!row) throw new Error(`bad xref row ${n}: ${lines[2 + n]}`);
    const offset = Number(row[1]);
    if (!text.startsWith(`${n} 0 obj\n`, offset)) throw new Error(`xref entry ${n} does not point at its object`);
    offsets.push(offset);
  }
  if (lines[2 + count] !== 'trailer') throw new Error('missing trailer after xref');
  offsets.push(start);
  const objects = offsets.slice(0, -1).map((o, i) => pdf.subarray(o, offsets[i + 1]));

  const pages: string[] = [];
  for (const obj of objects) {
    const header = objectHeader(obj);
    if (!header.includes('/Type /Page ')) continue;
    const contents = objects[Number(field(header, '/Contents ')) - 1];
    pages.push(latin1.decode(decodedStream(contents)));
  }
  const tree = objects.find((o) => objectHeader(o).includes('/Type /Pages '));
  const pageCount = tree ? Number(field(objectHeader(tree), '/Count ')) : 0;
  return { text, objects, pages, pageCount };
}

/** Last whitespace-separated token of each content-stream line (the PDF operator). */
export function operators(stream: string): Set<string> {
  return new Set(stream.split('\n').map((l) => l.trim().split(/\s+/).pop() ?? ''));
}
