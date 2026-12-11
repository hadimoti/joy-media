import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import {
  assertCanonicalSubtreeSafe,
  openProjectFolderDiscover,
  projectFolderName,
  readSavedProjectHeadFromDatabase,
  rewriteStagedProjectDatabaseIdentity,
  validateProjectFolderBoundaryPath,
  validateProjectFolderSegment,
  verifyCanonicalProjectIdPositions,
  withProjectFolderOperation,
} from '@joy-media/project-persistence/desktop';
import { buildManifest, sha256Hex, verifyManifest } from './manifest.js';
import type { ArchiveEntry, ArchiveManifest } from './manifest.js';
import { decryptArchive } from './encryption.js';
import type { EncryptedPayload } from './encryption.js';
import type {
  ArchiveBundle,
  ArchiveBundleEntry,
  ProjectArchiveEnvelope,
} from './archive-export.js';
import {
  ArchiveEntryNames,
  isPortableArchiveEntryName,
  normalizePortableArchivePath,
  resolveArchiveExtractionPath,
} from './archive-entry-path.js';
import {
  verifyProjectArchiveSnapshotIntegrity,
  type ProjectArchiveAssetDigest,
  type ProjectArchiveSnapshotIntegrity,
} from './integrity-verification.js';

/**
 * The "clear import boundary" the locked owner decision requires: verifies checksums,
 * snapshot integrity, and portable entry paths before extracting into an isolated staging
 * directory and atomically publishing a verified `.joyproj` project folder.
 */

export class ArchiveImportError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ArchiveImportError';
  }
}

export interface ImportedArchive {
  readonly manifest: ArchiveManifest;
  readonly entries: readonly ArchiveEntry[];
}

export interface InspectProjectArchiveOptions {
  readonly archivePath: string;
  readonly keyBase64?: string;
  readonly expectedArchiveDigestSha256?: string;
}

export interface InspectedProjectArchive {
  readonly archivePath: string;
  readonly archiveDigestSha256: string;
  readonly archiveBytes: number;
  readonly encrypted: boolean;
  readonly decrypted: boolean;
  readonly projectId: string;
  readonly title: string;
  readonly folderName: string;
  readonly revision: number;
  readonly headRevision: string | null;
  readonly savedVersionCount: number;
  readonly entryCount: number;
  readonly assetCount: number;
  readonly manifest: ArchiveManifest;
  readonly snapshotIntegrity: ProjectArchiveSnapshotIntegrity;
}

export interface UnpackProjectArchiveOptions {
  readonly archivePath: string;
  readonly targetProjectsRoot: string;
  readonly keyBase64?: string;
  readonly expectedArchiveDigestSha256?: string;
  readonly remix?: boolean;
  readonly newProjectId?: string;
  readonly newTitle?: string;
  readonly targetFolderName?: string;
}

export interface UnpackedProjectArchive {
  readonly projectId: string;
  readonly sourceProjectId: string;
  readonly title: string;
  readonly folder: string;
  readonly folderName: string;
  readonly remixed: boolean;
  readonly encrypted: boolean;
  readonly archiveDigestSha256: string;
  readonly revision: string | null;
  readonly entryCount: number;
  readonly assetDigests: readonly ProjectArchiveAssetDigest[];
}

const VALID_PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/u;
const SHA256_HEX = /^[0-9a-f]{64}$/iu;

function lstatIfExists(targetPath: string) {
  try {
    return lstatSync(targetPath);
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      return null;
    }
    throw error;
  }
}

function hasControlOrBidiChar(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0);
    if (
      code === undefined ||
      code < 0x20 ||
      code === 0x7f ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069)
    ) {
      return true;
    }
  }
  return false;
}

function ensureStagedParentDirs(stagingRoot: string, targetFilePath: string): void {
  const relDir = path.relative(stagingRoot, path.dirname(targetFilePath));
  if (relDir === '') {
    return;
  }
  if (relDir.startsWith('..') || path.isAbsolute(relDir)) {
    throw new ArchiveImportError(
      'ARCHIVE_ENTRY_NAME_INVALID',
      'Extracted parent path escaped staging root',
    );
  }
  let current = stagingRoot;
  for (const segment of relDir.split(path.sep).filter((item) => item.length > 0)) {
    current = path.join(current, segment);
    const stat = lstatIfExists(current);
    if (stat === null) {
      mkdirSync(current);
    } else if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new ArchiveImportError(
        'ARCHIVE_UNSAFE_PATH',
        `Archive extraction parent is a symlink or non-directory: ${segment}`,
      );
    }
  }
}

function writeFileExclusiveDurableSync(filePath: string, bytes: Uint8Array): void {
  const fd = openSync(filePath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  try {
    let offset = 0;
    while (offset < bytes.byteLength) {
      const written = writeSync(fd, bytes, offset, bytes.byteLength - offset, null);
      if (written <= 0) {
        throw new Error(`Short write while extracting ${filePath}`);
      }
      offset += written;
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function openImmutableSqliteReadOnly(dbPath: string): DatabaseSync {
  return new DatabaseSync(`${pathToFileURL(dbPath).href}?immutable=1`, { readOnly: true });
}

function loadAndVerifyArchiveEnvelope(
  options: InspectProjectArchiveOptions,
  requireDecrypted: boolean,
): {
  readonly inspected: InspectedProjectArchive;
  readonly entries: readonly ArchiveEntry[];
  readonly normalizedManifest: ArchiveManifest;
  readonly normalizedSnapshot: ProjectArchiveSnapshotIntegrity;
} {
  const resolvedArchivePath = path.resolve(options.archivePath);
  const archiveStat = lstatIfExists(resolvedArchivePath);
  if (archiveStat === null || archiveStat.isSymbolicLink() || !archiveStat.isFile()) {
    throw new ArchiveImportError(
      'ARCHIVE_NOT_FOUND',
      `Archive file is missing or unsafe: ${resolvedArchivePath}`,
    );
  }
  const archiveBytes = readFileSync(resolvedArchivePath);
  const archiveDigestSha256 = sha256Hex(archiveBytes);
  if (options.expectedArchiveDigestSha256 !== undefined) {
    const expected = options.expectedArchiveDigestSha256.trim().toLowerCase();
    if (!SHA256_HEX.test(expected) || expected !== archiveDigestSha256) {
      throw new ArchiveImportError(
        'ARCHIVE_DIGEST_MISMATCH',
        `Archive SHA-256 digest mismatch (expected ${options.expectedArchiveDigestSha256}, got ${archiveDigestSha256})`,
      );
    }
  }

  let envelope: ProjectArchiveEnvelope;
  try {
    envelope = JSON.parse(archiveBytes.toString('utf8')) as ProjectArchiveEnvelope;
  } catch {
    throw new ArchiveImportError('ARCHIVE_PAYLOAD_INVALID', 'Archive file is not valid JSON');
  }
  if (
    !isRecord(envelope) ||
    envelope.format !== 'joy-project-archive' ||
    envelope.formatVersion !== 1 ||
    typeof envelope.encrypted !== 'boolean' ||
    typeof envelope.payloadDigestSha256 !== 'string' ||
    !SHA256_HEX.test(envelope.payloadDigestSha256) ||
    !isRecord(envelope.manifest) ||
    !isArchiveManifestShape(envelope.manifest) ||
    !isRecord(envelope.snapshotIntegrity) ||
    !isSnapshotIntegrityShape(envelope.snapshotIntegrity) ||
    !isRecord(envelope.payload)
  ) {
    throw new ArchiveImportError(
      'ARCHIVE_PAYLOAD_INVALID',
      'Archive envelope is malformed or unsupported',
    );
  }

  const rawManifest = envelope.manifest as ArchiveManifest;
  const rawSnapshot = envelope.snapshotIntegrity as ProjectArchiveSnapshotIntegrity;

  // Validate normalized names on manifest & snapshot integrity upfront.
  const manifestNames = new ArchiveEntryNames();
  let hadBackslash = false;
  for (const manifestEntry of rawManifest.entries) {
    if (manifestEntry.name.includes('\\')) hadBackslash = true;
    let normalized: string;
    try {
      normalized = normalizePortableArchivePath(manifestEntry.name);
    } catch (error) {
      throw new ArchiveImportError(
        'ARCHIVE_ENTRY_NAME_INVALID',
        error instanceof Error ? error.message : 'Invalid archive manifest entry name',
      );
    }
    if (!manifestNames.add(normalized)) {
      throw new ArchiveImportError(
        'ARCHIVE_ENTRY_NAME_DUPLICATE',
        `Archive manifest contains duplicate or colliding entry name: ${normalized}`,
      );
    }
  }

  let rawEntriesInput: readonly ArchiveBundleEntry[] | null = null;
  let decrypted = false;

  if (envelope.encrypted) {
    const encryptedPayload = envelope.payload as unknown;
    if (
      !isRecord(encryptedPayload) ||
      typeof encryptedPayload.ciphertext !== 'string' ||
      typeof encryptedPayload.iv !== 'string' ||
      typeof encryptedPayload.authTag !== 'string'
    ) {
      throw new ArchiveImportError(
        'ARCHIVE_PAYLOAD_INVALID',
        'Encrypted archive payload is missing ciphertext, iv, or authTag',
      );
    }
    const expectedPayloadDigest = sha256Hex(
      Buffer.from(
        JSON.stringify({
          manifest: rawManifest,
          snapshotIntegrity: rawSnapshot,
          encrypted: {
            ciphertext: encryptedPayload.ciphertext,
            iv: encryptedPayload.iv,
            authTag: encryptedPayload.authTag,
          },
        }),
        'utf8',
      ),
    );
    if (expectedPayloadDigest !== envelope.payloadDigestSha256.toLowerCase()) {
      throw new ArchiveImportError(
        'ARCHIVE_CHECKSUM_MISMATCH',
        'Encrypted archive envelope payload digest mismatch',
      );
    }
    if (options.keyBase64 === undefined || options.keyBase64.trim().length === 0) {
      if (requireDecrypted) {
        throw new ArchiveImportError(
          'ARCHIVE_KEY_REQUIRED',
          'Encrypted archive requires a decryption key',
        );
      }
      const inspected: InspectedProjectArchive = {
        archivePath: resolvedArchivePath,
        archiveDigestSha256,
        archiveBytes: archiveBytes.byteLength,
        encrypted: true,
        decrypted: false,
        projectId: rawSnapshot.projectId,
        title: rawSnapshot.title,
        folderName: rawSnapshot.folderName,
        revision: rawSnapshot.revision,
        headRevision: rawSnapshot.headRevision ?? null,
        savedVersionCount: rawSnapshot.savedVersionCount,
        entryCount: rawManifest.entryCount,
        assetCount: rawSnapshot.assetDigests.length,
        manifest: rawManifest,
        snapshotIntegrity: rawSnapshot,
      };
      return {
        inspected,
        entries: [],
        normalizedManifest: rawManifest,
        normalizedSnapshot: rawSnapshot,
      };
    }

    const key = Buffer.from(options.keyBase64.trim(), 'base64');
    const plaintext = decryptArchive(
      {
        ciphertext: encryptedPayload.ciphertext,
        iv: encryptedPayload.iv,
        authTag: encryptedPayload.authTag,
      },
      key,
    );
    let inner: unknown;
    try {
      inner = JSON.parse(plaintext.toString('utf8'));
    } catch {
      throw new ArchiveImportError(
        'ARCHIVE_PAYLOAD_INVALID',
        'Decrypted archive payload is not valid JSON',
      );
    }
    if (
      !isRecord(inner) ||
      !Array.isArray(inner.entries) ||
      !isRecord(inner.manifest) ||
      !isRecord(inner.snapshotIntegrity)
    ) {
      throw new ArchiveImportError(
        'ARCHIVE_PAYLOAD_INVALID',
        'Decrypted archive payload does not have the expected structure',
      );
    }
    if (
      JSON.stringify(inner.manifest) !== JSON.stringify(rawManifest) ||
      JSON.stringify(inner.snapshotIntegrity) !== JSON.stringify(rawSnapshot)
    ) {
      throw new ArchiveImportError(
        'ARCHIVE_CHECKSUM_MISMATCH',
        'Decrypted archive metadata does not match outer envelope metadata',
      );
    }
    rawEntriesInput = inner.entries as readonly ArchiveBundleEntry[];
    decrypted = true;
  } else {
    const rawPayload = envelope.payload as unknown;
    if (!isRecord(rawPayload) || !Array.isArray(rawPayload.entries)) {
      throw new ArchiveImportError(
        'ARCHIVE_PAYLOAD_INVALID',
        'Unencrypted archive payload is missing entries array',
      );
    }
    const expectedPayloadDigest = sha256Hex(
      Buffer.from(
        JSON.stringify({
          manifest: rawManifest,
          snapshotIntegrity: rawSnapshot,
          entries: rawPayload.entries,
        }),
        'utf8',
      ),
    );
    if (expectedPayloadDigest !== envelope.payloadDigestSha256.toLowerCase()) {
      throw new ArchiveImportError('ARCHIVE_CHECKSUM_MISMATCH', 'Archive payload digest mismatch');
    }
    rawEntriesInput = rawPayload.entries as readonly ArchiveBundleEntry[];
    decrypted = true;
  }

  const rawEntries: ArchiveEntry[] = [];
  const normalizedEntries: ArchiveEntry[] = [];
  const entryNames = new ArchiveEntryNames();
  for (const item of rawEntriesInput) {
    if (!isRecord(item) || typeof item.name !== 'string' || typeof item.bytesBase64 !== 'string') {
      throw new ArchiveImportError('ARCHIVE_PAYLOAD_INVALID', 'Archive contains a malformed entry');
    }
    if (item.name.includes('\\')) hadBackslash = true;
    let normalizedName: string;
    try {
      normalizedName = normalizePortableArchivePath(item.name);
    } catch (error) {
      throw new ArchiveImportError(
        'ARCHIVE_ENTRY_NAME_INVALID',
        error instanceof Error ? error.message : `Non-portable archive entry name: ${item.name}`,
      );
    }
    if (!entryNames.add(normalizedName)) {
      throw new ArchiveImportError(
        'ARCHIVE_ENTRY_NAME_DUPLICATE',
        `Archive contains duplicate or colliding entry name: ${normalizedName}`,
      );
    }
    const bytes = Buffer.from(item.bytesBase64, 'base64');
    rawEntries.push({ name: item.name, bytes });
    normalizedEntries.push({ name: normalizedName, bytes });
  }

  const rawManifestCheck = verifyManifest(rawEntries, rawManifest);
  if (!rawManifestCheck.ok) {
    throw new ArchiveImportError(
      'ARCHIVE_CHECKSUM_MISMATCH',
      `Archive failed manifest verification: ${rawManifestCheck.reason}`,
    );
  }

  let normalizedManifest: ArchiveManifest = rawManifest;
  let normalizedSnapshot: ProjectArchiveSnapshotIntegrity = rawSnapshot;
  if (
    hadBackslash ||
    rawSnapshot.projectSqliteEntry.includes('\\') ||
    rawSnapshot.anchorSqliteEntry.includes('\\') ||
    rawSnapshot.assetDigests.some((asset) => asset.entryName.includes('\\'))
  ) {
    normalizedManifest = buildManifest(normalizedEntries, () => rawManifest.createdAt);
    try {
      normalizedSnapshot = {
        ...rawSnapshot,
        projectSqliteEntry: normalizePortableArchivePath(rawSnapshot.projectSqliteEntry),
        anchorSqliteEntry: normalizePortableArchivePath(rawSnapshot.anchorSqliteEntry),
        assetDigests: rawSnapshot.assetDigests.map((asset) => ({
          ...asset,
          entryName: normalizePortableArchivePath(asset.entryName),
        })),
      };
    } catch (error) {
      throw new ArchiveImportError(
        'ARCHIVE_ENTRY_NAME_INVALID',
        error instanceof Error ? error.message : 'Invalid snapshot integrity path',
      );
    }
  }

  const snapshotCheck = verifyProjectArchiveSnapshotIntegrity(
    normalizedEntries,
    normalizedManifest,
    normalizedSnapshot,
  );
  if (!snapshotCheck.ok) {
    throw new ArchiveImportError(
      'ARCHIVE_CHECKSUM_MISMATCH',
      `Archive snapshot integrity check failed: ${snapshotCheck.issues.join('; ')}`,
    );
  }

  const inspected: InspectedProjectArchive = {
    archivePath: resolvedArchivePath,
    archiveDigestSha256,
    archiveBytes: archiveBytes.byteLength,
    encrypted: envelope.encrypted,
    decrypted,
    projectId: normalizedSnapshot.projectId,
    title: normalizedSnapshot.title,
    folderName: normalizedSnapshot.folderName,
    revision: normalizedSnapshot.revision,
    headRevision: normalizedSnapshot.headRevision ?? null,
    savedVersionCount: normalizedSnapshot.savedVersionCount,
    entryCount: normalizedEntries.length,
    assetCount: normalizedSnapshot.assetDigests.length,
    manifest: normalizedManifest,
    snapshotIntegrity: normalizedSnapshot,
  };

  return {
    inspected,
    entries: normalizedEntries,
    normalizedManifest,
    normalizedSnapshot,
  };
}

export function importOwnerArchive(
  encrypted: EncryptedPayload,
  keyBase64: string,
): ImportedArchive {
  // Buffer.from(str, 'base64') never throws for a malformed string (it decodes leniently) —
  // an invalid key surfaces as a normal ArchiveEncryptionError('DECRYPTION_FAILED') from
  // decryptArchive below, via the wrong key length or a failed GCM auth-tag check.
  const key = Buffer.from(keyBase64, 'base64');
  const plaintext = decryptArchive(encrypted, key); // throws ArchiveEncryptionError on its own

  let bundle: ArchiveBundle;
  try {
    bundle = JSON.parse(plaintext.toString('utf8')) as ArchiveBundle;
  } catch {
    throw new ArchiveImportError('ARCHIVE_PAYLOAD_INVALID', 'decrypted archive is not valid JSON');
  }
  if (!isRecord(bundle) || !Array.isArray(bundle.entries) || !isRecord(bundle.manifest)) {
    throw new ArchiveImportError(
      'ARCHIVE_PAYLOAD_INVALID',
      'decrypted archive does not have the expected {manifest, entries} shape',
    );
  }

  if (!isArchiveManifestShape(bundle.manifest)) {
    throw new ArchiveImportError(
      'ARCHIVE_PAYLOAD_INVALID',
      'decrypted archive manifest has an invalid shape',
    );
  }

  const entries: ArchiveEntry[] = [];
  const names = new ArchiveEntryNames();
  for (const entry of bundle.entries) {
    if (
      !isRecord(entry) ||
      typeof entry.name !== 'string' ||
      typeof entry.bytesBase64 !== 'string'
    ) {
      throw new ArchiveImportError(
        'ARCHIVE_PAYLOAD_INVALID',
        'decrypted archive contains an invalid entry shape',
      );
    }
    if (!isPortableArchiveEntryName(entry.name)) {
      throw new ArchiveImportError(
        'ARCHIVE_ENTRY_NAME_INVALID',
        'decrypted archive contains an entry name that is not portable across Windows and Linux',
      );
    }
    if (!names.add(entry.name)) {
      throw new ArchiveImportError(
        'ARCHIVE_ENTRY_NAME_DUPLICATE',
        'decrypted archive contains duplicate entry names',
      );
    }
    entries.push({ name: entry.name, bytes: Buffer.from(entry.bytesBase64, 'base64') });
  }

  const verification = verifyManifest(entries, bundle.manifest as ArchiveManifest);
  if (!verification.ok) {
    throw new ArchiveImportError(
      'ARCHIVE_CHECKSUM_MISMATCH',
      `archive failed integrity verification: ${verification.reason}`,
    );
  }

  return { manifest: bundle.manifest, entries };
}

/** Inspects a `.joyarchive` bundle and verifies its digest, manifest, and snapshot integrity before unpacking. */
export function inspectProjectFolderArchive(
  options: InspectProjectArchiveOptions,
): InspectedProjectArchive {
  return loadAndVerifyArchiveEnvelope(options, false).inspected;
}

/**
 * Verifies a `.joyarchive` bundle (checksums, optional decryption, path safety, SQLite snapshot integrity),
 * extracts it into an isolated staging directory inside `targetProjectsRoot`, and atomically publishes
 * either an exact portable copy or a remixed project with a fresh `projectId`. Fails closed leaving zero
 * partial files at the target destination on any error.
 */
export async function unpackProjectFolderArchive(
  options: UnpackProjectArchiveOptions,
): Promise<UnpackedProjectArchive> {
  const rootBoundary = validateProjectFolderBoundaryPath(
    options.targetProjectsRoot,
    options.targetProjectsRoot,
    {
      allowRootSelf: true,
      requireExists: true,
      requireJoyprojSuffix: false,
    },
  );
  if (!rootBoundary.ok) {
    throw new ArchiveImportError('ARCHIVE_UNSAFE_PATH', rootBoundary.message);
  }
  const targetRootCanonical = rootBoundary.value.canonicalPath;

  const { inspected, entries, normalizedManifest, normalizedSnapshot } =
    loadAndVerifyArchiveEnvelope(
      {
        archivePath: options.archivePath,
        ...(options.keyBase64 === undefined ? {} : { keyBase64: options.keyBase64 }),
        ...(options.expectedArchiveDigestSha256 === undefined
          ? {}
          : { expectedArchiveDigestSha256: options.expectedArchiveDigestSha256 }),
      },
      true,
    );

  const sourceProjectId = normalizedSnapshot.projectId;
  const remix = options.remix === true || options.newProjectId !== undefined;
  const targetProjectId = remix ? (options.newProjectId ?? randomUUID()) : sourceProjectId;
  if (
    !VALID_PROJECT_ID.test(targetProjectId) ||
    targetProjectId.includes('..') ||
    hasControlOrBidiChar(targetProjectId)
  ) {
    throw new ArchiveImportError('ARCHIVE_IDENTITY_INVALID', 'Invalid target project ID');
  }
  if (remix && targetProjectId === sourceProjectId) {
    throw new ArchiveImportError(
      'ARCHIVE_IDENTITY_INVALID',
      'Remix unpack requires a fresh distinct projectId',
    );
  }

  const rawTitle =
    options.newTitle !== undefined
      ? options.newTitle.trim()
      : remix
        ? `${normalizedSnapshot.title} (Copy)`
        : normalizedSnapshot.title;
  if (rawTitle.length === 0 || hasControlOrBidiChar(rawTitle)) {
    throw new ArchiveImportError('ARCHIVE_IDENTITY_INVALID', 'Target project title is invalid');
  }
  const targetTitle = rawTitle;

  const destFolderName =
    options.targetFolderName ?? projectFolderName(targetTitle, targetProjectId);
  if (!validateProjectFolderSegment(destFolderName) || !destFolderName.endsWith('.joyproj')) {
    throw new ArchiveImportError(
      'ARCHIVE_ENTRY_NAME_INVALID',
      `Invalid target .joyproj folder name: ${destFolderName}`,
    );
  }
  const destBoundary = validateProjectFolderBoundaryPath(
    path.join(targetRootCanonical, destFolderName),
    targetRootCanonical,
    {
      requireExists: false,
      requireJoyprojSuffix: true,
    },
  );
  if (!destBoundary.ok) {
    throw new ArchiveImportError('ARCHIVE_UNSAFE_PATH', destBoundary.message);
  }
  const destinationCanonical = destBoundary.value.canonicalPath;
  if (lstatIfExists(destinationCanonical) !== null) {
    throw new ArchiveImportError(
      'ARCHIVE_DESTINATION_EXISTS',
      `Destination project folder already exists: ${destinationCanonical}`,
    );
  }

  const manifestEntryByName = new Map(normalizedManifest.entries.map((item) => [item.name, item]));
  const stageParent = mkdtempSync(path.join(targetRootCanonical, '.joy-archive-unpack-'));
  const stageDir = path.join(stageParent, destFolderName);
  mkdirSync(stageDir);
  let resultingRevision: string | null = inspected.headRevision;
  try {
    for (const entry of entries) {
      const expectedManifestEntry = manifestEntryByName.get(entry.name);
      if (!expectedManifestEntry) {
        throw new ArchiveImportError(
          'ARCHIVE_CHECKSUM_MISMATCH',
          `Archive entry missing from manifest: ${entry.name}`,
        );
      }
      const targetPath = resolveArchiveExtractionPath(stageDir, entry.name);
      ensureStagedParentDirs(stageDir, targetPath);
      writeFileExclusiveDurableSync(targetPath, entry.bytes);
      const readbackBytes = readFileSync(targetPath);
      if (
        readbackBytes.byteLength !== expectedManifestEntry.byteLength ||
        sha256Hex(readbackBytes) !== expectedManifestEntry.sha256
      ) {
        throw new ArchiveImportError(
          'ARCHIVE_CHECKSUM_MISMATCH',
          `Readback verification failed after extracting ${entry.name}`,
        );
      }
    }

    const cacheDir = path.join(stageDir, 'cache');
    const cacheStat = lstatIfExists(cacheDir);
    if (cacheStat === null) {
      mkdirSync(cacheDir);
    } else if (cacheStat.isSymbolicLink() || !cacheStat.isDirectory()) {
      throw new ArchiveImportError('ARCHIVE_UNSAFE_PATH', 'Staged cache directory is invalid');
    }

    const stagedProjectDb = path.join(stageDir, 'project.sqlite');
    const stagedAnchorDb = path.join(stageDir, 'assets', '.anchor.sqlite');
    for (const dbPath of [stagedProjectDb, stagedAnchorDb]) {
      const db = openImmutableSqliteReadOnly(dbPath);
      try {
        const check = db.prepare('PRAGMA quick_check').get() as
          { readonly quick_check?: string } | undefined;
        if (check?.quick_check !== 'ok') {
          throw new ArchiveImportError(
            'ARCHIVE_PAYLOAD_INVALID',
            `Staged SQLite integrity check failed: ${dbPath}`,
          );
        }
      } finally {
        db.close();
      }
    }

    if (targetProjectId !== sourceProjectId || targetTitle !== normalizedSnapshot.title) {
      const rewritten = rewriteStagedProjectDatabaseIdentity(
        stagedProjectDb,
        sourceProjectId,
        targetProjectId,
        targetTitle,
      );
      resultingRevision = rewritten.revision;
    }

    const subtreeSafe = assertCanonicalSubtreeSafe(stageDir);
    if (!subtreeSafe.ok) {
      throw new ArchiveImportError('ARCHIVE_UNSAFE_PATH', subtreeSafe.message);
    }
    const reopened = await openProjectFolderDiscover(stageDir, 'read-only');
    if (!reopened.ok) {
      throw new ArchiveImportError('ARCHIVE_PAYLOAD_INVALID', reopened.message);
    }
    try {
      if (reopened.value.projectId !== targetProjectId) {
        throw new ArchiveImportError(
          'ARCHIVE_IDENTITY_INVALID',
          `Unpacked project UUID (${reopened.value.projectId}) does not match expected target UUID (${targetProjectId})`,
        );
      }
      const headCheck = await withProjectFolderOperation(
        reopened.value,
        targetProjectId,
        false,
        (db) => readSavedProjectHeadFromDatabase(db, targetProjectId),
      );
      if (!headCheck.ok) {
        throw new ArchiveImportError('ARCHIVE_PAYLOAD_INVALID', headCheck.message);
      }
      if (headCheck.value !== undefined) {
        const canonicalIdCheck = verifyCanonicalProjectIdPositions(
          headCheck.value.bundle,
          targetProjectId,
        );
        if (!canonicalIdCheck.ok) {
          throw new ArchiveImportError('ARCHIVE_IDENTITY_INVALID', canonicalIdCheck.message);
        }
      }
    } finally {
      await reopened.value.close();
    }

    if (lstatIfExists(destinationCanonical) !== null) {
      throw new ArchiveImportError(
        'ARCHIVE_DESTINATION_EXISTS',
        `Destination project folder already exists: ${destinationCanonical}`,
      );
    }
    renameSync(stageDir, destinationCanonical);
  } finally {
    rmSync(stageParent, { recursive: true, force: true });
  }

  return {
    projectId: targetProjectId,
    sourceProjectId,
    title: targetTitle,
    folder: destinationCanonical,
    folderName: destFolderName,
    remixed: targetProjectId !== sourceProjectId,
    encrypted: inspected.encrypted,
    archiveDigestSha256: inspected.archiveDigestSha256,
    revision: resultingRevision,
    entryCount: entries.length,
    assetDigests: normalizedSnapshot.assetDigests,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isArchiveManifestShape(value: Record<string, unknown>): boolean {
  return (
    value.formatVersion === 1 &&
    typeof value.createdAt === 'string' &&
    Number.isInteger(value.entryCount) &&
    Number.isInteger(value.totalByteLength) &&
    typeof value.manifestChecksum === 'string' &&
    Array.isArray(value.entries) &&
    value.entries.every(
      (entry) =>
        isRecord(entry) &&
        typeof entry.name === 'string' &&
        typeof entry.sha256 === 'string' &&
        Number.isInteger(entry.byteLength),
    )
  );
}

function isSnapshotIntegrityShape(value: Record<string, unknown>): boolean {
  return (
    value.formatVersion === 1 &&
    typeof value.projectId === 'string' &&
    typeof value.title === 'string' &&
    typeof value.folderName === 'string' &&
    Number.isInteger(value.revision) &&
    typeof value.projectSqliteEntry === 'string' &&
    typeof value.projectSqliteSha256 === 'string' &&
    typeof value.anchorSqliteEntry === 'string' &&
    typeof value.anchorSqliteSha256 === 'string' &&
    Number.isInteger(value.savedVersionCount) &&
    Number.isInteger(value.expectedEntryCount) &&
    Array.isArray(value.assetDigests) &&
    value.assetDigests.every(
      (asset) =>
        isRecord(asset) &&
        typeof asset.assetId === 'string' &&
        typeof asset.entryName === 'string' &&
        typeof asset.sha256 === 'string' &&
        Number.isInteger(asset.byteLength),
    )
  );
}
