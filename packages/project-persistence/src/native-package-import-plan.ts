/** Native-only deterministic preparation shared by CLI and Desktop.
 * Publication remains the existing createFolderProject operation. */
import { createHash } from 'node:crypto';
import {
  emptyLookInstancesDocument,
  isUnresolvedImportAssetId,
  type AssetRecordV1,
} from '@joy-media/project-schema';
import { remapPortableProjectDocuments, type ProjectDocumentBundle } from './project-package.js';
import { validateFolderProjectInitialOriginals } from './project-folder-create.js';
import type {
  ProjectPackageInspectionError,
  readVerifiedProjectPackageFile,
} from './native-package-inspection.js';

const MAX_PROJECT_PACKAGE_PUBLISH_ASSETS = 10_000;
const MAX_PROJECT_PACKAGE_PUBLISH_MEDIA_BYTES = 128 * 1024 * 1024;
export interface PackageImportIdentityOptions {
  readonly projectId: string;
  readonly requestKey: string;
  readonly apply: boolean;
  readonly expectedPackageDigest?: string | undefined;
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
      | 'PROJECT_PACKAGE_MEDIA_INPUT_INVALID'
      | 'PROJECT_PACKAGE_ORIGINAL_CHANGED'
      | 'PROJECT_PACKAGE_ORIGINAL_DIRECTORY_INVALID'
      | 'PROJECT_PACKAGE_ORIGINAL_PUBLISH_FAILED'
      | 'PROJECT_PACKAGE_IMPORT_ASSET_CONFLICT'
      | 'PROJECT_HEAD_REQUEST_CONFLICT',
    message: string,
    readonly cleanupWarning?: true,
  ) {
    super(message);
    this.name = 'ProjectPackageUnpackError';
  }
}

/** Prepare the exact CLI folder import identity and initial originals.
 * The caller supplies verified input obtained from a trusted native file read. */
export function prepareFolderProjectPackage(
  verifiedInput: ReturnType<typeof readVerifiedProjectPackageFile>,
  options: PackageImportIdentityOptions,
) {
  validatePackageImportOptions(options);
  const verified = verifiedInput;
  if (
    options.expectedPackageDigest !== undefined &&
    options.expectedPackageDigest !== verified.contentDigest
  )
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
    throw new ProjectPackageUnpackError(
      'PROJECT_PACKAGE_INVALID',
      'The verified package could not be normalized for folder project storage. Check its original media metadata.',
    );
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
  return { base, commit, originals, title: plan.bundle.visual.title };
}

export function validatePackageImportOptions(options: PackageImportIdentityOptions): void {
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

export function prepareImportPlan(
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

export function deterministicAssetId(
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

export function packageImportOperationDigest(
  contentDigest: string,
  assetIds: readonly string[],
): string {
  return createHash('sha256')
    .update(JSON.stringify({ version: 1, contentDigest, assetIds: [...assetIds].sort() }), 'utf8')
    .digest('hex');
}
