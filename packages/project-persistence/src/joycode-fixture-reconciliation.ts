import { createHash } from 'node:crypto';
import type { LegacyBrowserFixture } from './legacy-browser-capture.js';

const PREFIX = 'joy-media-assets/joycode/';
const INDEX_PATH = `${PREFIX}index.json`;
const OPAQUE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const SHA256 = /^[a-f0-9]{64}$/u;
const MAX_FILES = 10_000;
const MAX_TOTAL_BYTES = 64 * 1024 * 1024;
const MAX_PATH_CODE_UNITS = 1024 * 1024;
const MAX_INDEX_BYTES = 1024 * 1024;
const MAX_ASSET_BYTES = 20 * 1024 * 1024;

type FailureReason =
  | 'opfs-unavailable'
  | 'invalid-fixture'
  | 'fixture-too-large'
  | 'index-missing'
  | 'index-too-large'
  | 'invalid-index-encoding'
  | 'invalid-index-json'
  | 'invalid-index-shape';
type EntryStatus =
  | 'invalid-identity'
  | 'duplicate-identity'
  | 'invalid-metadata'
  | 'missing-file'
  | 'integrity-mismatch'
  | 'matching-bytes';
type Result =
  | {
      readonly status: 'incomplete';
      readonly reason: FailureReason;
      readonly backup: false;
      readonly migrationEligible: false;
    }
  | {
      readonly status: 'analyzed';
      readonly entries: readonly { readonly index: number; readonly status: EntryStatus }[];
      /** Null if even one index identity is invalid or duplicated. */
      readonly unindexedFileCount: number | null;
      readonly backup: false;
      readonly migrationEligible: false;
    };

function incomplete(reason: FailureReason): Result {
  return { status: 'incomplete', reason, backup: false, migrationEligible: false };
}

/**
 * Analyze only supplied synthetic OPFS bytes. Input provenance and completeness
 * are not authenticated; even matching bytes are not a backup or migration gate.
 */
export function reconcileJoyCodeFixture(opfs: LegacyBrowserFixture['opfs']): Result {
  try {
    if (opfs?.state === 'unavailable') return incomplete('opfs-unavailable');
    if (opfs?.state !== 'available' || !Array.isArray(opfs.files)) {
      return incomplete('invalid-fixture');
    }
    if (opfs.files.length > MAX_FILES) return incomplete('fixture-too-large');

    const files = new Map<string, Uint8Array>();
    let totalBytes = 0;
    let pathCodeUnits = 0;
    for (const raw of opfs.files as readonly unknown[]) {
      const file = record(raw);
      const path = file?.['path'];
      const bytes = file?.['bytes'];
      if (
        typeof path !== 'string' ||
        path === '' ||
        path.length > MAX_PATH_CODE_UNITS - pathCodeUnits ||
        /[\\\0]/u.test(path) ||
        path.split('/').some((part) => part === '' || part === '.' || part === '..') ||
        !(bytes instanceof Uint8Array) ||
        !(bytes.buffer instanceof ArrayBuffer) ||
        (bytes.buffer as ArrayBuffer & { readonly resizable?: boolean }).resizable === true ||
        files.has(path)
      ) {
        return incomplete('invalid-fixture');
      }
      // Constructing a view throws for a detached ArrayBuffer, even when its length reads as zero.
      new Uint8Array(bytes.buffer, 0, 0);
      if (bytes.byteLength > MAX_TOTAL_BYTES - totalBytes) {
        return incomplete('fixture-too-large');
      }
      pathCodeUnits += path.length;
      totalBytes += bytes.byteLength;
      files.set(path, bytes);
    }

    const indexBytes = files.get(INDEX_PATH);
    if (indexBytes === undefined) return incomplete('index-missing');
    if (indexBytes.byteLength > MAX_INDEX_BYTES) return incomplete('index-too-large');
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(indexBytes);
    } catch {
      return incomplete('invalid-index-encoding');
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return incomplete('invalid-index-json');
    }
    if (!Array.isArray(parsed)) return incomplete('invalid-index-shape');
    if (parsed.length > MAX_FILES) return incomplete('fixture-too-large');

    const rows: unknown[] = parsed;
    const identities = rows.map((row): string | undefined => {
      const id = record(row)?.['assetId'];
      return typeof id === 'string' && OPAQUE_ID.test(id) ? id : undefined;
    });
    const counts = new Map<string, number>();
    for (const id of identities) {
      if (id !== undefined) counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    const entries = rows.map((row, index): { index: number; status: EntryStatus } => {
      const id = identities[index];
      if (id === undefined) return { index, status: 'invalid-identity' };
      if (counts.get(id) !== 1) return { index, status: 'duplicate-identity' };
      const metadata = record(row)!;
      if (!validMetadata(metadata)) return { index, status: 'invalid-metadata' };
      const file = files.get(`${PREFIX}${id}.bin`);
      if (file === undefined) return { index, status: 'missing-file' };
      const sha256 = createHash('sha256').update(file).digest('hex');
      return {
        index,
        status:
          metadata['bytes'] === file.byteLength && metadata['sha256'] === sha256
            ? 'matching-bytes'
            : 'integrity-mismatch',
      };
    });
    const unambiguous = identities.every((id) => id !== undefined && counts.get(id) === 1);
    const indexedPaths = new Set(
      identities.filter((id): id is string => id !== undefined).map((id) => `${PREFIX}${id}.bin`),
    );
    const unindexedFileCount = unambiguous
      ? [...files.keys()].filter(
          (path) => path.startsWith(PREFIX) && path !== INDEX_PATH && !indexedPaths.has(path),
        ).length
      : null;
    return {
      status: 'analyzed',
      backup: false,
      migrationEligible: false,
      entries,
      unindexedFileCount,
    };
  } catch {
    // Diagnostics must not include source data or exception text.
    return incomplete('invalid-fixture');
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function validMetadata(value: Record<string, unknown>): boolean {
  return (
    typeof value['displayName'] === 'string' &&
    value['displayName'].length > 0 &&
    (value['kind'] === 'image' || value['kind'] === 'markdown') &&
    typeof value['mimeType'] === 'string' &&
    value['mimeType'].length > 0 &&
    typeof value['createdAt'] === 'string' &&
    value['createdAt'].length > 0 &&
    typeof value['sha256'] === 'string' &&
    SHA256.test(value['sha256']) &&
    typeof value['bytes'] === 'number' &&
    Number.isSafeInteger(value['bytes']) &&
    value['bytes'] > 0 &&
    value['bytes'] <= MAX_ASSET_BYTES
  );
}
