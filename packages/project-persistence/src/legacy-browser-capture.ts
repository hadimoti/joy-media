import { createHash } from 'node:crypto';

/** In-memory fixture analysis only. It is not a browser adapter, backup, or migration gate. */
export interface LegacyBrowserFixture {
  readonly fixtureId: string;
  /** Declared by the fixture producer, not verified against a browser profile. */
  readonly origin: string;
  readonly localStorage: readonly { readonly key: string; readonly value: string }[];
  readonly opfs:
    | { readonly state: 'unavailable' }
    | {
        readonly state: 'available';
        readonly files: readonly { readonly path: string; readonly bytes: Uint8Array }[];
      };
}

type CapturedFile = { readonly path: string; readonly bytes: Uint8Array; readonly sha256: string };
type ReferenceStatus =
  | 'verified'
  | 'identity-mismatch'
  | 'integrity-mismatch'
  | 'invalid-metadata'
  | 'present-unverified'
  | 'not-in-fixture'
  | 'opfs-unavailable'
  | 'no-opfs-candidate';
interface Reference {
  readonly key: string;
  readonly pointer: string;
  readonly value: string;
  readonly kind: 'asset' | 'three-d-source';
  readonly opfsPath?: string;
  readonly status: ReferenceStatus;
}
interface Issue {
  readonly key: string;
  readonly pointer: string;
  readonly code: string;
}

const FORMAT_REFERENCE_COMMIT = '2f8a793f6fc8e5b49c1b0a71c34aa61b4361665f';
const LOG_KEYS = new Set([
  'joy-media.timeline-project-log.v1',
  'joy-media.visual-object-project-log.v1',
  'joy-media.workflow-graph-log.v1',
  'joy-media.creative-artifact-log.v1',
  'joy-media.look-instances-log.v1',
  'joy-media.motion-scene-project-log.v1',
]);
const PROJECT_CATALOG = 'joy-media.project-catalog.v1';
const MOTION_CATALOG = 'joy-media.motion-scene-catalog.v1';
const MOTION_PUBLISHED = 'joy-media.motion-scene-published.v1';
const JOURNAL_PREFIX = 'joy-media.editor-compound-write.v1:';
const OPAQUE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SHA256 = /^[a-f0-9]{64}$/;

/** Preserves supplied bytes even when validation reports corruption; never reads a real store. */
export function captureLegacyBrowserFixture(fixture: LegacyBrowserFixture) {
  if (fixture.fixtureId.trim() === '' || fixture.origin.trim() === '') {
    throw new TypeError('fixture provenance is required');
  }
  const seenKeys = new Set<string>();
  const localStorage = fixture.localStorage.map(({ key, value }) => {
    if (typeof key !== 'string' || typeof value !== 'string') {
      throw new TypeError('fixture localStorage keys and values must be strings');
    }
    if (seenKeys.has(key)) throw new TypeError('duplicate localStorage key');
    seenKeys.add(key);
    // UTF-16LE preserves the exact JS code units, including lone surrogates.
    return { key, value, sha256: digest(Buffer.from(value, 'utf16le')) };
  });
  const files = new Map<string, CapturedFile>();
  if (fixture.opfs.state === 'available') {
    for (const file of fixture.opfs.files) {
      if (!validPath(file.path) || !(file.bytes instanceof Uint8Array)) {
        throw new TypeError('invalid OPFS path or bytes');
      }
      if (files.has(file.path)) throw new TypeError('duplicate OPFS path');
      const bytes = Uint8Array.from(file.bytes);
      files.set(file.path, { path: file.path, bytes, sha256: digest(bytes) });
    }
  }
  const issues: Issue[] = [];
  const references: Reference[] = [];
  for (const { key, value } of localStorage) {
    const journal = key.startsWith(JOURNAL_PREFIX);
    const known =
      LOG_KEYS.has(key) ||
      key === PROJECT_CATALOG ||
      key === MOTION_CATALOG ||
      key === MOTION_PUBLISHED ||
      journal;
    if (journal) issues.push({ key, pointer: '', code: 'journal-present' });
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      if (known) issues.push({ key, pointer: '', code: 'invalid-json' });
      continue;
    }
    if (LOG_KEYS.has(key)) validateLog(key, parsed, issues);
    if (key === PROJECT_CATALOG) validateCatalog(key, parsed, 'projects', [1, 2, 3, 4], issues);
    if (key === MOTION_CATALOG || key === MOTION_PUBLISHED) {
      validateCatalog(key, parsed, 'scenes', [1], issues);
    }
    collectReferences(key, parsed, files, fixture.opfs.state, references, issues, journal);
  }
  return {
    provenance: {
      kind: 'fixture-only' as const,
      fixtureId: fixture.fixtureId,
      origin: fixture.origin,
      formatReferenceCommit: FORMAT_REFERENCE_COMMIT,
      localStorageHashEncoding: 'utf16le-code-units' as const,
    },
    // Structural checks and checksums do not prove semantic validity or source completeness.
    validationScope: 'log-envelopes-and-known-catalog-identities-only' as const,
    migrationEligible: false as const,
    localStorage,
    opfs:
      fixture.opfs.state === 'available'
        ? { state: 'available' as const, files: [...files.values()] }
        : { state: 'unavailable' as const },
    references,
    issues,
  };
}

function validateLog(key: string, value: unknown, issues: Issue[]): void {
  if (!isRecord(value) || !isRecord(value.projects)) {
    issues.push({ key, pointer: '', code: 'invalid-project-map' });
    return;
  }
  for (const [id, row] of Object.entries(value.projects)) {
    const pointer = `/projects/${escapePointer(id)}`;
    if (
      id.length === 0 ||
      !isRecord(row) ||
      !Array.isArray(row.snapshots) ||
      !Array.isArray(row.transactions)
    ) {
      issues.push({ key, pointer, code: 'invalid-project-row' });
      continue;
    }
    if (row.snapshots.length === 0) issues.push({ key, pointer, code: 'snapshot-absent' });
    for (const [kind, entries] of [
      ['snapshots', row.snapshots],
      ['transactions', row.transactions],
    ] as const) {
      entries.forEach((entry: unknown, index: number) => {
        const location = `${pointer}/${kind}/${index}`;
        if (
          !isRecord(entry) ||
          !Object.hasOwn(entry, 'payload') ||
          !Number.isSafeInteger(entry.revision) ||
          (entry.revision as number) < 0 ||
          typeof entry.checksum !== 'string' ||
          (kind === 'snapshots' &&
            (!Number.isSafeInteger(entry.schemaVersion) || (entry.schemaVersion as number) < 0))
        ) {
          issues.push({ key, pointer: location, code: 'invalid-log-entry' });
          return;
        }
        if (legacyChecksum(entry.payload) !== entry.checksum) {
          issues.push({ key, pointer: location, code: 'checksum-mismatch' });
        }
        if (kind === 'snapshots') {
          if (!isRecord(entry.payload) || entry.payload.id !== id) {
            issues.push({ key, pointer: location, code: 'snapshot-id-mismatch' });
          } else {
            const schema =
              key === 'joy-media.workflow-graph-log.v1' && isRecord(entry.payload.graph)
                ? entry.payload.graph.schemaVersion
                : entry.payload.schemaVersion;
            if (schema !== entry.schemaVersion) {
              issues.push({ key, pointer: location, code: 'schema-version-mismatch' });
            }
          }
        }
      });
    }
  }
}

function validateCatalog(
  key: string,
  value: unknown,
  mapKey: 'projects' | 'scenes',
  versions: readonly number[],
  issues: Issue[],
): void {
  if (
    !isRecord(value) ||
    typeof value.version !== 'number' ||
    !versions.includes(value.version) ||
    !isRecord(value[mapKey])
  ) {
    issues.push({ key, pointer: '', code: 'invalid-catalog' });
    return;
  }
  for (const [id, entry] of Object.entries(value[mapKey])) {
    if (!isRecord(entry) || entry.id !== id) {
      issues.push({ key, pointer: `/${mapKey}/${escapePointer(id)}`, code: 'catalog-id-mismatch' });
    }
  }
}

function collectReferences(
  key: string,
  value: unknown,
  files: ReadonlyMap<string, CapturedFile>,
  opfsState: 'available' | 'unavailable',
  references: Reference[],
  issues: Issue[],
  journal: boolean,
): void {
  const pending: { value: unknown; pointer: string }[] = [{ value, pointer: '' }];
  while (pending.length > 0) {
    const item = pending.pop()!;
    if (Array.isArray(item.value)) {
      item.value.forEach((child: unknown, index: number) =>
        pending.push({ value: child, pointer: `${item.pointer}/${index}` }),
      );
      continue;
    }
    if (!isRecord(item.value)) continue;
    for (const [field, child] of Object.entries(item.value)) {
      const pointer = `${item.pointer}/${escapePointer(field)}`;
      if (/assetId$/i.test(field) && typeof child === 'string') {
        addReference(
          key,
          pointer,
          child,
          'asset',
          assetPath(child),
          undefined,
          files,
          opfsState,
          references,
        );
      }
      if (field === 'assets' && isRecord(child)) {
        for (const [id, asset] of Object.entries(child)) {
          if (isRecord(asset) && typeof asset.id === 'string') {
            const assetPointer = `${pointer}/${escapePointer(id)}`;
            const identityMatches = asset.id === id;
            if (!identityMatches)
              issues.push({ key, pointer: assetPointer, code: 'asset-id-mismatch' });
            addReference(
              key,
              assetPointer,
              asset.id,
              'asset',
              assetPath(asset.id),
              asset,
              files,
              opfsState,
              references,
              identityMatches,
            );
          }
        }
      }
      if (field === 'sourceRefs' && Array.isArray(child)) {
        child.forEach((ref: unknown, index: number) => {
          if (typeof ref === 'string') {
            addReference(
              key,
              `${pointer}/${index}`,
              ref,
              'three-d-source',
              threeDPath(ref),
              undefined,
              files,
              opfsState,
              references,
            );
          }
        });
      }
      if (field === 'id' && item.value.kind === 'asset' && typeof child === 'string') {
        addReference(
          key,
          pointer,
          child,
          'asset',
          assetPath(child),
          undefined,
          files,
          opfsState,
          references,
        );
      }
      if (
        journal &&
        /^\/previous\/\d+$/.test(item.pointer) &&
        field === 'serialized' &&
        typeof child === 'string'
      ) {
        try {
          pending.push({ value: JSON.parse(child), pointer: `${pointer}#` });
        } catch {
          issues.push({ key, pointer, code: 'invalid-journal-embedded-json' });
        }
      }
      pending.push({ value: child, pointer });
    }
  }
}

function addReference(
  key: string,
  pointer: string,
  value: string,
  kind: Reference['kind'],
  opfsPath: string | undefined,
  metadata: Record<string, unknown> | undefined,
  files: ReadonlyMap<string, CapturedFile>,
  opfsState: 'available' | 'unavailable',
  references: Reference[],
  identityMatches = true,
): void {
  const hash = metadata?.sha256;
  const bytes = metadata?.bytes;
  const invalidMetadata =
    (hash !== undefined && (typeof hash !== 'string' || !SHA256.test(hash))) ||
    (bytes !== undefined && (!Number.isSafeInteger(bytes) || (bytes as number) < 0));
  const file = opfsPath === undefined ? undefined : files.get(opfsPath);
  let status: ReferenceStatus;
  if (!identityMatches) status = 'identity-mismatch';
  else if (invalidMetadata) status = 'invalid-metadata';
  else if (opfsPath === undefined) status = 'no-opfs-candidate';
  else if (opfsState === 'unavailable') status = 'opfs-unavailable';
  else if (file === undefined) status = 'not-in-fixture';
  else if (
    (hash !== undefined && hash !== file.sha256) ||
    (bytes !== undefined && bytes !== file.bytes.byteLength)
  )
    status = 'integrity-mismatch';
  else if (hash !== undefined && bytes !== undefined) status = 'verified';
  else status = 'present-unverified';
  references.push({
    key,
    pointer,
    value,
    kind,
    ...(opfsPath === undefined ? {} : { opfsPath }),
    status,
  });
}

function assetPath(id: string): string | undefined {
  return OPAQUE_ID.test(id) ? `joy-media-assets/${id}.bin` : undefined;
}

function threeDPath(ref: string): string | undefined {
  const match = /^([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/(\d+)-/.exec(ref);
  if (match === null || !Number.isSafeInteger(Number(match[2]))) return undefined;
  return `joy-media-assets/joycode-3d/${match[1]}/${Number(match[2])}.bin`;
}

function validPath(path: string): boolean {
  return (
    typeof path === 'string' &&
    path !== '' &&
    !path.includes('\\') &&
    !path.includes('\0') &&
    path.split('/').every((part) => part !== '' && part !== '.' && part !== '..')
  );
}

function digest(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function legacyChecksum(value: unknown): string {
  const serialized = JSON.stringify(value);
  let hash = 0x811c9dc5;
  for (let index = 0; index < serialized.length; index++) {
    hash ^= serialized.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function escapePointer(value: string): string {
  return value.replaceAll('~', '~0').replaceAll('/', '~1');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
