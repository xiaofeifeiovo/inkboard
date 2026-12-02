/**
 * Minimal zlib / DEFLATE decoder (RFC 1950 / 1951) for the dev PDF exporter, which must decode
 * PNG pictures synchronously in plain TypeScript (no DOM, no Node `zlib`). Wave 2 uses Rust `flate2`.
 */

class Tree {
  readonly counts = new Uint16Array(16);
  readonly symbols = new Uint16Array(288);
}

const LENGTH_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LENGTH_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CODE_LENGTH_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function buildTree(tree: Tree, lengths: ArrayLike<number>, offset: number, count: number): void {
  tree.counts.fill(0);
  for (let i = 0; i < count; i++) tree.counts[lengths[offset + i]] += 1;
  tree.counts[0] = 0;
  const offsets = new Uint16Array(16);
  for (let i = 1, sum = 0; i < 16; i++) {
    offsets[i] = sum;
    sum += tree.counts[i];
  }
  for (let i = 0; i < count; i++) {
    const len = lengths[offset + i];
    if (len) tree.symbols[offsets[len]++] = i;
  }
}

const FIXED_LIT = new Tree();
const FIXED_DIST = new Tree();
{
  const lengths = new Uint8Array(288);
  lengths.fill(8, 0, 144);
  lengths.fill(9, 144, 256);
  lengths.fill(7, 256, 280);
  lengths.fill(8, 280, 288);
  buildTree(FIXED_LIT, lengths, 0, 288);
  buildTree(FIXED_DIST, new Uint8Array(30).fill(5), 0, 30);
}

class Reader {
  pos = 0;
  private bitBuf = 0;
  private bitCount = 0;
  constructor(readonly data: Uint8Array) {}

  bit(): number {
    if (this.bitCount === 0) {
      if (this.pos >= this.data.length) throw new Error('inflate: unexpected end of data');
      this.bitBuf = this.data[this.pos++];
      this.bitCount = 8;
    }
    const b = this.bitBuf & 1;
    this.bitBuf >>>= 1;
    this.bitCount -= 1;
    return b;
  }

  bits(n: number, base = 0): number {
    let v = 0;
    for (let i = 0; i < n; i++) v |= this.bit() << i;
    return v + base;
  }

  symbol(tree: Tree): number {
    let sum = 0;
    let cur = 0;
    let len = 0;
    do {
      cur = 2 * cur + this.bit();
      len += 1;
      if (len >= 16) throw new Error('inflate: bad code');
      sum += tree.counts[len];
      cur -= tree.counts[len];
    } while (cur >= 0);
    return tree.symbols[sum + cur];
  }

  alignToByte(): void {
    this.bitCount = 0;
  }
}

class Output {
  buf: Uint8Array;
  length = 0;
  constructor(size: number) {
    this.buf = new Uint8Array(Math.max(1024, size));
  }
  ensure(extra: number): void {
    if (this.length + extra <= this.buf.length) return;
    let size = this.buf.length * 2;
    while (size < this.length + extra) size *= 2;
    const next = new Uint8Array(size);
    next.set(this.buf.subarray(0, this.length));
    this.buf = next;
  }
  push(b: number): void {
    this.ensure(1);
    this.buf[this.length++] = b;
  }
}

/** Raw DEFLATE stream → bytes. */
export function inflateRaw(data: Uint8Array, sizeHint = data.length * 4): Uint8Array {
  const r = new Reader(data);
  const out = new Output(sizeHint);
  const lit = new Tree();
  const dist = new Tree();
  let final = 0;
  do {
    final = r.bit();
    const type = r.bits(2);
    if (type === 0) {
      r.alignToByte();
      if (r.pos + 4 > data.length) throw new Error('inflate: truncated stored block');
      const len = data[r.pos] | (data[r.pos + 1] << 8);
      r.pos += 4;
      if (r.pos + len > data.length) throw new Error('inflate: truncated stored block');
      out.ensure(len);
      out.buf.set(data.subarray(r.pos, r.pos + len), out.length);
      out.length += len;
      r.pos += len;
      continue;
    }
    let litTree: Tree;
    let distTree: Tree;
    if (type === 1) {
      litTree = FIXED_LIT;
      distTree = FIXED_DIST;
    } else if (type === 2) {
      const hlit = r.bits(5, 257);
      const hdist = r.bits(5, 1);
      const hclen = r.bits(4, 4);
      const lengths = new Uint8Array(288 + 32);
      for (let i = 0; i < hclen; i++) lengths[CODE_LENGTH_ORDER[i]] = r.bits(3);
      const codeTree = new Tree();
      buildTree(codeTree, lengths, 0, 19);
      lengths.fill(0, 0, 19);
      for (let n = 0; n < hlit + hdist; ) {
        const sym = r.symbol(codeTree);
        if (sym < 16) {
          lengths[n++] = sym;
        } else {
          let prev = 0;
          let repeat: number;
          if (sym === 16) {
            if (n === 0) throw new Error('inflate: bad repeat');
            prev = lengths[n - 1];
            repeat = r.bits(2, 3);
          } else if (sym === 17) {
            repeat = r.bits(3, 3);
          } else {
            repeat = r.bits(7, 11);
          }
          while (repeat-- > 0) lengths[n++] = prev;
        }
      }
      buildTree(lit, lengths, 0, hlit);
      buildTree(dist, lengths, hlit, hdist);
      litTree = lit;
      distTree = dist;
    } else {
      throw new Error('inflate: bad block type');
    }
    for (;;) {
      const sym = r.symbol(litTree);
      if (sym === 256) break;
      if (sym < 256) {
        out.push(sym);
        continue;
      }
      const li = sym - 257;
      const length = r.bits(LENGTH_EXTRA[li], LENGTH_BASE[li]);
      const di = r.symbol(distTree);
      const offset = r.bits(DIST_EXTRA[di], DIST_BASE[di]);
      if (offset > out.length) throw new Error('inflate: bad distance');
      out.ensure(length);
      for (let i = 0; i < length; i++) out.buf[out.length] = out.buf[out.length++ - offset];
    }
  } while (!final);
  return out.buf.subarray(0, out.length);
}

/** zlib stream (2-byte header, DEFLATE, Adler-32) → bytes. */
export function inflateZlib(data: Uint8Array, sizeHint?: number): Uint8Array {
  if (data.length < 2 || (data[0] & 0x0f) !== 8 || ((data[0] << 8) | data[1]) % 31 !== 0) throw new Error('inflate: bad zlib header');
  return inflateRaw(data.subarray(2), sizeHint);
}
