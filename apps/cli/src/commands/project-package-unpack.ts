import { createHash } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  InvalidProjectHeadInputError,
  ProjectPackageImportAssetConflictError,
  ProjectHeadRequestConflictError,
  ProjectHeadRequestRetiredError,
  SqliteProjectHeadStore,
  StaleProjectHeadError,
  readSavedProjectHead,
  readSavedProjectOperationReceipt,
} from '@joy-media/project-persistence/desktop';
import { emptyLookInstancesDocument, type AssetRecordV1 } from '@joy-media/project-schema';
import {
  remapPortableProjectDocuments,
  type ProjectDocumentBundle,
} from '@joy-media/project-persistence';
import {
  ProjectPackageOriginalPublishError,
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
}

export class ProjectPackageUnpackError extends Error {
  constructor(
    readonly code:
      | 'PROJECT_PACKAGE_IMPORT_ID_INVALID'
      | 'PROJECT_PACKAGE_IMPORT_REQUEST_INVALID'
      | 'PROJECT_PACKAGE_IMPORT_PROJECT_CONFLICT'
      | 'PROJECT_PACKAGE_IMPORT_REQUEST_RETIRED'
      | 'PROJECT_PACKAGE_IMPORT_STORAGE_FAILED'
      | ProjectPackageInspectionError['code']
      | ProjectPackageOriginalPublishError['code']
      | 'PROJECT_PACKAGE_IMPORT_ASSET_CONFLICT'
      | 'PROJECT_HEAD_REQUEST_CONFLICT',
    message: string,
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
  const packagePlan = prepareImportPlan(verified, options.projectId);
  const base = {
    version: 1 as const,
    projectId: options.projectId,
    contentDigest: verified.contentDigest,
    media: verified.inspection.media,
    documents: {
      ...verified.inspection.documents,
      lookInstances: Object.keys(packagePlan.bundle.lookInstances.instances).length,
    },
  };

  if (!options.apply) {
    return { ...base, kind: 'project-package-unpack-prepared', approvalRequired: true };
  }

  const databasePath = resolve(options.databasePath);
  const commitIdentity = {
    projectId: options.projectId,
    requestKey: options.requestKey,
    expectedRevision: null,
    policyDigest: PACKAGE_IMPORT_POLICY_DIGEST,
    operationDigest: packageImportOperationDigest(verified.contentDigest, packagePlan.assetIds),
  };
  try {
    const prior = readSavedProjectOperationReceipt(databasePath, commitIdentity);
    if (prior !== undefined) {
      return {
        ...base,
        kind: 'project-package-unpacked',
        baseRevision: null,
        resultingRevision: prior.resultingRevision,
      };
    }
    if (
      readSavedProjectHead(databasePath, options.projectId) !== undefined ||
      hasLegacySnapshot(databasePath, options.projectId)
    ) {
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
}

function prepareImportPlan(
  verified: ReturnType<typeof readVerifiedProjectPackageFile>,
  projectId: string,
): {
  readonly bundle: ProjectDocumentBundle;
  readonly assetIds: readonly string[];
  readonly embeddedMedia: readonly { asset: AssetRecordV1; bytes: Buffer }[];
} {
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
  const assetIdMap = Object.fromEntries(
    verified.pkg.media.map((entry) => [
      entry.asset.id,
      deterministicAssetId(projectId, entry.asset.id),
    ]),
  );
  const remapped = remapPortableProjectDocuments(verified.pkg, {
    projectId,
    title,
    timestamp: verified.pkg.exportedAt,
    assetIdMap,
  });
  const assets = { ...remapped.visual.assets };
  for (const media of verified.media) {
    const id = assetIdMap[media.asset.id]!;
    assets[id] = { ...assets[id], ...media.asset, id };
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

function deterministicAssetId(projectId: string, sourceAssetId: string): string {
  const digest = createHash('sha256')
    .update(JSON.stringify([projectId, sourceAssetId]), 'utf8')
    .digest('hex');
  return `asset-${digest}`;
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

function hasLegacySnapshot(databasePath: string, projectId: string): boolean {
  if (!existsSync(databasePath)) return false;
  let database: DatabaseSync;
  try {
    database = new DatabaseSync(databasePath, { readOnly: true });
  } catch {
    throw new ProjectPackageUnpackError(
      'PROJECT_PACKAGE_IMPORT_STORAGE_FAILED',
      'The saved project database could not be safely inspected.',
    );
  }
  try {
    const table = database
      .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'snapshots'")
      .get();
    return (
      table !== undefined &&
      database.prepare('SELECT 1 FROM snapshots WHERE project_id = ? LIMIT 1').get(projectId) !==
        undefined
    );
  } catch {
    throw new ProjectPackageUnpackError(
      'PROJECT_PACKAGE_IMPORT_STORAGE_FAILED',
      'The saved project database could not be safely inspected.',
    );
  } finally {
    database.close();
  }
}
