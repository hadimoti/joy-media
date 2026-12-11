import { BROWSER_CAPTURE_LIMITS } from './browser-source-capture.js';

type EntryChanges = {
  readonly added: boolean;
  readonly removed: boolean;
  readonly modified: boolean;
};
type DirectoryChanges = { readonly added: boolean; readonly removed: boolean };

export type BrowserCaptureComparison = {
  readonly trust: 'untrusted';
  readonly completeness: 'unproven';
  readonly atomicityProven: false;
  readonly writerExclusionProven: false;
  readonly backup: false;
  readonly sourceIdentityProven: false;
  readonly migrationEligible: false;
} & (
  | {
      readonly status: 'match' | 'changed';
      readonly changes: {
        readonly localStorage: EntryChanges;
        readonly opfsFiles: EntryChanges;
        readonly opfsDirectories: DirectoryChanges;
      };
    }
  | {
      readonly status: 'incomparable';
      /** Fixed codes only; never returns source data or exception text. */
      readonly diagnostic:
        | {
            readonly code: 'incomplete-capture' | 'invalid-capture';
            readonly input: 'before' | 'after';
          }
        | { readonly code: 'incompatible-provenance' };
    }
);

const limitations = {
  trust: 'untrusted',
  completeness: 'unproven',
  atomicityProven: false,
  writerExclusionProven: false,
  backup: false,
  sourceIdentityProven: false,
  migrationEligible: false,
} as const;

type ParsedCapture = {
  readonly origin: string;
  readonly profileId: string;
  readonly storage: Map<string, string>;
  readonly directories: Set<string>;
  readonly files: Map<string, Uint8Array>;
};

type ParseResult =
  { readonly capture: ParsedCapture } | { readonly code: 'incomplete-capture' | 'invalid-capture' };

/**
 * Compare supplied captures without opening storage or changing either input.
 * Equal observations do not prove atomicity, writer exclusion, a backup,
 * source identity, enumeration completeness, or migration eligibility.
 * Inputs can contain sensitive data and must never be logged. This synchronous
 * comparison cannot make dishonest or concurrently changing input trustworthy.
 */
export function compareBrowserCaptures(before: unknown, after: unknown): BrowserCaptureComparison {
  const left = parseCapture(before);
  if ('code' in left) {
    return {
      status: 'incomparable',
      ...limitations,
      diagnostic: { code: left.code, input: 'before' },
    };
  }
  const right = parseCapture(after);
  if ('code' in right) {
    return {
      status: 'incomparable',
      ...limitations,
      diagnostic: { code: right.code, input: 'after' },
    };
  }
  const a = left.capture;
  const b = right.capture;
  if (a.origin !== b.origin || a.profileId !== b.profileId) {
    return {
      status: 'incomparable',
      ...limitations,
      diagnostic: { code: 'incompatible-provenance' },
    };
  }

  const localStorage = compareEntries(a.storage, b.storage, (x, y) => x === y);
  const opfsFiles = compareEntries(a.files, b.files, equalBytes);
  const opfsDirectories = compareDirectories(a.directories, b.directories);
  const changed = [localStorage, opfsFiles, opfsDirectories].some((item) =>
    Object.values(item).some(Boolean),
  );
  return {
    status: changed ? 'changed' : 'match',
    ...limitations,
    changes: { localStorage, opfsFiles, opfsDirectories },
  };
}

/** Internal validation and private byte copies shared by the fixture manifest. */
export function parseCapture(input: unknown): ParseResult {
  try {
    if (!isRecord(input)) return { code: 'invalid-capture' };
    if (input.status === 'incomplete') return { code: 'incomplete-capture' };
    const provenance = input.provenance;
    const opfs = input.opfs;
    const storageEntries = input.localStorage;
    if (
      input.status !== 'captured' ||
      input.trust !== 'untrusted' ||
      input.completeness !== 'unproven' ||
      input.backup !== false ||
      input.migrationEligible !== false ||
      !isRecord(provenance) ||
      !Array.isArray(storageEntries) ||
      !isRecord(opfs) ||
      opfs.state !== 'available'
    )
      return { code: 'invalid-capture' };

    const { origin, profileId, verification } = provenance;
    const directoryEntries = opfs.directories;
    const fileEntries = opfs.files;
    if (
      typeof origin !== 'string' ||
      origin.length > 2048 ||
      origin.trim() === '' ||
      typeof profileId !== 'string' ||
      profileId.length > 256 ||
      profileId.trim() === '' ||
      verification !== 'caller-supplied-unverified' ||
      !Array.isArray(directoryEntries) ||
      !Array.isArray(fileEntries)
    )
      return { code: 'invalid-capture' };

    const {
      maxEntriesPerSource,
      maxStorageCodeUnits,
      maxOpfsPathCodeUnits,
      maxOpfsBytes,
      maxFileBytes,
    } = BROWSER_CAPTURE_LIMITS;
    const storageCount = storageEntries.length;
    const directoryCount = directoryEntries.length;
    const fileCount = fileEntries.length;
    if (
      !Number.isSafeInteger(storageCount) ||
      storageCount < 0 ||
      storageCount > maxEntriesPerSource ||
      !Number.isSafeInteger(directoryCount) ||
      directoryCount < 0 ||
      !Number.isSafeInteger(fileCount) ||
      fileCount < 0 ||
      directoryCount + fileCount > maxEntriesPerSource
    )
      return { code: 'invalid-capture' };

    const storage = new Map<string, string>();
    let storageSize = 0;
    for (let i = 0; i < storageCount; i++) {
      const entry: unknown = storageEntries[i];
      if (!isRecord(entry)) return { code: 'invalid-capture' };
      const { key, value } = entry;
      if (typeof key !== 'string' || typeof value !== 'string' || storage.has(key))
        return { code: 'invalid-capture' };
      storageSize += key.length + value.length;
      if (storageSize > maxStorageCodeUnits) return { code: 'invalid-capture' };
      storage.set(key, value);
    }

    const directories = new Set<string>();
    const files = new Map<string, Uint8Array>();
    let pathSize = 0;
    let totalBytes = 0;
    for (let i = 0; i < directoryCount; i++) {
      const path: unknown = directoryEntries[i];
      if (
        typeof path !== 'string' ||
        path.length > maxOpfsPathCodeUnits - pathSize ||
        !validPath(path) ||
        directories.has(path)
      )
        return { code: 'invalid-capture' };
      pathSize += path.length;
      directories.add(path);
    }
    for (let i = 0; i < fileCount; i++) {
      const entry: unknown = fileEntries[i];
      if (!isRecord(entry)) return { code: 'invalid-capture' };
      const { path, bytes: sourceBytes } = entry;
      if (
        typeof path !== 'string' ||
        path.length > maxOpfsPathCodeUnits - pathSize ||
        !validPath(path) ||
        directories.has(path) ||
        files.has(path)
      )
        return { code: 'invalid-capture' };
      const bytes = copyBytes(sourceBytes, Math.min(maxFileBytes, maxOpfsBytes - totalBytes));
      if (bytes === undefined) return { code: 'invalid-capture' };
      pathSize += path.length;
      totalBytes += bytes.length;
      files.set(path, bytes);
    }
    for (const path of [...directories, ...files.keys()]) {
      let slash = path.lastIndexOf('/');
      while (slash !== -1) {
        if (!directories.has(path.slice(0, slash))) return { code: 'invalid-capture' };
        slash = path.lastIndexOf('/', slash - 1);
      }
    }
    return { capture: { origin, profileId, storage, directories, files } };
  } catch {
    return { code: 'invalid-capture' };
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validPath(path: string): boolean {
  if (path.includes('\\') || path.includes('\0')) return false;
  const parts = path.split('/', BROWSER_CAPTURE_LIMITS.maxDepth + 1);
  return (
    parts.length <= BROWSER_CAPTURE_LIMITS.maxDepth &&
    parts.every((part) => part !== '' && part !== '.' && part !== '..')
  );
}

// Use intrinsic getters to reject forged views, shared buffers, and detached buffers.
function copyBytes(value: unknown, maxLength: number): Uint8Array | undefined {
  if (!ArrayBuffer.isView(value)) return undefined;
  const prototype = Object.getPrototypeOf(Uint8Array.prototype) as object;
  const get = (name: string | symbol) => Object.getOwnPropertyDescriptor(prototype, name)!.get!;
  if (get(Symbol.toStringTag).call(value) !== 'Uint8Array') return undefined;
  const buffer: unknown = get('buffer').call(value);
  Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength')!.get!.call(buffer);
  const length = get('byteLength').call(value) as number;
  if (length > maxLength) return undefined;
  const view = new Uint8Array(buffer as ArrayBuffer, get('byteOffset').call(value), length);
  return new Uint8Array(view);
}

function compareEntries<T>(
  before: Map<string, T>,
  after: Map<string, T>,
  equal: (a: T, b: T) => boolean,
): EntryChanges {
  let added = false;
  let removed = false;
  let modified = false;
  for (const [key, value] of after) {
    if (!before.has(key)) added = true;
    else if (!equal(before.get(key)!, value)) modified = true;
  }
  for (const key of before.keys()) if (!after.has(key)) removed = true;
  return { added, removed, modified };
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function compareDirectories(before: Set<string>, after: Set<string>): DirectoryChanges {
  let added = false;
  let removed = false;
  for (const path of after) if (!before.has(path)) added = true;
  for (const path of before) if (!after.has(path)) removed = true;
  return { added, removed };
}
