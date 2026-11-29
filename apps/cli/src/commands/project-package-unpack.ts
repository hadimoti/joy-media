import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  InvalidProjectHeadInputError,
  validateFolderProjectInitialOriginals,
  createFolderProject,
  ProjectPackageImportAssetConflictError,
  ProjectHeadRequestConflictError,
  ProjectHeadRequestRetiredError,
  SqliteProjectHeadStore,
  StaleProjectHeadError,
  readSavedProjectPackageImportPreflight,
} from '@joy-media/project-persistence/desktop';
import {
  emptyLookInstancesDocument,
  isUnresolvedImportAssetId,
  type AssetRecordV1,
} from '@joy-media/project-schema';
import {
  remapPortableProjectDocuments,
  type ProjectDocumentBundle,
} from '@joy-media/project-persistence';
import {
  MAX_PROJECT_PACKAGE_PUBLISH_ASSETS,
  MAX_PROJECT_PACKAGE_PUBLISH_MEDIA_BYTES,
  ProjectPackageOriginalPublishError,
  canonicalizeNativeProjectDatabasePath,
  publishVerifiedPackageMedia,
} from './project-package-publish.js';
import {
  ProjectPackageInspectionError,
  readVerifiedProjectPackageFile,
} from './project-package-inspect.js';

const PACKAGE_IMPORT_POLICY_DIGEST = 'project-package-import-v1';

export interface ProjectPackageUnpackOptions {
  readonly packagePath: string;
  readonly databasePath: string;
  readonly projectId: string;
  readonly requestKey: string;
  readonly apply: boolean;
  readonly expectedPackageDigest?: string | undefined;
}

export interface FolderPackageUnpackOptions extends ProjectPackageUnpackOptions {
  readonly projectsRoot: string;
}

export interface ProjectPackageUnpackResult {
  readonly version: 1;
  readonly kind: 'project-package-unpack-prepared' | 'project-package-unpacked';
  readonly projectId: string;
  readonly contentDigest: string;
  readonly media: {
    readonly embedded: number;
    readonly missing: number;
    readonly verifiedBytes: number;
  };
  readonly documents: {
    readonly compositions: number;
    readonly assets: number;
    readonly graph: boolean;
    readonly artifacts: boolean;
    readonly lookInstances: number;
  };
  readonly approvalRequired?: true;
  readonly baseRevision?: null;
  readonly resultingRevision?: string;
  readonly cleanupWarning?: true;
}

export class ProjectPackageUnpackError extends Error {
  constructor(
    readonly code:
      | 'PROJECT_PACKAGE_IMPORT_ID_INVALID'
      | 'PROJECT_PACKAGE_IMPORT_REQUEST_INVALID'
      | 'PROJECT_PACKAGE_DIGEST_REQUIRED'
      | 'PROJECT_PACKAGE_DIGEST_INVALID'
      | 'PROJECT_PACKAGE_DIGEST_MISMATCH'
      | 'PROJECT_PACKAGE_IMPORT_PROJECT_CONFLICT'
      | 'PROJECT_PACKAGE_IMPORT_REQUEST_RETIRED'
      | 'PROJECT_PACKAGE_IMPORT_STORAGE_FAILED'
      | ProjectPackageInspectionError['code']
      | ProjectPackageOriginalPublishError['code']
      | 'PROJECT_PACKAGE_IMPORT_ASSET_CONFLICT'
      | 'PROJECT_HEAD_REQUEST_CONFLICT',
    message: string,
    readonly cleanupWarning?: true,
  ) {
    super(message);
    this.name = 'ProjectPackageUnpackError';
  }
}

/** Validate first, then publish private originals and commit one new native head. */
export function unpackProjectPackageFile(
  options: ProjectPackageUnpackOptions,
): ProjectPackageUnpackResult {
  validateOptions(options);
  const verified = readVerifiedProjectPackageFile(options.packagePath);
  if (
    options.expectedPackageDigest !== undefined &&
    options.expectedPackageDigest !== verified.contentDigest
  )
    throw new ProjectPackageUnpackError(
      'PROJECT_PACKAGE_DIGEST_MISMATCH',
      'The package bytes changed after preparation. Review the package again before applying.',
    );
  // Existing receipts are bound to the package digest and these embedded IDs.
  // Compute that identity before normalizing new imports so a request already
  // committed by an older version can be replayed without writing again.
  const embeddedAssetIds = verified.media
    .map((entry) => deterministicAssetId(options.projectId, entry.asset.id))
    .sort();
  const base = {
    version: 1 as const,
    projectId: options.projectId,
    contentDigest: verified.contentDigest,
    media: verified.inspection.media,
    documents: {
      ...verified.inspection.documents,
      lookInstances: Object.keys(verified.pkg.documents.lookInstances?.instances ?? {}).length,
    },
  };

  if (!options.apply) {
    prepareImportPlan(verified, options.projectId);
    return { ...base, kind: 'project-package-unpack-prepared', approvalRequired: true };
  }

  let databasePath: string;
  try {
    databasePath = canonicalizeNativeProjectDatabasePath(options.databasePath);
  } catch (error) {
    if (error instanceof ProjectPackageOriginalPublishError)
      throw new ProjectPackageUnpackError(error.code, error.message);
    throw error;
  }
  const commitIdentity = {
    projectId: options.projectId,
    requestKey: options.requestKey,
    expectedRevision: null,
    policyDigest: PACKAGE_IMPORT_POLICY_DIGEST,
    operationDigest: packageImportOperationDigest(verified.contentDigest, embeddedAssetIds),
  };
  try {
    const preflight = readSavedProjectPackageImportPreflight(databasePath, commitIdentity);
    if (preflight.kind === 'replay') {
      return {
        ...base,
        kind: 'project-package-unpacked',
        baseRevision: null,
        resultingRevision: preflight.receipt.resultingRevision,
      };
    }
    if (preflight.kind === 'project-conflict') {
      throw new ProjectPackageUnpackError(
        'PROJECT_PACKAGE_IMPORT_PROJECT_CONFLICT',
        'The requested new project ID is already in use. Choose a different ID.',
      );
    }
  } catch (error) {
    if (error instanceof ProjectPackageUnpackError) throw error;
    if (error instanceof ProjectHeadRequestConflictError)
      throw new ProjectPackageUnpackError(
        'PROJECT_HEAD_REQUEST_CONFLICT',
        'That idempotency key is already bound to a different package import request.',
      );
    if (error instanceof ProjectHeadRequestRetiredError)
      throw new ProjectPackageUnpackError(
        'PROJECT_PACKAGE_IMPORT_REQUEST_RETIRED',
        'That package import request was retired and cannot be replayed.',
      );
    throw new ProjectPackageUnpackError(
      'PROJECT_PACKAGE_IMPORT_STORAGE_FAILED',
      'The saved project database could not be safely inspected.',
    );
  }

  // A replay returned above; genuinely new imports must pass current safety
  // validation before creating a database, publishing media, or committing.
  const packagePlan = prepareImportPlan(verified, options.projectId);
  let store: SqliteProjectHeadStore;
  try {
    mkdirSync(dirname(databasePath), { recursive: true });
    store = new SqliteProjectHeadStore(databasePath);
  } catch {
    throw new ProjectPackageUnpackError(
      'PROJECT_PACKAGE_IMPORT_STORAGE_FAILED',
      'The saved project database could not be opened for import.',
    );
  }

  try {
    publishVerifiedPackageMedia(
      databasePath,
      packagePlan.embeddedMedia.map((entry) => ({ asset: entry.asset, bytes: entry.bytes })),
    );
    const receipt = store.commitPackageImport({
      projectId: options.projectId,
      requestKey: options.requestKey,
      contentDigest: verified.contentDigest,
      bundle: packagePlan.bundle,
      assetIds: packagePlan.assetIds,
    });
    return {
      ...base,
      kind: 'project-package-unpacked',
      baseRevision: null,
      resultingRevision: receipt.resultingRevision,
    };
  } catch (error) {
    if (error instanceof ProjectPackageUnpackError) throw error;
    if (error instanceof ProjectPackageInspectionError)
      throw new ProjectPackageUnpackError(error.code, error.message);
    if (error instanceof ProjectPackageOriginalPublishError)
      throw new ProjectPackageUnpackError(error.code, error.message);
    if (error instanceof ProjectPackageImportAssetConflictError)
      throw new ProjectPackageUnpackError(
        'PROJECT_PACKAGE_IMPORT_ASSET_CONFLICT',
        'A private local asset identity is already registered. Choose a different project ID.',
      );
    if (error instanceof ProjectHeadRequestConflictError)
      throw new ProjectPackageUnpackError(
        'PROJECT_HEAD_REQUEST_CONFLICT',
        'That idempotency key is already bound to a different package import request.',
      );
    if (error instanceof ProjectHeadRequestRetiredError)
      throw new ProjectPackageUnpackError(
        'PROJECT_PACKAGE_IMPORT_REQUEST_RETIRED',
        'That package import request was retired and cannot be replayed.',
      );
    if (error instanceof StaleProjectHeadError)
      throw new ProjectPackageUnpackError(
        'PROJECT_PACKAGE_IMPORT_PROJECT_CONFLICT',
        'The requested new project ID was claimed by another operation.',
      );
    if (error instanceof InvalidProjectHeadInputError)
      throw new ProjectPackageUnpackError(
        'PROJECT_PACKAGE_INVALID',
        'The verified package could not be normalized for native project storage.',
      );
    throw error;
  } finally {
    store.close();
  }
}


/** Explicit folder-target import. Preparation is read-only; creation reuses
 * the existing hidden intent, owned-original importer, and first-head receipt. */
export async function unpackFolderProjectPackageFile(
  options: FolderPackageUnpackOptions,
): Promise<ProjectPackageUnpackResult> {
  validateOptions(options);
  if (typeof options.projectsRoot !== 'string' || !options.projectsRoot.trim())
    throw new ProjectPackageUnpackError('PROJECT_PACKAGE_IMPORT_STORAGE_FAILED', 'Choose a destination project directory.');
  const projectsRoot = resolve(options.projectsRoot);
  const verified = readVerifiedProjectPackageFile(options.packagePath);
  if (options.expectedPackageDigest !== undefined && options.expectedPackageDigest !== verified.contentDigest)
    throw new ProjectPackageUnpackError(
      'PROJECT_PACKAGE_DIGEST_MISMATCH',
      'The package bytes changed after preparation. Review the package again before applying.',
    );
  const plan = prepareImportPlan(verified, options.projectId);
  const commit = {
    projectId: options.projectId,
    requestKey: options.requestKey,
    expectedRevision: null,
    policyDigest: 'folder-project-package-import-v1',
    operationDigest: packageImportOperationDigest(verified.contentDigest, plan.assetIds),
    bundle: plan.bundle,
  };
  const originals = plan.embeddedMedia.map(({ asset, bytes }) => ({ assetId: asset.id, bytes }));
  const validation = validateFolderProjectInitialOriginals(commit, originals);
  if (!validation.ok)
    throw new ProjectPackageUnpackError('PROJECT_PACKAGE_INVALID', 'The verified package could not be normalized for folder project storage. Check its original media metadata.');
  const base = {
    version: 1 as const,
    projectId: options.projectId,
    contentDigest: verified.contentDigest,
    media: verified.inspection.media,
    documents: {
      ...verified.inspection.documents,
      lookInstances: Object.keys(verified.pkg.documents.lookInstances?.instances ?? {}).length,
    },
  };
  if (!options.apply)
    return { ...base, kind: 'project-package-unpack-prepared', approvalRequired: true };
  const catalogPath = resolve(options.databasePath);
  try {
    mkdirSync(dirname(catalogPath), { recursive: true });
    mkdirSync(projectsRoot, { recursive: true });
    const created = await createFolderProject({
      catalogPath, projectsRoot, title: plan.bundle.visual.title, commit,
      originals,
    });
    if (!created.ok)
      throw new ProjectPackageUnpackError(
        created.reservationConflict === true
          ? 'PROJECT_PACKAGE_IMPORT_PROJECT_CONFLICT' : 'PROJECT_PACKAGE_IMPORT_STORAGE_FAILED',
        created.reservationConflict === true
          ? 'The requested project identity conflicts with an existing creation request.'
          : 'The folder import did not complete. Keep retained data intact and retry the same request or inspect recovery.',
        created.cleanupWarning,
      );
    return { ...base, kind: 'project-package-unpacked', baseRevision: null,
      resultingRevision: created.value.revision, ...(created.cleanupWarning === true ? { cleanupWarning: true } : {}) };
  } catch (error) {
    if (error instanceof ProjectPackageUnpackError) throw error;
    throw new ProjectPackageUnpackError(
      'PROJECT_PACKAGE_IMPORT_STORAGE_FAILED',
      'The folder import outcome could not be confirmed. Keep retained data intact and retry the same request.',
    );
  }
}

function validateOptions(options: ProjectPackageUnpackOptions): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/u.test(options.projectId))
    throw new ProjectPackageUnpackError(
      'PROJECT_PACKAGE_IMPORT_ID_INVALID',
      'The target project ID must be a safe new catalog ID.',
    );
  if (
    typeof options.requestKey !== 'string' ||
    options.requestKey.trim().length === 0 ||
    options.requestKey.length > 256
  )
    throw new ProjectPackageUnpackError(
      'PROJECT_PACKAGE_IMPORT_REQUEST_INVALID',
      'A non-empty idempotency key of at most 256 characters is required.',
    );
  if (options.apply && options.expectedPackageDigest === undefined)
    throw new ProjectPackageUnpackError(
      'PROJECT_PACKAGE_DIGEST_REQUIRED',
      'Prepare and review this package, then pass its digest with --expected-package-digest.',
    );
  if (
    options.expectedPackageDigest !== undefined &&
    !/^[a-f0-9]{64}$/u.test(options.expectedPackageDigest)
  )
    throw new ProjectPackageUnpackError(
      'PROJECT_PACKAGE_DIGEST_INVALID',
      'The reviewed package digest must be a SHA-256 value.',
    );
}

function prepareImportPlan(
  verified: ReturnType<typeof readVerifiedProjectPackageFile>,
  projectId: string,
): {
  readonly bundle: ProjectDocumentBundle;
  readonly assetIds: readonly string[];
  readonly embeddedMedia: readonly { asset: AssetRecordV1; bytes: Buffer }[];
} {
  assertPublisherInputLimits(verified.media);
  const title = verified.pkg.source.title.trim();
  if (verified.pkg.source.id === projectId)
    throw new ProjectPackageUnpackError(
      'PROJECT_PACKAGE_IMPORT_ID_INVALID',
      'Choose a new project ID that differs from the package source ID.',
    );
  if (title.length === 0 || title.length > 255 || hasControlCharacters(title))
    throw new ProjectPackageUnpackError(
      'PROJECT_PACKAGE_INVALID',
      'The project package has an unsupported project title.',
    );
  if (
    verified.media.some(
      (entry) =>
        entry.asset.originalIdentity?.state === 'unresolved-import' ||
        isUnresolvedImportAssetId(entry.asset.id),
    )
  )
    throw new ProjectPackageUnpackError(
      'PROJECT_PACKAGE_INVALID',
      'The package embeds media whose original identity is unresolved. Replace or relink it in the source project before exporting again.',
    );
  const unresolvedIds = new Set<string>();
  const assetIdMap = Object.fromEntries(
    verified.pkg.media.map((entry) => {
      const source = verified.pkg.documents.visual.assets[entry.asset.id]!;
      const fileBacked = ['audio', 'image', 'video'].includes(source.kind);
      const unresolved =
        entry.status === 'missing' &&
        (source.originalIdentity?.state === 'unresolved-import' ||
          isUnresolvedImportAssetId(source.id) ||
          (fileBacked &&
            (typeof source.sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(source.sha256))));
      const id = deterministicAssetId(projectId, entry.asset.id, unresolved);
      if (unresolved) unresolvedIds.add(id);
      return [entry.asset.id, id];
    }),
  );
  const remapped = remapPortableProjectDocuments(verified.pkg, {
    projectId,
    title,
    timestamp: verified.pkg.exportedAt,
    assetIdMap,
    resolveUnmappedAssetId: () => {
      throw new ProjectPackageUnpackError(
        'PROJECT_PACKAGE_INVALID',
        'The package references media absent from its asset records. Relink the media in the source project and export the package again.',
      );
    },
  });
  const assets = { ...remapped.visual.assets };
  for (const id of unresolvedIds)
    assets[id] = { ...assets[id]!, originalIdentity: { state: 'unresolved-import' } };
  for (const media of verified.media) {
    const id = assetIdMap[media.asset.id]!;
    const mediaProvenance = media.asset.generationProvenance;
    assets[id] = {
      ...assets[id],
      ...media.asset,
      id,
      ...(mediaProvenance === undefined
        ? {}
        : {
            generationProvenance: {
              ...mediaProvenance,
              generatedAssetId:
                assetIdMap[mediaProvenance.generatedAssetId] ?? mediaProvenance.generatedAssetId,
            },
          }),
    };
  }
  const bundle: ProjectDocumentBundle = {
    timeline: remapped.timeline,
    visual: { ...remapped.visual, assets },
    ...(remapped.graph === undefined ? {} : { graph: remapped.graph }),
    ...(remapped.artifacts === undefined ? {} : { artifacts: remapped.artifacts }),
    lookInstances: remapped.lookInstances ?? emptyLookInstancesDocument(projectId),
  };
  return {
    bundle,
    assetIds: verified.media.map((entry) => assetIdMap[entry.asset.id]!).sort(),
    embeddedMedia: verified.media.map((entry) => ({
      asset: { ...entry.asset, id: assetIdMap[entry.asset.id]! },
      bytes: entry.bytes,
    })),
  };
}

function assertPublisherInputLimits(
  media: ReturnType<typeof readVerifiedProjectPackageFile>['media'],
): void {
  if (media.length > MAX_PROJECT_PACKAGE_PUBLISH_ASSETS)
    throw new ProjectPackageUnpackError(
      'PROJECT_PACKAGE_MEDIA_LIMIT',
      'Embedded project media exceeds the native import limits.',
    );
  let totalBytes = 0;
  for (const entry of media) {
    totalBytes += entry.bytes.byteLength;
    if (!Number.isSafeInteger(totalBytes) || totalBytes > MAX_PROJECT_PACKAGE_PUBLISH_MEDIA_BYTES) {
      throw new ProjectPackageUnpackError(
        'PROJECT_PACKAGE_MEDIA_LIMIT',
        'Embedded project media exceeds the native import limits.',
      );
    }
  }
}

function deterministicAssetId(
  projectId: string,
  sourceAssetId: string,
  unresolved = false,
): string {
  const digest = createHash('sha256')
    .update(JSON.stringify([projectId, sourceAssetId]), 'utf8')
    .digest('hex');
  return `${unresolved ? 'unresolved-import-' : 'asset-'}${digest}`;
}

function hasControlCharacters(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0)!;
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function packageImportOperationDigest(contentDigest: string, assetIds: readonly string[]): string {
  return createHash('sha256')
    .update(JSON.stringify({ version: 1, contentDigest, assetIds: [...assetIds].sort() }), 'utf8')
    .digest('hex');
}
