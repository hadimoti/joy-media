/** Explicitly supplied browser capabilities; no globals are opened by this module. */
export interface BrowserInventoryStorage {
  readonly length?: number;
  key?(index: number): string | null;
  getItem?(key: string): string | null;
}

/** Compatible with a native FileSystemDirectoryHandle, including DOM typings without entries(). */
export interface BrowserInventoryDirectory {
  readonly kind: string;
  entries?(): AsyncIterable<unknown>;
}

export interface BrowserInventoryLimits {
  readonly maxEntriesPerSource: number;
  /** Root is depth zero; a direct child has depth one. */
  readonly maxDepth: number;
  /** Sum of Storage key and value lengths in JavaScript UTF-16 code units. */
  readonly maxStorageCodeUnits: number;
  /** Sum of the lengths of the relative OPFS paths in UTF-16 code units. */
  readonly maxOpfsPathCodeUnits: number;
  /** Sum of reported file sizes; file contents are never read. */
  readonly maxOpfsBytes: number;
}

export const BROWSER_INVENTORY_LIMITS: BrowserInventoryLimits = Object.freeze({
  maxEntriesPerSource: 10_000,
  maxDepth: 32,
  maxStorageCodeUnits: 16 * 1024 * 1024,
  maxOpfsPathCodeUnits: 1024 * 1024,
  maxOpfsBytes: Number.MAX_SAFE_INTEGER,
});

type Source = 'input' | 'storage' | 'opfs';
type Code =
  | 'invalid-input'
  | 'missing-capability'
  | 'read-error'
  | 'race'
  | 'unknown-entry'
  | 'entry-limit'
  | 'depth-limit'
  | 'size-limit';
type Provenance = {
  readonly origin: string;
  readonly profileId: string;
  readonly verification: 'caller-supplied-unverified';
};
type OpfsEntry =
  | { readonly path: string; readonly kind: 'directory' }
  | {
      readonly path: string;
      readonly kind: 'file';
      readonly size: number;
      readonly lastModified: number;
    };

export type BrowserInventoryResult =
  | {
      readonly status: 'observed';
      readonly scope: 'metadata-only-two-pass';
      readonly provenance: Provenance;
      readonly backup: false;
      readonly migrationEligible: false;
      /** Names are source data and must be handled as potentially sensitive. */
      readonly storage: readonly { readonly key: string; readonly valueCodeUnits: number }[];
      readonly opfs: readonly OpfsEntry[];
    }
  | {
      readonly status: 'incomplete';
      readonly provenance?: Provenance;
      readonly backup: false;
      readonly migrationEligible: false;
      /** Fixed codes only: never includes names, values, paths, or exception text. */
      readonly diagnostic: { readonly source: Source; readonly code: Code };
    };

export interface BrowserInventoryInput {
  readonly provenance: { readonly origin: string; readonly profileId: string };
  readonly storage?: BrowserInventoryStorage | null;
  readonly opfsRoot?: BrowserInventoryDirectory | null;
  /** Optional caller limits may lower, but never raise, the defaults. */
  readonly limits?: Partial<BrowserInventoryLimits>;
}

class InventoryFailure {
  constructor(
    readonly source: Source,
    readonly code: Code,
  ) {}
}

function fail(source: Source, code: Code): never {
  throw new InventoryFailure(source, code);
}

/**
 * Observe only metadata from caller-supplied sources. Two matching passes catch
 * some races, but cannot establish an atomic snapshot, a backup, or eligibility.
 * Storage values are retained only during the call and never returned; OPFS
 * content is not read. Successful results contain potentially sensitive names.
 * Transient changes and file changes that leave identity, size and timestamp
 * unchanged may go undetected. IndexedDB and other stores are outside scope.
 */
export async function inventoryBrowserSources(
  input: BrowserInventoryInput,
): Promise<BrowserInventoryResult> {
  let source: Source = 'input';
  let provenance: Provenance | undefined;
  try {
    const origin = input?.provenance?.origin;
    const profileId = input?.provenance?.profileId;
    if (
      typeof origin !== 'string' ||
      origin.trim() === '' ||
      origin.length > 2048 ||
      typeof profileId !== 'string' ||
      profileId.trim() === '' ||
      profileId.length > 256
    )
      fail('input', 'invalid-input');
    provenance = { origin, profileId, verification: 'caller-supplied-unverified' };

    const limits = { ...BROWSER_INVENTORY_LIMITS, ...input.limits };
    for (const key of Object.keys(BROWSER_INVENTORY_LIMITS) as (keyof BrowserInventoryLimits)[]) {
      const value = limits[key];
      if (!Number.isSafeInteger(value) || value < 0 || value > BROWSER_INVENTORY_LIMITS[key]) {
        fail('input', 'invalid-input');
      }
    }

    source = 'storage';
    const firstStorage = readStorage(input.storage, limits);
    source = 'opfs';
    const firstOpfs = await readOpfs(input.opfsRoot, limits);
    const secondOpfs = await readOpfs(input.opfsRoot, limits);
    await compareOpfs(firstOpfs, secondOpfs);
    source = 'storage';
    const secondStorage = readStorage(input.storage, limits);
    if (
      firstStorage.size !== secondStorage.size ||
      [...firstStorage].some(([key, value]) => secondStorage.get(key) !== value)
    )
      fail('storage', 'race');

    return {
      status: 'observed',
      scope: 'metadata-only-two-pass',
      provenance,
      backup: false,
      migrationEligible: false,
      storage: [...firstStorage]
        .map(([key, value]) => ({ key, valueCodeUnits: value.length }))
        .sort((a, b) => compareStrings(a.key, b.key)),
      opfs: [...firstOpfs.values()]
        .map(({ entry }) => entry)
        .sort((a, b) => compareStrings(a.path, b.path)),
    };
  } catch (error) {
    const diagnostic =
      error instanceof InventoryFailure
        ? { source: error.source, code: error.code }
        : { source, code: 'read-error' as const };
    return {
      status: 'incomplete',
      ...(provenance === undefined ? {} : { provenance }),
      backup: false,
      migrationEligible: false,
      diagnostic,
    };
  }
}

function readStorage(
  storage: BrowserInventoryStorage | null | undefined,
  limits: BrowserInventoryLimits,
): Map<string, string> {
  if (
    storage == null ||
    typeof storage.key !== 'function' ||
    typeof storage.getItem !== 'function' ||
    typeof storage.length !== 'number'
  ) {
    fail('storage', 'missing-capability');
  }
  const count = storage.length;
  if (!Number.isSafeInteger(count) || count < 0) fail('storage', 'unknown-entry');
  if (count > limits.maxEntriesPerSource) fail('storage', 'entry-limit');
  const values = new Map<string, string>();
  let size = 0;
  for (let index = 0; index < count; index++) {
    const key = storage.key(index);
    if (key === null) fail('storage', 'race');
    if (typeof key !== 'string') fail('storage', 'unknown-entry');
    if (values.has(key)) fail('storage', 'race');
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
type SeenEntry = { readonly entry: OpfsEntry; readonly handle: Handle };

async function readOpfs(
  root: BrowserInventoryDirectory | null | undefined,
  limits: BrowserInventoryLimits,
): Promise<Map<string, SeenEntry>> {
  if (root == null || root.kind !== 'directory' || typeof root.entries !== 'function') {
    fail('opfs', 'missing-capability');
  }
  const pending: { handle: Handle; path: string; depth: number }[] = [
    { handle: root, path: '', depth: 0 },
  ];
  const found = new Map<string, SeenEntry>();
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
      if (handle.kind === 'directory') {
        found.set(path, { entry: { path, kind: 'directory' }, handle });
        pending.push({ handle, path, depth });
      } else {
        if (typeof handle.getFile !== 'function') fail('opfs', 'missing-capability');
        const file = await handle.getFile();
        if (typeof file !== 'object' || file === null) fail('opfs', 'unknown-entry');
        const { size, lastModified } = file as { size?: unknown; lastModified?: unknown };
        if (
          typeof size !== 'number' ||
          !Number.isSafeInteger(size) ||
          size < 0 ||
          typeof lastModified !== 'number' ||
          !Number.isSafeInteger(lastModified)
        )
          fail('opfs', 'unknown-entry');
        if (size > limits.maxOpfsBytes - totalBytes) fail('opfs', 'size-limit');
        totalBytes += size;
        found.set(path, { entry: { path, kind: 'file', size, lastModified }, handle });
      }
    }
  }
  return found;
}

async function compareOpfs(
  first: Map<string, SeenEntry>,
  second: Map<string, SeenEntry>,
): Promise<void> {
  if (first.size !== second.size) fail('opfs', 'race');
  for (const [path, before] of first) {
    const after = second.get(path);
    if (after === undefined || before.entry.kind !== after.entry.kind) fail('opfs', 'race');
    if (
      before.entry.kind === 'file' &&
      after.entry.kind === 'file' &&
      (before.entry.size !== after.entry.size ||
        before.entry.lastModified !== after.entry.lastModified)
    )
      fail('opfs', 'race');
    const same: unknown = await before.handle.isSameEntry!(after.handle);
    if (same === false) fail('opfs', 'race');
    if (same !== true) fail('opfs', 'unknown-entry');
  }
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
