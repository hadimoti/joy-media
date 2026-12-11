import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  InvalidProjectHeadInputError,
  ProjectPackageUnpackError,
  validatePackageImportOptions,
  prepareImportPlan,
  deterministicAssetId,
  packageImportOperationDigest,
  prepareFolderProjectPackage,
  createFolderProject,
  ProjectPackageImportAssetConflictError,
  ProjectHeadRequestConflictError,
  ProjectHeadRequestRetiredError,
  SqliteProjectHeadStore,
  StaleProjectHeadError,
  readSavedProjectPackageImportPreflight,
} from '@joy-media/project-persistence/desktop';
import {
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

export { ProjectPackageUnpackError } from '@joy-media/project-persistence/desktop';

/** Validate first, then publish private originals and commit one new native head. */
export function unpackProjectPackageFile(
  options: ProjectPackageUnpackOptions,
): ProjectPackageUnpackResult {
  validatePackageImportOptions(options);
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
  validatePackageImportOptions(options);
  if (typeof options.projectsRoot !== 'string' || !options.projectsRoot.trim())
    throw new ProjectPackageUnpackError(
      'PROJECT_PACKAGE_IMPORT_STORAGE_FAILED',
      'Choose a destination project directory.',
    );
  const projectsRoot = resolve(options.projectsRoot);
  const { base, commit, originals, title } = prepareFolderProjectPackage(
    readVerifiedProjectPackageFile(options.packagePath),
    options,
  );
  if (!options.apply)
    return { ...base, kind: 'project-package-unpack-prepared', approvalRequired: true };
  const catalogPath = resolve(options.databasePath);
  try {
    mkdirSync(dirname(catalogPath), { recursive: true });
    mkdirSync(projectsRoot, { recursive: true });
    const created = await createFolderProject({
      catalogPath,
      projectsRoot,
      title,
      commit,
      originals,
    });
    if (!created.ok)
      throw new ProjectPackageUnpackError(
        created.reservationConflict === true
          ? 'PROJECT_PACKAGE_IMPORT_PROJECT_CONFLICT'
          : 'PROJECT_PACKAGE_IMPORT_STORAGE_FAILED',
        created.reservationConflict === true
          ? 'The requested project identity conflicts with an existing creation request.'
          : 'The folder import did not complete. Keep retained data intact and retry the same request or inspect recovery.',
        created.cleanupWarning,
      );
    return {
      ...base,
      kind: 'project-package-unpacked',
      baseRevision: null,
      resultingRevision: created.value.revision,
      ...(created.cleanupWarning === true ? { cleanupWarning: true } : {}),
    };
  } catch (error) {
    if (error instanceof ProjectPackageUnpackError) throw error;
    throw new ProjectPackageUnpackError(
      'PROJECT_PACKAGE_IMPORT_STORAGE_FAILED',
      'The folder import outcome could not be confirmed. Keep retained data intact and retry the same request.',
    );
  }
}
