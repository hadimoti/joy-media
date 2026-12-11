import { parseCapture } from './browser-source-comparison.js';

const FORMAT = 'joy-port02-synthetic-capture-v1' as const;
const HEADER = new TextEncoder().encode('JOY-PORT02-SYNTHETIC-CAPTURE-V1\0');
const limitations = {
  trust: 'untrusted',
  completeness: 'unproven',
  atomicityProven: false,
  writerExclusionProven: false,
  sourceIdentityProven: false,
  backup: false,
  migrationEligible: false,
} as const;

export type SyntheticBrowserManifest = {
  readonly format: typeof FORMAT;
  readonly sha256: string;
};

type Diagnostic =
  | 'incomplete-capture'
  | 'invalid-capture'
  | 'unsupported-provenance'
  | 'invalid-manifest'
  | 'hash-unavailable';

type Incomparable = typeof limitations & {
  readonly status: 'incomparable';
  readonly diagnostic: { readonly code: Diagnostic };
};

export type SyntheticBrowserManifestResult =
  | (typeof limitations & {
      readonly status: 'manifest';
      readonly manifest: SyntheticBrowserManifest;
    })
  | Incomparable;

export type SyntheticBrowserManifestComparison =
  (typeof limitations & { readonly status: 'match' | 'changed' }) | Incomparable;

type ParsedCapture = Extract<ReturnType<typeof parseCapture>, { capture: unknown }>['capture'];

/**
 * Hash a validated synthetic observation. This neither writes a manifest nor
 * establishes source identity, completeness, atomicity, exclusion, or backup.
 * The fixed fixture provenance is a caller declaration, not an attestation.
 * Input contains sensitive data and must not be logged.
 */
export async function createSyntheticBrowserManifest(
  input: unknown,
): Promise<SyntheticBrowserManifestResult> {
  const parsed = parseCapture(input);
  if ('code' in parsed) return incomparable(parsed.code);
  const capture = parsed.capture;
  if (capture.origin !== 'synthetic://port-02' || capture.profileId !== 'synthetic-port-02') {
    return incomparable('unsupported-provenance');
  }
  try {
    const bytes = encode(capture);
    const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes.buffer);
    if (digest.byteLength !== 32) return incomparable('hash-unavailable');
    const sha256 = [...new Uint8Array(digest)]
      .map((byte) => byte.toString(16).padStart(2, '0'))
      .join('');
    return { status: 'manifest', ...limitations, manifest: { format: FORMAT, sha256 } };
  } catch {
    return incomparable('hash-unavailable');
  }
}

/** Compare only the supplied synthetic capture with a well-formed fixture manifest. */
export async function compareSyntheticBrowserManifest(
  input: unknown,
  capture: unknown,
): Promise<SyntheticBrowserManifestComparison> {
  let expected: string;
  try {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) {
      return incomparable('invalid-manifest');
    }
    const keys = Reflect.ownKeys(input);
    if (keys.length !== 2 || !keys.includes('format') || !keys.includes('sha256')) {
      return incomparable('invalid-manifest');
    }
    const record = input as Record<string, unknown>;
    const format = record['format'];
    const hash = record['sha256'];
    if (format !== FORMAT || typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) {
      return incomparable('invalid-manifest');
    }
    expected = hash;
  } catch {
    return incomparable('invalid-manifest');
  }
  const actual = await createSyntheticBrowserManifest(capture);
  if (actual.status === 'incomparable') return actual;
  return { status: expected === actual.manifest.sha256 ? 'match' : 'changed', ...limitations };
}

function incomparable(code: Diagnostic): Incomparable {
  return { status: 'incomparable', ...limitations, diagnostic: { code } };
}

/** Length-prefixed UTF-16LE strings and raw bytes; maps and sets use code-unit order. */
function encode(capture: ParsedCapture): Uint8Array<ArrayBuffer> {
  const storage = [...capture.storage.entries()].sort(([a], [b]) => compare(a, b));
  const directories = [...capture.directories].sort(compare);
  const files = [...capture.files.entries()].sort(([a], [b]) => compare(a, b));
  let size = HEADER.length + 12;
  for (const [key, value] of storage) size += 8 + 2 * (key.length + value.length);
  for (const path of directories) size += 4 + 2 * path.length;
  for (const [path, bytes] of files) size += 8 + 2 * path.length + bytes.length;
  const output = new Uint8Array(size);
  const view = new DataView(output.buffer);
  output.set(HEADER);
  let offset = HEADER.length;
  const writeNumber = (value: number) => {
    view.setUint32(offset, value, true);
    offset += 4;
  };
  const writeString = (value: string) => {
    writeNumber(value.length);
    for (let i = 0; i < value.length; i++) {
      view.setUint16(offset, value.charCodeAt(i), true);
      offset += 2;
    }
  };
  writeNumber(storage.length);
  for (const [key, value] of storage) {
    writeString(key);
    writeString(value);
  }
  writeNumber(directories.length);
  for (const path of directories) writeString(path);
  writeNumber(files.length);
  for (const [path, bytes] of files) {
    writeString(path);
    writeNumber(bytes.length);
    output.set(bytes, offset);
    offset += bytes.length;
  }
  return output;
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
