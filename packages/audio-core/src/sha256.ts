/**
 * Dependency-free SHA-256 (FIPS 180-4) for Node and the browser.
 *
 * The editor-web Vite bundle cannot ship `node:crypto`, and
 * `crypto.subtle.digest` is async. This module provides a small
 * synchronous implementation that matches `node:crypto` for the inputs
 * used by `@joy-media/audio-core`.
 */

const K: readonly number[] = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

function rotr(value: number, bits: number): number {
  return ((value >>> bits) | (value << (32 - bits))) >>> 0;
}

/** Incremental SHA-256 with one partial block of retained input. */
export class Sha256 {
  readonly #h = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ];
  readonly #w = new Uint32Array(64);
  readonly #tail = new Uint8Array(64);
  readonly #tailView = new DataView(this.#tail.buffer);
  #length = 0;
  #finished = false;

  update(bytes: Uint8Array): void {
    if (this.#finished) throw new Error('SHA-256 already finalized');
    let tailLength = this.#length % 64;
    this.#length += bytes.length;
    if (!Number.isSafeInteger(this.#length)) throw new RangeError('SHA-256 input too large');
    let offset = 0;
    if (tailLength > 0) {
      offset = Math.min(64 - tailLength, bytes.length);
      this.#tail.set(bytes.subarray(0, offset), tailLength);
      tailLength += offset;
      if (tailLength < 64) return;
      this.#processBlock(this.#tailView, 0);
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (; offset + 64 <= bytes.length; offset += 64) this.#processBlock(view, offset);
    this.#tail.set(bytes.subarray(offset));
  }

  digestHex(): string {
    if (this.#finished) throw new Error('SHA-256 already finalized');
    const tailLength = this.#length % 64;
    this.#tail.fill(0, tailLength);
    this.#tail[tailLength] = 0x80;
    if (tailLength >= 56) {
      this.#processBlock(this.#tailView, 0);
      this.#tail.fill(0);
    }
    this.#tailView.setBigUint64(56, BigInt(this.#length) * 8n, false);
    this.#processBlock(this.#tailView, 0);
    this.#finished = true;
    return this.#h.map((word) => word.toString(16).padStart(8, '0')).join('');
  }

  #processBlock(view: DataView, offset: number): void {
    const h = this.#h;
    const w = this.#w;
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const w15 = w[i - 15]!;
      const w2 = w[i - 2]!;
      const s0 = rotr(w15, 7) ^ rotr(w15, 18) ^ (w15 >>> 3);
      const s1 = rotr(w2, 17) ^ rotr(w2, 19) ^ (w2 >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = h[0]!;
    let b = h[1]!;
    let c = h[2]!;
    let d = h[3]!;
    let e = h[4]!;
    let f = h[5]!;
    let g = h[6]!;
    let hh = h[7]!;

    for (let i = 0; i < 64; i++) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (hh + s1 + ch + K[i]! + w[i]!) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (s0 + maj) >>> 0;
      hh = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }

    h[0] = (h[0]! + a) >>> 0;
    h[1] = (h[1]! + b) >>> 0;
    h[2] = (h[2]! + c) >>> 0;
    h[3] = (h[3]! + d) >>> 0;
    h[4] = (h[4]! + e) >>> 0;
    h[5] = (h[5]! + f) >>> 0;
    h[6] = (h[6]! + g) >>> 0;
    h[7] = (h[7]! + hh) >>> 0;
  }
}

export function sha256Hex(text: string): string {
  return sha256Bytes(new TextEncoder().encode(text));
}

export function sha256Bytes(bytes: Uint8Array): string {
  const hash = new Sha256();
  hash.update(bytes);
  return hash.digestHex();
}
