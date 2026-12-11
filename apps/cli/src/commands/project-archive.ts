import { randomBytes, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  ArchiveEncryptionError,
  ArchiveExportError,
  ArchiveImportError,
  inspectProjectFolderArchive,
  packProjectFolderArchive,
  unpackProjectFolderArchive,
} from '@joy-media/archive';
import {
  captureProjectFolderBinding,
  hasLegacyProjectIdentity,
  openProjectFolder,
  openProjectFolderDiscover,
  SqliteProjectFolderCatalog,
} from '@joy-media/project-persistence/desktop';
import type { CliFlags } from '../cli.js';
import { c, logStep, logSuccess, logWarn } from '../utils/logger.js';
import { folderProfile, locateFolderProject } from '../utils/project-folder-route.js';
import { CommandFailure, emitJson, usageFailure } from '../utils/project-loader.js';

function mapArchiveError(error: unknown): never {
  if (
    error instanceof ArchiveExportError ||
    error instanceof ArchiveImportError ||
    error instanceof ArchiveEncryptionError
  ) {
    throw new CommandFailure(error.code, error.message);
  }
  throw error;
}

function readKeyFileStrict(keyFilePath: string): string {
  const resolved = resolve(keyFilePath);
  let stat;
  try {
    stat = lstatSync(resolved);
  } catch {
    throw new CommandFailure('ARCHIVE_KEY_FILE_MISSING', `Key file does not exist: ${resolved}`);
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new CommandFailure(
      'ARCHIVE_KEY_FILE_INVALID',
      `Key file must be a non-symlink file: ${resolved}`,
    );
  }
  const keyText = readFileSync(resolved, 'utf8').trim();
  if (keyText.length === 0) {
    throw new CommandFailure('ARCHIVE_KEY_FILE_INVALID', `Key file is empty: ${resolved}`);
  }
  return keyText;
}

function writeKeyFileAtomic(keyFilePath: string, keyBase64: string, overwrite: boolean): string {
  const resolved = resolve(keyFilePath);
  const parent = dirname(resolved);
  mkdirSync(parent, { recursive: true });
  if (!overwrite && existsSync(resolved)) {
    throw new CommandFailure(
      'ARCHIVE_KEY_FILE_EXISTS',
      `Key output file already exists (pass --replace to overwrite): ${resolved}`,
    );
  }
  const stage = resolve(parent, `.joy-key-${randomBytes(8).toString('hex')}.tmp`);
  try {
    const fd = openSync(stage, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    try {
      const payload = Buffer.from(`${keyBase64}\n`, 'utf8');
      let offset = 0;
      while (offset < payload.byteLength) {
        const written = writeSync(fd, payload, offset, payload.byteLength - offset, null);
        if (written <= 0) throw new Error('Short write writing archive key file');
        offset += written;
      }
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(stage, resolved);
  } catch (error) {
    rmSync(stage, { force: true });
    throw error;
  }
  return resolved;
}

export async function runProjectArchivePack(
  args: string[],
  flags: CliFlags,
  json: boolean,
): Promise<number> {
  const usage =
    'Usage: joy-media project archive-pack [<catalog-id>] --output <new.joyarchive> [--project-folder <dir.joyproj>] [--projects-root <directory>] [--encrypt [--key-file <new.key>]] [--replace] [--sqlite-path <path>] [--json]';
  if (
    args.length > 2 ||
    flags.output === undefined ||
    flags.apply ||
    flags.remix ||
    flags.expectedArchiveDigest !== undefined ||
    flags.expectedPackageDigest !== undefined
  ) {
    throw usageFailure(usage);
  }
  if (flags.keyFile !== undefined && !flags.encrypt) {
    throw usageFailure('--key-file requires --encrypt on project archive-pack.');
  }
  if (args[1] !== undefined && flags.project !== undefined && args[1] !== flags.project) {
    throw new CommandFailure(
      'PROJECT_ARCHIVE_SCOPE_MISMATCH',
      'Positional catalog ID must match --project.',
    );
  }
  const targetProjectId = args[1] ?? flags.project;
  if (targetProjectId === undefined && flags.projectFolder === undefined) {
    throw usageFailure(usage);
  }

  if (
    flags.encrypt &&
    flags.keyFile !== undefined &&
    !flags.replace &&
    existsSync(resolve(flags.keyFile))
  ) {
    throw new CommandFailure(
      'ARCHIVE_KEY_FILE_EXISTS',
      `Key output file already exists (pass --replace to overwrite): ${resolve(flags.keyFile)}`,
    );
  }

  let projectFolder: string;
  if (flags.projectFolder !== undefined) {
    projectFolder = resolve(flags.projectFolder);
    if (targetProjectId !== undefined) {
      const check = await openProjectFolderDiscover(projectFolder, 'read-only');
      if (!check.ok) {
        throw new CommandFailure(
          `PROJECT_FOLDER_${check.code.toUpperCase().replaceAll('-', '_')}`,
          check.message,
        );
      }
      try {
        if (check.value.projectId !== targetProjectId) {
          throw new CommandFailure(
            'PROJECT_FOLDER_WRONG_PROJECT',
            'The specified --project-folder does not contain the requested catalog ID.',
          );
        }
      } finally {
        await check.value.close();
      }
    }
  } else {
    const located = locateFolderProject(
      folderProfile(flags.sqlitePath).catalogPath,
      targetProjectId!,
    );
    if (located === undefined) {
      throw new CommandFailure(
        'PROJECT_NOT_FOUND',
        `No registered .joyproj folder found for project ${targetProjectId}. Pass --project-folder <dir.joyproj> to pack an unregistered folder.`,
      );
    }
    projectFolder = located;
  }

  try {
    const packed = await packProjectFolderArchive({
      projectFolder,
      ...(flags.projectsRoot === undefined ? {} : { projectsRoot: resolve(flags.projectsRoot) }),
      archivePath: resolve(flags.output),
      encrypt: flags.encrypt === true,
      overwrite: flags.replace === true,
    });

    let keyFileWritten: string | undefined;
    if (flags.keyFile !== undefined && packed.keyBase64 !== undefined) {
      keyFileWritten = writeKeyFileAtomic(flags.keyFile, packed.keyBase64, flags.replace === true);
    }

    const result = {
      kind: 'project-archive-packed',
      projectId: packed.projectId,
      title: packed.title,
      folderName: packed.folderName,
      revision: packed.revision,
      headRevision: packed.headRevision,
      archivePath: packed.archivePath,
      archiveDigestSha256: packed.archiveDigestSha256,
      archiveBytes: packed.archiveBytes,
      encrypted: packed.encrypted,
      savedVersionCount: packed.savedVersionCount,
      entryCount: packed.manifest.entryCount,
      assetCount: packed.snapshotIntegrity.assetDigests.length,
      ...(keyFileWritten !== undefined ? { keyFile: keyFileWritten } : {}),
      ...(keyFileWritten === undefined && packed.keyBase64 !== undefined
        ? { keyBase64: packed.keyBase64 }
        : {}),
    };

    if (json) {
      emitJson(result);
    } else {
      logSuccess(`Packed portable project archive at ${c(result.archivePath, 'bold')}.`);
      logStep('Archive SHA-256', result.archiveDigestSha256);
      logStep(
        'Snapshot contents',
        `${result.entryCount} entries, ${result.assetCount} owned assets, ${result.savedVersionCount} saved versions.`,
      );
      if (keyFileWritten !== undefined) {
        logStep('Key file (0600)', keyFileWritten);
      } else if (packed.keyBase64 !== undefined) {
        logWarn('Encrypted archive key (save once, not persisted):');
        logStep('Key (base64)', packed.keyBase64);
      }
    }
    return 0;
  } catch (error) {
    return mapArchiveError(error);
  }
}

export async function runProjectArchiveInspect(
  args: string[],
  flags: CliFlags,
  json: boolean,
): Promise<number> {
  const usage =
    'Usage: joy-media project archive-inspect <file.joyarchive> [--key-file <file.key>] [--expected-archive-digest <sha256>] [--json]';
  if (
    args.length !== 2 ||
    args[1] === undefined ||
    flags.output !== undefined ||
    flags.apply ||
    flags.remix ||
    flags.encrypt ||
    flags.projectsRoot !== undefined ||
    flags.projectFolder !== undefined
  ) {
    throw usageFailure(usage);
  }
  const keyBase64 = flags.keyFile === undefined ? undefined : readKeyFileStrict(flags.keyFile);
  try {
    const inspected = inspectProjectFolderArchive({
      archivePath: resolve(args[1]),
      ...(keyBase64 === undefined ? {} : { keyBase64 }),
      ...(flags.expectedArchiveDigest === undefined
        ? {}
        : { expectedArchiveDigestSha256: flags.expectedArchiveDigest }),
    });
    const payload = {
      kind: 'project-archive-inspected',
      ...inspected,
    };
    if (json) {
      emitJson(payload);
    } else {
      logSuccess(`Portable archive verified (${basename(inspected.archivePath)}).`);
      logStep('Project', `${inspected.title} (${inspected.projectId})`);
      logStep(
        'Integrity',
        `encrypted=${inspected.encrypted} decrypted=${inspected.decrypted} entries=${inspected.entryCount} assets=${inspected.assetCount}`,
      );
      logStep('Archive SHA-256', inspected.archiveDigestSha256);
    }
    return 0;
  } catch (error) {
    return mapArchiveError(error);
  }
}

export async function runProjectArchiveUnpack(
  args: string[],
  flags: CliFlags,
  json: boolean,
): Promise<number> {
  const usage =
    'Usage: joy-media project archive-unpack <file.joyarchive> --projects-root <directory> [--apply --expected-archive-digest <sha256>] [--key-file <file.key>] [--remix] [--project <new-id>] [--name <new-title>] [--sqlite-path <path>] [--json]';
  if (
    args.length !== 2 ||
    args[1] === undefined ||
    flags.projectsRoot === undefined ||
    flags.output !== undefined ||
    flags.encrypt ||
    flags.projectFolder !== undefined
  ) {
    throw usageFailure(usage);
  }
  if (flags.apply && flags.expectedArchiveDigest === undefined) {
    throw usageFailure(
      'Applying project archive-unpack requires --expected-archive-digest <sha256>. Run without --apply first to inspect the digest.',
    );
  }
  const keyBase64 = flags.keyFile === undefined ? undefined : readKeyFileStrict(flags.keyFile);

  let inspected;
  try {
    inspected = inspectProjectFolderArchive({
      archivePath: resolve(args[1]),
      ...(keyBase64 === undefined ? {} : { keyBase64 }),
      ...(flags.expectedArchiveDigest === undefined
        ? {}
        : { expectedArchiveDigestSha256: flags.expectedArchiveDigest }),
    });
  } catch (error) {
    return mapArchiveError(error);
  }

  const willRemix = Boolean(flags.remix || flags.project !== undefined);
  const previewTargetProjectId =
    flags.project ?? (flags.remix ? '<generated-uuid>' : inspected.projectId);
  const previewTitle =
    flags.name?.trim() || (willRemix ? `${inspected.title} (Copy)` : inspected.title);

  if (!flags.apply) {
    const prepared = {
      kind: 'project-archive-unpack-prepared',
      archivePath: inspected.archivePath,
      archiveDigestSha256: inspected.archiveDigestSha256,
      encrypted: inspected.encrypted,
      decrypted: inspected.decrypted,
      requiresKey: inspected.encrypted && !inspected.decrypted,
      sourceProjectId: inspected.projectId,
      targetProjectId: previewTargetProjectId,
      title: previewTitle,
      remixed: willRemix,
      targetProjectsRoot: resolve(flags.projectsRoot),
      entryCount: inspected.entryCount,
      assetCount: inspected.assetCount,
      assetDigests: inspected.snapshotIntegrity.assetDigests,
    };
    if (json) {
      emitJson(prepared);
    } else {
      logStep(
        'Archive unpack preview',
        `Ready to unpack ${inspected.title} (${inspected.entryCount} entries, ${inspected.assetCount} assets) into ${resolve(flags.projectsRoot)}.`,
      );
      logStep('Reviewed archive SHA-256', inspected.archiveDigestSha256);
      logWarn(
        'Re-run with --apply --expected-archive-digest <sha256> to extract and register the project.',
      );
    }
    return 0;
  }

  const catalogPath = folderProfile(flags.sqlitePath).catalogPath;
  const effectiveTargetProjectId =
    flags.project ?? (willRemix ? randomUUID() : inspected.projectId);
  if (existsSync(catalogPath)) {
    const checkCatalog = new SqliteProjectFolderCatalog(catalogPath, { readOnly: true });
    const rawDb = new DatabaseSync(catalogPath, { readOnly: true });
    try {
      const disposition = checkCatalog.projectDisposition(effectiveTargetProjectId);
      if (disposition.kind !== 'unbound') {
        throw new CommandFailure(
          'PROJECT_ARCHIVE_IDENTITY_CONFLICT',
          `Catalog already owns projectId ${effectiveTargetProjectId} (${disposition.kind}).${willRemix ? ' Choose a fresh UUID.' : ' Pass --remix (or --project <new-id>) to unpack as a new project.'}`,
        );
      }
      if (hasLegacyProjectIdentity(rawDb, effectiveTargetProjectId)) {
        throw new CommandFailure(
          'PROJECT_ARCHIVE_IDENTITY_CONFLICT',
          `Catalog database already holds legacy project data for ${effectiveTargetProjectId}. Pass --remix (or --project <new-id>) to unpack as a new project.`,
        );
      }
    } finally {
      rawDb.close();
      checkCatalog.close();
    }
  }

  let unpacked;
  try {
    unpacked = await unpackProjectFolderArchive({
      archivePath: resolve(args[1]),
      targetProjectsRoot: resolve(flags.projectsRoot),
      ...(keyBase64 === undefined ? {} : { keyBase64 }),
      ...(flags.expectedArchiveDigest === undefined
        ? {}
        : { expectedArchiveDigestSha256: flags.expectedArchiveDigest }),
      ...(willRemix ? { remix: true, newProjectId: effectiveTargetProjectId } : {}),
      ...(flags.name === undefined ? {} : { newTitle: flags.name }),
    });
  } catch (error) {
    return mapArchiveError(error);
  }

  try {
    const opened = await openProjectFolder(unpacked.folder, unpacked.projectId, 'read-only');
    if (!opened.ok) {
      throw new CommandFailure(
        `PROJECT_FOLDER_${opened.code.toUpperCase().replaceAll('-', '_')}`,
        opened.message,
      );
    }
    let bindingValue;
    try {
      const captured = captureProjectFolderBinding(opened.value);
      if (!captured.ok) {
        throw new CommandFailure(
          `PROJECT_FOLDER_${captured.code.toUpperCase().replaceAll('-', '_')}`,
          captured.message,
        );
      }
      bindingValue = captured.value;
    } finally {
      await opened.value.close();
    }

    mkdirSync(dirname(catalogPath), { recursive: true });
    const catalog = new SqliteProjectFolderCatalog(catalogPath);
    try {
      const registration = catalog.register({
        projectId: unpacked.projectId,
        root: unpacked.folder,
        binding: bindingValue,
      });
      if (registration.kind !== 'registered') {
        throw new CommandFailure(
          'PROJECT_ARCHIVE_CATALOG_CONFLICT',
          `Catalog refused registration for unpacked project ${unpacked.projectId} (${registration.kind}).`,
        );
      }
    } finally {
      catalog.close();
    }
  } catch (error) {
    rmSync(unpacked.folder, { recursive: true, force: true });
    throw error;
  }

  const output = {
    kind: 'project-archive-unpacked',
    ...unpacked,
    catalogRegistered: true,
    catalogPath,
  };
  if (json) {
    emitJson(output);
  } else {
    logSuccess(
      `Unpacked project ${output.title} (${output.projectId}) to ${c(output.folder, 'bold')}.`,
    );
    logStep(
      'Verified entries',
      `${output.entryCount} entries, ${output.assetDigests.length} assets verified.`,
    );
  }
  return 0;
}
