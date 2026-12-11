/**
 * Browser-safe Local Personal Library catalog, EN/FA ZWNJ search, pack
 * provenance verification, and curated example project remix (OF-117, OF-118).
 * Zero JOY cloud accounts or remote endpoints.
 */

export const PERSONAL_LIBRARY_CATEGORIES = [
  'presets',
  'templates',
  'luts',
  'sfx',
  'effects',
  'transitions',
  'music',
  'stickers',
] as const;

export type PersonalLibraryCategory = (typeof PERSONAL_LIBRARY_CATEGORIES)[number];

export interface PersonalLibraryCategoryDescriptor {
  readonly id: PersonalLibraryCategory;
  readonly label: string;
  readonly labelFa: string;
}

export const PERSONAL_LIBRARY_CATEGORY_DESCRIPTORS: readonly PersonalLibraryCategoryDescriptor[] = [
  { id: 'presets', label: 'Presets', labelFa: 'پیش‌تنظیم‌ها' },
  { id: 'templates', label: 'Templates', labelFa: 'قالب‌ها' },
  { id: 'luts', label: 'LUTs', labelFa: 'جدول‌های رنگ' },
  { id: 'sfx', label: 'SFX', labelFa: 'افکت‌های صوتی' },
  { id: 'effects', label: 'Effects', labelFa: 'جلوه‌ها' },
  { id: 'transitions', label: 'Transitions', labelFa: 'گذارها' },
  { id: 'music', label: 'Music', labelFa: 'موسیقی' },
  { id: 'stickers', label: 'Stickers', labelFa: 'برچسب‌ها' },
];

export interface AssetAttribution {
  readonly author: string;
  readonly license: string;
  readonly notice?: string;
  readonly sourceId?: string;
}

export interface PersonalLibraryPreview {
  readonly kind: 'waveform' | 'swatch' | 'thumbnail-data' | 'motion-summary' | 'text';
  readonly summary: string;
  readonly summaryFa?: string;
  readonly durationMs?: number;
  readonly dimensions?: { readonly width: number; readonly height: number };
  readonly swatchHex?: readonly string[];
}

export interface PersonalLibraryAssetMetadata {
  readonly title?: string;
  readonly titleFa?: string;
  readonly description?: string;
  readonly descriptionFa?: string;
  readonly tags?: readonly string[];
  readonly tagsFa?: readonly string[];
  readonly preview?: PersonalLibraryPreview;
  readonly attribution?: AssetAttribution;
}

export interface PersonalLibraryAssetV1 {
  /** Package-relative path rooted in one of the 8 local library categories. */
  readonly path: string;
  readonly bytes: Uint8Array;
  readonly metadata?: PersonalLibraryAssetMetadata;
}

export interface PersonalLibraryPackEntryV1 {
  readonly path: string;
  readonly sha256: string;
  readonly contentBase64: string;
  readonly metadata?: PersonalLibraryAssetMetadata;
}

export interface PersonalLibraryPackV1 {
  readonly formatVersion: 1;
  readonly provenance: {
    readonly producer: 'joy-media-local-personal-library';
    /** Hash of the canonical path + content-hash (+ optional metadata) manifest. */
    readonly sha256: string;
  };
  readonly entries: readonly PersonalLibraryPackEntryV1[];
}

export interface ImportedPersonalLibraryPackV1 {
  readonly provenanceSha256: string;
  readonly assets: readonly PersonalLibraryAssetV1[];
}

export interface PersonalLibraryCatalogItem {
  readonly id: string;
  readonly category: PersonalLibraryCategory;
  readonly path: string;
  readonly title: string;
  readonly titleFa?: string;
  readonly description: string;
  readonly descriptionFa?: string;
  readonly tags: readonly string[];
  readonly tagsFa?: readonly string[];
  readonly sha256: string;
  readonly byteLength: number;
  readonly payloadBytes: Uint8Array;
  readonly attribution: AssetAttribution;
  readonly preview: PersonalLibraryPreview;
  readonly scope: 'local-curated' | 'local-imported';
  readonly installed: boolean;
  readonly installedAt?: string;
}

export interface PersonalLibrarySearchFilter {
  readonly category?: PersonalLibraryCategory | 'all';
  readonly query?: string;
  readonly installedOnly?: boolean;
}

export interface PersonalLibraryPreviewResult {
  readonly item: PersonalLibraryCatalogItem;
  readonly preview: PersonalLibraryPreview;
  readonly attribution: AssetAttribution;
  readonly sha256: string;
}

export interface PersonalLibraryCatalogSnapshot {
  readonly installedIds: readonly string[];
  readonly installedAtById: Readonly<Record<string, string>>;
  readonly importedItems: readonly {
    readonly id: string;
    readonly path: string;
    readonly sha256: string;
    readonly contentBase64: string;
    readonly metadata: PersonalLibraryAssetMetadata;
  }[];
}

export interface CuratedProjectExampleV1 {
  readonly id: string;
  readonly title: string;
  readonly titleFa?: string;
  readonly description: string;
  readonly descriptionFa?: string;
  readonly version: string;
  readonly attribution: AssetAttribution;
  readonly sourceSha256: string;
  readonly bundle: {
    readonly projectId: string;
    readonly timeline: Record<string, unknown>;
    readonly visual: Record<string, unknown>;
    readonly lookInstances: Record<string, unknown>;
    readonly [extra: string]: unknown;
  };
}

export interface RemixedProjectResult {
  readonly projectId: string;
  readonly title: string;
  readonly sourceExampleId: string;
  readonly sourceSha256: string;
  readonly sourceSha256Verified: true;
  readonly credits: AssetAttribution;
  readonly remixedAt: string;
  readonly bundle: {
    readonly projectId: string;
    readonly timeline: Record<string, unknown>;
    readonly visual: Record<string, unknown>;
    readonly lookInstances: Record<string, unknown>;
    readonly [extra: string]: unknown;
  };
}

const MAX_PACK_CHARS = 96 * 1024 * 1024;
const MAX_ENTRIES = 1000;
const MAX_ASSET_BYTES = 16 * 1024 * 1024;
const MAX_TOTAL_BYTES = 64 * 1024 * 1024;

const utf8Encoder = new TextEncoder();

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/** Pure FIPS 180-4 SHA-256 returning lowercase 64-hex digest (browser + Node safe). */
export function sha256Hex(bytes: Uint8Array): string {
  const len = bytes.byteLength;
  const bitLenHi = Math.floor((len * 8) / 0x100000000);
  const bitLenLo = (len * 8) >>> 0;
  const paddedLen = Math.ceil((len + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[len] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, bitLenHi, false);
  view.setUint32(paddedLen - 4, bitLenLo, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = (rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3)) >>> 0;
      const s1 = (rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10)) >>> 0;
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const S1 = (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) >>> 0;
      const ch = ((e & f) ^ (~e & g)) >>> 0;
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) >>> 0;
      const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
      const temp2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((word) => word.toString(16).padStart(8, '0'))
    .join('');
}

function rotr(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits));
}

export function sha256Utf8(text: string): string {
  return sha256Hex(utf8Encoder.encode(text));
}

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const BASE64_LOOKUP = (() => {
  const table = new Int16Array(128).fill(-1);
  for (let i = 0; i < BASE64_ALPHABET.length; i++) {
    table[BASE64_ALPHABET.charCodeAt(i)] = i;
  }
  return table;
})();

export function uint8ArrayToBase64(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.byteLength; i += 3) {
    const b0 = bytes[i]!;
    const hasB1 = i + 1 < bytes.byteLength;
    const hasB2 = i + 2 < bytes.byteLength;
    const b1 = hasB1 ? bytes[i + 1]! : 0;
    const b2 = hasB2 ? bytes[i + 2]! : 0;
    const triplet = (b0 << 16) | (b1 << 8) | b2;
    out += BASE64_ALPHABET[(triplet >> 18) & 0x3f]!;
    out += BASE64_ALPHABET[(triplet >> 12) & 0x3f]!;
    out += hasB1 ? BASE64_ALPHABET[(triplet >> 6) & 0x3f]! : '=';
    out += hasB2 ? BASE64_ALPHABET[triplet & 0x3f]! : '=';
  }
  return out;
}

export function base64ToUint8ArrayStrict(encoded: string, pathLabel: string): Uint8Array {
  if (encoded.length % 4 !== 0) {
    throw new TypeError(`personal library entry "${pathLabel}" has invalid base64`);
  }
  if (encoded.length === 0) return new Uint8Array(0);
  const pad = encoded.endsWith('==') ? 2 : encoded.endsWith('=') ? 1 : 0;
  const outLength = (encoded.length / 4) * 3 - pad;
  const out = new Uint8Array(outLength);
  let outIndex = 0;
  const groupCount = encoded.length / 4;
  for (let g = 0; g < groupCount; g++) {
    const offset = g * 4;
    const c0 = encoded.charCodeAt(offset);
    const c1 = encoded.charCodeAt(offset + 1);
    const c2 = encoded.charCodeAt(offset + 2);
    const c3 = encoded.charCodeAt(offset + 3);
    const v0 = c0 < 128 ? BASE64_LOOKUP[c0]! : -1;
    const v1 = c1 < 128 ? BASE64_LOOKUP[c1]! : -1;
    const isLast = g === groupCount - 1;
    const v2 = c2 === 61 && isLast && pad >= 1 ? 0 : c2 < 128 ? BASE64_LOOKUP[c2]! : -1;
    const v3 = c3 === 61 && isLast && pad >= 1 ? 0 : c3 < 128 ? BASE64_LOOKUP[c3]! : -1;
    if (v0 < 0 || v1 < 0 || v2 < 0 || v3 < 0) {
      throw new TypeError(`personal library entry "${pathLabel}" has invalid base64`);
    }
    if (c2 === 61 && c3 !== 61) {
      throw new TypeError(`personal library entry "${pathLabel}" has invalid base64`);
    }
    if (isLast && pad === 2 && (v1 & 0x0f) !== 0) {
      throw new TypeError(`personal library entry "${pathLabel}" has invalid base64`);
    }
    if (isLast && pad === 1 && (v2 & 0x03) !== 0) {
      throw new TypeError(`personal library entry "${pathLabel}" has invalid base64`);
    }
    const triple = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
    out[outIndex++] = (triple >> 16) & 0xff;
    if (outIndex < outLength) out[outIndex++] = (triple >> 8) & 0xff;
    if (outIndex < outLength) out[outIndex++] = triple & 0xff;
  }
  return out;
}

/** Validates library-relative paths against traversal, zip-slip, bidi, and Windows reserved names. */
export function assertPersonalLibraryPath(path: string): void {
  const parts = path.split('/');
  const category = parts[0] ?? '';
  if (
    !(PERSONAL_LIBRARY_CATEGORIES as readonly string[]).includes(category) ||
    parts.length < 2 ||
    path.length > 1024 ||
    /[\uD800-\uDFFF]/u.test(path) ||
    path.normalize('NFC') !== path ||
    path.includes('\\') ||
    path.includes('\0') ||
    /%2e%2e|%2f|%5c/i.test(path) ||
    /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/u.test(path) ||
    parts.some(
      (part) =>
        part.length === 0 ||
        part.length > 255 ||
        part === '.' ||
        part === '..' ||
        /[<>:"|?*]/.test(part) ||
        [...part].some((character) => {
          const code = character.charCodeAt(0);
          return code < 32 || code === 127;
        }) ||
        /[. ]$/.test(part) ||
        /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part),
    ) ||
    path.startsWith('/') ||
    /^[a-z]:/i.test(path)
  ) {
    throw new RangeError(`invalid personal library path "${path}"`);
  }
}

export class PersonalLibraryPathSet {
  readonly #files = new Set<string>();
  readonly #directories = new Set<string>();

  add(path: string): void {
    const parts = path.toUpperCase().split('/');
    const key = parts.join('/');
    if (this.#files.has(key)) throw new RangeError(`duplicate personal library path "${path}"`);
    if (this.#directories.has(key)) {
      throw new RangeError(`personal library file/directory conflict "${path}"`);
    }
    for (let i = 1; i < parts.length; i++) {
      const parent = parts.slice(0, i).join('/');
      if (this.#files.has(parent)) {
        throw new RangeError(`personal library file/directory conflict "${path}"`);
      }
      this.#directories.add(parent);
    }
    this.#files.add(key);
  }
}

function canonicalizeValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalizeValue);
  const record = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort()) {
    if (record[key] !== undefined) {
      sorted[key] = canonicalizeValue(record[key]);
    }
  }
  return sorted;
}

export function hashPersonalLibraryManifestData(
  entries: readonly Pick<PersonalLibraryPackEntryV1, 'path' | 'sha256' | 'metadata'>[],
  digestUtf8: (text: string) => string = sha256Utf8,
): string {
  const canonical = [...entries]
    .map(({ path, sha256: contentSha256, metadata }) =>
      metadata === undefined
        ? { path, sha256: contentSha256 }
        : { path, sha256: contentSha256, metadata: canonicalizeValue(metadata) },
    )
    .sort((left, right) => comparePaths(left.path, right.path));
  return digestUtf8(
    `\0joy-media/personal-library/manifest/sha256/v1\0${JSON.stringify(canonical)}`,
  );
}

/** Browser- & Node-safe deterministic offline pack export with SHA-256 provenance. */
export function exportPersonalLibraryPackData(
  assets: readonly PersonalLibraryAssetV1[],
  digestBytes: (bytes: Uint8Array) => string = sha256Hex,
  digestUtf8: (text: string) => string = sha256Utf8,
): string {
  if (assets.length > MAX_ENTRIES) throw new RangeError('personal library entry limit exceeded');
  const paths = new PersonalLibraryPathSet();
  let totalBytes = 0;
  for (const { path, bytes } of assets) {
    assertPersonalLibraryPath(path);
    paths.add(path);
    if (!(bytes instanceof Uint8Array)) {
      throw new TypeError(`personal library asset "${path}" must contain bytes`);
    }
    totalBytes += bytes.byteLength;
    if (bytes.byteLength > MAX_ASSET_BYTES || totalBytes > MAX_TOTAL_BYTES) {
      throw new RangeError('personal library byte limit exceeded');
    }
  }
  const entries = assets
    .map(({ path, bytes, metadata }): PersonalLibraryPackEntryV1 => ({
      path,
      sha256: digestBytes(bytes),
      contentBase64: uint8ArrayToBase64(bytes),
      ...(metadata === undefined ? {} : { metadata }),
    }))
    .sort((left, right) => comparePaths(left.path, right.path));
  const provenanceSha256 = hashPersonalLibraryManifestData(entries, digestUtf8);
  const pack: PersonalLibraryPackV1 = {
    formatVersion: 1,
    provenance: {
      producer: 'joy-media-local-personal-library',
      sha256: provenanceSha256,
    },
    entries,
  };
  const serialized = JSON.stringify(pack);
  if (serialized.length > MAX_PACK_CHARS) {
    throw new RangeError('personal library pack size limit exceeded');
  }
  return serialized;
}

/** Browser- & Node-safe pack import verifying entry SHA-256s and manifest provenance. */
export function importPersonalLibraryPackData(
  serialized: string,
  digestBytes: (bytes: Uint8Array) => string = sha256Hex,
  digestUtf8: (text: string) => string = sha256Utf8,
): ImportedPersonalLibraryPackV1 {
  if (serialized.length > MAX_PACK_CHARS) {
    throw new RangeError('personal library pack size limit exceeded');
  }
  let value: unknown;
  try {
    value = JSON.parse(serialized);
  } catch {
    throw new TypeError('personal library pack must be valid JSON');
  }
  if (!isRecord(value) || value.formatVersion !== 1 || !isRecord(value.provenance)) {
    throw new TypeError('personal library pack header is invalid');
  }
  if (
    value.provenance.producer !== 'joy-media-local-personal-library' ||
    typeof value.provenance.sha256 !== 'string' ||
    !/^[0-9a-f]{64}$/.test(value.provenance.sha256) ||
    !Array.isArray(value.entries)
  ) {
    throw new TypeError('personal library pack provenance or entries are invalid');
  }
  if (value.entries.length > MAX_ENTRIES) {
    throw new RangeError('personal library entry limit exceeded');
  }
  const paths = new PersonalLibraryPathSet();
  let totalBytes = 0;
  const assets = value.entries.map((entry, index): PersonalLibraryAssetV1 => {
    if (
      !isRecord(entry) ||
      typeof entry.path !== 'string' ||
      typeof entry.sha256 !== 'string' ||
      !/^[0-9a-f]{64}$/.test(entry.sha256) ||
      typeof entry.contentBase64 !== 'string'
    ) {
      throw new TypeError(`personal library entry ${index} is invalid`);
    }
    assertPersonalLibraryPath(entry.path);
    paths.add(entry.path);
    const encoded = entry.contentBase64;
    const decodedLength =
      Math.floor(encoded.length / 4) * 3 -
      (encoded.endsWith('==') ? 2 : encoded.endsWith('=') ? 1 : 0);
    if (encoded.length % 4 !== 0 || decodedLength < 0) {
      throw new TypeError(`personal library entry "${entry.path}" has invalid base64`);
    }
    totalBytes += decodedLength;
    if (decodedLength > MAX_ASSET_BYTES || totalBytes > MAX_TOTAL_BYTES) {
      throw new RangeError('personal library byte limit exceeded');
    }
    const bytes = base64ToUint8ArrayStrict(encoded, entry.path);
    if (digestBytes(bytes) !== entry.sha256) {
      throw new RangeError(`personal library entry "${entry.path}" failed its SHA-256 check`);
    }
    const metadata = validateMetadata(entry.metadata);
    return {
      path: entry.path,
      bytes,
      ...(metadata === undefined ? {} : { metadata }),
    };
  });
  const expectedSha256 = hashPersonalLibraryManifestData(
    value.entries as PersonalLibraryPackEntryV1[],
    digestUtf8,
  );
  if (expectedSha256 !== value.provenance.sha256) {
    throw new RangeError('personal library pack provenance hash does not match its entries');
  }
  return { provenanceSha256: expectedSha256, assets };
}

function validateMetadata(raw: unknown): PersonalLibraryAssetMetadata | undefined {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) throw new TypeError('personal library entry metadata must be an object');
  let attribution: AssetAttribution | undefined;
  if (raw.attribution !== undefined) {
    if (
      !isRecord(raw.attribution) ||
      typeof raw.attribution.author !== 'string' ||
      raw.attribution.author.trim().length === 0 ||
      typeof raw.attribution.license !== 'string' ||
      raw.attribution.license.trim().length === 0
    ) {
      throw new TypeError('personal library attribution must include non-empty author and license');
    }
    attribution = {
      author: raw.attribution.author,
      license: raw.attribution.license,
      ...(typeof raw.attribution.notice === 'string' ? { notice: raw.attribution.notice } : {}),
      ...(typeof raw.attribution.sourceId === 'string'
        ? { sourceId: raw.attribution.sourceId }
        : {}),
    };
  }
  return {
    ...(typeof raw.title === 'string' ? { title: raw.title } : {}),
    ...(typeof raw.titleFa === 'string' ? { titleFa: raw.titleFa } : {}),
    ...(typeof raw.description === 'string' ? { description: raw.description } : {}),
    ...(typeof raw.descriptionFa === 'string' ? { descriptionFa: raw.descriptionFa } : {}),
    ...(Array.isArray(raw.tags)
      ? { tags: raw.tags.filter((item): item is string => typeof item === 'string') }
      : {}),
    ...(Array.isArray(raw.tagsFa)
      ? { tagsFa: raw.tagsFa.filter((item): item is string => typeof item === 'string') }
      : {}),
    ...(validatePreview(raw.preview) === undefined
      ? {}
      : { preview: validatePreview(raw.preview)! }),
    ...(attribution === undefined ? {} : { attribution }),
  };
}

function validatePreview(raw: unknown): PersonalLibraryPreview | undefined {
  if (!isRecord(raw) || typeof raw.summary !== 'string' || raw.summary.trim().length === 0) {
    return undefined;
  }
  const allowedKinds = ['waveform', 'swatch', 'thumbnail-data', 'motion-summary', 'text'] as const;
  const kind = (allowedKinds as readonly string[]).includes(String(raw.kind))
    ? (raw.kind as PersonalLibraryPreview['kind'])
    : 'text';
  const swatchHex = Array.isArray(raw.swatchHex)
    ? raw.swatchHex.filter(
        (item): item is string => typeof item === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(item),
      )
    : undefined;
  const dimensions =
    isRecord(raw.dimensions) &&
    typeof raw.dimensions.width === 'number' &&
    Number.isFinite(raw.dimensions.width) &&
    raw.dimensions.width > 0 &&
    typeof raw.dimensions.height === 'number' &&
    Number.isFinite(raw.dimensions.height) &&
    raw.dimensions.height > 0
      ? { width: raw.dimensions.width, height: raw.dimensions.height }
      : undefined;
  return {
    kind,
    summary: raw.summary,
    ...(typeof raw.summaryFa === 'string' ? { summaryFa: raw.summaryFa } : {}),
    ...(typeof raw.durationMs === 'number' && Number.isFinite(raw.durationMs) && raw.durationMs >= 0
      ? { durationMs: raw.durationMs }
      : {}),
    ...(dimensions === undefined ? {} : { dimensions }),
    ...(swatchHex === undefined || swatchHex.length === 0 ? {} : { swatchHex }),
  };
}

/**
 * Normalizes bilingual English + Persian search text, handling Persian ZWNJ
 * (`\u200C`), Arabic-vs-Persian Yeh/Kaf, diacritics, and Persian/Arabic digits.
 */
export function normalizeLibrarySearchText(
  input: string,
  options: { readonly collapseZwnj?: boolean } = {},
): string {
  let out = input
    .normalize('NFKC')
    .replace(/[\u064b-\u065f\u0670\u0640]/gu, '')
    .replace(/[\u064a\u0649\u06d2]/gu, '\u06cc')
    .replace(/\u0643/gu, '\u06a9')
    .replace(/\u0629/gu, '\u0647')
    .replace(/[\u06f0-\u06f9]/gu, (ch) => String(ch.charCodeAt(0) - 0x06f0))
    .replace(/[\u0660-\u0669]/gu, (ch) => String(ch.charCodeAt(0) - 0x0660))
    .toLowerCase();

  if (options.collapseZwnj === true) {
    out = out.replace(/[\u200c\s]+/gu, '');
  } else {
    out = out
      .replace(/\u200c/gu, ' ')
      .replace(/\s+/gu, ' ')
      .trim();
  }
  return out;
}

export function matchesLibrarySearchQuery(
  item: PersonalLibraryCatalogItem,
  query: string,
): boolean {
  const spacedQuery = normalizeLibrarySearchText(query);
  if (spacedQuery.length === 0) return true;
  const compactQuery = normalizeLibrarySearchText(query, { collapseZwnj: true });

  const fields = [
    item.title,
    item.titleFa ?? '',
    item.description,
    item.descriptionFa ?? '',
    item.category,
    item.path,
    item.attribution.author,
    item.attribution.license,
    ...item.tags,
    ...(item.tagsFa ?? []),
  ];
  const combined = fields.join(' ');
  const spacedHaystack = normalizeLibrarySearchText(combined);
  const compactHaystack = normalizeLibrarySearchText(combined, { collapseZwnj: true });
  return spacedHaystack.includes(spacedQuery) || compactHaystack.includes(compactQuery);
}

function makeStarterItem(seed: {
  readonly id: string;
  readonly path: string;
  readonly payloadText: string;
  readonly title: string;
  readonly titleFa: string;
  readonly description: string;
  readonly descriptionFa: string;
  readonly tags: readonly string[];
  readonly tagsFa: readonly string[];
  readonly attribution: AssetAttribution;
  readonly preview: PersonalLibraryPreview;
}): PersonalLibraryCatalogItem {
  assertPersonalLibraryPath(seed.path);
  const category = seed.path.split('/')[0] as PersonalLibraryCategory;
  const payloadBytes = utf8Encoder.encode(seed.payloadText);
  return {
    id: seed.id,
    category,
    path: seed.path,
    title: seed.title,
    titleFa: seed.titleFa,
    description: seed.description,
    descriptionFa: seed.descriptionFa,
    tags: seed.tags,
    tagsFa: seed.tagsFa,
    sha256: sha256Hex(payloadBytes),
    byteLength: payloadBytes.byteLength,
    payloadBytes,
    attribution: seed.attribution,
    preview: seed.preview,
    scope: 'local-curated',
    installed: false,
  };
}

export const DEFAULT_PERSONAL_LIBRARY_ITEMS: readonly PersonalLibraryCatalogItem[] = [
  makeStarterItem({
    id: 'local.preset.warm-grade',
    path: 'presets/color/warm-editorial.json',
    payloadText: JSON.stringify({ kind: 'color-preset', lift: [0.01, 0, -0.01], gamma: 1.04 }),
    title: 'Warm Editorial Preset',
    titleFa: 'پیش‌تنظیم گرمای طلایی',
    description: 'Balanced warm color grade preset for studio intros.',
    descriptionFa: 'پیش‌تنظیم رنگ گرم متعادل برای شروع ویدیو.',
    tags: ['warm', 'preset', 'color', 'editorial'],
    tagsFa: ['گرم', 'پیش‌تنظیم', 'رنگ'],
    attribution: {
      author: 'JOY Local Studio',
      license: 'CC0-1.0',
      notice: 'Bundled offline local library starter asset.',
    },
    preview: {
      kind: 'swatch',
      summary: 'Warm tungsten highlights with gentle shadow lift',
      summaryFa: 'هایلایت گرم با کنتراست ملایم',
      swatchHex: ['#1c1614', '#c88c4a', '#f2d3a0'],
    },
  }),
  makeStarterItem({
    id: 'local.template.persian-teaser',
    path: 'templates/social/persian-promo-reel.json',
    payloadText: JSON.stringify({ kind: 'template', aspect: '9:16', rtlTitle: 'تیزر\u200Cمعرفی' }),
    title: 'Vertical Promo Teaser',
    titleFa: 'قالب تیزر\u200Cسریع عمودی',
    description: 'Editable vertical teaser template with bilingual lower third.',
    descriptionFa: 'قالب تیزر\u200Cمعرفی آماده با زیرنویس دوزبانه.',
    tags: ['template', 'reel', 'vertical', 'teaser'],
    tagsFa: ['قالب', 'تیزر', 'تیزر\u200Cمعرفی', 'عمودی'],
    attribution: {
      author: 'Niloofar Parsa',
      license: 'CC-BY-4.0',
      notice: 'Credit creator when publishing remixed reels.',
    },
    preview: {
      kind: 'motion-summary',
      summary: '1080x1920 · 15s modular opener + bilingual title card',
      summaryFa: '۱۰۸۰×۱۹۲۰ · ۱۵ ثانیه با تیتر دوزبانه',
      durationMs: 15000,
      dimensions: { width: 1080, height: 1920 },
    },
  }),
  makeStarterItem({
    id: 'local.lut.tehran-night',
    path: 'luts/cinema/tehran-night-rec709.cube',
    payloadText:
      'TITLE "Tehran Night Rec709"\nLUT_3D_SIZE 2\n0 0 0\n1 0 0\n0 1 0\n1 1 0\n0 0 1\n1 0 1\n0 1 1\n1 1 1\n',
    title: 'Tehran Night Rec.709 LUT',
    titleFa: 'جدول\u200Cرنگ شب تهران',
    description: 'Rec.709 3D LUT retaining crisp street neon and skin tones.',
    descriptionFa: 'جدول\u200Cرنگ سه\u200Cبعدی مناسب تصویربرداری شب.',
    tags: ['lut', 'cube', 'night', 'rec709'],
    tagsFa: ['جدول\u200Cرنگ', 'شب', 'نور'],
    attribution: {
      author: 'Kianoush Rad',
      license: 'MIT',
      notice: 'Offline Rec.709 LUT calibration.',
    },
    preview: {
      kind: 'swatch',
      summary: 'Deep teal shadows & warm amber highlights (Rec.709)',
      summaryFa: 'سایه‌های آبی تیره و نورهای کهربایی',
      swatchHex: ['#0c1c28', '#255873', '#e69d53'],
    },
  }),
  makeStarterItem({
    id: 'local.sfx.ui-click',
    path: 'sfx/ui/subtle-shutter-click.wav',
    payloadText: 'RIFF_SYNTH_SFX_SHUTTER_CLICK_V1',
    title: 'Subtle Shutter Click SFX',
    titleFa: 'افکت\u200Cصدای کلیک ملایم',
    description: 'Clean mechanical click sound effect for cut accents.',
    descriptionFa: 'افکت\u200Cصدای کلیک دقیق برای برش صحنه.',
    tags: ['sfx', 'click', 'shutter', 'ui'],
    tagsFa: ['افکت\u200Cصدا', 'کلیک', 'برش'],
    attribution: {
      author: 'Sadaf Audio Lab',
      license: 'CC-BY-4.0',
      notice: 'Synthesized offline Foley click.',
    },
    preview: {
      kind: 'waveform',
      summary: '48 kHz mono transient · 180 ms crisp click',
      summaryFa: 'موج صوتی ۴۸ کیلوهرتز · ۱۸۰ میلی‌ثانیه',
      durationMs: 180,
    },
  }),
  makeStarterItem({
    id: 'local.effect.film-grain',
    path: 'effects/film/fine-organic-grain.json',
    payloadText: JSON.stringify({ kind: 'effect', effectId: 'joy.film-grain', intensity: 0.24 }),
    title: 'Fine Organic Film Grain',
    titleFa: 'جلوه\u200Cدانه فیلم سینمایی',
    description: 'Subtle 35mm grain effect preserving highlight detail.',
    descriptionFa: 'جلوه\u200Cبافت فیلم ۳۵ میلی‌متری بدون افت وضوح.',
    tags: ['effect', 'grain', 'film', 'cinematic'],
    tagsFa: ['جلوه', 'فیلم', 'سینمایی'],
    attribution: {
      author: 'JOY Optical Pack',
      license: 'CC0-1.0',
      notice: 'Procedural shader preset.',
    },
    preview: {
      kind: 'motion-summary',
      summary: '35mm fine grain · 24% blend · zero chroma noise',
      summaryFa: 'بافت ظریف ۳۵ میلی‌متری · شدت ۲۴٪',
    },
  }),
  makeStarterItem({
    id: 'local.transition.soft-dissolve',
    path: 'transitions/cinema/warm-cross-dissolve.json',
    payloadText: JSON.stringify({ kind: 'transition', shader: 'gl:dissolve', durationUs: 750000 }),
    title: 'Warm Cross Dissolve',
    titleFa: 'گذار\u200Cنرم سینمایی',
    description: 'Smooth gamma-aware cross dissolve transition between cuts.',
    descriptionFa: 'گذار\u200Cنرم بین پلان‌ها با منحنی روشنایی طبیعی.',
    tags: ['transition', 'dissolve', 'fade', 'smooth'],
    tagsFa: ['گذار', 'محوشدن', 'نرم'],
    attribution: {
      author: 'Arya VFX',
      license: 'MIT',
      notice: 'Built-in shader transition specification.',
    },
    preview: {
      kind: 'motion-summary',
      summary: '750 ms gamma-blended optical dissolve',
      summaryFa: '۷۵۰ میلی‌ثانیه محو شدن تدریجی',
      durationMs: 750,
    },
  }),
  makeStarterItem({
    id: 'local.music.ambient-loop',
    path: 'music/ambient/calm-documentary-pad.wav',
    payloadText: 'RIFF_SYNTH_MUSIC_AMBIENT_PAD_V1',
    title: 'Calm Documentary Pad',
    titleFa: 'موسیقی\u200Cمتن مستند آرام',
    description: 'Warm royalty-free ambient music bed for narration.',
    descriptionFa: 'موسیقی\u200Cمتن ملایم مناسب گفتار متن و مستند.',
    tags: ['music', 'ambient', 'documentary', 'bed'],
    tagsFa: ['موسیقی', 'مستند', 'آرام'],
    attribution: {
      author: 'Darius Soundworks',
      license: 'CC-BY-4.0',
      notice: 'Attribution required in end credits.',
    },
    preview: {
      kind: 'waveform',
      summary: '48 kHz stereo loop · 32.0 s · 84 BPM',
      summaryFa: 'لوپ استریو ۳۲ ثانیه‌ای · ۸۴ ضرب در دقیقه',
      durationMs: 32000,
    },
  }),
  makeStarterItem({
    id: 'local.sticker.brand-badge',
    path: 'stickers/badges/studio-corner-stamp.svg',
    payloadText:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="32" cy="32" r="24"/></svg>',
    title: 'Studio Corner Stamp Sticker',
    titleFa: 'برچسب\u200Cنشان گوشه تصویر',
    description: 'Crisp vector corner badge sticker with alpha transparency.',
    descriptionFa: 'برچسب\u200Cوکتور شفاف برای گوشه کادر ویدیو.',
    tags: ['sticker', 'badge', 'overlay', 'svg'],
    tagsFa: ['برچسب', 'نشان', 'شفاف'],
    attribution: {
      author: 'Mina Graphic Studio',
      license: 'CC-BY-4.0',
      notice: 'Vector stamp asset with alpha channel.',
    },
    preview: {
      kind: 'thumbnail-data',
      summary: '64x64 transparent SVG badge overlay',
      summaryFa: 'نشان وکتور ۶۴×۶۴ با پس‌زمینه شفاف',
      dimensions: { width: 64, height: 64 },
    },
  }),
];

/** Manages offline personal library catalog search, preview, install/uninstall, and attribution. */
export class PersonalLibraryCatalog {
  readonly #items = new Map<string, PersonalLibraryCatalogItem>();

  constructor(
    initialItems: readonly PersonalLibraryCatalogItem[] = DEFAULT_PERSONAL_LIBRARY_ITEMS,
    snapshot?: PersonalLibraryCatalogSnapshot,
  ) {
    for (const item of initialItems) {
      this.#items.set(item.id, cloneItem(item));
    }
    if (snapshot !== undefined) {
      for (const imported of snapshot.importedItems ?? []) {
        assertPersonalLibraryPath(imported.path);
        const bytes = base64ToUint8ArrayStrict(imported.contentBase64, imported.path);
        if (sha256Hex(bytes) !== imported.sha256) {
          throw new RangeError(`imported personal library item "${imported.path}" failed SHA-256`);
        }
        const meta = validateMetadata(imported.metadata) ?? {};
        const category = imported.path.split('/')[0] as PersonalLibraryCategory;
        this.#items.set(imported.id, {
          id: imported.id,
          category,
          path: imported.path,
          title: meta.title ?? imported.path,
          ...(meta.titleFa === undefined ? {} : { titleFa: meta.titleFa }),
          description: meta.description ?? 'Imported local personal library asset.',
          ...(meta.descriptionFa === undefined ? {} : { descriptionFa: meta.descriptionFa }),
          tags: meta.tags ?? [category],
          ...(meta.tagsFa === undefined ? {} : { tagsFa: meta.tagsFa }),
          sha256: imported.sha256,
          byteLength: bytes.byteLength,
          payloadBytes: bytes,
          attribution: meta.attribution ?? {
            author: 'Local Personal Library',
            license: 'User-Owned Local',
          },
          preview: meta.preview ?? {
            kind: 'text',
            summary: `${category} asset (${bytes.byteLength} bytes)`,
          },
          scope: 'local-imported',
          installed: false,
        });
      }
      for (const id of snapshot.installedIds ?? []) {
        const existing = this.#items.get(id);
        if (existing !== undefined) {
          const at = snapshot.installedAtById?.[id];
          this.#items.set(id, {
            ...existing,
            installed: true,
            ...(at === undefined ? {} : { installedAt: at }),
          });
        }
      }
    }
  }

  list(filter: PersonalLibrarySearchFilter = {}): readonly PersonalLibraryCatalogItem[] {
    return [...this.#items.values()]
      .filter((item) => {
        if (
          filter.category !== undefined &&
          filter.category !== 'all' &&
          item.category !== filter.category
        ) {
          return false;
        }
        if (filter.installedOnly === true && !item.installed) {
          return false;
        }
        if (filter.query !== undefined && filter.query.trim().length > 0) {
          return matchesLibrarySearchQuery(item, filter.query);
        }
        return true;
      })
      .map(cloneItem);
  }

  get(id: string): PersonalLibraryCatalogItem | undefined {
    const found = this.#items.get(id);
    return found === undefined ? undefined : cloneItem(found);
  }

  preview(id: string): PersonalLibraryPreviewResult | undefined {
    const item = this.get(id);
    if (item === undefined) return undefined;
    return {
      item,
      preview: item.preview,
      attribution: item.attribution,
      sha256: item.sha256,
    };
  }

  install(id: string, installedAt = new Date().toISOString()): PersonalLibraryCatalogItem {
    const existing = this.#items.get(id);
    if (existing === undefined) {
      throw new RangeError(`personal library item "${id}" was not found`);
    }
    if (
      existing.attribution.author.trim().length === 0 ||
      existing.attribution.license.trim().length === 0
    ) {
      throw new TypeError(
        `personal library item "${id}" lacks required author/license attribution`,
      );
    }
    assertPersonalLibraryPath(existing.path);
    if (sha256Hex(existing.payloadBytes) !== existing.sha256) {
      throw new RangeError(`personal library item "${id}" failed integrity SHA-256 check`);
    }
    const updated: PersonalLibraryCatalogItem = {
      ...existing,
      installed: true,
      installedAt,
    };
    this.#items.set(id, updated);
    return cloneItem(updated);
  }

  uninstall(id: string): boolean {
    const existing = this.#items.get(id);
    if (existing === undefined || !existing.installed) return false;
    const updated: PersonalLibraryCatalogItem = {
      ...existing,
      installed: false,
    };
    delete (updated as { installedAt?: string }).installedAt;
    this.#items.set(id, updated);
    return true;
  }

  importPack(serialized: string): {
    readonly provenanceSha256: string;
    readonly imported: readonly PersonalLibraryCatalogItem[];
  } {
    const parsed = importPersonalLibraryPackData(serialized);
    const imported: PersonalLibraryCatalogItem[] = [];
    for (const asset of parsed.assets) {
      const category = asset.path.split('/')[0] as PersonalLibraryCategory;
      const digest = sha256Hex(asset.bytes);
      const slug = asset.path
        .replace(/[^a-z0-9]+/gi, '-')
        .replace(/^-+|-+$/g, '')
        .toLowerCase();
      const pathDigest = sha256Utf8(asset.path).slice(0, 12);
      const id = `local.imported.${category}.${slug.length > 0 ? `${slug}-` : ''}${pathDigest}`;
      const meta = asset.metadata;
      const item: PersonalLibraryCatalogItem = {
        id,
        category,
        path: asset.path,
        title: meta?.title ?? asset.path.split('/').pop() ?? asset.path,
        ...(meta?.titleFa === undefined ? {} : { titleFa: meta.titleFa }),
        description: meta?.description ?? `Imported local ${category} asset`,
        ...(meta?.descriptionFa === undefined ? {} : { descriptionFa: meta.descriptionFa }),
        tags: meta?.tags ?? [category],
        ...(meta?.tagsFa === undefined ? {} : { tagsFa: meta.tagsFa }),
        sha256: digest,
        byteLength: asset.bytes.byteLength,
        payloadBytes: new Uint8Array(asset.bytes),
        attribution: meta?.attribution ?? {
          author: 'Local Personal Library',
          license: 'User-Owned Local',
          notice: `Verified pack provenance ${parsed.provenanceSha256.slice(0, 12)}`,
        },
        preview: meta?.preview ?? {
          kind: 'text',
          summary: `${category} · ${asset.bytes.byteLength} bytes`,
        },
        scope: 'local-imported',
        installed: true,
        installedAt: new Date().toISOString(),
      };
      this.#items.set(id, item);
      imported.push(cloneItem(item));
    }
    return { provenanceSha256: parsed.provenanceSha256, imported };
  }

  exportPack(ids?: readonly string[]): string {
    const selected =
      ids === undefined
        ? [...this.#items.values()].filter((item) => item.installed)
        : ids
            .map((id) => this.#items.get(id))
            .filter((item): item is PersonalLibraryCatalogItem => item !== undefined);
    return exportPersonalLibraryPackData(
      selected.map((item) => ({
        path: item.path,
        bytes: item.payloadBytes,
        metadata: {
          title: item.title,
          ...(item.titleFa === undefined ? {} : { titleFa: item.titleFa }),
          description: item.description,
          ...(item.descriptionFa === undefined ? {} : { descriptionFa: item.descriptionFa }),
          tags: item.tags,
          ...(item.tagsFa === undefined ? {} : { tagsFa: item.tagsFa }),
          preview: item.preview,
          attribution: item.attribution,
        },
      })),
    );
  }

  snapshot(): PersonalLibraryCatalogSnapshot {
    const installedIds: string[] = [];
    const installedAtById: Record<string, string> = {};
    const importedItems: PersonalLibraryCatalogSnapshot['importedItems'][number][] = [];
    for (const item of this.#items.values()) {
      if (item.installed) {
        installedIds.push(item.id);
        if (item.installedAt !== undefined) {
          installedAtById[item.id] = item.installedAt;
        }
      }
      if (item.scope === 'local-imported') {
        importedItems.push({
          id: item.id,
          path: item.path,
          sha256: item.sha256,
          contentBase64: uint8ArrayToBase64(item.payloadBytes),
          metadata: {
            title: item.title,
            ...(item.titleFa === undefined ? {} : { titleFa: item.titleFa }),
            description: item.description,
            ...(item.descriptionFa === undefined ? {} : { descriptionFa: item.descriptionFa }),
            tags: item.tags,
            ...(item.tagsFa === undefined ? {} : { tagsFa: item.tagsFa }),
            preview: item.preview,
            attribution: item.attribution,
          },
        });
      }
    }
    return { installedIds, installedAtById, importedItems };
  }
}

export function hashCuratedExampleBundle(bundle: CuratedProjectExampleV1['bundle']): string {
  return sha256Utf8(JSON.stringify(canonicalizeValue(bundle)));
}

export function createCuratedProjectExample(input: {
  readonly id: string;
  readonly title: string;
  readonly titleFa?: string;
  readonly description: string;
  readonly descriptionFa?: string;
  readonly version: string;
  readonly attribution: AssetAttribution;
  readonly bundle: CuratedProjectExampleV1['bundle'];
}): CuratedProjectExampleV1 {
  const frozenBundle = structuredClone(input.bundle);
  return {
    id: input.id,
    title: input.title,
    ...(input.titleFa === undefined ? {} : { titleFa: input.titleFa }),
    description: input.description,
    ...(input.descriptionFa === undefined ? {} : { descriptionFa: input.descriptionFa }),
    version: input.version,
    attribution: { ...input.attribution },
    sourceSha256: hashCuratedExampleBundle(frozenBundle),
    bundle: frozenBundle,
  };
}

export const DEFAULT_CURATED_PROJECT_EXAMPLES: readonly CuratedProjectExampleV1[] = [
  createCuratedProjectExample({
    id: 'curated.example.bilingual-reel',
    title: 'Bilingual Product Storyboard',
    titleFa: 'استوری‌بورد\u200Cمعرفی محصول',
    description: 'Curated local two-track reel project with Persian RTL captions and LUT.',
    descriptionFa: 'پروژه نمونه دوزبانه با زیرنویس فارسی و جدول\u200Cرنگ.',
    version: '1.0.0',
    attribution: {
      author: 'JOY Creative Guild',
      license: 'CC-BY-4.0',
      notice: 'Retain JOY Creative Guild credit when publishing remixes.',
      sourceId: 'curated.example.bilingual-reel@1.0.0',
    },
    bundle: {
      projectId: '00000000-0000-4000-8000-000000000117',
      timeline: {
        id: '00000000-0000-4000-8000-000000000117',
        projectId: '00000000-0000-4000-8000-000000000117',
        fps: { num: 30, den: 1 },
        tracks: [
          {
            id: 'track-v1',
            kind: 'video',
            clips: [{ id: 'clip-intro', assetId: 'asset-hero', startUs: 0, durationUs: 3000000 }],
          },
        ],
      },
      visual: {
        id: '00000000-0000-4000-8000-000000000117',
        projectId: '00000000-0000-4000-8000-000000000117',
        title: 'Bilingual Product Storyboard',
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
        assets: {
          'asset-hero': {
            id: 'asset-hero',
            projectId: '00000000-0000-4000-8000-000000000117',
            name: 'تیزر\u200Cاصلی.mp4',
          },
        },
        captionDocuments: {
          'cap-fa': {
            id: 'cap-fa',
            projectId: '00000000-0000-4000-8000-000000000117',
            language: 'fa-IR',
            cues: [{ id: 'cue-1', text: 'شروع\u200Cداستان محصول' }],
          },
        },
        pluginData: {
          'joy.curatedCredits': {
            author: 'JOY Creative Guild',
            license: 'CC-BY-4.0',
          },
        },
      },
      lookInstances: {
        id: '00000000-0000-4000-8000-000000000117',
        projectId: '00000000-0000-4000-8000-000000000117',
        instances: [],
      },
    },
  }),
];

let fallbackUuidCounter = 0;

function generateDistinctProjectUuid(originalId: string): string {
  const cryptoObj = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (typeof cryptoObj?.randomUUID === 'function') {
    for (let attempt = 0; attempt < 4; attempt++) {
      const candidate = cryptoObj.randomUUID();
      if (candidate !== originalId) return candidate;
    }
  }
  fallbackUuidCounter += 1;
  const suffix = fallbackUuidCounter.toString(16).padStart(12, '0');
  const candidate = `00000000-0000-4000-8000-${suffix}`;
  return candidate === originalId ? `00000000-0000-4000-9000-${suffix}` : candidate;
}

/**
 * Installs/remixes a curated example into a fresh independent project identity
 * without mutating the source example, while verifying source SHA-256 and
 * preserving creator/license attribution (OF-117).
 */
export function remixCuratedProjectExample(
  example: CuratedProjectExampleV1,
  options: {
    readonly newProjectId?: string;
    readonly newTitle?: string;
    readonly timestamp?: string;
  } = {},
): RemixedProjectResult {
  const computedSourceSha = hashCuratedExampleBundle(example.bundle);
  if (computedSourceSha !== example.sourceSha256) {
    throw new RangeError(
      `curated example "${example.id}" failed source SHA-256 verification before remix`,
    );
  }
  if (
    example.attribution.author.trim().length === 0 ||
    example.attribution.license.trim().length === 0
  ) {
    throw new TypeError(`curated example "${example.id}" requires creator/license attribution`);
  }
  const newProjectId =
    options.newProjectId !== undefined
      ? options.newProjectId
      : generateDistinctProjectUuid(example.bundle.projectId);
  if (newProjectId.trim().length === 0 || newProjectId === example.bundle.projectId) {
    throw new RangeError('remix must produce a distinct non-empty project identity');
  }
  const remixedAt = options.timestamp ?? new Date().toISOString();
  const title = options.newTitle ?? `${example.title} (Remix)`;
  const cloned = structuredClone(example.bundle) as Record<string, unknown>;
  const rewritten = rewriteExampleBundleProjectIdentity(cloned, newProjectId, {
    newTitle: title,
    timestamp: remixedAt,
    credits: example.attribution,
    sourceExampleId: example.id,
    sourceSha256: computedSourceSha,
  });

  return {
    projectId: newProjectId,
    title,
    sourceExampleId: example.id,
    sourceSha256: computedSourceSha,
    sourceSha256Verified: true,
    credits: { ...example.attribution },
    remixedAt,
    bundle: rewritten as RemixedProjectResult['bundle'],
  };
}

function rewriteExampleBundleProjectIdentity(
  bundle: Record<string, unknown>,
  newProjectId: string,
  meta: {
    readonly newTitle: string;
    readonly timestamp: string;
    readonly credits: AssetAttribution;
    readonly sourceExampleId: string;
    readonly sourceSha256: string;
  },
): Record<string, unknown> {
  const next: Record<string, unknown> = {
    ...bundle,
    projectId: newProjectId,
  };
  if (isRecord(next.timeline)) {
    next.timeline = rewriteDocIds(next.timeline, newProjectId);
  }
  if (isRecord(next.lookInstances)) {
    next.lookInstances = rewriteDocIds(next.lookInstances, newProjectId);
  }
  if (isRecord(next.visual)) {
    const visual = rewriteDocIds(next.visual, newProjectId);
    visual.title = meta.newTitle;
    visual.createdAt = meta.timestamp;
    visual.updatedAt = meta.timestamp;
    if (isRecord(visual.assets)) {
      const assets: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(visual.assets)) {
        assets[k] = isRecord(v) && 'projectId' in v ? { ...v, projectId: newProjectId } : v;
      }
      visual.assets = assets;
    }
    if (isRecord(visual.captionDocuments)) {
      const caps: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(visual.captionDocuments)) {
        if (!isRecord(v)) {
          caps[k] = v;
          continue;
        }
        const capDoc: Record<string, unknown> = {
          ...v,
          ...('projectId' in v ? { projectId: newProjectId } : {}),
        };
        if (isRecord(v.transcriptSource)) {
          const ts = { ...v.transcriptSource };
          for (const field of [
            'projectId',
            'editorProjectId',
            'timelineProjectId',
            'visualProjectId',
            'controlPlaneProjectId',
          ] as const) {
            if (field in ts && ts[field] !== undefined) ts[field] = newProjectId;
          }
          capDoc.transcriptSource = ts;
        }
        caps[k] = capDoc;
      }
      visual.captionDocuments = caps;
    }
    const existingPluginData = isRecord(visual.pluginData) ? visual.pluginData : {};
    visual.pluginData = {
      ...existingPluginData,
      'joy.remixProvenance': {
        sourceExampleId: meta.sourceExampleId,
        sourceSha256: meta.sourceSha256,
        remixProjectId: newProjectId,
        remixedAt: meta.timestamp,
        attribution: { ...meta.credits },
      },
    };
    next.visual = visual;
  }
  if (isRecord(next.graph)) {
    const graph: Record<string, unknown> = {
      ...next.graph,
      ...('projectId' in next.graph ? { projectId: newProjectId } : {}),
    };
    for (const key of ['nodes', 'edges', 'groups'] as const) {
      const items = graph[key];
      if (Array.isArray(items)) {
        graph[key] = items.map((item) =>
          isRecord(item) && 'projectId' in item ? { ...item, projectId: newProjectId } : item,
        );
      }
    }
    next.graph = graph;
  }
  if (isRecord(next.artifacts)) {
    next.artifacts = {
      ...next.artifacts,
      ...('projectId' in next.artifacts ? { projectId: newProjectId } : {}),
    };
  }
  return next;
}

function rewriteDocIds(
  doc: Record<string, unknown>,
  newProjectId: string,
): Record<string, unknown> {
  const next: Record<string, unknown> = {
    ...doc,
    id: newProjectId,
    ...('projectId' in doc ? { projectId: newProjectId } : {}),
  };
  if (isRecord(doc.compositions)) {
    const comps: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(doc.compositions)) {
      comps[k] = isRecord(v) && 'projectId' in v ? { ...v, projectId: newProjectId } : v;
    }
    next.compositions = comps;
  }
  return next;
}

function cloneItem(item: PersonalLibraryCatalogItem): PersonalLibraryCatalogItem {
  return {
    ...item,
    tags: [...item.tags],
    ...(item.tagsFa === undefined ? {} : { tagsFa: [...item.tagsFa] }),
    payloadBytes: new Uint8Array(item.payloadBytes),
    attribution: { ...item.attribution },
    preview: {
      ...item.preview,
      ...(item.preview.dimensions === undefined
        ? {}
        : { dimensions: { ...item.preview.dimensions } }),
      ...(item.preview.swatchHex === undefined ? {} : { swatchHex: [...item.preview.swatchHex] }),
    },
  };
}

function comparePaths(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
