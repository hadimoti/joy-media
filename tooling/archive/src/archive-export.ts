import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  fsyncSync,
  lstatSync,
  openSync,
  readdirSync,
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
  validateProjectFolderBoundaryPath,
} from '@joy-media/project-persistence/desktop';
import { buildManifest, sha256Hex } from './manifest.js';
import type { ArchiveEntry, ArchiveManifest } from './manifest.js';
import { encryptArchive, generateArchiveKey } from './encryption.js';
import type { EncryptedPayload } from './encryption.js';
import {
  ArchiveEntryNames,
  isPortableArchiveEntryName,
  isPortableArchivePathSegment,
  normalizePortableArchivePath,
} from './archive-entry-path.js';
import {
  verifyProjectArchiveSnapshotIntegrity,
  type ProjectArchiveAssetDigest,
  type ProjectArchiveSnapshotIntegrity,
} from './integrity-verification.js';

/**
 * Encrypted, checksummed export of one owner's hosted/browser data (JOY Media desktop
 * migration, wave 6), plus portable self-contained `.joyproj` archive packing (PORT-03-T3).
 */

export interface ArchiveProjectRecord {
  readonly id: string;
  readonly document: unknown;
}

export interface ArchiveMediaAsset {
  readonly id: string;
  readonly displayName: string;
  readonly bytes: Uint8Array;
}

export interface ProjectArchiveSource {
  listProjects(ownerId: string): Promise<readonly ArchiveProjectRecord[]>;
  listMediaAssets(projectId: string): Promise<readonly ArchiveMediaAsset[]>;
}

export interface ArchiveExportResult {
  readonly manifest: ArchiveManifest;
  readonly encrypted: EncryptedPayload;
  /** Base64. Returned to the caller exactly once — never persisted or logged by this module. */
  readonly keyBase64: string;
}

export interface ArchiveBundleEntry {
  readonly name: string;
  readonly bytesBase64: string;
}

export interface ArchiveBundle {
  readonly manifest: ArchiveManifest;
  readonly entries: readonly ArchiveBundleEntry[];
}

export interface ProjectArchiveEnvelope {
  readonly format: 'joy-project-archive';
  readonly formatVersion: 1;
  readonly encrypted: boolean;
  readonly createdAt: string;
  readonly manifest: ArchiveManifest;
  readonly snapshotIntegrity: ProjectArchiveSnapshotIntegrity;
  readonly payloadDigestSha256: string;
  readonly payload: { readonly entries: readonly ArchiveBundleEntry[] } | EncryptedPayload;
}

export interface PackProjectFolderArchiveOptions {
  readonly projectFolder: string;
  readonly projectsRoot?: string;
  readonly archivePath: string;
  readonly encrypt?: boolean;
  readonly overwrite?: boolean;
  readonly now?: () => string;
}

export interface PackedProjectFolderArchive {
  readonly projectId: string;
  readonly title: string;
  readonly folderName: string;
  readonly revision: number;
  readonly headRevision: string | null;
  readonly archivePath: string;
  readonly archiveDigestSha256: string;
  readonly archiveBytes: number;
  readonly encrypted: boolean;
  /** Base64 key returned once when `encrypt: true`; never persisted or logged by this module. */
  readonly keyBase64?: string;
  readonly manifest: ArchiveManifest;
  readonly snapshotIntegrity: ProjectArchiveSnapshotIntegrity;
  readonly savedVersionCount: number;
}

export type ArchiveExportErrorCode =
  | 'ARCHIVE_ENTRY_NAME_INVALID'
  | 'ARCHIVE_ENTRY_NAME_DUPLICATE'
  | 'ARCHIVE_PROJECT_INVALID'
  | 'ARCHIVE_PROJECT_BUSY'
  | 'ARCHIVE_SOURCE_DAMAGED'
  | 'ARCHIVE_DESTINATION_EXISTS';

export class ArchiveExportError extends Error {
  constructor(
    readonly code: ArchiveExportErrorCode,
    customMessage?: string,
  ) {
    super(
      customMessage ??
        (code === 'ARCHIVE_ENTRY_NAME_INVALID'
          ? 'archive contains an entry name that is not portable across Windows and Linux'
          : code === 'ARCHIVE_ENTRY_NAME_DUPLICATE'
            ? 'archive contains duplicate entry names'
            : code),
    );
    this.name = 'ArchiveExportError';
  }
}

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

function hasActiveSqliteSidecar(dbPath: string): boolean {
  return (
    lstatIfExists(`${dbPath}-wal`) !== null ||
    lstatIfExists(`${dbPath}-shm`) !== null ||
    lstatIfExists(`${dbPath}-journal`) !== null
  );
}

function openImmutableSqliteReadOnly(dbPath: string): DatabaseSync {
  const immutableUrl = `${pathToFileURL(dbPath).href}?immutable=1`;
  return new DatabaseSync(immutableUrl, { readOnly: true });
}

function parseNumericRevision(headRevision: string | null, savedVersionCount: number): number {
  if (headRevision !== null) {
    const exactMatch = /^revision-(\d+)$/u.exec(headRevision.trim());
    if (exactMatch?.[1]) {
      return Number.parseInt(exactMatch[1], 10);
    }
  }
  return savedVersionCount;
}

function writeFileDurableSync(filePath: string, bytes: Uint8Array): void {
  const fd = openSync(filePath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  try {
    let offset = 0;
    while (offset < bytes.byteLength) {
      const written = writeSync(fd, bytes, offset, bytes.byteLength - offset, null);
      if (written <= 0) {
        throw new Error(`Short write while writing ${filePath}`);
      }
      offset += written;
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export async function exportOwnerArchive(
  ownerId: string,
  source: ProjectArchiveSource,
  now?: () => string,
): Promise<ArchiveExportResult> {
  const entries: ArchiveEntry[] = [];
  const names = new ArchiveEntryNames();
  const addEntry = (entry: ArchiveEntry) => {
    if (!isPortableArchiveEntryName(entry.name))
      throw new ArchiveExportError('ARCHIVE_ENTRY_NAME_INVALID');
    if (!names.add(entry.name)) throw new ArchiveExportError('ARCHIVE_ENTRY_NAME_DUPLICATE');
    entries.push(entry);
  };
  for (const project of await source.listProjects(ownerId)) {
    if (!isPortableArchivePathSegment(project.id))
      throw new ArchiveExportError('ARCHIVE_ENTRY_NAME_INVALID');
    addEntry({
      name: `projects/${project.id}.json`,
      bytes: Buffer.from(JSON.stringify(project.document), 'utf8'),
    });
    for (const asset of await source.listMediaAssets(project.id)) {
      if (!isPortableArchivePathSegment(asset.id))
        throw new ArchiveExportError('ARCHIVE_ENTRY_NAME_INVALID');
      addEntry({
        name: `media/${project.id}/${asset.id}-${sanitizeFileNameSegment(asset.displayName)}`,
        // Capture each source buffer when observed. Later awaited source reads must not be able
        // to mutate an earlier entry before its manifest checksum is calculated.
        bytes: Buffer.from(asset.bytes),
      });
    }
  }

  const manifest = now === undefined ? buildManifest(entries) : buildManifest(entries, now);
  const bundle: ArchiveBundle = {
    manifest,
    entries: entries.map((entry) => ({
      name: entry.name,
      bytesBase64: Buffer.from(entry.bytes).toString('base64'),
    })),
  };
  const plaintext = Buffer.from(JSON.stringify(bundle), 'utf8');
  const key = generateArchiveKey();
  const encrypted = encryptArchive(plaintext, key);
  return { manifest, encrypted, keyBase64: key.toString('base64') };
}

/**
 * Packs a closed, verified `.joyproj` folder into a self-contained portable `.joyarchive` bundle
 * with per-entry SHA-256 checksums, SQLite snapshot integrity, and optional AES-256-GCM encryption.
 */
export async function packProjectFolderArchive(
  options: PackProjectFolderArchiveOptions,
): Promise<PackedProjectFolderArchive> {
  if (options.archivePath.trim().length === 0 || /[\\/]$/u.test(options.archivePath)) {
    throw new ArchiveExportError(
      'ARCHIVE_ENTRY_NAME_INVALID',
      'Archive output path must be a valid file path',
    );
  }
  const archivePathResolved = path.resolve(options.archivePath);
  const archiveParentBoundary = validateProjectFolderBoundaryPath(
    path.dirname(archivePathResolved),
    path.dirname(archivePathResolved),
    {
      allowRootSelf: true,
      requireExists: true,
      requireJoyprojSuffix: false,
    },
  );
  if (!archiveParentBoundary.ok) {
    throw new ArchiveExportError('ARCHIVE_ENTRY_NAME_INVALID', archiveParentBoundary.message);
  }
  if (!isPortableArchivePathSegment(path.basename(archivePathResolved))) {
    throw new ArchiveExportError('ARCHIVE_ENTRY_NAME_INVALID', 'Invalid archive file name');
  }
  const canonicalArchivePath = path.join(
    archiveParentBoundary.value.canonicalPath,
    path.basename(archivePathResolved),
  );
  const existingArchiveStat = lstatIfExists(canonicalArchivePath);
  if (existingArchiveStat !== null) {
    if (existingArchiveStat.isSymbolicLink() || existingArchiveStat.isDirectory()) {
      throw new ArchiveExportError(
        'ARCHIVE_ENTRY_NAME_INVALID',
        'Archive output path collides with a symlink or directory',
      );
    }
    if (!options.overwrite) {
      throw new ArchiveExportError(
        'ARCHIVE_DESTINATION_EXISTS',
        `Archive destination already exists: ${canonicalArchivePath}`,
      );
    }
  }

  const effectiveProjectsRoot =
    options.projectsRoot ?? path.dirname(path.resolve(options.projectFolder));
  const folderBoundary = validateProjectFolderBoundaryPath(
    options.projectFolder,
    effectiveProjectsRoot,
    {
      requireExists: true,
      requireNoNestedSymlinks: true,
      requireJoyprojSuffix: true,
    },
  );
  if (!folderBoundary.ok) {
    throw new ArchiveExportError('ARCHIVE_PROJECT_INVALID', folderBoundary.message);
  }
  const sourceCanonical = folderBoundary.value.canonicalPath;
  const subtreeSafe = assertCanonicalSubtreeSafe(sourceCanonical);
  if (!subtreeSafe.ok) {
    throw new ArchiveExportError('ARCHIVE_PROJECT_INVALID', subtreeSafe.message);
  }

  const projectDbPath = path.join(sourceCanonical, 'project.sqlite');
  const anchorDbPath = path.join(sourceCanonical, 'assets', '.anchor.sqlite');
  if (hasActiveSqliteSidecar(projectDbPath) || hasActiveSqliteSidecar(anchorDbPath)) {
    throw new ArchiveExportError(
      'ARCHIVE_PROJECT_BUSY',
      'Project has active SQLite WAL/SHM/journal sidecars; close and checkpoint the project before archiving',
    );
  }

  const opened = await openProjectFolderDiscover(sourceCanonical, 'read-only');
  if (!opened.ok) {
    throw new ArchiveExportError('ARCHIVE_PROJECT_INVALID', opened.message);
  }
  const folderProjectId = opened.value.projectId;
  await opened.value.close();
  const folderName = path.basename(sourceCanonical);

  let title = folderName.replace(/\.joyproj$/iu, '').replace(/-[0-9a-f]{16}$/iu, '');
  let headRevision: string | null = null;
  let savedVersionCount = 0;
  const assetDigests: ProjectArchiveAssetDigest[] = [];

  const anchorDb = openImmutableSqliteReadOnly(anchorDbPath);
  try {
    const anchorCheck = anchorDb.prepare('PRAGMA quick_check').get() as
      { readonly quick_check?: string } | undefined;
    if (anchorCheck?.quick_check !== 'ok') {
      throw new ArchiveExportError('ARCHIVE_SOURCE_DAMAGED', 'Anchor database failed quick_check');
    }
  } finally {
    anchorDb.close();
  }

  const projectDb = openImmutableSqliteReadOnly(projectDbPath);
  try {
    const dbCheck = projectDb.prepare('PRAGMA quick_check').get() as
      { readonly quick_check?: string } | undefined;
    if (dbCheck?.quick_check !== 'ok') {
      throw new ArchiveExportError('ARCHIVE_SOURCE_DAMAGED', 'Project database failed quick_check');
    }
    const metaRow = projectDb
      .prepare('SELECT project_id FROM joy_folder_metadata LIMIT 1')
      .get() as { readonly project_id?: string } | undefined;
    if (metaRow?.project_id !== folderProjectId) {
      throw new ArchiveExportError('ARCHIVE_SOURCE_DAMAGED', 'Project metadata UUID mismatch');
    }

    let resolvedTitleFromDb = false;
    const hasProfile =
      projectDb
        .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'joy_folder_profile'")
        .get() !== undefined;
    if (hasProfile) {
      const profileRow = projectDb
        .prepare('SELECT display_name FROM joy_folder_profile WHERE project_id = ?')
        .get(folderProjectId) as { readonly display_name?: string } | undefined;
      if (profileRow?.display_name && profileRow.display_name.trim().length > 0) {
        title = profileRow.display_name;
        resolvedTitleFromDb = true;
      }
    }

    const hasHeads =
      projectDb
        .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'project_heads'")
        .get() !== undefined;
    if (hasHeads) {
      const headRow = projectDb
        .prepare('SELECT revision, bundle_json FROM project_heads WHERE project_id = ?')
        .get(folderProjectId) as
        { readonly revision?: string; readonly bundle_json?: string } | undefined;
      if (typeof headRow?.revision === 'string') {
        headRevision = headRow.revision;
      }
      if (!resolvedTitleFromDb && typeof headRow?.bundle_json === 'string') {
        try {
          const parsedBundle = JSON.parse(headRow.bundle_json) as {
            visual?: { title?: unknown };
          };
          if (
            typeof parsedBundle?.visual?.title === 'string' &&
            parsedBundle.visual.title.trim().length > 0
          ) {
            title = parsedBundle.visual.title;
            resolvedTitleFromDb = true;
          }
        } catch {
          // Ignore malformed optional bundle title and keep folder title fallback.
        }
      }
    }

    const hasSavedVersions =
      projectDb
        .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'joy_saved_versions'")
        .get() !== undefined;
    if (hasSavedVersions) {
      const countRow = projectDb
        .prepare('SELECT COUNT(*) AS count FROM joy_saved_versions WHERE project_id = ?')
        .get(folderProjectId) as { readonly count?: number } | undefined;
      savedVersionCount = countRow?.count ?? 0;
    }

    const assetRows = projectDb
      .prepare(
        'SELECT asset_id, sha256, bytes, relative_path FROM joy_folder_assets ORDER BY asset_id ASC',
      )
      .all() as Array<{
      readonly asset_id: string;
      readonly sha256: string;
      readonly bytes: number;
      readonly relative_path: string;
    }>;

    for (const row of assetRows) {
      const expectedRelative = `assets/${row.sha256}.bin`;
      if (row.relative_path !== expectedRelative) {
        throw new ArchiveExportError(
          'ARCHIVE_SOURCE_DAMAGED',
          `Asset ${row.asset_id} relative_path does not match canonical assets/${row.sha256}.bin`,
        );
      }
      const assetFilePath = path.join(sourceCanonical, 'assets', `${row.sha256}.bin`);
      const stat = lstatIfExists(assetFilePath);
      if (stat === null || stat.isSymbolicLink() || !stat.isFile()) {
        throw new ArchiveExportError(
          'ARCHIVE_SOURCE_DAMAGED',
          `Missing or unsafe owned asset file: ${expectedRelative}`,
        );
      }
      const bytes = readFileSync(assetFilePath);
      if (bytes.byteLength !== row.bytes || sha256Hex(bytes) !== row.sha256) {
        throw new ArchiveExportError(
          'ARCHIVE_SOURCE_DAMAGED',
          `Asset checksum or size mismatch for ${expectedRelative}`,
        );
      }
      assetDigests.push({
        assetId: row.asset_id,
        entryName: expectedRelative,
        sha256: row.sha256,
        byteLength: row.bytes,
      });
    }
  } finally {
    projectDb.close();
  }

  const entries: ArchiveEntry[] = [];
  const names = new ArchiveEntryNames();
  const collectDir = (dirPath: string, relPrefix: string) => {
    const dirEntries = readdirSync(dirPath, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const entry of dirEntries) {
      if (relPrefix === '' && entry.name === 'cache') {
        continue;
      }
      if (relPrefix === 'assets' && entry.name.startsWith('.import-')) {
        continue;
      }
      const childPath = path.join(dirPath, entry.name);
      const relRaw = relPrefix === '' ? entry.name : `${relPrefix}/${entry.name}`;
      let normalizedName: string;
      try {
        normalizedName = normalizePortableArchivePath(relRaw);
      } catch (error) {
        throw new ArchiveExportError(
          'ARCHIVE_ENTRY_NAME_INVALID',
          error instanceof Error ? error.message : 'Non-portable entry name in project folder',
        );
      }
      const stat = lstatSync(childPath);
      if (stat.isSymbolicLink() || entry.isSymbolicLink()) {
        throw new ArchiveExportError(
          'ARCHIVE_ENTRY_NAME_INVALID',
          `Refusing symlink inside project folder: ${normalizedName}`,
        );
      }
      if (stat.isDirectory()) {
        collectDir(childPath, normalizedName);
      } else if (stat.isFile()) {
        if (!names.add(normalizedName)) {
          throw new ArchiveExportError(
            'ARCHIVE_ENTRY_NAME_DUPLICATE',
            `Duplicate or case-colliding archive entry name: ${normalizedName}`,
          );
        }
        entries.push({
          name: normalizedName,
          bytes: Buffer.from(readFileSync(childPath)),
        });
      } else {
        throw new ArchiveExportError(
          'ARCHIVE_ENTRY_NAME_INVALID',
          `Unsupported file type in project folder: ${normalizedName}`,
        );
      }
    }
  };
  collectDir(sourceCanonical, '');

  const projectEntry = entries.find((item) => item.name === 'project.sqlite');
  const anchorEntry = entries.find((item) => item.name === 'assets/.anchor.sqlite');
  if (!projectEntry || !anchorEntry) {
    throw new ArchiveExportError(
      'ARCHIVE_SOURCE_DAMAGED',
      'Project folder is missing project.sqlite or assets/.anchor.sqlite',
    );
  }

  const nowFn = options.now ?? (() => new Date().toISOString());
  const manifest = buildManifest(entries, nowFn);
  const revision = parseNumericRevision(headRevision, savedVersionCount);
  const snapshotIntegrity: ProjectArchiveSnapshotIntegrity = {
    formatVersion: 1,
    projectId: folderProjectId,
    title,
    folderName,
    revision,
    headRevision,
    projectSqliteEntry: 'project.sqlite',
    projectSqliteSha256: sha256Hex(projectEntry.bytes),
    anchorSqliteEntry: 'assets/.anchor.sqlite',
    anchorSqliteSha256: sha256Hex(anchorEntry.bytes),
    savedVersionCount,
    assetDigests,
    expectedEntryCount: entries.length,
  };

  const preflightIntegrity = verifyProjectArchiveSnapshotIntegrity(
    entries,
    manifest,
    snapshotIntegrity,
  );
  if (!preflightIntegrity.ok) {
    throw new ArchiveExportError(
      'ARCHIVE_SOURCE_DAMAGED',
      `Archive integrity preflight failed: ${preflightIntegrity.issues.join('; ')}`,
    );
  }

  const bundleEntries: ArchiveBundleEntry[] = entries.map((entry) => ({
    name: entry.name,
    bytesBase64: Buffer.from(entry.bytes).toString('base64'),
  }));

  const encrypt = options.encrypt === true;
  let keyBase64: string | undefined;
  let payload: ProjectArchiveEnvelope['payload'];
  let payloadDigestSha256: string;

  if (encrypt) {
    const key = generateArchiveKey();
    keyBase64 = key.toString('base64');
    const plaintext = Buffer.from(
      JSON.stringify({ manifest, snapshotIntegrity, entries: bundleEntries }),
      'utf8',
    );
    const encryptedPayload = encryptArchive(plaintext, key);
    payload = encryptedPayload;
    payloadDigestSha256 = sha256Hex(
      Buffer.from(
        JSON.stringify({ manifest, snapshotIntegrity, encrypted: encryptedPayload }),
        'utf8',
      ),
    );
  } else {
    payload = { entries: bundleEntries };
    payloadDigestSha256 = sha256Hex(
      Buffer.from(JSON.stringify({ manifest, snapshotIntegrity, entries: bundleEntries }), 'utf8'),
    );
  }

  const envelope: ProjectArchiveEnvelope = {
    format: 'joy-project-archive',
    formatVersion: 1,
    encrypted: encrypt,
    createdAt: manifest.createdAt,
    manifest,
    snapshotIntegrity,
    payloadDigestSha256,
    payload,
  };
  const encodedBytes = Buffer.from(`${JSON.stringify(envelope, null, 2)}\n`, 'utf8');
  const archiveDigestSha256 = createHash('sha256').update(encodedBytes).digest('hex');

  const stageFilePath = path.join(
    archiveParentBoundary.value.canonicalPath,
    `.joy-archive-pack-${randomBytes(8).toString('hex')}.tmp`,
  );
  try {
    writeFileDurableSync(stageFilePath, encodedBytes);
    const readback = readFileSync(stageFilePath);
    if (
      readback.byteLength !== encodedBytes.byteLength ||
      sha256Hex(readback) !== archiveDigestSha256
    ) {
      throw new ArchiveExportError(
        'ARCHIVE_SOURCE_DAMAGED',
        'Staged archive readback verification failed',
      );
    }
    if (!options.overwrite && lstatIfExists(canonicalArchivePath) !== null) {
      throw new ArchiveExportError(
        'ARCHIVE_DESTINATION_EXISTS',
        `Archive destination already exists: ${canonicalArchivePath}`,
      );
    }
    renameSync(stageFilePath, canonicalArchivePath);
  } catch (error) {
    rmSync(stageFilePath, { force: true });
    throw error;
  }

  return {
    projectId: folderProjectId,
    title,
    folderName,
    revision,
    headRevision,
    archivePath: canonicalArchivePath,
    archiveDigestSha256,
    archiveBytes: encodedBytes.byteLength,
    encrypted: encrypt,
    ...(keyBase64 === undefined ? {} : { keyBase64 }),
    manifest,
    snapshotIntegrity,
    savedVersionCount,
  };
}

/** Strips path separators, `..` traversal sequences, and control characters so a display name
 * can never escape its `media/<projectId>/` prefix inside the archive namespace — even if a
 * future caller naively joins this name onto a filesystem path. */
function sanitizeFileNameSegment(value: string): string {
  const withoutControlChars = [...value].filter((char) => char.charCodeAt(0) > 0x1f).join('');
  const cleaned = withoutControlChars.replace(/[/\\<>:"|?*]+/g, '_').replace(/\.\.+/g, '_');
  return (
    cleaned
      .trim()
      .replace(/[. ]+$/u, '')
      .slice(0, 200) || 'asset'
  );
}
