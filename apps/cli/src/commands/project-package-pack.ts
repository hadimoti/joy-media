import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import {
  closeSync,
  fstatSync,
  existsSync,
  fsyncSync,
  linkSync,
  openSync,
  readSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { CommandFailure } from '../utils/project-loader.js';
import {
  PROJECT_PACKAGE_APP,
  serializeProjectPackage,
  type PortableMediaEntry,
  type PortableProjectPackageV1,
} from '@joy-media/project-persistence';
import {
  readSavedProjectLifecycle,
  readSavedProjectLifecycleFromDatabase,
  resolveNativeProjectOriginal,
  materializeProjectFolderAsset,
  withProjectFolderOperation,
  type ProjectFolderHandle,
} from '@joy-media/project-persistence/desktop';

export const MAX_PROJECT_PACKAGE_MEDIA_BYTES = 128 * 1024 * 1024;
export const MAX_PROJECT_PACKAGE_WARNINGS = 32;

export interface ProjectPackageWarning {
  readonly code:
    | 'PROJECT_PACKAGE_MEDIA_UNREGISTERED'
    | 'PROJECT_PACKAGE_MEDIA_MISSING'
    | 'PROJECT_PACKAGE_MEDIA_CHANGED'
    | 'PROJECT_PACKAGE_MEDIA_UNAVAILABLE'
    | 'PROJECT_PACKAGE_MEDIA_OVER_CAP';
  readonly assetId: string;
}

export interface ProjectPackageResult {
  readonly kind: 'project-package-created';
  readonly projectId: string;
  readonly revision: string;
  readonly outputPath: string;
  readonly warnings: readonly ProjectPackageWarning[];
  readonly warningsOmitted: number;
}

export class ProjectPackagePackError extends Error {
  constructor(
    readonly code:
      | 'PROJECT_PACKAGE_PROJECT_NOT_FOUND'
      | 'PROJECT_PACKAGE_SCOPE_INVALID'
      | 'PROJECT_PACKAGE_SCOPE_MISMATCH'
      | 'PROJECT_PACKAGE_STALE'
      | 'PROJECT_PACKAGE_OUTPUT_INVALID'
      | 'PROJECT_PACKAGE_OUTPUT_EXISTS'
      | 'PROJECT_PACKAGE_WRITE_FAILED',
    message: string,
  ) {
    super(message);
  }
}

/** Serialize and atomically publish a Desktop-editable package for one saved native head. */
export function packSavedProjectPackage(
  databasePath: string,
  projectId: string,
  outputPath: string,
  expectedRevision?: string,
): ProjectPackageResult {
  const database = resolve(databasePath);
  const output = validatePackageOutput(database, outputPath);

  const snapshot = readLifecycle(database, projectId);
  if (snapshot.kind !== 'found') {
    throw new ProjectPackagePackError(
      'PROJECT_PACKAGE_PROJECT_NOT_FOUND',
      'The saved native project was not found.',
    );
  }
  if (snapshot.state !== 'active') {
    throw new ProjectPackagePackError(
      'PROJECT_PACKAGE_SCOPE_INVALID',
      'Only an active, supported saved native project can be packaged.',
    );
  }
  const { head } = snapshot;
  if (projectId.length > 256 || head.revision.length > 256) {
    throw new ProjectPackagePackError(
      'PROJECT_PACKAGE_SCOPE_INVALID',
      'The saved project identity is outside the supported package scope.',
    );
  }
  if (expectedRevision !== undefined && expectedRevision !== head.revision) {
    throw new ProjectPackagePackError(
      'PROJECT_PACKAGE_STALE',
      'The saved project revision changed. Refresh it and retry.',
    );
  }

  const media: PortableMediaEntry[] = [];
  const warnings: ProjectPackageWarning[] = [];
  let warningsOmitted = 0;
  let includedBytes = 0;
  for (const asset of Object.values(head.bundle.visual.assets)) {
    const unavailable = (
      code: ProjectPackageWarning['code'],
      missingReason: Exclude<PortableMediaEntry['missingReason'], undefined>,
    ) => {
      if (warnings.length < MAX_PROJECT_PACKAGE_WARNINGS) {
        warnings.push({ code, assetId: safeWarningAssetId(asset.id) });
      } else {
        warningsOmitted += 1;
      }
      media.push({ asset, status: 'missing', missingReason });
    };
    if (asset.kind !== 'audio' && asset.kind !== 'image' && asset.kind !== 'video') {
      unavailable('PROJECT_PACKAGE_MEDIA_UNREGISTERED', 'unavailable');
      continue;
    }
    const resolution = resolveNativeProjectOriginal(database, asset);
    if (resolution.status !== 'ready') {
      const codes: Record<typeof resolution.status, ProjectPackageWarning['code'] | undefined> = {
        unregistered: 'PROJECT_PACKAGE_MEDIA_UNREGISTERED',
        missing: 'PROJECT_PACKAGE_MEDIA_MISSING',
        changed: 'PROJECT_PACKAGE_MEDIA_CHANGED',
        unavailable: 'PROJECT_PACKAGE_MEDIA_UNAVAILABLE',
      };
      const code = codes[resolution.status]!;
      unavailable(code, resolution.status === 'changed' ? 'integrity-mismatch' : 'unavailable');
      continue;
    }
    if (includedBytes + resolution.bytes > MAX_PROJECT_PACKAGE_MEDIA_BYTES) {
      unavailable('PROJECT_PACKAGE_MEDIA_OVER_CAP', 'size-limit');
      continue;
    }
    const verified = readVerifiedManagedOriginal(
      database,
      resolution.path,
      resolution.sha256,
      resolution.bytes,
    );
    if (verified.status !== 'ready') {
      unavailable(
        verified.status === 'changed'
          ? 'PROJECT_PACKAGE_MEDIA_CHANGED'
          : 'PROJECT_PACKAGE_MEDIA_UNAVAILABLE',
        verified.status === 'changed' ? 'integrity-mismatch' : 'unavailable',
      );
      continue;
    }
    includedBytes += verified.bytes.byteLength;
    media.push({
      asset: { ...asset, sha256: resolution.sha256, bytes: resolution.bytes },
      status: 'embedded',
      dataBase64: verified.bytes.toString('base64'),
    });
  }

  return publishPackage(
    makePackage(head, projectId, media),
    head.revision,
    output,
    warnings,
    warningsOmitted,
    () => {
      const current = readLifecycle(database, projectId);
      if (
        current.kind !== 'found' ||
        current.state !== 'active' ||
        current.head.revision !== head.revision
      ) {
        throw new ProjectPackagePackError(
          'PROJECT_PACKAGE_STALE',
          'The saved project changed while the package was being prepared. Retry from the current revision.',
        );
      }
    },
  );
}

type PackageSnapshot = Extract<ReturnType<typeof readSavedProjectLifecycle>, { kind: 'found' }>;
type PackageHead = PackageSnapshot['head'];

function validatePackageOutput(database: string, outputPath: string): string {
  if (
    !outputPath ||
    outputPath.length > 4096 ||
    !outputPath.toLowerCase().endsWith('.joyproject.json')
  ) {
    throw new ProjectPackagePackError(
      'PROJECT_PACKAGE_OUTPUT_INVALID',
      'Choose a new output path ending in .joyproject.json.',
    );
  }
  const output = resolve(outputPath);
  if (database === output || !existsSync(dirname(output))) {
    throw new ProjectPackagePackError(
      'PROJECT_PACKAGE_OUTPUT_INVALID',
      'The output must be a new .joyproject.json file in an existing directory.',
    );
  }
  if (existsSync(output)) {
    throw new ProjectPackagePackError(
      'PROJECT_PACKAGE_OUTPUT_EXISTS',
      'The output already exists. Choose a new package path.',
    );
  }

  return output;
}

function makePackage(
  head: PackageHead,
  projectId: string,
  media: readonly PortableMediaEntry[],
): PortableProjectPackageV1 {
  return {
    format: 'joy-media-project' as const,
    schemaVersion: 1 as const,
    app: PROJECT_PACKAGE_APP,
    exportedAt: new Date().toISOString(),
    source: {
      id: projectId,
      title: head.bundle.visual.title,
      createdAt: head.bundle.visual.createdAt,
      updatedAt: head.bundle.visual.updatedAt,
    },
    documents: head.bundle,
    media,
  };
}

function publishPackage(
  pkg: PortableProjectPackageV1,
  revision: string,
  output: string,
  warnings: readonly ProjectPackageWarning[],
  warningsOmitted: number,
  assertCurrent?: () => void,
): ProjectPackageResult {
  const projectId = pkg.source.id;
  const serialized = serializeProjectPackage(pkg);
  const stage = `${output}.${process.pid}.${randomUUID()}.tmp`;
  let fd: number | undefined;
  try {
    if (existsSync(output)) {
      throw new ProjectPackagePackError(
        'PROJECT_PACKAGE_OUTPUT_EXISTS',
        'The output already exists. Choose a new package path.',
      );
    }
    fd = openSync(stage, 'wx');
    writeFileSync(fd, serialized, 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;

    assertCurrent?.();
    // A hard link publishes the complete staged file and fails atomically if the destination exists.
    linkSync(stage, output);
    try {
      unlinkSync(stage);
    } catch {
      // Publication already succeeded; the unique stage is an extra hard link to the same bytes.
    }
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Continue cleanup when a failed write also prevents closing its descriptor.
      }
    }
    try {
      unlinkSync(stage);
    } catch {
      // The stage may not have been created or may already be gone.
    }
    if (error instanceof ProjectPackagePackError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') {
      throw new ProjectPackagePackError(
        'PROJECT_PACKAGE_OUTPUT_EXISTS',
        'The output already exists. Choose a new package path.',
      );
    }
    throw new ProjectPackagePackError(
      'PROJECT_PACKAGE_WRITE_FAILED',
      'The project package could not be published; no output was created.',
    );
  }

  return {
    kind: 'project-package-created',
    projectId,
    revision,
    outputPath: output,
    warnings,
    warningsOmitted,
  };
}

/**
 * Package one verified folder snapshot without reopening its raw database or
 * resolving any shared-library path. This function owns and closes the handle.
 * Publication happens only after the snapshot and its cleanup are complete.
 */
export async function packFolderProjectPackage(
  folder: ProjectFolderHandle,
  outputPath: string,
  expectedRevision?: string,
): Promise<ProjectPackageResult> {
  const projectId = folder.projectId;
  let output: string;
  let head: PackageHead;
  let pkg: PortableProjectPackageV1;
  const warnings: ProjectPackageWarning[] = [];
  let warningsOmitted = 0;
  const media: PortableMediaEntry[] = [];
  let scratch: string | undefined;
  let failed = false;
  let folderCleanupError: unknown;
  try {
    output = validatePackageOutput(resolve(folder.databasePath), outputPath);
    // A package is an external deliverable, not a new member of a live folder.
    const destination = relative(realpathSync(folder.root), realpathSync(dirname(output)));
    if (!isAbsolute(destination) && destination !== '..' && !destination.startsWith('..' + sep)) {
      throw new ProjectPackagePackError(
        'PROJECT_PACKAGE_OUTPUT_INVALID',
        'Choose a package destination outside the source project folder.',
      );
    }
    head = await readFolderPackageHead(folder);
    if (projectId.length > 256 || head.revision.length > 256) {
      throw new ProjectPackagePackError(
        'PROJECT_PACKAGE_SCOPE_INVALID',
        'The saved project identity is outside the supported package scope.',
      );
    }
    if (expectedRevision !== undefined && expectedRevision !== head.revision) {
      throw new ProjectPackagePackError(
        'PROJECT_PACKAGE_STALE',
        'The saved project revision changed. Refresh it and retry.',
      );
    }
    let includedBytes = 0;
    for (const asset of Object.values(head.bundle.visual.assets)) {
      const unavailable = (
        code: ProjectPackageWarning['code'],
        missingReason: Exclude<PortableMediaEntry['missingReason'], undefined>,
      ) => {
        if (warnings.length < MAX_PROJECT_PACKAGE_WARNINGS) {
          warnings.push({ code, assetId: safeWarningAssetId(asset.id) });
        } else {
          warningsOmitted += 1;
        }
        media.push({ asset, status: 'missing', missingReason });
      };
      if (
        (asset.kind !== 'audio' && asset.kind !== 'image' && asset.kind !== 'video') ||
        asset.sha256 === undefined ||
        asset.bytes === undefined
      ) {
        // Folder originals require the saved content identity before copying.
        unavailable('PROJECT_PACKAGE_MEDIA_UNREGISTERED', 'unavailable');
        continue;
      }
      if (includedBytes + asset.bytes > MAX_PROJECT_PACKAGE_MEDIA_BYTES) {
        unavailable('PROJECT_PACKAGE_MEDIA_OVER_CAP', 'size-limit');
        continue;
      }
      scratch ??= await mkdtemp(join(tmpdir(), 'joy-cli-folder-package-'));
      const materialized = await materializeProjectFolderAsset(
        folder,
        {
          id: asset.id,
          kind: asset.kind,
          sha256: asset.sha256,
          bytes: asset.bytes,
        },
        scratch,
      );
      if (!materialized.ok) {
        if (materialized.code === 'missing') {
          unavailable('PROJECT_PACKAGE_MEDIA_MISSING', 'unavailable');
        } else if (materialized.code === 'changed') {
          unavailable('PROJECT_PACKAGE_MEDIA_CHANGED', 'integrity-mismatch');
        } else if (materialized.code === 'io') {
          unavailable('PROJECT_PACKAGE_MEDIA_UNAVAILABLE', 'unavailable');
        } else {
          throw new CommandFailure(
            'PROJECT_FOLDER_' + materialized.code.toUpperCase().replaceAll('-', '_'),
            materialized.message,
          );
        }
        continue;
      }
      let mediaFailed = false;
      let disposeError: unknown;
      try {
        const verified = materialized.value;
        // The service owns this private copy until dispose. Confirm the bytes
        // actually embedded match the saved asset identity and package budget.
        if (
          verified.asset.sha256 !== asset.sha256 ||
          verified.asset.bytes !== asset.bytes ||
          statSync(verified.path).size !== asset.bytes
        ) {
          unavailable('PROJECT_PACKAGE_MEDIA_CHANGED', 'integrity-mismatch');
        } else {
          const bytes = readFileSync(verified.path);
          if (
            bytes.length !== asset.bytes ||
            createHash('sha256').update(bytes).digest('hex') !== asset.sha256
          ) {
            unavailable('PROJECT_PACKAGE_MEDIA_CHANGED', 'integrity-mismatch');
          } else {
            includedBytes += bytes.length;
            media.push({ asset, status: 'embedded', dataBase64: bytes.toString('base64') });
          }
        }
      } catch (error) {
        mediaFailed = true;
        throw error;
      } finally {
        try {
          await materialized.value.dispose();
        } catch (error) {
          disposeError = error;
        }
      }
      if (!mediaFailed && disposeError !== undefined) throw disposeError;
    }
    const current = await readFolderPackageHead(folder);
    if (current.revision !== head.revision) {
      throw new ProjectPackagePackError(
        'PROJECT_PACKAGE_STALE',
        'The saved project changed while the package was being prepared. Retry from the current revision.',
      );
    }
    pkg = makePackage(head, projectId, media);
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    if (scratch !== undefined) {
      try {
        await rm(scratch, { recursive: true, force: true });
      } catch (error) {
        folderCleanupError = error;
      }
    }
    try {
      await folder.close();
    } catch (error) {
      folderCleanupError ??= error;
    }
  }
  if (!failed && folderCleanupError !== undefined) {
    throw new ProjectPackagePackError(
      'PROJECT_PACKAGE_SCOPE_INVALID',
      'The verified folder snapshot could not be closed cleanly; no package was published.',
    );
  }
  // The revision in this receipt is the closed verified snapshot. Later edits
  // cannot change its documents or the already copied and verified media.
  return publishPackage(pkg, head.revision, output, warnings, warningsOmitted);
}

async function readFolderPackageHead(folder: ProjectFolderHandle): Promise<PackageHead> {
  const result = await withProjectFolderOperation(folder, folder.projectId, false, (db) =>
    readSavedProjectLifecycleFromDatabase(db, folder.projectId),
  );
  if (!result.ok) {
    throw new CommandFailure(
      'PROJECT_FOLDER_' + result.code.toUpperCase().replaceAll('-', '_'),
      result.message,
    );
  }
  if (result.value.kind !== 'found') {
    throw new ProjectPackagePackError(
      'PROJECT_PACKAGE_PROJECT_NOT_FOUND',
      'The saved folder project was not found.',
    );
  }
  if (result.value.state !== 'active') {
    throw new ProjectPackagePackError(
      'PROJECT_PACKAGE_SCOPE_INVALID',
      'Only an active, supported saved folder project can be packaged.',
    );
  }
  return result.value.head;
}

const SAFE_WARNING_ASSET_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

function safeWarningAssetId(assetId: string): string {
  return SAFE_WARNING_ASSET_ID.test(assetId) ? assetId : 'redacted-asset-id';
}

type VerifiedOriginal =
  | { readonly status: 'ready'; readonly bytes: Buffer }
  | { readonly status: 'changed' | 'unavailable' };

export function readVerifiedManagedOriginal(
  databasePath: string,
  mediaPath: string,
  expectedHash: string,
  expectedBytes: number,
  afterOpen?: () => void,
): VerifiedOriginal {
  let fd: number | undefined;
  try {
    const canonicalDatabase = realpathSync(databasePath);
    const managedRoot = resolve(dirname(canonicalDatabase), 'media', 'originals');
    const canonicalRoot = realpathSync(managedRoot);
    if (!samePath(canonicalRoot, managedRoot)) return { status: 'changed' };

    const expectedPath = resolve(managedRoot, `${expectedHash}.bin`);
    if (!samePath(mediaPath, expectedPath)) return { status: 'changed' };
    const canonicalFile = realpathSync(expectedPath);
    if (!samePath(canonicalFile, expectedPath)) return { status: 'changed' };
    const pathStats = statSync(canonicalFile);
    if (!pathStats.isFile() || pathStats.size !== expectedBytes) return { status: 'changed' };

    fd = openSync(expectedPath, constants.O_RDONLY);
    const openedStats = fstatSync(fd);
    const pathAfterOpen = realpathSync(expectedPath);
    if (
      !samePath(pathAfterOpen, expectedPath) ||
      !sameFile(openedStats, statSync(pathAfterOpen)) ||
      !openedStats.isFile() ||
      openedStats.size !== expectedBytes
    ) {
      return { status: 'changed' };
    }
    if (expectedBytes < 1 || expectedBytes > MAX_PROJECT_PACKAGE_MEDIA_BYTES)
      return { status: 'changed' };
    afterOpen?.();

    const bytes = Buffer.allocUnsafe(expectedBytes);
    let offset = 0;
    while (offset < expectedBytes) {
      const read = readSync(fd, bytes, offset, expectedBytes - offset, offset);
      if (read === 0) return { status: 'changed' };
      offset += read;
    }
    const extra = Buffer.allocUnsafe(1);
    if (readSync(fd, extra, 0, 1, expectedBytes) !== 0) return { status: 'changed' };

    const afterRead = fstatSync(fd);
    let finalPathStats: ReturnType<typeof statSync> | undefined;
    let finalCanonicalPath: string;
    try {
      finalCanonicalPath = realpathSync(expectedPath);
      finalPathStats = statSync(finalCanonicalPath);
    } catch {
      return { status: 'changed' };
    }
    if (
      !sameFile(openedStats, afterRead) ||
      afterRead.size !== expectedBytes ||
      !samePath(finalCanonicalPath, expectedPath) ||
      finalPathStats === undefined ||
      !sameFile(afterRead, finalPathStats) ||
      finalPathStats.size !== afterRead.size ||
      createHash('sha256').update(bytes).digest('hex') !== expectedHash
    ) {
      return { status: 'changed' };
    }
    return { status: 'ready', bytes };
  } catch {
    return { status: 'unavailable' };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors after the managed-original read has been classified.
      }
    }
  }
}

function samePath(left: string, right: string): boolean {
  const normalize = (value: string) =>
    resolve(value)
      .replace(/[\\/]+$/u, '')
      .toLowerCase();
  return normalize(left) === normalize(right);
}

function sameFile(
  left: ReturnType<typeof fstatSync>,
  right: ReturnType<typeof statSync> | undefined,
): boolean {
  return right !== undefined && left.dev === right.dev && left.ino === right.ino;
}

function readLifecycle(databasePath: string, projectId: string) {
  try {
    return readSavedProjectLifecycle(databasePath, projectId);
  } catch {
    throw new ProjectPackagePackError(
      'PROJECT_PACKAGE_SCOPE_INVALID',
      'The saved native project scope could not be read safely.',
    );
  }
}
