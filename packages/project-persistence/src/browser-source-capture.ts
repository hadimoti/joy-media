import { BROWSER_INVENTORY_LIMITS, inventoryBrowserSources } from './browser-source-inventory.js';
import type {
  BrowserInventoryDirectory,
  BrowserInventoryInput,
  BrowserInventoryLimits,
  BrowserInventoryResult,
  BrowserInventoryStorage,
} from './browser-source-inventory.js';

export interface BrowserCaptureLimits extends BrowserInventoryLimits {
  readonly maxFileBytes: number;
  /** Includes empty chunks, so an infinite stream cannot keep producing them. */
  readonly maxChunksPerFile: number;
}

export const BROWSER_CAPTURE_LIMITS: BrowserCaptureLimits = Object.freeze({
  ...BROWSER_INVENTORY_LIMITS,
  maxOpfsBytes: 64 * 1024 * 1024,
  maxFileBytes: 16 * 1024 * 1024,
  maxChunksPerFile: 65_536,
});

export interface BrowserCaptureInput extends Omit<BrowserInventoryInput, 'limits'> {
  /** Caller limits can lower, but cannot raise, these hard limits. */
  readonly limits?: Partial<BrowserCaptureLimits>;
}

type Diagnostic = Extract<BrowserInventoryResult, { status: 'incomplete' }>['diagnostic'];
type Source = Diagnostic['source'];
type Code = Diagnostic['code'];
type Provenance = Extract<BrowserInventoryResult, { status: 'observed' }>['provenance'];

export type BrowserCaptureResult =
  | {
      readonly status: 'captured';
      readonly trust: 'untrusted';
      readonly completeness: 'unproven';
      readonly provenance: Provenance;
      readonly backup: false;
      readonly migrationEligible: false;
      /** The result contains sensitive source data; callers must not log it. */
      readonly localStorage: readonly { readonly key: string; readonly value: string }[];
      readonly opfs: {
        readonly state: 'available';
        readonly directories: readonly string[];
        readonly files: readonly { readonly path: string; readonly bytes: Uint8Array }[];
      };
    }
  | {
      readonly status: 'incomplete';
      readonly trust: 'untrusted';
      readonly completeness: 'unproven';
      readonly backup: false;
      readonly migrationEligible: false;
      /** Fixed codes only; no source strings or exception text. */
      readonly diagnostic: Diagnostic;
    };

class CaptureFailure {
  constructor(
    readonly source: Source,
    readonly code: Code,
  ) {}
}

function fail(source: Source, code: Code): never {
  throw new CaptureFailure(source, code);
}

function incomplete(diagnostic: Diagnostic): BrowserCaptureResult {
  return {
    status: 'incomplete',
    trust: 'untrusted',
    completeness: 'unproven',
    backup: false,
    migrationEligible: false,
    diagnostic,
  };
}

/**
 * Read only the supplied capabilities. This is neither an atomic snapshot nor a
 * backup. Inventory plus two byte passes detect some changes, not transient ABA
 * changes, later writes, omitted stores, or an incorrectly supplied origin.
 * Storage strings retain their exact UTF-16 code units; OPFS bytes are copied.
 * Never log the returned data. A supplied capability may stall indefinitely or
 * allocate before returning; limits bound what this adapter accepts and retains.
 */
export async function captureBrowserSources(
  input: BrowserCaptureInput,
): Promise<BrowserCaptureResult> {
  let source: Source = 'input';
  try {
    const supplied = input?.limits;
    if (
      supplied !== undefined &&
      (typeof supplied !== 'object' || supplied === null || Array.isArray(supplied))
    ) {
      fail('input', 'invalid-input');
    }
    if (
      supplied !== undefined &&
      Object.keys(supplied).some((key) => !Object.hasOwn(BROWSER_CAPTURE_LIMITS, key))
    ) {
      fail('input', 'invalid-input');
    }
    const limits = { ...BROWSER_CAPTURE_LIMITS, ...supplied };
    for (const key of Object.keys(BROWSER_CAPTURE_LIMITS) as (keyof BrowserCaptureLimits)[]) {
      const value = limits[key];
      if (!Number.isSafeInteger(value) || value < 0 || value > BROWSER_CAPTURE_LIMITS[key]) {
        fail('input', 'invalid-input');
      }
    }

    const origin = input?.provenance?.origin;
    const profileId = input?.provenance?.profileId;
    if (
      typeof origin !== 'string' ||
      origin.trim() === '' ||
      origin.length > 2048 ||
      typeof profileId !== 'string' ||
      profileId.trim() === '' ||
      profileId.length > 256
    ) {
      fail('input', 'invalid-input');
    }
    source = 'storage';
    const storage = readStorage(input.storage, limits);

    const inventoryLimits: BrowserInventoryLimits = {
      maxEntriesPerSource: limits.maxEntriesPerSource,
      maxDepth: limits.maxDepth,
      maxStorageCodeUnits: limits.maxStorageCodeUnits,
      maxOpfsPathCodeUnits: limits.maxOpfsPathCodeUnits,
      maxOpfsBytes: limits.maxOpfsBytes,
    };
    const inventory = await inventoryBrowserSources({ ...input, limits: inventoryLimits });
    if (inventory.status === 'incomplete') return incomplete(inventory.diagnostic);

    if (
      storage.size !== inventory.storage.length ||
      inventory.storage.some(
        ({ key, valueCodeUnits }) => storage.get(key)?.length !== valueCodeUnits,
      )
    )
      fail('storage', 'race');

    source = 'opfs';
    const first = await readOpfs(input.opfsRoot, limits);
    if (first.size !== inventory.opfs.length) fail('opfs', 'race');
    for (const entry of inventory.opfs) {
      const current = first.get(entry.path);
      if (current === undefined || current.kind !== entry.kind) fail('opfs', 'race');
      if (
        entry.kind === 'file' &&
        (current.kind !== 'file' ||
          current.size !== entry.size ||
          current.lastModified !== entry.lastModified)
      ) {
        fail('opfs', 'race');
      }
    }
    await readOpfs(input.opfsRoot, limits, first);

    source = 'storage';
    const after = readStorage(input.storage, limits);
    if (
      storage.size !== after.size ||
      [...storage].some(([key, value]) => after.get(key) !== value)
    ) {
      fail('storage', 'race');
    }
    const localStorage = [...storage]
      .map(([key, value]) => ({ key, value }))
      .sort((a, b) => compare(a.key, b.key));
    const entries = [...first.entries()].sort(([a], [b]) => compare(a, b));
    return {
      status: 'captured',
      trust: 'untrusted',
      completeness: 'unproven',
      provenance: inventory.provenance,
      backup: false,
      migrationEligible: false,
      localStorage,
      opfs: {
        state: 'available',
        directories: entries
          .filter(([, entry]) => entry.kind === 'directory')
          .map(([path]) => path),
        files: entries.flatMap(([path, entry]) =>
          entry.kind === 'file' ? [{ path, bytes: entry.bytes }] : [],
        ),
      },
    };
  } catch (error) {
    return incomplete(
      error instanceof CaptureFailure
        ? { source: error.source, code: error.code }
        : { source, code: 'read-error' },
    );
  }
}

function readStorage(
  storage: BrowserInventoryStorage | null | undefined,
  limits: BrowserCaptureLimits,
): Map<string, string> {
  if (
    storage == null ||
    typeof storage.length !== 'number' ||
    typeof storage.key !== 'function' ||
    typeof storage.getItem !== 'function'
  ) {
    fail('storage', 'missing-capability');
  }
  const count = storage.length;
  if (!Number.isSafeInteger(count) || count < 0) fail('storage', 'unknown-entry');
  if (count > limits.maxEntriesPerSource) fail('storage', 'entry-limit');
  let size = 0;
  const values = new Map<string, string>();
  for (let index = 0; index < count; index++) {
    const key = storage.key(index);
    if (key === null || (typeof key === 'string' && values.has(key))) fail('storage', 'race');
    if (typeof key !== 'string') fail('storage', 'unknown-entry');
    if (key.length > limits.maxStorageCodeUnits - size) fail('storage', 'size-limit');
    size += key.length;
    const value = storage.getItem(key);
    if (value === null) fail('storage', 'race');
    if (typeof value !== 'string') fail('storage', 'unknown-entry');
    if (value.length > limits.maxStorageCodeUnits - size) fail('storage', 'size-limit');
    size += value.length;
    values.set(key, value);
  }
  if (storage.length !== count) fail('storage', 'race');
  return values;
}

type Handle = {
  readonly kind?: unknown;
  readonly name?: unknown;
  readonly entries?: () => AsyncIterable<unknown>;
  readonly getFile?: () => Promise<unknown>;
  readonly isSameEntry?: (other: unknown) => Promise<boolean>;
};
type Seen =
  | { readonly kind: 'directory'; readonly handle: Handle }
  | {
      readonly kind: 'file';
      readonly handle: Handle;
      readonly size: number;
      readonly lastModified: number;
      readonly bytes: Uint8Array;
    };

async function readOpfs(
  root: BrowserInventoryDirectory | null | undefined,
  limits: BrowserCaptureLimits,
  before?: Map<string, Seen>,
): Promise<Map<string, Seen>> {
  if (root == null || root.kind !== 'directory' || typeof root.entries !== 'function')
    fail('opfs', 'missing-capability');
  const pending: { handle: Handle; path: string; depth: number }[] = [
    { handle: root, path: '', depth: 0 },
  ];
  const found = new Map<string, Seen>();
  let pathSize = 0;
  let totalBytes = 0;
  while (pending.length > 0) {
    const current = pending.pop()!;
    if (typeof current.handle.entries !== 'function') fail('opfs', 'missing-capability');
    for await (const pair of current.handle.entries()) {
      if (!Array.isArray(pair) || pair.length !== 2) fail('opfs', 'unknown-entry');
      const [name, rawHandle] = pair as unknown[];
      if (
        typeof name !== 'string' ||
        name === '' ||
        name === '.' ||
        name === '..' ||
        /[\\/\0]/.test(name) ||
        typeof rawHandle !== 'object' ||
        rawHandle === null
      )
        fail('opfs', 'unknown-entry');
      const handle = rawHandle as Handle;
      if (typeof handle.name !== 'string') fail('opfs', 'unknown-entry');
      if (handle.name !== name) fail('opfs', 'race');
      if (handle.kind !== 'directory' && handle.kind !== 'file') fail('opfs', 'unknown-entry');
      const depth = current.depth + 1;
      if (depth > limits.maxDepth) fail('opfs', 'depth-limit');
      const pathLength = current.path.length + (current.path === '' ? 0 : 1) + name.length;
      if (pathLength > limits.maxOpfsPathCodeUnits - pathSize) fail('opfs', 'size-limit');
      const path = current.path === '' ? name : `${current.path}/${name}`;
      if (found.has(path)) fail('opfs', 'race');
      if (found.size >= limits.maxEntriesPerSource) fail('opfs', 'entry-limit');
      pathSize += pathLength;
      if (typeof handle.isSameEntry !== 'function') fail('opfs', 'missing-capability');
      const previous = before?.get(path);
      if (before !== undefined) {
        if (previous === undefined || previous.kind !== handle.kind) fail('opfs', 'race');
        const same: unknown = await previous.handle.isSameEntry!(handle);
        if (same === false) fail('opfs', 'race');
        if (same !== true) fail('opfs', 'unknown-entry');
      }
      if (handle.kind === 'directory') {
        found.set(path, { kind: 'directory', handle });
        pending.push({ handle, path, depth });
      } else {
        if (typeof handle.getFile !== 'function') fail('opfs', 'missing-capability');
        const rawFile = await handle.getFile();
        if (typeof rawFile !== 'object' || rawFile === null) fail('opfs', 'unknown-entry');
        const file = rawFile as { size?: unknown; lastModified?: unknown; stream?: () => unknown };
        const { size, lastModified } = file;
        if (
          typeof size !== 'number' ||
          !Number.isSafeInteger(size) ||
          size < 0 ||
          typeof lastModified !== 'number' ||
          !Number.isSafeInteger(lastModified)
        )
          fail('opfs', 'unknown-entry');
        if (size > limits.maxFileBytes || size > limits.maxOpfsBytes - totalBytes)
          fail('opfs', 'size-limit');
        totalBytes += size;
        if (
          previous !== undefined &&
          (previous.kind !== 'file' ||
            previous.size !== size ||
            previous.lastModified !== lastModified)
        )
          fail('opfs', 'race');
        const bytes = await readFile(
          file,
          size,
          limits,
          previous?.kind === 'file' ? previous.bytes : undefined,
        );
        found.set(path, { kind: 'file', handle, size, lastModified, bytes });
      }
    }
  }
  if (before !== undefined && found.size !== before.size) fail('opfs', 'race');
  return found;
}

async function readFile(
  file: { stream?: () => unknown },
  size: number,
  limits: BrowserCaptureLimits,
  previous?: Uint8Array,
): Promise<Uint8Array> {
  if (typeof file.stream !== 'function') fail('opfs', 'missing-capability');
  const stream = file.stream() as { getReader?: () => unknown } | null;
  if (stream == null || typeof stream.getReader !== 'function') fail('opfs', 'missing-capability');
  const reader = stream.getReader() as {
    read?: () => Promise<unknown>;
    releaseLock?: () => void;
  } | null;
  if (
    reader == null ||
    typeof reader.read !== 'function' ||
    typeof reader.releaseLock !== 'function'
  )
    fail('opfs', 'missing-capability');
  const bytes = previous ?? new Uint8Array(size);
  let offset = 0;
  let chunks = 0;
  try {
    while (true) {
      const raw = await reader.read();
      if (typeof raw !== 'object' || raw === null) fail('opfs', 'unknown-entry');
      const result = raw as { done?: unknown; value?: unknown };
      if (result.done === true) {
        if (result.value !== undefined) fail('opfs', 'unknown-entry');
        break;
      }
      if (result.done !== false || !(result.value instanceof Uint8Array))
        fail('opfs', 'unknown-entry');
      if (++chunks > limits.maxChunksPerFile) fail('opfs', 'size-limit');
      if (result.value.length > size - offset) fail('opfs', 'race');
      if (previous === undefined) bytes.set(result.value, offset);
      else
        for (let i = 0; i < result.value.length; i++)
          if (bytes[offset + i] !== result.value[i]) fail('opfs', 'race');
      offset += result.value.length;
    }
    if (offset !== size) fail('opfs', 'race');
    return bytes;
  } finally {
    reader.releaseLock();
  }
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
