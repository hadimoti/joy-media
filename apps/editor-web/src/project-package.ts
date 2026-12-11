import type { ArtifactStore } from '@joy-media/commands';
import { BrowserProjectStore, type BrowserKeyValueStore } from '@joy-media/project-persistence';
import type {
  AssetRecordV1,
  JoyProjectV1,
  LookInstancesDocument,
  SpikeProject,
  WorkflowGraphV2,
} from '@joy-media/project-schema';
import {
  NON_FILE_ASSET_KINDS,
  validateJoyProjectV1,
  validateLookInstancesDocument,
  validateSpikeProject,
  validateWorkflowGraph,
} from '@joy-media/project-schema';
import {
  CREATIVE_ARTIFACT_LOG_KEY,
  EditorSession,
  LOOK_INSTANCES_LOG_KEY,
  WORKFLOW_GRAPH_LOG_KEY,
  validateArtifactStore,
} from './editor-session.js';
import { isSafeJoyAgentRunOpaqueId } from './joy-agent/run-events.js';
import {
  getCatalogProject,
  PROJECT_CATALOG_KEY,
  TIMELINE_LOG_KEY,
  upsertCatalogProject,
  type ProjectCatalogEntry,
  VISUAL_LOG_KEY,
} from './project-catalog.js';
import { readProjectBundle } from './project-lifecycle.js';
import { recordedIntegrity } from './media-relink.js';
import { isUnresolvedImportedOriginal } from './media-identity.js';
import { collectAssetUses, kindForUses } from './asset-uses.js';
import {
  PROJECT_PACKAGE_APP,
  PROJECT_PACKAGE_FORMAT,
  PROJECT_PACKAGE_SCHEMA_VERSION,
  remapPortableProjectDocuments,
  type EmittedProjectPackageV1,
  type PortableMediaEntry,
  type PortableProjectPackageV1,
  type ProjectDocumentBundle,
} from '@joy-media/project-persistence';

export {
  LEGACY_PROJECT_PACKAGE_APP,
  PROJECT_PACKAGE_APP,
  PROJECT_PACKAGE_FORMAT,
  PROJECT_PACKAGE_SCHEMA_VERSION,
  parseProjectPackage,
  serializeProjectPackage,
} from '@joy-media/project-persistence';
export type {
  EmittedProjectPackageV1,
  PortableMediaEntry,
  PortableProjectPackageV1,
} from '@joy-media/project-persistence';

export interface CreateProjectPackageOptions {
  readonly assetBlobLoader?: (assetId: string) => Promise<Blob | undefined>;
  /** Protects the browser from accidentally serializing an enormous project. */
  readonly maxEmbeddedBytes?: number;
  readonly now?: () => string;
}

export interface ImportedProjectAsset {
  readonly assetId: string;
  readonly blob: Blob;
  readonly record: AssetRecordV1;
}

export interface ImportProjectPackageOptions {
  readonly collision?: 'rename' | 'replace' | 'reject';
  readonly title?: string;
  readonly now?: () => string;
  readonly createId?: () => string;
  /** Allocate a fresh ID when the source ID is reserved in a native profile. */
  readonly allocateNewId?: boolean;
  /** Persists verified originals into the application's private asset cache. */
  readonly assetWriter?: (asset: ImportedProjectAsset) => Promise<void>;
  /** Finalizes any host-private media transaction after the browser project writes succeed. */
  readonly afterCommit?: () => Promise<void>;
}

const ABSENT_STORAGE_VALUE = Symbol('absent-storage-value');
type RollbackValue = unknown | typeof ABSENT_STORAGE_VALUE;

function isRecordValue(value: RollbackValue): value is Record<string, unknown> {
  return (
    value !== ABSENT_STORAGE_VALUE &&
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value)
  );
}

function sameJsonValue(left: RollbackValue, right: RollbackValue): boolean {
  if (left === ABSENT_STORAGE_VALUE || right === ABSENT_STORAGE_VALUE) return left === right;
  return JSON.stringify(left) === JSON.stringify(right);
}

function rollbackJsonDelta(
  original: RollbackValue,
  staged: RollbackValue,
  current: RollbackValue,
): RollbackValue {
  if (sameJsonValue(original, staged)) return current;
  if (sameJsonValue(current, staged)) return original;
  if (
    isRecordValue(current) &&
    (original === ABSENT_STORAGE_VALUE || isRecordValue(original)) &&
    (staged === ABSENT_STORAGE_VALUE || isRecordValue(staged))
  ) {
    const before = original === ABSENT_STORAGE_VALUE ? {} : original;
    const after = staged === ABSENT_STORAGE_VALUE ? {} : staged;
    const result: Record<string, unknown> = { ...current };
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
      const previous = Object.hasOwn(before, key) ? before[key] : ABSENT_STORAGE_VALUE;
      const written = Object.hasOwn(after, key) ? after[key] : ABSENT_STORAGE_VALUE;
      const latest = Object.hasOwn(current, key) ? current[key] : ABSENT_STORAGE_VALUE;
      const restored = rollbackJsonDelta(previous, written, latest);
      if (restored === ABSENT_STORAGE_VALUE) delete result[key];
      else result[key] = restored;
    }
    return result;
  }
  return current;
}

export interface ImportProjectPackageResult {
  readonly entry: ProjectCatalogEntry;
  readonly missingAssetIds: readonly string[];
  readonly assetIdMap: Readonly<Record<string, string>>;
  readonly replacedProjectId?: string;
}

const DEFAULT_MAX_EMBEDDED_BYTES = 128 * 1024 * 1024;

export async function createProjectPackage(
  entry: ProjectCatalogEntry,
  storage: BrowserKeyValueStore,
  options: CreateProjectPackageOptions = {},
): Promise<EmittedProjectPackageV1> {
  return createProjectPackageFromBundle(entry, readProjectBundle(storage, entry), options);
}

/** Package a complete snapshot that is already bound to a catalog entry. */
export async function createProjectPackageFromBundle(
  entry: ProjectCatalogEntry,
  documents: ProjectDocumentBundle,
  options: CreateProjectPackageOptions = {},
): Promise<EmittedProjectPackageV1> {
  // A record the project schema rejects makes the importer reject the whole package, embedded or
  // not, so the export is refused with the asset named rather than writing an unreadable file.
  const invalid = Object.values(documents.visual.assets).flatMap(invalidAssetMetadata);
  if (invalid.length > 0)
    throw new Error(
      `This project cannot be packaged, because a package with this media metadata could not be imported: ${invalid.join('; ')}.`,
    );
  const maxEmbeddedBytes = options.maxEmbeddedBytes ?? DEFAULT_MAX_EMBEDDED_BYTES;
  let embeddedBytes = 0;
  const media: PortableMediaEntry[] = [];
  for (const asset of Object.values(documents.visual.assets)) {
    let status: PortableMediaEntry['status'] = 'missing';
    let dataBase64: string | undefined;
    let missingReason: PortableMediaEntry['missingReason'] = 'unavailable';
    // Bytes are embedded only for a record that names them by a valid checksum (and by size,
    // when it states one). A record without a checksum cannot tell its original from another file
    // stored under the same id, so its bytes are not read, and no checksum is ever written from
    // the bytes themselves.
    const recorded = recordedIntegrity(asset);
    const blob = recorded === undefined ? undefined : await options.assetBlobLoader?.(asset.id);
    if (recorded !== undefined && blob !== undefined && blob.size > 0) {
      if (embeddedBytes + blob.size > maxEmbeddedBytes) {
        missingReason = 'size-limit';
      } else if (
        (recorded.bytes !== undefined && blob.size !== recorded.bytes) ||
        (await sha256Hex(blob)) !== recorded.sha256
      ) {
        missingReason = 'integrity-mismatch';
      } else {
        dataBase64 = bytesToBase64(new Uint8Array(await blob.arrayBuffer()));
        embeddedBytes += blob.size;
        status = 'embedded';
        missingReason = undefined;
      }
    }
    const exportedAsset =
      status === 'embedded' && blob !== undefined && asset.descriptor === undefined
        ? { ...asset, descriptor: { mimeType: blob.type || 'application/octet-stream' } }
        : asset;
    if (
      asset.kind === 'lut' &&
      asset.descriptor?.mimeType === 'application/x-cube' &&
      typeof asset.sha256 === 'string' &&
      typeof asset.bytes === 'number' &&
      status !== 'embedded'
    )
      throw new Error(
        `The project LUT “${asset.displayName}” could not be included in this package.`,
      );
    media.push({
      asset: exportedAsset,
      status,
      ...(dataBase64 === undefined ? {} : { dataBase64 }),
      ...(missingReason === undefined ? {} : { missingReason }),
    });
  }
  return {
    format: PROJECT_PACKAGE_FORMAT,
    schemaVersion: PROJECT_PACKAGE_SCHEMA_VERSION,
    app: PROJECT_PACKAGE_APP,
    exportedAt: (options.now ?? (() => new Date().toISOString()))(),
    source: {
      id: entry.id,
      title: entry.title,
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
    },
    documents,
    media,
  };
}

/**
 * What in an asset record the project schema rejects (and so the package importer would), as
 * user-facing text naming the asset: a stated size that is not a whole number of bytes, at least 1,
 * or a stated checksum that is not 64 lowercase hex digits.
 */
export function invalidAssetMetadata(asset: AssetRecordV1): string[] {
  const name = `media “${asset.displayName}” (${asset.id})`;
  return [
    ...(asset.bytes !== undefined && (!Number.isSafeInteger(asset.bytes) || asset.bytes < 1)
      ? [
          `${name} records an invalid size of ${String(asset.bytes)} bytes (a size must be a whole number of bytes, at least 1)`,
        ]
      : []),
    ...(asset.sha256 !== undefined && !/^[a-f0-9]{64}$/.test(String(asset.sha256))
      ? [
          `${name} records a malformed checksum “${String(asset.sha256)}” (it must be 64 lowercase hex digits)`,
        ]
      : []),
  ];
}

export async function importProjectPackage(
  storage: BrowserKeyValueStore,
  pkg: PortableProjectPackageV1,
  options: ImportProjectPackageOptions = {},
): Promise<ImportProjectPackageResult> {
  const now = (options.now ?? (() => new Date().toISOString()))();
  // Validate the replacement title before any destructive collision handling.
  // A malformed package must never remove the existing project it is meant to
  // replace.
  const title = requireTitle(options.title ?? pkg.source.title);
  const oldId = pkg.source.id;
  const requestedId = oldId.trim() || createProjectId('project');
  const existing = options.allocateNewId ? undefined : getCatalogProject(storage, requestedId);
  // Older portable files could carry free-form IDs. Give those imports an
  // editor-safe ID and remap their documents through the existing copy path.
  let id = isSafeJoyAgentRunOpaqueId(requestedId) ? requestedId : createProjectId('import');
  if (options.allocateNewId) id = options.createId?.() ?? createProjectId('import');
  if (existing !== undefined) {
    const collision = options.collision ?? 'rename';
    if (collision === 'reject') throw new Error(`A project named “${requestedId}” already exists.`);
    if (collision === 'replace') {
      // Replacement would need a storage journal spanning project logs,
      // catalog, audio state and agent records. Refuse it until that rollback
      // contract exists; rename is the safe portable-import default.
      throw new Error(
        `Replacing an existing project is not supported yet; choose “rename” or “reject”.`,
      );
    }
    id = options.createId?.() ?? createProjectId('import');
  }
  if (!isSafeJoyAgentRunOpaqueId(id)) throw new Error('Could not allocate a valid project ID.');
  assertImportTargetAvailable(storage, id);

  const visualDiagnostic = validateJoyProjectV1({
    ...pkg.documents.visual,
    id,
    title,
    createdAt: now,
    updatedAt: now,
  })[0];
  if (visualDiagnostic !== undefined) {
    throw new Error(`visual.${visualDiagnostic.path}: ${visualDiagnostic.message}`);
  }

  // Allocate a fresh identity for every document asset, including assets omitted
  // from an incomplete manifest. Otherwise an old ID can resolve to unrelated
  // cached media in the destination, without appearing in the missing list.
  const documentAssetIds = Object.values(pkg.documents.visual.assets).map((asset) => asset.id);
  const manifestAssetIds = new Set(pkg.media.map((media) => media.asset.id));
  if (manifestAssetIds.size !== pkg.media.length)
    throw new Error(
      'This package contains duplicate media IDs. Re-export it from the source project.',
    );
  const manifestById = new Map(pkg.media.map((media) => [media.asset.id, media]));
  for (const asset of Object.values(pkg.documents.visual.assets)) {
    if (
      asset.kind !== 'lut' ||
      asset.descriptor?.mimeType !== 'application/x-cube' ||
      typeof asset.sha256 !== 'string' ||
      typeof asset.bytes !== 'number'
    )
      continue;
    const media = manifestById.get(asset.id);
    if (
      media?.status !== 'embedded' ||
      media.dataBase64 === undefined ||
      options.assetWriter === undefined
    )
      throw new Error(
        `The project LUT “${asset.displayName}” cannot be restored from this package.`,
      );
  }
  const unresolvedIds = new Set<string>();
  for (const sourceId of new Set([...documentAssetIds, ...manifestAssetIds])) {
    const record = Object.hasOwn(pkg.documents.visual.assets, sourceId)
      ? pkg.documents.visual.assets[sourceId]
      : undefined;
    const media = manifestById.get(sourceId);
    if (record !== undefined && media !== undefined && record.kind !== media.asset.kind)
      throw new Error(
        'This package has conflicting project and manifest media kinds. Re-export it from the source project.',
      );
    const willWriteEmbedded =
      media?.status === 'embedded' &&
      media.dataBase64 !== undefined &&
      options.assetWriter !== undefined;
    if (
      isUnresolvedImportedOriginal(sourceId, record) ||
      isUnresolvedImportedOriginal(sourceId, media?.asset) ||
      record === undefined ||
      (!NON_FILE_ASSET_KINDS.has(record.kind) &&
        !willWriteEmbedded &&
        recordedIntegrity(record) === undefined)
    ) {
      unresolvedIds.add(sourceId);
    }
  }
  const assetIdMap = Object.fromEntries(
    [...new Set([...documentAssetIds, ...manifestAssetIds])].map((id) => [
      id,
      unresolvedIds.has(id) ? createUnresolvedImportId() : createProjectId('asset'),
    ]),
  );
  const missingAssetIds: string[] = documentAssetIds
    .filter((id) => !manifestAssetIds.has(id))
    .map((id) => assetIdMap[id]!);
  const verifiedAssets: ImportedProjectAsset[] = [];
  for (const media of pkg.media) {
    const mappedId = assetIdMap[media.asset.id]!;
    if (
      media.status === 'embedded' &&
      !Object.hasOwn(pkg.documents.visual.assets, media.asset.id)
    ) {
      throw new Error(
        'This package contains embedded media without a project asset record. Re-export it from the source project.',
      );
    }
    if (
      media.status === 'embedded' &&
      (isUnresolvedImportedOriginal(media.asset.id, media.asset) ||
        isUnresolvedImportedOriginal(media.asset.id, pkg.documents.visual.assets[media.asset.id]))
    ) {
      throw new Error(
        'This package contains embedded bytes for media whose original identity is unresolved. Choose a replacement in the source project and export it again.',
      );
    }
    if (
      media.status !== 'embedded' ||
      media.dataBase64 === undefined ||
      options.assetWriter === undefined
    ) {
      missingAssetIds.push(mappedId);
      continue;
    }
    const bytes = base64ToBytes(media.dataBase64);
    const copy = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(copy).set(bytes);
    const blob = new Blob([copy], {
      type: media.asset.descriptor?.mimeType ?? 'application/octet-stream',
    });
    const sourceRecord = pkg.documents.visual.assets[media.asset.id]!;
    if (
      (media.asset.bytes !== undefined && media.asset.bytes !== blob.size) ||
      (sourceRecord.bytes !== undefined && sourceRecord.bytes !== blob.size)
    )
      throw new Error(`Embedded asset “${media.asset.displayName}” has an invalid byte length.`);
    const digest = await sha256Hex(blob);
    if (
      (media.asset.sha256 !== undefined && digest !== media.asset.sha256) ||
      (sourceRecord.sha256 !== undefined && digest !== sourceRecord.sha256)
    )
      throw new Error(`Embedded asset “${media.asset.displayName}” failed integrity validation.`);
    verifiedAssets.push({
      assetId: mappedId,
      blob,
      record: { ...media.asset, id: mappedId, sha256: digest, bytes: blob.size },
    });
  }
  // The remapper traverses these containers before the post-remap validators
  // run. Reject malformed input before that traversal and before cache writes.
  const compositions = pkg.documents.timeline.compositions;
  if (
    compositions === null ||
    typeof compositions !== 'object' ||
    Array.isArray(compositions) ||
    Object.values(compositions).some(
      (composition) =>
        composition === null ||
        typeof composition !== 'object' ||
        !Array.isArray(composition.tracks) ||
        composition.tracks.some(
          (track) =>
            track === null ||
            typeof track !== 'object' ||
            !Array.isArray(track.clips) ||
            track.clips.some((clip: unknown) => clip === null || typeof clip !== 'object'),
        ),
    )
  ) {
    throw new Error('timeline.compositions: invalid timeline containers');
  }
  const audio = pkg.documents.visual.audio;
  if (
    audio !== undefined &&
    (audio === null ||
      typeof audio !== 'object' ||
      Array.isArray(audio) ||
      audio.clips === null ||
      typeof audio.clips !== 'object' ||
      Array.isArray(audio.clips) ||
      Object.values(audio.clips).some((clip) => clip === null || typeof clip !== 'object'))
  ) {
    throw new Error('visual.audio.clips: invalid audio containers');
  }
  const inputLooks = pkg.documents.lookInstances;
  if (
    inputLooks !== undefined &&
    (inputLooks === null ||
      typeof inputLooks !== 'object' ||
      Array.isArray(inputLooks) ||
      inputLooks.instances === null ||
      typeof inputLooks.instances !== 'object' ||
      Array.isArray(inputLooks.instances))
  ) {
    throw new Error('lookInstances.instances: invalid Look Instances container');
  }
  // Remapping traverses the artifact maps, so validate them before touching
  // their entries as well as validating the remapped documents below.
  if (pkg.documents.artifacts !== undefined) {
    const invalid = validateArtifactStore(pkg.documents.artifacts)[0];
    if (invalid !== undefined) throw new Error(`artifacts.${invalid.code}: ${invalid.message}`);
  }
  const danglingIds = new Map<string, string>();
  const {
    timeline,
    visual: remappedVisual,
    graph,
    artifacts,
    lookInstances,
  } = remapPortableProjectDocuments(pkg, {
    projectId: id,
    title,
    timestamp: now,
    assetIdMap,
    resolveUnmappedAssetId: (sourceId) => {
      const mappedId = createUnresolvedImportId();
      Object.defineProperty(assetIdMap, sourceId, {
        value: mappedId,
        enumerable: true,
        configurable: true,
        writable: true,
      });
      missingAssetIds.push(mappedId);
      danglingIds.set(mappedId, sourceId);
      return mappedId;
    },
  });
  const typedUses = collectAssetUses(timeline, remappedVisual.audio?.clips, remappedVisual);
  const danglingRecords = [...danglingIds].map(([assetId, sourceId]) => {
    const uses = typedUses.get(assetId) ?? [];
    return [
      assetId,
      {
        id: assetId,
        kind: kindForUses(uses) ?? uses[0]?.accepts[0] ?? 'other',
        displayName: `Unresolved media (${sourceId})`,
        originalIdentity: { state: 'unresolved-import' },
      },
    ] as const;
  });
  const verifiedById = new Map(verifiedAssets.map((asset) => [asset.assetId, asset.record]));
  const visual = {
    ...remappedVisual,
    assets: Object.fromEntries([
      ...danglingRecords,
      ...Object.entries(remappedVisual.assets).map(([assetId, record]) => [
        assetId,
        isUnresolvedImportedOriginal(assetId, record)
          ? { ...record, originalIdentity: { state: 'unresolved-import' } }
          : verifiedById.has(assetId)
            ? {
                ...record,
                sha256: verifiedById.get(assetId)!.sha256,
                bytes: verifiedById.get(assetId)!.bytes,
              }
            : record,
      ]),
    ]),
  } as JoyProjectV1;
  // Validate every document before any replacement purge or private-cache write.
  // EditorSession performs the same checks while persisting, but doing them at
  // this boundary keeps collision:'replace' non-destructive for malformed
  // packages (including documents that parse as JSON but violate their schema).
  assertImportedDocumentsValid(timeline, visual, graph, artifacts, lookInstances);
  // Asset-input graph configs are not rewritten by the portable remapper.
  if (
    graph?.nodes.some(
      (node) =>
        node.type === 'input.asset' &&
        node.config !== null &&
        typeof node.config === 'object' &&
        typeof node.config.assetId === 'string',
    )
  ) {
    throw new Error(
      'This package has a workflow asset reference that cannot be safely remapped. Remove or relink it in the source project before exporting.',
    );
  }
  const entry: ProjectCatalogEntry = {
    id,
    title: visual.title,
    createdAt: now,
    updatedAt: now,
    timelineProjectId: id,
    visualProjectId: id,
  };
  // Persist verified originals before committing the imported documents. If a
  // private-cache write fails, the catalog and project logs remain untouched
  // rather than exposing a half-imported project to the user.
  for (const asset of verifiedAssets) await options.assetWriter!(asset);
  // The asset writer may await external cache I/O. Recheck the ID immediately
  // before staging so a competing import cannot make this one adopt its logs.
  if (getCatalogProject(storage, id) !== undefined)
    throw new Error(`Project “${id}” was created while this package import was being prepared.`);
  assertImportTargetAvailable(storage, id);
  const stagedStorage = new StagedBrowserKeyValueStore(storage);
  new EditorSession(
    stagedStorage,
    timeline,
    visual,
    graph === undefined && artifacts === undefined && lookInstances === undefined
      ? {}
      : {
          ...(graph === undefined ? {} : { graph }),
          ...(artifacts === undefined ? {} : { artifacts }),
          ...(lookInstances === undefined ? {} : { lookInstances }),
        },
  );
  upsertCatalogProject(stagedStorage, entry);
  stagedStorage.commit();
  try {
    await options.afterCommit?.();
  } catch (error) {
    try {
      stagedStorage.rollback();
    } catch (rollbackError) {
      const detail = rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
      throw new Error(
        `Project import finalization failed and browser storage rollback failed: ${detail}`,
      );
    }
    throw error;
  }
  return {
    entry,
    missingAssetIds,
    assetIdMap,
  };
}

function assertImportTargetAvailable(storage: BrowserKeyValueStore, projectId: string): void {
  const projectStores = [
    [TIMELINE_LOG_KEY, 'timeline'],
    [VISUAL_LOG_KEY, 'visual document'],
    [WORKFLOW_GRAPH_LOG_KEY, 'workflow graph'],
    [CREATIVE_ARTIFACT_LOG_KEY, 'creative artifacts'],
    [LOOK_INSTANCES_LOG_KEY, 'Look Instances'],
  ] as const;
  for (const [key, label] of projectStores) {
    if (new BrowserProjectStore(storage, key, true).listProjectIds().includes(projectId))
      throw new Error(
        `Project storage already contains ${label} data for “${projectId}” without a catalog entry; recover it or choose a new project id before importing.`,
      );
  }
}

function assertImportedDocumentsValid(
  timeline: SpikeProject,
  visual: JoyProjectV1,
  graph: WorkflowGraphV2 | undefined,
  artifacts: ArtifactStore | undefined,
  lookInstances: LookInstancesDocument | undefined,
): void {
  const diagnostics = [
    ...validateSpikeProject(timeline).map((diagnostic) => ({
      ...diagnostic,
      document: 'timeline',
    })),
    ...validateJoyProjectV1(visual).map((diagnostic) => ({ ...diagnostic, document: 'visual' })),
    ...(graph === undefined
      ? []
      : validateWorkflowGraph(graph, 'graph').map((diagnostic) => ({
          ...diagnostic,
          document: 'graph',
        }))),
    ...(artifacts === undefined
      ? []
      : validateArtifactStore(artifacts).map((diagnostic) => ({
          ...diagnostic,
          document: 'artifacts',
          path: diagnostic.code,
        }))),
    ...(lookInstances === undefined
      ? []
      : validateLookInstancesDocument(lookInstances).map((diagnostic) => ({
          ...diagnostic,
          document: 'lookInstances',
        }))),
  ];
  const first = diagnostics[0];
  if (first !== undefined) throw new Error(`${first.document}.${first.path}: ${first.message}`);
}

/** Buffers a package's project-log and catalog writes until all validation succeeds. */
class StagedBrowserKeyValueStore implements BrowserKeyValueStore {
  readonly #originalValues = new Map<string, string | null>();
  readonly #stagedValues = new Map<string, string | null>();

  constructor(private readonly storage: BrowserKeyValueStore) {}

  getItem(key: string): string | null {
    if (this.#stagedValues.has(key)) return this.#stagedValues.get(key) ?? null;
    return this.#readOriginal(key);
  }

  setItem(key: string, value: string): void {
    this.#readOriginal(key);
    this.#stagedValues.set(key, value);
  }

  removeItem(key: string): void {
    this.#readOriginal(key);
    this.#stagedValues.set(key, null);
  }

  commit(): void {
    const pending = [...this.#stagedValues.entries()].filter(
      ([key, value]) => this.#originalValues.get(key) !== value,
    );
    for (const [key] of pending) {
      if (this.storage.getItem(key) !== this.#originalValues.get(key))
        throw new Error(
          `Project import storage changed while preparing key “${key}”; retry import.`,
        );
    }

    const touched: string[] = [];
    try {
      for (const [key, value] of pending) {
        touched.push(key);
        this.#writeOriginal(key, value);
      }
    } catch (error) {
      const rollbackFailures: string[] = [];
      for (const key of touched.reverse()) {
        try {
          const original = this.#originalValues.get(key) ?? null;
          if (this.storage.getItem(key) === original) continue;
          this.#writeOriginal(key, original);
        } catch {
          rollbackFailures.push(key);
        }
      }
      const detail = error instanceof Error ? error.message : String(error);
      if (rollbackFailures.length > 0)
        throw new Error(
          `Project import storage commit failed (${detail}); rollback also failed for ${rollbackFailures.join(', ')}. Restore those original storage keys before retrying.`,
        );
      throw new Error(`Project import storage commit failed and was rolled back: ${detail}`);
    }
  }

  rollback(): void {
    const keys = [...this.#stagedValues.keys()].reverse();
    for (const key of keys) {
      const original = this.#originalValues.get(key) ?? null;
      const staged = this.#stagedValues.get(key) ?? null;
      const current = this.storage.getItem(key);
      if (current === staged) {
        this.#writeOriginal(key, original);
        continue;
      }
      // Project stores are JSON maps keyed by project ID. Remove only this
      // import's delta so a concurrent successful import survives rollback.
      const parse = (value: string | null): RollbackValue => {
        if (value === null) return ABSENT_STORAGE_VALUE;
        try {
          return JSON.parse(value) as unknown;
        } catch {
          return ABSENT_STORAGE_VALUE;
        }
      };
      const currentValue = parse(current);
      const restored = rollbackJsonDelta(parse(original), parse(staged), currentValue);
      if (!isRecordValue(restored)) continue;
      if (
        key === PROJECT_CATALOG_KEY &&
        original === null &&
        isRecordValue(currentValue) &&
        !Object.hasOwn(restored, 'version') &&
        Object.hasOwn(currentValue, 'version')
      ) {
        // A concurrent import reused the new catalog. Its surviving project
        // entries still need the catalog's required version.
        restored.version = currentValue.version;
      }
      this.#writeOriginal(key, JSON.stringify(restored));
    }
  }

  #readOriginal(key: string): string | null {
    if (!this.#originalValues.has(key)) this.#originalValues.set(key, this.storage.getItem(key));
    return this.#originalValues.get(key) ?? null;
  }

  #writeOriginal(key: string, value: string | null): void {
    if (value === null) {
      if (this.storage.removeItem === undefined)
        throw new Error(`storage adapter cannot remove newly created key “${key}” during rollback`);
      this.storage.removeItem(key);
    } else {
      this.storage.setItem(key, value);
    }
  }
}

function requireTitle(title: string): string {
  const clean = title.trim();
  if (clean.length === 0) throw new Error('Project name cannot be empty.');
  return clean;
}

function createProjectId(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function')
    return `${prefix}-${crypto.randomUUID()}`;
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function createUnresolvedImportId(): string {
  if (typeof crypto === 'undefined' || typeof crypto.getRandomValues !== 'function')
    throw new Error(
      'Secure identity generation is unavailable; this package cannot be imported safely.',
    );
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return `unresolved-import-${Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

async function sha256Hex(blob: Blob): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize)
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  return btoa(binary);
}

function base64ToBytes(value: string): Uint8Array {
  let binary: string;
  try {
    binary = atob(value);
  } catch {
    throw new Error('JOY project package contains invalid embedded media bytes.');
  }
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}
