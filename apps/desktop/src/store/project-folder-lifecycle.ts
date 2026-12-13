import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import {
  assertCanonicalSubtreeSafe,
  captureProjectFolderBinding,
  importProjectFolderAsset,
  materializeProjectFolderAsset,
  openProjectFolder,
  openProjectFolderDiscover,
  projectFolderName,
  readSavedProjectLifecycleFromDatabase,
  SqliteProjectFolderCatalog,
  SqliteProjectHeadStore,
  StaleProjectHeadError,
  validateProjectFolderBoundaryPath,
  validateProjectFolderSegment,
  withProjectFolderOperation,
  type ProjectFolderBinding,
  type ProjectLibraryIndexRecord,
} from '@joy-media/project-persistence/desktop';
import { readFolderPreview } from './project-folder-preview.js';

const TRASH_DIR_NAME = '.joy-trash';
const TRASH_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const HASH_HEX = /^[a-f0-9]{64}$/u;

export type LifecycleErrorCode =
  | 'invalid-input'
  | 'missing'
  | 'exists'
  | 'unsafe-path'
  | 'busy'
  | 'damaged'
  | 'wrong-project'
  | 'changed'
  | 'recovery'
  | 'stale'
  | 'no-matching-candidate'
  | 'io';

export type LifecycleResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly code: LifecycleErrorCode; readonly message: string };

function fail(code: LifecycleErrorCode, message: string): LifecycleResult<never> {
  return { ok: false, code, message };
}

function comparablePath(value: string): string {
  return process.platform === 'win32' ? value.toLowerCase() : value;
}

function isWithinCanonicalRoot(canonicalRoot: string, candidatePath: string): boolean {
  const rel = relative(comparablePath(canonicalRoot), comparablePath(candidatePath));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function hasControlOrBidiChar(value: string): boolean {
  for (const ch of value) {
    const code = ch.codePointAt(0);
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

/**
 * Validates and resolves a cover file relative path strictly inside canonical `folderRoot`.
 * Refuses absolute/drive paths, control/bidi chars, `..`/`.` traversal, reserved names,
 * intermediate or leaf symlinks/junctions, and any target escaping `folderRoot`.
 */
function resolveConfinedCoverPath(
  folderRoot: string,
  rawRelativePath: string,
  options: { readonly requireExists?: boolean } = {},
): { readonly canonicalFilePath: string; readonly normalizedRelativePath: string } | null {
  if (
    typeof rawRelativePath !== 'string' ||
    rawRelativePath.length === 0 ||
    rawRelativePath.length > 512 ||
    rawRelativePath.startsWith('/') ||
    rawRelativePath.startsWith('\\') ||
    /^[A-Za-z]:/u.test(rawRelativePath) ||
    hasControlOrBidiChar(rawRelativePath)
  ) {
    return null;
  }
  const normalizedRel = rawRelativePath.replace(/\\/gu, '/');
  const segments = normalizedRel.split('/');
  if (!segments.every((seg) => validateProjectFolderSegment(seg))) {
    return null;
  }
  let rootStat;
  try {
    rootStat = lstatSync(folderRoot);
  } catch {
    return null;
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return null;
  }
  const canonicalRoot = realpathSync.native(folderRoot);

  let currentRaw = canonicalRoot;
  for (let index = 0; index < segments.length; index += 1) {
    const seg = segments[index]!;
    currentRaw = join(currentRaw, seg);
    const isLeaf = index === segments.length - 1;
    let stat;
    try {
      stat = lstatSync(currentRaw);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        if (options.requireExists === false && isLeaf) {
          const parentCanonical = realpathSync.native(dirname(currentRaw));
          if (!isWithinCanonicalRoot(canonicalRoot, parentCanonical)) {
            return null;
          }
          return {
            canonicalFilePath: join(parentCanonical, seg),
            normalizedRelativePath: normalizedRel,
          };
        }
        return null;
      }
      return null;
    }
    if (stat.isSymbolicLink()) {
      return null;
    }
    if (isLeaf) {
      if (!stat.isFile()) return null;
      const canonicalLeaf = realpathSync.native(currentRaw);
      if (!isWithinCanonicalRoot(canonicalRoot, canonicalLeaf)) {
        return null;
      }
      return { canonicalFilePath: canonicalLeaf, normalizedRelativePath: normalizedRel };
    }
    if (!stat.isDirectory()) {
      return null;
    }
    const nextCanonical = realpathSync.native(currentRaw);
    if (!isWithinCanonicalRoot(canonicalRoot, nextCanonical)) {
      return null;
    }
  }
  return null;
}

function existsNoFollow(target: string): boolean {
  try {
    lstatSync(target);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return false;
    throw error;
  }
}

function cleanupWalSidecars(dbPath: string): void {
  for (const suffix of ['-wal', '-shm', '-journal']) {
    const sidecar = dbPath + suffix;
    if (existsNoFollow(sidecar)) {
      rmSync(sidecar, { force: true });
    }
  }
}

function immutableFileUrl(filePath: string): string {
  return `${pathToFileURL(filePath).href}?immutable=1`;
}

function sha256File(filePath: string): { readonly sha256: string; readonly bytes: number } {
  const stat = lstatSync(filePath);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error('Refusing symlink or non-regular file');
  }
  const fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.size !== stat.size) {
      throw new Error('File identity changed during open');
    }
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let bytes = 0;
    for (;;) {
      const read = readSync(fd, buffer, 0, buffer.length, null);
      if (read === 0) break;
      bytes += read;
      hash.update(buffer.subarray(0, read));
    }
    return { sha256: hash.digest('hex'), bytes };
  } finally {
    closeSync(fd);
  }
}

function writeAtomicFileSync(filePath: string, data: Uint8Array | string): void {
  const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data);
  const stagePath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  const fd = openSync(stagePath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  try {
    let offset = 0;
    while (offset < bytes.byteLength) {
      const written = writeSync(fd, bytes, offset, bytes.byteLength - offset, null);
      if (written <= 0) throw new Error('Short file write');
      offset += written;
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(stagePath, filePath);
}

export interface TrashResourceEntry {
  readonly relativePath: string;
  readonly sha256: string;
  readonly bytes: number;
}

export interface TrashReceipt {
  readonly version: 1;
  readonly trashId: string;
  readonly projectId: string;
  readonly originalFolderPath: string;
  readonly originalFolderName: string;
  readonly trashedFolderPath: string;
  readonly title: string;
  readonly revision: string | null;
  readonly manifestSha256: string;
  readonly trashedAt: string;
  readonly reason?: string;
  readonly resourceInventory: readonly TrashResourceEntry[];
}

function computeFolderInventory(folderRoot: string): LifecycleResult<{
  readonly inventory: readonly TrashResourceEntry[];
  readonly manifestSha256: string;
}> {
  const treeCheck = assertCanonicalSubtreeSafe(folderRoot);
  if (!treeCheck.ok) return fail(treeCheck.code as LifecycleErrorCode, treeCheck.message);
  const canonicalRoot = realpathSync.native(folderRoot);
  const inventory: TrashResourceEntry[] = [];
  const walk = (dir: string) => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const entry of entries) {
      const full = join(dir, entry.name);
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) {
        throw new Error('Symlink detected inside folder');
      }
      const relNative = relative(canonicalRoot, full);
      const relPosix = relNative.split(sep).join('/');
      if (relPosix === 'cache' || relPosix.startsWith('cache/')) continue;
      if (relPosix.endsWith('-wal') || relPosix.endsWith('-shm') || relPosix.endsWith('-journal'))
        continue;
      if (stat.isDirectory()) {
        walk(full);
      } else if (stat.isFile()) {
        const digest = sha256File(full);
        inventory.push({ relativePath: relPosix, sha256: digest.sha256, bytes: digest.bytes });
      }
    }
  };
  try {
    walk(canonicalRoot);
  } catch (error) {
    return fail('unsafe-path', error instanceof Error ? error.message : 'Folder inventory failed');
  }
  inventory.sort((a, b) =>
    a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0,
  );
  const canonicalManifestText = inventory
    .map((item) => `${item.relativePath}:${item.sha256}:${item.bytes}`)
    .join('\n');
  const manifestSha256 = createHash('sha256').update(canonicalManifestText, 'utf8').digest('hex');
  return { ok: true, value: { inventory, manifestSha256 } };
}

function verifyTrashFolderDatabase(
  folderRoot: string,
  expectedProjectId?: string,
): LifecycleResult<{
  readonly projectId: string;
  readonly title: string;
  readonly revision: string | null;
}> {
  const dbPath = join(folderRoot, 'project.sqlite');
  const anchorPath = join(folderRoot, 'assets', '.anchor.sqlite');
  if (!existsNoFollow(dbPath) || !existsNoFollow(anchorPath)) {
    return fail('damaged', 'Project folder lacks required SQLite or anchor database');
  }
  try {
    if (lstatSync(dbPath).isSymbolicLink() || lstatSync(anchorPath).isSymbolicLink()) {
      return fail('unsafe-path', 'Project database path is a symlink');
    }
    const anchor = new DatabaseSync(immutableFileUrl(anchorPath), { readOnly: true });
    try {
      const anchorCheck = anchor.prepare('PRAGMA quick_check').get() as
        { readonly quick_check?: string } | undefined;
      if (anchorCheck?.quick_check !== 'ok') {
        return fail('damaged', 'Project anchor database failed integrity check');
      }
    } finally {
      anchor.close();
    }
    const db = new DatabaseSync(immutableFileUrl(dbPath), { readOnly: true });
    try {
      const check = db.prepare('PRAGMA quick_check').get() as
        { readonly quick_check?: string } | undefined;
      if (check?.quick_check !== 'ok') {
        return fail('damaged', 'Project database failed integrity check');
      }
      const metaRows = db
        .prepare('SELECT version, project_id FROM joy_folder_metadata')
        .all() as Array<{ readonly version: number; readonly project_id: string }>;
      if (
        metaRows.length !== 1 ||
        metaRows[0]?.version !== 1 ||
        typeof metaRows[0]?.project_id !== 'string'
      ) {
        return fail('damaged', 'Invalid project folder metadata');
      }
      const projectId = metaRows[0].project_id;
      if (expectedProjectId !== undefined && projectId !== expectedProjectId) {
        return fail('wrong-project', 'Project ID does not match trashed folder');
      }
      let title = basename(folderRoot, '.joyproj');
      let revision: string | null = null;
      const hasHeads =
        db
          .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'project_heads'")
          .get() !== undefined;
      if (hasHeads) {
        const lifecycle = readSavedProjectLifecycleFromDatabase(db, projectId);
        if (lifecycle.kind === 'found') {
          revision = lifecycle.head.revision;
          title = lifecycle.head.bundle.visual.title;
        }
      }
      return { ok: true, value: { projectId, title, revision } };
    } finally {
      db.close();
    }
  } catch {
    return fail('damaged', 'Project folder manifest databases could not be verified');
  }
}

function transitionFolderSqliteLifecycle(
  folderRoot: string,
  projectId: string,
  action: 'trash' | 'restore',
): LifecycleResult<void> {
  const dbPath = join(folderRoot, 'project.sqlite');
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('PRAGMA foreign_keys = ON');
    const hasHeads =
      db
        .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'project_heads'")
        .get() !== undefined;
    if (!hasHeads) return { ok: true, value: undefined };
    const lifecycle = readSavedProjectLifecycleFromDatabase(db, projectId);
    if (lifecycle.kind !== 'found') return { ok: true, value: undefined };
    if (
      (action === 'trash' && lifecycle.state === 'trashed') ||
      (action === 'restore' && lifecycle.state === 'active')
    ) {
      return { ok: true, value: undefined };
    }
    if (action === 'trash' && lifecycle.state !== 'active') {
      return fail('wrong-project', 'Project lifecycle state cannot be trashed');
    }
    if (action === 'restore' && lifecycle.state !== 'trashed') {
      return fail('wrong-project', 'Project lifecycle state cannot be restored');
    }
    const store = new SqliteProjectHeadStore({ database: db });
    try {
      store.transitionProjectLifecycle({
        action,
        projectId,
        requestKey: `folder-${action}-${randomUUID()}`,
        expectedRevision: lifecycle.head.revision,
        expectedGeneration: lifecycle.generation,
        policyDigest: createHash('sha256')
          .update(`joy-folder-soft-${action}-v1`, 'utf8')
          .digest('hex'),
        operationDigest: createHash('sha256')
          .update(JSON.stringify({ action, projectId, revision: lifecycle.head.revision }), 'utf8')
          .digest('hex'),
      });
    } finally {
      store.close();
    }
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    return { ok: true, value: undefined };
  } catch {
    return fail('io', `Failed to transition SQLite lifecycle during ${action}`);
  } finally {
    db.close();
    cleanupWalSidecars(dbPath);
  }
}

function resolveValidatedProjectsRoot(projectsRoot: string): LifecycleResult<string> {
  const check = validateProjectFolderBoundaryPath(projectsRoot, projectsRoot, {
    allowRootSelf: true,
    requireExists: true,
    requireJoyprojSuffix: false,
  });
  if (!check.ok) return fail(check.code as LifecycleErrorCode, check.message);
  return { ok: true, value: check.value.canonicalPath };
}

function ensureTrashRootSafe(
  canonicalProjectsRoot: string,
  createIfMissing: boolean,
): LifecycleResult<string> {
  const trashRoot = join(canonicalProjectsRoot, TRASH_DIR_NAME);
  if (!existsNoFollow(trashRoot)) {
    if (!createIfMissing) return fail('missing', 'Trash directory does not exist');
    mkdirSync(trashRoot);
  }
  const stat = lstatSync(trashRoot);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    return fail('unsafe-path', 'Trash directory is a symlink or not a directory');
  }
  if (comparablePath(realpathSync.native(trashRoot)) !== comparablePath(trashRoot)) {
    return fail('unsafe-path', 'Trash directory resolves through an unexpected alias');
  }
  return { ok: true, value: trashRoot };
}

function parseTrashReceipt(raw: string): TrashReceipt | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
  const r = parsed as Record<string, unknown>;
  if (
    r.version !== 1 ||
    typeof r.trashId !== 'string' ||
    !TRASH_ID_PATTERN.test(r.trashId) ||
    typeof r.projectId !== 'string' ||
    !r.projectId ||
    typeof r.originalFolderPath !== 'string' ||
    !isAbsolute(r.originalFolderPath) ||
    typeof r.originalFolderName !== 'string' ||
    !validateProjectFolderSegment(r.originalFolderName) ||
    !r.originalFolderName.toLowerCase().endsWith('.joyproj') ||
    typeof r.trashedFolderPath !== 'string' ||
    !isAbsolute(r.trashedFolderPath) ||
    typeof r.title !== 'string' ||
    (r.revision !== null && typeof r.revision !== 'string') ||
    typeof r.manifestSha256 !== 'string' ||
    !HASH_HEX.test(r.manifestSha256) ||
    typeof r.trashedAt !== 'string' ||
    !Array.isArray(r.resourceInventory)
  ) {
    return undefined;
  }
  for (const item of r.resourceInventory) {
    if (
      typeof item !== 'object' ||
      item === null ||
      Array.isArray(item) ||
      typeof (item as Record<string, unknown>).relativePath !== 'string' ||
      typeof (item as Record<string, unknown>).sha256 !== 'string' ||
      !HASH_HEX.test((item as Record<string, unknown>).sha256 as string) ||
      !Number.isSafeInteger((item as Record<string, unknown>).bytes)
    ) {
      return undefined;
    }
  }
  return parsed as TrashReceipt;
}

// ============================================================================
// OF-014: Whole-Folder Soft-Trash, Restore, & Manifest-Gated Permanent Delete
// ============================================================================

export async function softTrashProjectFolder(options: {
  readonly projectsRoot: string;
  readonly projectFolder: string;
  readonly catalogPath?: string;
  readonly reason?: string;
  readonly now?: () => string;
}): Promise<LifecycleResult<TrashReceipt>> {
  const rootRes = resolveValidatedProjectsRoot(options.projectsRoot);
  if (!rootRes.ok) return rootRes;
  const canonicalProjectsRoot = rootRes.value;

  const folderBoundary = validateProjectFolderBoundaryPath(
    options.projectFolder,
    canonicalProjectsRoot,
    {
      requireExists: true,
      requireNoNestedSymlinks: true,
      requireJoyprojSuffix: true,
    },
  );
  if (!folderBoundary.ok)
    return fail(folderBoundary.code as LifecycleErrorCode, folderBoundary.message);
  const canonicalFolder = folderBoundary.value.canonicalPath;
  const trashRootCandidate = join(canonicalProjectsRoot, TRASH_DIR_NAME);
  const relTrash = relative(comparablePath(trashRootCandidate), comparablePath(canonicalFolder));
  if (
    relTrash === '' ||
    (!isAbsolute(relTrash) && relTrash !== '..' && !relTrash.startsWith('..' + sep))
  ) {
    return fail('unsafe-path', 'Project folder is already inside the trash directory');
  }

  const opened = await openProjectFolderDiscover(canonicalFolder, 'read-only');
  if (!opened.ok) return fail(opened.code as LifecycleErrorCode, opened.message);
  let projectId: string;
  let title = basename(canonicalFolder, '.joyproj');
  let revision: string | null = null;
  try {
    projectId = opened.value.projectId;
    const inspected = await withProjectFolderOperation(opened.value, projectId, false, (db) => {
      const hasHeads =
        db
          .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'project_heads'")
          .get() !== undefined;
      if (hasHeads) {
        const lifecycle = readSavedProjectLifecycleFromDatabase(db, projectId);
        if (lifecycle.kind === 'found') {
          revision = lifecycle.head.revision;
          title = lifecycle.head.bundle.visual.title;
        }
      }
    });
    if (!inspected.ok) return fail(inspected.code as LifecycleErrorCode, inspected.message);
  } finally {
    await opened.value.close();
  }

  if (options.catalogPath !== undefined) {
    try {
      const catalog = new SqliteProjectFolderCatalog(options.catalogPath, { readOnly: true });
      try {
        if (catalog.projectDisposition(projectId).kind === 'pending') {
          return fail('recovery', 'Cannot trash a project with a pending creation or migration');
        }
      } finally {
        catalog.close();
      }
    } catch {
      return fail('io', 'Could not verify folder catalog before soft-trash');
    }
  }

  const trashRootRes = ensureTrashRootSafe(canonicalProjectsRoot, true);
  if (!trashRootRes.ok) return trashRootRes;
  const trashRoot = trashRootRes.value;

  const sqliteTransition = transitionFolderSqliteLifecycle(canonicalFolder, projectId, 'trash');
  if (!sqliteTransition.ok) return sqliteTransition;

  const inventoryRes = computeFolderInventory(canonicalFolder);
  if (!inventoryRes.ok) {
    transitionFolderSqliteLifecycle(canonicalFolder, projectId, 'restore');
    return inventoryRes;
  }

  const trashId = `trash-${randomUUID()}`;
  const stageDir = mkdtempSync(join(trashRoot, '.stage-'));
  const originalFolderName = basename(canonicalFolder);
  const stagedFolder = join(stageDir, originalFolderName);
  const finalEntryDir = join(trashRoot, trashId);
  const finalFolderPath = join(finalEntryDir, originalFolderName);
  const trashedAt = (options.now ?? (() => new Date().toISOString()))();

  let movedToFinal = false;
  try {
    renameSync(canonicalFolder, stagedFolder);
    const receipt: TrashReceipt = {
      version: 1,
      trashId,
      projectId,
      originalFolderPath: canonicalFolder,
      originalFolderName,
      trashedFolderPath: finalFolderPath,
      title,
      revision,
      manifestSha256: inventoryRes.value.manifestSha256,
      trashedAt,
      ...(options.reason !== undefined ? { reason: options.reason } : {}),
      resourceInventory: inventoryRes.value.inventory,
    };
    const receiptJson = JSON.stringify(receipt, null, 2);
    writeAtomicFileSync(join(stageDir, 'trash-receipt.json'), receiptJson);
    renameSync(stageDir, finalEntryDir);
    movedToFinal = true;

    if (options.catalogPath !== undefined) {
      const catalog = new SqliteProjectFolderCatalog(options.catalogPath);
      try {
        const rec = catalog.recordTrash({
          trashId,
          projectId,
          originalRoot: canonicalFolder,
          trashedRoot: finalFolderPath,
          manifestSha256: receipt.manifestSha256,
          trashedAt,
          receiptJson,
        });
        if (rec.kind !== 'recorded') {
          throw new Error('Trash catalog recording conflict');
        }
      } finally {
        catalog.close();
      }
    }
    return { ok: true, value: receipt };
  } catch {
    if (movedToFinal && existsNoFollow(finalFolderPath) && !existsNoFollow(canonicalFolder)) {
      try {
        renameSync(finalFolderPath, canonicalFolder);
        rmSync(finalEntryDir, { recursive: true, force: true });
      } catch {
        /* best-effort rollback */
      }
    } else if (existsNoFollow(stagedFolder) && !existsNoFollow(canonicalFolder)) {
      try {
        renameSync(stagedFolder, canonicalFolder);
      } catch {
        /* best-effort rollback */
      }
    }
    if (existsNoFollow(stageDir)) {
      try {
        rmSync(stageDir, { recursive: true, force: true });
      } catch {
        /* best-effort cleanup */
      }
    }
    transitionFolderSqliteLifecycle(canonicalFolder, projectId, 'restore');
    return fail('io', 'Failed to move project folder to trash');
  }
}

export function listTrashedProjectFolders(options: {
  readonly projectsRoot: string;
  readonly catalogPath?: string;
}): LifecycleResult<readonly TrashReceipt[]> {
  const rootRes = resolveValidatedProjectsRoot(options.projectsRoot);
  if (!rootRes.ok) return rootRes;
  const canonicalProjectsRoot = rootRes.value;
  const trashRoot = join(canonicalProjectsRoot, TRASH_DIR_NAME);
  if (!existsNoFollow(trashRoot)) {
    return { ok: true, value: [] };
  }
  const trashCheck = ensureTrashRootSafe(canonicalProjectsRoot, false);
  if (!trashCheck.ok) return trashCheck;

  const receipts: TrashReceipt[] = [];
  const entries = readdirSync(trashCheck.value, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  for (const entry of entries) {
    if (entry.name.startsWith('.stage-') || !TRASH_ID_PATTERN.test(entry.name)) continue;
    const entryDir = join(trashCheck.value, entry.name);
    const stat = lstatSync(entryDir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
    const receiptPath = join(entryDir, 'trash-receipt.json');
    if (!existsNoFollow(receiptPath) || lstatSync(receiptPath).isSymbolicLink()) continue;
    const parsed = parseTrashReceipt(readFileSync(receiptPath, 'utf8'));
    if (parsed !== undefined && parsed.trashId === entry.name) {
      receipts.push(parsed);
    }
  }
  return { ok: true, value: receipts };
}

export async function restoreTrashedProjectFolder(options: {
  readonly projectsRoot: string;
  readonly trashId: string;
  readonly catalogPath?: string;
  readonly targetFolderPath?: string;
  readonly onCollision?: 'refuse' | 'rename';
  readonly expectedProjectId?: string;
}): Promise<
  LifecycleResult<{
    readonly trashId: string;
    readonly projectId: string;
    readonly restoredFolder: string;
    readonly title: string;
    readonly binding: ProjectFolderBinding;
  }>
> {
  if (!TRASH_ID_PATTERN.test(options.trashId)) {
    return fail('invalid-input', 'Invalid trash ID');
  }
  const rootRes = resolveValidatedProjectsRoot(options.projectsRoot);
  if (!rootRes.ok) return rootRes;
  const canonicalProjectsRoot = rootRes.value;
  const trashRootRes = ensureTrashRootSafe(canonicalProjectsRoot, false);
  if (!trashRootRes.ok) return trashRootRes;
  const trashRoot = trashRootRes.value;

  const trashEntryDir = join(trashRoot, options.trashId);
  const entryBoundary = validateProjectFolderBoundaryPath(trashEntryDir, trashRoot, {
    requireExists: true,
    requireNoNestedSymlinks: true,
    requireJoyprojSuffix: false,
  });
  if (!entryBoundary.ok)
    return fail(entryBoundary.code as LifecycleErrorCode, entryBoundary.message);

  const receiptPath = join(entryBoundary.value.canonicalPath, 'trash-receipt.json');
  if (!existsNoFollow(receiptPath) || lstatSync(receiptPath).isSymbolicLink()) {
    return fail('damaged', 'Trash receipt is missing or unsafe');
  }
  const receipt = parseTrashReceipt(readFileSync(receiptPath, 'utf8'));
  if (!receipt || receipt.trashId !== options.trashId) {
    return fail('damaged', 'Trash receipt is invalid');
  }
  if (options.expectedProjectId !== undefined && receipt.projectId !== options.expectedProjectId) {
    return fail('wrong-project', 'Trash receipt belongs to a different project');
  }
  const trashedFolderPath = join(entryBoundary.value.canonicalPath, receipt.originalFolderName);
  if (!existsNoFollow(trashedFolderPath)) {
    return fail('missing', 'Trashed project folder payload is missing');
  }
  const dbCheck = verifyTrashFolderDatabase(trashedFolderPath, receipt.projectId);
  if (!dbCheck.ok) return dbCheck;

  const inventoryCheck = computeFolderInventory(trashedFolderPath);
  if (!inventoryCheck.ok) return inventoryCheck;
  if (inventoryCheck.value.manifestSha256 !== receipt.manifestSha256) {
    return fail('damaged', 'Trashed project contents no longer match the trash manifest checksum');
  }

  const desiredTarget = options.targetFolderPath ?? receipt.originalFolderPath;
  const targetBoundary = validateProjectFolderBoundaryPath(desiredTarget, canonicalProjectsRoot, {
    requireExists: false,
    requireJoyprojSuffix: true,
  });
  if (!targetBoundary.ok)
    return fail(targetBoundary.code as LifecycleErrorCode, targetBoundary.message);
  let destination = targetBoundary.value.canonicalPath;
  const relInsideTrash = relative(comparablePath(trashRoot), comparablePath(destination));
  if (
    relInsideTrash === '' ||
    (!isAbsolute(relInsideTrash) &&
      relInsideTrash !== '..' &&
      !relInsideTrash.startsWith('..' + sep))
  ) {
    return fail('unsafe-path', 'Cannot restore project folder inside trash directory');
  }

  if (existsNoFollow(destination)) {
    if (options.onCollision !== 'rename') {
      return fail(
        'exists',
        'Restore destination already exists; refusing to clobber existing project folder',
      );
    }
    const baseStem = basename(destination, '.joyproj');
    const parentDir = dirname(destination);
    let candidate = '';
    for (let attempt = 1; attempt <= 1000; attempt++) {
      const nextName = `${baseStem}-restored-${attempt}.joyproj`;
      const probe = join(parentDir, nextName);
      if (!existsNoFollow(probe)) {
        candidate = probe;
        break;
      }
    }
    if (!candidate) {
      return fail('exists', 'Could not allocate a non-colliding restore destination');
    }
    const rechecked = validateProjectFolderBoundaryPath(candidate, canonicalProjectsRoot, {
      requireExists: false,
      requireJoyprojSuffix: true,
    });
    if (!rechecked.ok) return fail(rechecked.code as LifecycleErrorCode, rechecked.message);
    destination = rechecked.value.canonicalPath;
  }

  renameSync(trashedFolderPath, destination);
  const restoredSqlite = transitionFolderSqliteLifecycle(destination, receipt.projectId, 'restore');
  if (!restoredSqlite.ok) {
    renameSync(destination, trashedFolderPath);
    return restoredSqlite;
  }

  const reopened = await openProjectFolder(destination, receipt.projectId, 'read-only');
  if (!reopened.ok) {
    transitionFolderSqliteLifecycle(destination, receipt.projectId, 'trash');
    renameSync(destination, trashedFolderPath);
    return fail(reopened.code as LifecycleErrorCode, reopened.message);
  }
  let binding: ProjectFolderBinding;
  let extractedIndex: ProjectLibraryIndexRecord | undefined;
  try {
    const captured = captureProjectFolderBinding(reopened.value);
    if (!captured.ok) {
      await reopened.value.close();
      transitionFolderSqliteLifecycle(destination, receipt.projectId, 'trash');
      renameSync(destination, trashedFolderPath);
      return fail(captured.code as LifecycleErrorCode, captured.message);
    }
    binding = captured.value;
    const indexRes = await withProjectFolderOperation(
      reopened.value,
      receipt.projectId,
      false,
      (db) => extractLibraryIndexFromOpenDb(destination, receipt.projectId, db, binding),
    );
    if (indexRes.ok) extractedIndex = indexRes.value;
  } finally {
    await reopened.value.close();
  }

  if (options.catalogPath !== undefined) {
    try {
      const catalog = new SqliteProjectFolderCatalog(options.catalogPath);
      try {
        const res = catalog.restoreTrash(
          options.trashId,
          { projectId: receipt.projectId, root: destination, binding },
          extractedIndex,
        );
        if (res.kind !== 'restored') {
          throw new Error('Catalog restore conflict');
        }
      } finally {
        catalog.close();
      }
    } catch {
      transitionFolderSqliteLifecycle(destination, receipt.projectId, 'trash');
      renameSync(destination, trashedFolderPath);
      return fail(
        'changed',
        'Catalog registration conflicted during restore; folder returned to trash',
      );
    }
  }

  rmSync(entryBoundary.value.canonicalPath, { recursive: true, force: true });
  return {
    ok: true,
    value: {
      trashId: options.trashId,
      projectId: receipt.projectId,
      restoredFolder: destination,
      title: dbCheck.value.title,
      binding,
    },
  };
}

/**
 * Strictly manifest-gated permanent delete.
 * Refuses with zero deletions unless targetPath is canonically confined inside
 * `<projectsRoot>/.joy-trash/<trashId>`, contains zero symlinks/junctions, and
 * passes full receipt + `.joyproj` SQLite manifest + SHA-256 inventory verification.
 */
export function permanentlyDeleteTrashedProjectFolder(options: {
  readonly projectsRoot: string;
  readonly targetPath: string;
  readonly trashId: string;
  readonly catalogPath?: string;
  readonly expectedProjectId?: string;
  readonly expectedManifestSha256?: string;
}): LifecycleResult<{
  readonly deletedTrashId: string;
  readonly projectId: string;
  readonly manifestSha256: string;
}> {
  if (!TRASH_ID_PATTERN.test(options.trashId)) {
    return fail('invalid-input', 'Invalid trash ID');
  }
  const rootRes = resolveValidatedProjectsRoot(options.projectsRoot);
  if (!rootRes.ok) return rootRes;
  const canonicalProjectsRoot = rootRes.value;

  const trashRootRes = ensureTrashRootSafe(canonicalProjectsRoot, false);
  if (!trashRootRes.ok) return trashRootRes;
  const canonicalTrashRoot = trashRootRes.value;

  const expectedEntryDir = join(canonicalTrashRoot, options.trashId);
  const boundaryCheck = validateProjectFolderBoundaryPath(options.targetPath, canonicalTrashRoot, {
    allowRootSelf: false,
    requireExists: true,
    requireNoNestedSymlinks: true,
    requireJoyprojSuffix: false,
  });
  if (!boundaryCheck.ok) {
    return fail(boundaryCheck.code as LifecycleErrorCode, boundaryCheck.message);
  }
  if (comparablePath(boundaryCheck.value.canonicalPath) !== comparablePath(expectedEntryDir)) {
    return fail(
      'unsafe-path',
      'Permanent delete refuses any path that is not the exact canonically confined .joy-trash/<trashId> directory',
    );
  }

  const receiptPath = join(expectedEntryDir, 'trash-receipt.json');
  if (!existsNoFollow(receiptPath)) {
    return fail('damaged', 'Trash receipt is missing; refusing permanent deletion');
  }
  const receiptStat = lstatSync(receiptPath);
  if (receiptStat.isSymbolicLink() || !receiptStat.isFile()) {
    return fail('unsafe-path', 'Trash receipt is not a regular file');
  }
  const receipt = parseTrashReceipt(readFileSync(receiptPath, 'utf8'));
  if (!receipt || receipt.trashId !== options.trashId) {
    return fail('damaged', 'Trash receipt failed validation; refusing permanent deletion');
  }
  if (options.expectedProjectId !== undefined && receipt.projectId !== options.expectedProjectId) {
    return fail('wrong-project', 'Trash receipt project ID does not match expected project');
  }
  if (
    options.expectedManifestSha256 !== undefined &&
    receipt.manifestSha256 !== options.expectedManifestSha256
  ) {
    return fail('changed', 'Trash receipt manifest digest does not match expected manifest');
  }

  const topEntries = readdirSync(expectedEntryDir).sort();
  if (
    topEntries.length !== 2 ||
    !topEntries.includes('trash-receipt.json') ||
    !topEntries.includes(receipt.originalFolderName)
  ) {
    return fail(
      'damaged',
      'Trashed directory contains unexpected or unverified entries; refusing deletion',
    );
  }

  const folderInsideTrash = join(expectedEntryDir, receipt.originalFolderName);
  const dbCheck = verifyTrashFolderDatabase(folderInsideTrash, receipt.projectId);
  if (!dbCheck.ok) return dbCheck;

  const inventoryCheck = computeFolderInventory(folderInsideTrash);
  if (!inventoryCheck.ok) return inventoryCheck;
  if (inventoryCheck.value.manifestSha256 !== receipt.manifestSha256) {
    return fail(
      'damaged',
      'Trashed project contents failed manifest SHA-256 verification; refusing deletion',
    );
  }

  rmSync(expectedEntryDir, { recursive: true, force: true });
  if (options.catalogPath !== undefined) {
    try {
      const catalog = new SqliteProjectFolderCatalog(options.catalogPath);
      try {
        catalog.deleteTrashRecord(options.trashId);
      } finally {
        catalog.close();
      }
    } catch {
      // Directory removal already completed after manifest verification.
    }
  }
  return {
    ok: true,
    value: {
      deletedTrashId: options.trashId,
      projectId: receipt.projectId,
      manifestSha256: receipt.manifestSha256,
    },
  };
}

// ============================================================================
// OF-009: Damaged Project Library Index Recovery
// ============================================================================

function resolveCoverMetadata(
  folderRoot: string,
  db: DatabaseSync,
  projectId: string,
  visual: Record<string, unknown> | undefined,
): {
  readonly coverAssetId: string | null;
  readonly coverSha256: string | null;
  readonly coverRelativePath: string | null;
} {
  const hasProfile =
    db
      .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'joy_folder_profile'")
      .get() !== undefined;
  if (hasProfile) {
    const cols = (
      db.prepare('PRAGMA table_info(joy_folder_profile)').all() as Array<{ name: string }>
    ).map((c) => c.name);
    if (cols.includes('cover_sha256')) {
      const row = db
        .prepare(
          'SELECT cover_asset_id, cover_sha256, cover_relative_path FROM joy_folder_profile WHERE project_id = ?',
        )
        .get(projectId) as
        | {
            readonly cover_asset_id: string | null;
            readonly cover_sha256: string | null;
            readonly cover_relative_path: string | null;
          }
        | undefined;
      if (row && (row.cover_asset_id || row.cover_sha256 || row.cover_relative_path)) {
        const safeRel =
          row.cover_relative_path === null
            ? null
            : (resolveConfinedCoverPath(folderRoot, row.cover_relative_path)
                ?.normalizedRelativePath ?? null);
        return {
          coverAssetId: row.cover_asset_id,
          coverSha256: row.cover_sha256,
          coverRelativePath: safeRel,
        };
      }
    }
  }

  if (visual) {
    const pluginData =
      typeof visual['pluginData'] === 'object' &&
      visual['pluginData'] !== null &&
      !Array.isArray(visual['pluginData'])
        ? (visual['pluginData'] as Record<string, unknown>)
        : undefined;
    const assets =
      typeof visual['assets'] === 'object' &&
      visual['assets'] !== null &&
      !Array.isArray(visual['assets'])
        ? (visual['assets'] as Record<string, Record<string, unknown>>)
        : undefined;
    const coverMeta = pluginData?.['joy.cover'] ?? pluginData?.['joy.poster'];
    if (typeof coverMeta === 'object' && coverMeta !== null && !Array.isArray(coverMeta)) {
      const rec = coverMeta as Record<string, unknown>;
      const assetId = typeof rec['assetId'] === 'string' ? rec['assetId'] : null;
      let coverSha =
        typeof rec['sha256'] === 'string' && HASH_HEX.test(rec['sha256']) ? rec['sha256'] : null;
      const rawCoverRel = typeof rec['relativePath'] === 'string' ? rec['relativePath'] : null;
      if (assetId && assets && Object.hasOwn(assets, assetId)) {
        const asset = assets[assetId]!;
        if (
          coverSha === null &&
          typeof asset['sha256'] === 'string' &&
          HASH_HEX.test(asset['sha256'])
        ) {
          coverSha = asset['sha256'];
        }
      }
      let safeCoverRel: string | null = null;
      if (rawCoverRel !== null) {
        const confined = resolveConfinedCoverPath(folderRoot, rawCoverRel);
        if (confined !== null) {
          safeCoverRel = confined.normalizedRelativePath;
          if (coverSha === null) {
            coverSha = sha256File(confined.canonicalFilePath).sha256;
          }
        }
      } else if (coverSha !== null) {
        const confinedDefault = resolveConfinedCoverPath(folderRoot, `assets/${coverSha}.bin`);
        if (confinedDefault !== null) {
          safeCoverRel = confinedDefault.normalizedRelativePath;
        }
      }
      return { coverAssetId: assetId, coverSha256: coverSha, coverRelativePath: safeCoverRel };
    }
    if (assets) {
      for (const [assetId, asset] of Object.entries(assets)) {
        const name = typeof asset['displayName'] === 'string' ? asset['displayName'] : '';
        if (assetId === 'cover' || assetId === 'poster' || /^(cover|poster)\./iu.test(name)) {
          const assetSha =
            typeof asset['sha256'] === 'string' && HASH_HEX.test(asset['sha256'])
              ? asset['sha256']
              : null;
          return {
            coverAssetId: assetId,
            coverSha256: assetSha,
            coverRelativePath: assetSha ? `assets/${assetSha}.bin` : null,
          };
        }
      }
    }
  }

  const hasVersions =
    db
      .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'joy_saved_versions'")
      .get() !== undefined;
  if (hasVersions) {
    const latest = db
      .prepare(
        'SELECT preview_relative_path, preview_sha256 FROM joy_saved_versions WHERE project_id = ? ORDER BY sequence_number DESC LIMIT 1',
      )
      .get(projectId) as
      | { readonly preview_relative_path: string | null; readonly preview_sha256: string }
      | undefined;
    if (latest?.preview_relative_path) {
      const confinedPreview = resolveConfinedCoverPath(folderRoot, latest.preview_relative_path);
      if (confinedPreview !== null) {
        return {
          coverAssetId: null,
          coverSha256: latest.preview_sha256,
          coverRelativePath: confinedPreview.normalizedRelativePath,
        };
      }
    }
  }
  return { coverAssetId: null, coverSha256: null, coverRelativePath: null };
}

function extractLibraryIndexFromOpenDb(
  folderRoot: string,
  projectId: string,
  db: DatabaseSync,
  binding: ProjectFolderBinding,
): ProjectLibraryIndexRecord {
  let title = basename(folderRoot, '.joyproj');
  let revision: string | null = null;
  let updatedAt: string | null = null;
  let lifecycleState: 'active' | 'trashed' | 'unsupported' = 'active';
  let visualObj: Record<string, unknown> | undefined;

  const hasHeads =
    db
      .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'project_heads'")
      .get() !== undefined;
  if (hasHeads) {
    const lifecycle = readSavedProjectLifecycleFromDatabase(db, projectId);
    if (lifecycle.kind === 'found') {
      revision = lifecycle.head.revision;
      title = lifecycle.head.bundle.visual.title;
      updatedAt = lifecycle.head.bundle.visual.updatedAt;
      lifecycleState =
        lifecycle.state === 'active'
          ? 'active'
          : lifecycle.state === 'trashed' || lifecycle.state === 'trashed-changed'
            ? 'trashed'
            : 'unsupported';
      visualObj = lifecycle.head.bundle.visual as unknown as Record<string, unknown>;
    }
  }
  const hasProfile =
    db
      .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'joy_folder_profile'")
      .get() !== undefined;
  if (hasProfile && revision === null) {
    const row = db
      .prepare('SELECT display_name, updated_at FROM joy_folder_profile WHERE project_id = ?')
      .get(projectId) as { readonly display_name: string; readonly updated_at: string } | undefined;
    if (row) {
      title = row.display_name;
      updatedAt = row.updated_at;
    }
  }
  const cover = resolveCoverMetadata(folderRoot, db, projectId, visualObj);
  return {
    projectId,
    folderRoot,
    title,
    revision,
    updatedAt,
    coverAssetId: cover.coverAssetId,
    coverSha256: cover.coverSha256,
    coverRelativePath: cover.coverRelativePath,
    lifecycleState,
    binding,
  };
}

export async function setProjectFolderCoverReference(options: {
  readonly projectFolder: string;
  readonly coverAssetId?: string | null;
  readonly coverSha256?: string | null;
  readonly coverRelativePath?: string | null;
  readonly catalogPath?: string;
}): Promise<LifecycleResult<ProjectLibraryIndexRecord>> {
  let normalizedCoverRel = options.coverRelativePath ?? null;
  if (normalizedCoverRel !== null) {
    const confined = resolveConfinedCoverPath(options.projectFolder, normalizedCoverRel);
    if (confined === null) {
      return fail(
        'unsafe-path',
        'Cover relative path must stay strictly inside the project folder without symlinks',
      );
    }
    normalizedCoverRel = confined.normalizedRelativePath;
  }
  const opened = await openProjectFolderDiscover(options.projectFolder, 'write');
  if (!opened.ok) return fail(opened.code as LifecycleErrorCode, opened.message);
  let record: ProjectLibraryIndexRecord | undefined;
  try {
    const binding = captureProjectFolderBinding(opened.value);
    if (!binding.ok) return fail(binding.code as LifecycleErrorCode, binding.message);
    const res = await withProjectFolderOperation(
      opened.value,
      opened.value.projectId,
      true,
      (db) => {
        db.exec(
          'CREATE TABLE IF NOT EXISTS joy_folder_profile (project_id TEXT PRIMARY KEY NOT NULL, display_name TEXT NOT NULL, updated_at TEXT NOT NULL, cover_asset_id TEXT, cover_sha256 TEXT, cover_relative_path TEXT)',
        );
        const cols = (
          db.prepare('PRAGMA table_info(joy_folder_profile)').all() as Array<{ name: string }>
        ).map((c) => c.name);
        if (!cols.includes('cover_asset_id'))
          db.exec('ALTER TABLE joy_folder_profile ADD COLUMN cover_asset_id TEXT');
        if (!cols.includes('cover_sha256'))
          db.exec('ALTER TABLE joy_folder_profile ADD COLUMN cover_sha256 TEXT');
        if (!cols.includes('cover_relative_path'))
          db.exec('ALTER TABLE joy_folder_profile ADD COLUMN cover_relative_path TEXT');

        const currentIndex = extractLibraryIndexFromOpenDb(
          opened.value.root,
          opened.value.projectId,
          db,
          binding.value,
        );
        db.prepare(
          `INSERT INTO joy_folder_profile (project_id, display_name, updated_at, cover_asset_id, cover_sha256, cover_relative_path)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(project_id) DO UPDATE SET
           cover_asset_id = excluded.cover_asset_id,
           cover_sha256 = excluded.cover_sha256,
           cover_relative_path = excluded.cover_relative_path,
           updated_at = excluded.updated_at`,
        ).run(
          opened.value.projectId,
          currentIndex.title,
          new Date().toISOString(),
          options.coverAssetId ?? null,
          options.coverSha256 ?? null,
          normalizedCoverRel,
        );
        db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
        record = extractLibraryIndexFromOpenDb(
          opened.value.root,
          opened.value.projectId,
          db,
          binding.value,
        );
      },
    );
    if (!res.ok || !record)
      return fail(
        res.ok ? 'io' : (res.code as LifecycleErrorCode),
        res.ok ? 'Failed' : res.message,
      );
  } finally {
    await opened.value.close();
  }
  if (options.catalogPath !== undefined) {
    const catalog = new SqliteProjectFolderCatalog(options.catalogPath);
    try {
      catalog.upsertLibraryIndex(record);
    } finally {
      catalog.close();
    }
  }
  return { ok: true, value: record };
}

function quarantineCorruptCatalogDatabase(catalogPath: string): string | undefined {
  if (!existsNoFollow(catalogPath)) return undefined;
  let corrupt = false;
  try {
    const stat = lstatSync(catalogPath);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size < 100) {
      corrupt = true;
    } else {
      const db = new DatabaseSync(immutableFileUrl(catalogPath), { readOnly: true });
      try {
        const check = db.prepare('PRAGMA quick_check').get() as
          { readonly quick_check?: string } | undefined;
        const hasCatalog =
          db
            .prepare(
              "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'project_folder_catalog'",
            )
            .get() !== undefined;
        if (check?.quick_check !== 'ok' || !hasCatalog) {
          corrupt = true;
        }
      } finally {
        db.close();
      }
    }
  } catch {
    corrupt = true;
  }
  if (!corrupt) return undefined;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const quarantinePath = `${catalogPath}.corrupt-${stamp}-${randomUUID().slice(0, 8)}.bak`;
  renameSync(catalogPath, quarantinePath);
  for (const suffix of ['-wal', '-shm', '-journal']) {
    if (existsNoFollow(catalogPath + suffix)) {
      renameSync(catalogPath + suffix, `${quarantinePath}${suffix}`);
    }
  }
  return quarantinePath;
}

export async function rebuildProjectLibraryIndex(options: {
  readonly projectsRoot: string;
  readonly catalogPath: string;
}): Promise<
  LifecycleResult<{
    readonly rebuiltCount: number;
    readonly entries: readonly ProjectLibraryIndexRecord[];
    readonly quarantinedBackupPath?: string;
    readonly skippedFolders: readonly string[];
  }>
> {
  const rootRes = resolveValidatedProjectsRoot(options.projectsRoot);
  if (!rootRes.ok) return rootRes;
  const canonicalProjectsRoot = rootRes.value;

  const catalogParentCheck = validateProjectFolderBoundaryPath(
    dirname(resolve(options.catalogPath)),
    dirname(resolve(options.catalogPath)),
    { allowRootSelf: true, requireExists: true, requireJoyprojSuffix: false },
  );
  if (!catalogParentCheck.ok) {
    return fail(catalogParentCheck.code as LifecycleErrorCode, catalogParentCheck.message);
  }
  const canonicalCatalogPath = join(
    catalogParentCheck.value.canonicalPath,
    basename(options.catalogPath),
  );
  if (existsNoFollow(canonicalCatalogPath) && lstatSync(canonicalCatalogPath).isSymbolicLink()) {
    return fail('unsafe-path', 'Catalog database path is a symlink');
  }

  const quarantinedBackupPath = quarantineCorruptCatalogDatabase(canonicalCatalogPath);

  const dirEntries = readdirSync(canonicalProjectsRoot, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  const rebuiltEntries: ProjectLibraryIndexRecord[] = [];
  const skippedFolders: string[] = [];
  const seenIds = new Set<string>();

  for (const entry of dirEntries) {
    if (entry.name === TRASH_DIR_NAME || entry.name.startsWith('.')) {
      continue;
    }
    if (entry.isSymbolicLink()) {
      if (entry.name.toLowerCase().endsWith('.joyproj')) {
        skippedFolders.push(entry.name);
      }
      continue;
    }
    if (!entry.isDirectory() || !entry.name.toLowerCase().endsWith('.joyproj')) {
      continue;
    }
    const candidatePath = join(canonicalProjectsRoot, entry.name);
    const treeCheck = assertCanonicalSubtreeSafe(candidatePath);
    if (!treeCheck.ok) {
      skippedFolders.push(entry.name);
      continue;
    }
    const opened = await openProjectFolderDiscover(candidatePath, 'read-only');
    if (!opened.ok) {
      skippedFolders.push(entry.name);
      continue;
    }
    try {
      const binding = captureProjectFolderBinding(opened.value);
      if (!binding.ok) {
        skippedFolders.push(entry.name);
        continue;
      }
      const extracted = await withProjectFolderOperation(
        opened.value,
        opened.value.projectId,
        false,
        (db) =>
          extractLibraryIndexFromOpenDb(
            opened.value.root,
            opened.value.projectId,
            db,
            binding.value,
          ),
      );
      if (!extracted.ok || seenIds.has(extracted.value.projectId)) {
        skippedFolders.push(entry.name);
        continue;
      }
      seenIds.add(extracted.value.projectId);
      rebuiltEntries.push(extracted.value);
    } finally {
      await opened.value.close();
    }
  }

  rebuiltEntries.sort((a, b) =>
    a.projectId < b.projectId ? -1 : a.projectId > b.projectId ? 1 : 0,
  );
  const catalog = new SqliteProjectFolderCatalog(canonicalCatalogPath);
  let installed: ProjectLibraryIndexRecord[];
  try {
    catalog.setProjectsRoot(canonicalProjectsRoot);
    installed = catalog.replaceLibraryIndex(rebuiltEntries, canonicalProjectsRoot);
  } finally {
    catalog.close();
  }

  const installedIds = new Set(installed.map((entry) => entry.projectId));
  for (const entry of rebuiltEntries) {
    if (!installedIds.has(entry.projectId)) skippedFolders.push(basename(entry.folderRoot));
  }
  return {
    ok: true,
    value: {
      rebuiltCount: installed.length,
      entries: installed,
      ...(quarantinedBackupPath === undefined ? {} : { quarantinedBackupPath }),
      skippedFolders,
    },
  };
}

// ============================================================================
// OF-010: Missing Media Detection & Byte-Fingerprint Relink
// ============================================================================

export interface MissingProjectMediaItem {
  readonly assetId: string;
  readonly kind: string;
  readonly displayName: string;
  readonly expectedSha256?: string;
  readonly expectedBytes?: number;
  readonly mimeType?: string;
  readonly status: 'missing' | 'corrupted' | 'unresolved';
}

export interface RelinkCandidateDecision {
  readonly path: string;
  readonly fileName: string;
  readonly bytes: number;
  readonly sha256?: string;
  readonly status: 'matched' | 'rejected';
  readonly reason?: 'size-mismatch' | 'sha256-mismatch' | 'unsafe-path';
}

export async function inspectProjectMissingMedia(projectFolder: string): Promise<
  LifecycleResult<{
    readonly projectId: string;
    readonly revision: string | null;
    readonly missingAssets: readonly MissingProjectMediaItem[];
    readonly healthyAssetIds: readonly string[];
  }>
> {
  const opened = await openProjectFolderDiscover(projectFolder, 'read-only');
  if (!opened.ok) return fail(opened.code as LifecycleErrorCode, opened.message);
  try {
    const res = await withProjectFolderOperation(
      opened.value,
      opened.value.projectId,
      false,
      (db) => {
        const lifecycle = readSavedProjectLifecycleFromDatabase(db, opened.value.projectId);
        const revision = lifecycle.kind === 'found' ? lifecycle.head.revision : null;
        const missingAssets: MissingProjectMediaItem[] = [];
        const healthyAssetIds: string[] = [];

        const visualAssets = lifecycle.kind === 'found' ? lifecycle.head.bundle.visual.assets : {};
        for (const asset of Object.values(visualAssets)) {
          if (
            asset.originalIdentity?.state === 'unresolved-import' &&
            (!asset.sha256 || !asset.bytes)
          ) {
            missingAssets.push({
              assetId: asset.id,
              kind: asset.kind,
              displayName: asset.displayName,
              status: 'unresolved',
            });
            continue;
          }
          if (
            typeof asset.sha256 !== 'string' ||
            !HASH_HEX.test(asset.sha256) ||
            typeof asset.bytes !== 'number'
          ) {
            missingAssets.push({
              assetId: asset.id,
              kind: asset.kind,
              displayName: asset.displayName,
              status: 'unresolved',
            });
            continue;
          }
          const mime = asset.descriptor?.mimeType;
          const targetPath = join(opened.value.root, 'assets', `${asset.sha256}.bin`);
          if (!existsNoFollow(targetPath)) {
            missingAssets.push({
              assetId: asset.id,
              kind: asset.kind,
              displayName: asset.displayName,
              expectedSha256: asset.sha256,
              expectedBytes: asset.bytes,
              ...(typeof mime === 'string' ? { mimeType: mime } : {}),
              status: 'missing',
            });
            continue;
          }
          try {
            const actual = sha256File(targetPath);
            if (actual.bytes !== asset.bytes || actual.sha256 !== asset.sha256) {
              missingAssets.push({
                assetId: asset.id,
                kind: asset.kind,
                displayName: asset.displayName,
                expectedSha256: asset.sha256,
                expectedBytes: asset.bytes,
                ...(typeof mime === 'string' ? { mimeType: mime } : {}),
                status: 'corrupted',
              });
            } else if (asset.originalIdentity?.state === 'unresolved-import') {
              missingAssets.push({
                assetId: asset.id,
                kind: asset.kind,
                displayName: asset.displayName,
                expectedSha256: asset.sha256,
                expectedBytes: asset.bytes,
                ...(typeof mime === 'string' ? { mimeType: mime } : {}),
                status: 'missing',
              });
            } else {
              healthyAssetIds.push(asset.id);
            }
          } catch {
            missingAssets.push({
              assetId: asset.id,
              kind: asset.kind,
              displayName: asset.displayName,
              expectedSha256: asset.sha256,
              expectedBytes: asset.bytes,
              ...(typeof mime === 'string' ? { mimeType: mime } : {}),
              status: 'corrupted',
            });
          }
        }
        return { projectId: opened.value.projectId, revision, missingAssets, healthyAssetIds };
      },
    );
    if (!res.ok) return fail(res.code as LifecycleErrorCode, res.message);
    return { ok: true, value: res.value };
  } finally {
    await opened.value.close();
  }
}

function collectSafeCandidateFiles(
  searchDirectories: readonly string[],
  candidateFiles: readonly string[] = [],
): readonly { readonly path: string; readonly safe: boolean }[] {
  const seen = new Set<string>();
  const out: Array<{ readonly path: string; readonly safe: boolean }> = [];
  const pushFile = (filePath: string) => {
    const abs = resolve(filePath);
    const key = comparablePath(abs);
    if (seen.has(key)) return;
    seen.add(key);
    try {
      const st = lstatSync(abs);
      if (
        st.isSymbolicLink() ||
        !st.isFile() ||
        comparablePath(realpathSync.native(abs)) !== comparablePath(abs)
      ) {
        out.push({ path: abs, safe: false });
        return;
      }
      out.push({ path: abs, safe: true });
    } catch {
      // ignore missing explicit candidate
    }
  };

  for (const file of candidateFiles) pushFile(file);
  for (const rawDir of searchDirectories) {
    const dir = resolve(rawDir);
    if (!existsNoFollow(dir)) continue;
    const dirStat = lstatSync(dir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue;
    if (comparablePath(realpathSync.native(dir)) !== comparablePath(dir)) continue;
    const stack = [dir];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      const entries = readdirSync(cur, { withFileTypes: true }).sort((a, b) =>
        a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
      );
      for (const entry of entries) {
        const full = join(cur, entry.name);
        if (entry.isSymbolicLink()) continue;
        const st = lstatSync(full);
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) {
          if (comparablePath(realpathSync.native(full)) === comparablePath(full)) {
            stack.push(full);
          }
        } else if (st.isFile()) {
          pushFile(full);
        }
      }
    }
  }
  out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return out;
}

export function scanCandidateMediaByFingerprint(options: {
  readonly expectedSha256: string;
  readonly expectedBytes: number;
  readonly searchDirectories?: readonly string[];
  readonly candidateFiles?: readonly string[];
}): {
  readonly matchedPath?: string;
  readonly decisions: readonly RelinkCandidateDecision[];
} {
  const candidates = collectSafeCandidateFiles(
    options.searchDirectories ?? [],
    options.candidateFiles ?? [],
  );
  const decisions: RelinkCandidateDecision[] = [];
  let matchedPath: string | undefined;

  for (const candidate of candidates) {
    if (!candidate.safe) {
      decisions.push({
        path: candidate.path,
        fileName: basename(candidate.path),
        bytes: -1,
        status: 'rejected',
        reason: 'unsafe-path',
      });
      continue;
    }
    const stat = lstatSync(candidate.path);
    if (stat.size !== options.expectedBytes) {
      decisions.push({
        path: candidate.path,
        fileName: basename(candidate.path),
        bytes: stat.size,
        status: 'rejected',
        reason: 'size-mismatch',
      });
      continue;
    }
    const actual = sha256File(candidate.path);
    if (actual.bytes !== options.expectedBytes || actual.sha256 !== options.expectedSha256) {
      decisions.push({
        path: candidate.path,
        fileName: basename(candidate.path),
        bytes: actual.bytes,
        sha256: actual.sha256,
        status: 'rejected',
        reason: 'sha256-mismatch',
      });
      continue;
    }
    decisions.push({
      path: candidate.path,
      fileName: basename(candidate.path),
      bytes: actual.bytes,
      sha256: actual.sha256,
      status: 'matched',
    });
    matchedPath ??= candidate.path;
  }

  return { ...(matchedPath === undefined ? {} : { matchedPath }), decisions };
}

export async function relinkMissingMediaByFingerprint(options: {
  readonly projectFolder: string;
  readonly assetId?: string;
  readonly searchDirectories?: readonly string[];
  readonly candidateFiles?: readonly string[];
  readonly expectedRevision?: string;
  readonly scratchRoot?: string;
}): Promise<
  LifecycleResult<{
    readonly projectId: string;
    readonly revision: string | null;
    readonly relinkedAssetIds: readonly string[];
    readonly matchedFiles: Readonly<Record<string, string>>;
    readonly decisionsByAsset: Readonly<Record<string, readonly RelinkCandidateDecision[]>>;
    readonly verifiedPlaybackReady: boolean;
    readonly verifiedExportReady: boolean;
  }>
> {
  const missingReport = await inspectProjectMissingMedia(options.projectFolder);
  if (!missingReport.ok) return missingReport;
  if (
    options.expectedRevision !== undefined &&
    missingReport.value.revision !== options.expectedRevision
  ) {
    return fail('stale', 'Project revision changed before relink');
  }

  const targets =
    options.assetId === undefined
      ? missingReport.value.missingAssets
      : missingReport.value.missingAssets.filter((item) => item.assetId === options.assetId);

  if (targets.length === 0) {
    return options.assetId === undefined
      ? {
          ok: true,
          value: {
            projectId: missingReport.value.projectId,
            revision: missingReport.value.revision,
            relinkedAssetIds: [],
            matchedFiles: {},
            decisionsByAsset: {},
            verifiedPlaybackReady: true,
            verifiedExportReady: true,
          },
        }
      : fail(
          'missing',
          `Requested missing asset "${options.assetId}" is not missing or has no fingerprint`,
        );
  }

  const opened = await openProjectFolderDiscover(options.projectFolder, 'write');
  if (!opened.ok) return fail(opened.code as LifecycleErrorCode, opened.message);

  const scratchParent = realpathSync.native(options.scratchRoot ?? tmpdir());
  const scratchDir = mkdtempSync(join(scratchParent, 'joy-relink-verify-'));
  try {
    let lockedRevision = missingReport.value.revision;
    const lockedRevisionCheck = await withProjectFolderOperation(
      opened.value,
      opened.value.projectId,
      false,
      (db) => {
        const lifecycle = readSavedProjectLifecycleFromDatabase(db, opened.value.projectId);
        if (lifecycle.kind === 'found') {
          if (lifecycle.state !== 'active') {
            return fail('wrong-project', 'Cannot relink media on an inactive or trashed project');
          }
          lockedRevision = lifecycle.head.revision;
          if (
            options.expectedRevision !== undefined &&
            lifecycle.head.revision !== options.expectedRevision
          ) {
            return fail('stale', 'Project revision changed before relink');
          }
        } else if (options.expectedRevision !== undefined) {
          return fail('stale', 'Project revision does not match expected revision');
        }
        return { ok: true as const, value: true as const };
      },
    );
    if (!lockedRevisionCheck.ok) {
      return fail(lockedRevisionCheck.code as LifecycleErrorCode, lockedRevisionCheck.message);
    }
    if (!lockedRevisionCheck.value.ok) {
      return lockedRevisionCheck.value;
    }

    const relinkedAssetIds: string[] = [];
    const matchedFiles: Record<string, string> = {};
    const decisionsByAsset: Record<string, readonly RelinkCandidateDecision[]> = {};
    let currentRevision: string | null = lockedRevision;

    for (let targetIdx = 0; targetIdx < targets.length; targetIdx += 1) {
      const target = targets[targetIdx]!;
      if (!target.expectedSha256 || !target.expectedBytes) {
        return fail(
          'no-matching-candidate',
          `Missing asset "${target.assetId}" has no recorded cryptographic fingerprint`,
        );
      }
      const scan = scanCandidateMediaByFingerprint({
        expectedSha256: target.expectedSha256,
        expectedBytes: target.expectedBytes,
        ...(options.searchDirectories === undefined
          ? {}
          : { searchDirectories: options.searchDirectories }),
        ...(options.candidateFiles === undefined ? {} : { candidateFiles: options.candidateFiles }),
      });
      decisionsByAsset[target.assetId] = scan.decisions;
      if (scan.matchedPath === undefined) {
        return fail(
          'no-matching-candidate',
          `No candidate file matched exact byte size and SHA-256 fingerprint for "${target.displayName}"`,
        );
      }

      // Only after verifying a matching candidate, remove any corrupted destination file at assets/<sha256>.bin
      const destAssetPath = join(opened.value.root, 'assets', `${target.expectedSha256}.bin`);
      if (existsNoFollow(destAssetPath)) {
        const destDigest = sha256File(destAssetPath);
        if (
          destDigest.bytes !== target.expectedBytes ||
          destDigest.sha256 !== target.expectedSha256
        ) {
          rmSync(destAssetPath, { force: true });
        }
      }

      let existingMimeType: string | undefined;
      let existingAssetRow = false;
      const rowCheck = await withProjectFolderOperation(
        opened.value,
        opened.value.projectId,
        false,
        (db) => {
          const cols = (
            db.prepare('PRAGMA table_info(joy_folder_assets)').all() as Array<{ name: string }>
          ).map((c) => c.name);
          const hasMime = cols.includes('mime_type');
          const row = db
            .prepare(
              `SELECT display_name${hasMime ? ', mime_type' : ''} FROM joy_folder_assets WHERE asset_id = ?`,
            )
            .get(target.assetId) as
            { readonly display_name: string; readonly mime_type?: string | null } | undefined;
          if (row !== undefined) {
            existingAssetRow = true;
            if (typeof row.mime_type === 'string') existingMimeType = row.mime_type;
          }
        },
      );
      if (!rowCheck.ok) {
        return fail(rowCheck.code as LifecycleErrorCode, rowCheck.message);
      }

      const imported = await importProjectFolderAsset(opened.value, {
        id: target.assetId,
        kind: target.kind,
        displayName: target.displayName,
        path: scan.matchedPath,
        expectedSha256: target.expectedSha256,
        expectedBytes: target.expectedBytes,
        ...(!existingAssetRow && target.mimeType !== undefined
          ? { mimeType: target.mimeType }
          : existingMimeType !== undefined
            ? { mimeType: existingMimeType }
            : {}),
      });
      if (!imported.ok) {
        return fail(imported.code as LifecycleErrorCode, imported.message);
      }

      const expectedRevisionForCommit =
        targetIdx === 0 && options.expectedRevision !== undefined
          ? options.expectedRevision
          : currentRevision;

      // Clear unresolved-import marker on the asset in project_heads if present, enforcing CAS inside write lock.
      const clearStateRes = await withProjectFolderOperation(
        opened.value,
        opened.value.projectId,
        true,
        (db) => {
          const lifecycle = readSavedProjectLifecycleFromDatabase(db, opened.value.projectId);
          if (lifecycle.kind !== 'found') {
            if (expectedRevisionForCommit !== null) {
              return fail('stale', 'Project revision changed before relink commit');
            }
            return { ok: true as const, value: true as const };
          }
          if (lifecycle.state !== 'active') {
            return fail('wrong-project', 'Cannot relink media on an inactive or trashed project');
          }
          if (
            expectedRevisionForCommit !== null &&
            lifecycle.head.revision !== expectedRevisionForCommit
          ) {
            return fail('stale', 'Project revision changed before relink commit');
          }
          const assetRecord = lifecycle.head.bundle.visual.assets[target.assetId];
          if (assetRecord?.originalIdentity?.state === 'unresolved-import') {
            const { originalIdentity: _removed, ...cleanAsset } = assetRecord;
            const nextBundle = {
              ...lifecycle.head.bundle,
              visual: {
                ...lifecycle.head.bundle.visual,
                assets: {
                  ...lifecycle.head.bundle.visual.assets,
                  [target.assetId]: cleanAsset,
                },
              },
            };
            const headStore = new SqliteProjectHeadStore({ database: db });
            try {
              const receipt = headStore.commitWithUndo({
                projectId: opened.value.projectId,
                requestKey: `relink-clear-${target.assetId}-${randomUUID()}`,
                expectedRevision: expectedRevisionForCommit ?? lifecycle.head.revision,
                policyDigest: 'joy-relink-fingerprint-v1',
                operationDigest: createHash('sha256')
                  .update(
                    JSON.stringify({ assetId: target.assetId, sha256: target.expectedSha256 }),
                    'utf8',
                  )
                  .digest('hex'),
                bundle: nextBundle,
              });
              currentRevision = receipt.resultingRevision;
            } catch (error) {
              if (error instanceof StaleProjectHeadError) {
                return fail('stale', error.message);
              }
              throw error;
            } finally {
              headStore.close();
            }
          }
          return { ok: true as const, value: true as const };
        },
      );
      if (!clearStateRes.ok) {
        return fail(clearStateRes.code as LifecycleErrorCode, clearStateRes.message);
      }
      if (!clearStateRes.value.ok) {
        return clearStateRes.value;
      }

      // Verify export readiness (materialized copy + full SHA-256 readback) and playback preview probe.
      const materialized = await materializeProjectFolderAsset(
        opened.value,
        {
          id: target.assetId,
          kind: target.kind,
          sha256: target.expectedSha256,
          bytes: target.expectedBytes,
        },
        scratchDir,
      );
      if (!materialized.ok) {
        return fail(materialized.code as LifecycleErrorCode, materialized.message);
      }
      try {
        const verifiedCopy = sha256File(materialized.value.path);
        if (
          verifiedCopy.bytes !== target.expectedBytes ||
          verifiedCopy.sha256 !== target.expectedSha256
        ) {
          return fail(
            'damaged',
            'Materialized relinked asset failed SHA-256 readback verification',
          );
        }
      } finally {
        await materialized.value.dispose();
      }

      const previewReady = await withProjectFolderOperation(
        opened.value,
        opened.value.projectId,
        false,
        (db) =>
          readFolderPreview(
            opened.value,
            db,
            {
              assetId: target.assetId,
              mode: target.expectedBytes! <= 32 * 1024 * 1024 ? 'probe' : 'probe-recovery',
            },
            undefined,
            scratchDir,
          ),
      );
      if (!previewReady.ok || previewReady.value.kind !== 'available') {
        return fail('damaged', 'Relinked asset is not playback-ready');
      }

      relinkedAssetIds.push(target.assetId);
      matchedFiles[target.assetId] = scan.matchedPath;
    }

    await withProjectFolderOperation(opened.value, opened.value.projectId, true, (db) => {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    });

    return {
      ok: true,
      value: {
        projectId: opened.value.projectId,
        revision: currentRevision,
        relinkedAssetIds,
        matchedFiles,
        decisionsByAsset,
        verifiedPlaybackReady: true,
        verifiedExportReady: true,
      },
    };
  } finally {
    await opened.value.close();
    cleanupWalSidecars(join(options.projectFolder, 'project.sqlite'));
    rmSync(scratchDir, { recursive: true, force: true });
  }
}

// ============================================================================
// OF-015: Saved Versions, Previews, Retention Cap & Non-Destructive Restore
// ============================================================================

export interface SavedVersionRecord {
  readonly versionId: string;
  readonly projectId: string;
  readonly sequenceNumber: number;
  readonly sourceRevision: string;
  readonly label: string;
  readonly pinned: boolean;
  readonly kind: 'manual' | 'pre-restore-auto';
  readonly createdAt: string;
  readonly snapshotSha256: string;
  readonly previewRelativePath?: string;
  readonly previewSha256: string;
  readonly previewBytes?: number;
  readonly previewMimeType?: string;
}

export interface ExpiredSavedVersionRecord {
  readonly versionId: string;
  readonly projectId: string;
  readonly sequenceNumber: number;
  readonly sourceRevision: string;
  readonly label: string;
  readonly createdAt: string;
  readonly expiredAt: string;
  readonly reason: 'retention-cap';
}

function ensureSavedVersionSchema(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS joy_saved_versions (
    version_id TEXT PRIMARY KEY NOT NULL,
    project_id TEXT NOT NULL,
    sequence_number INTEGER NOT NULL,
    source_revision TEXT NOT NULL,
    label TEXT NOT NULL,
    pinned INTEGER NOT NULL DEFAULT 0,
    kind TEXT NOT NULL DEFAULT 'manual',
    created_at TEXT NOT NULL,
    snapshot_sha256 TEXT NOT NULL,
    bundle_json TEXT NOT NULL,
    preview_relative_path TEXT,
    preview_sha256 TEXT NOT NULL,
    preview_bytes INTEGER,
    preview_mime_type TEXT
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS joy_saved_version_expirations (
    version_id TEXT PRIMARY KEY NOT NULL,
    project_id TEXT NOT NULL,
    sequence_number INTEGER NOT NULL,
    source_revision TEXT NOT NULL,
    label TEXT NOT NULL,
    created_at TEXT NOT NULL,
    expired_at TEXT NOT NULL,
    reason TEXT NOT NULL
  )`);
}

function rowToSavedVersion(row: Record<string, unknown>): SavedVersionRecord {
  return {
    versionId: row['version_id'] as string,
    projectId: row['project_id'] as string,
    sequenceNumber: row['sequence_number'] as number,
    sourceRevision: row['source_revision'] as string,
    label: row['label'] as string,
    pinned: row['pinned'] === 1,
    kind: row['kind'] === 'pre-restore-auto' ? 'pre-restore-auto' : 'manual',
    createdAt: row['created_at'] as string,
    snapshotSha256: row['snapshot_sha256'] as string,
    ...(typeof row['preview_relative_path'] === 'string'
      ? { previewRelativePath: row['preview_relative_path'] }
      : {}),
    previewSha256: row['preview_sha256'] as string,
    ...(typeof row['preview_bytes'] === 'number' ? { previewBytes: row['preview_bytes'] } : {}),
    ...(typeof row['preview_mime_type'] === 'string'
      ? { previewMimeType: row['preview_mime_type'] }
      : {}),
  };
}

function rowToExpiredVersion(row: Record<string, unknown>): ExpiredSavedVersionRecord {
  return {
    versionId: row['version_id'] as string,
    projectId: row['project_id'] as string,
    sequenceNumber: row['sequence_number'] as number,
    sourceRevision: row['source_revision'] as string,
    label: row['label'] as string,
    createdAt: row['created_at'] as string,
    expiredAt: row['expired_at'] as string,
    reason: 'retention-cap',
  };
}

export async function createSavedVersion(options: {
  readonly projectFolder: string;
  readonly label: string;
  readonly pinned?: boolean;
  readonly maxVersions?: number;
  readonly previewFrame?: {
    readonly bytes: Uint8Array;
    readonly mimeType?: string;
    readonly extension?: string;
  };
  readonly expectedRevision?: string;
  readonly now?: () => string;
}): Promise<
  LifecycleResult<{
    readonly version: SavedVersionRecord;
    readonly retainedVersions: readonly SavedVersionRecord[];
    readonly newlyExpiredVersions: readonly ExpiredSavedVersionRecord[];
    readonly expiredVersions: readonly ExpiredSavedVersionRecord[];
  }>
> {
  if (
    !options.label ||
    typeof options.label !== 'string' ||
    options.label.trim().length === 0 ||
    options.label.length > 255
  ) {
    return fail('invalid-input', 'Version label must be a non-empty string up to 255 chars');
  }
  const maxVersions = options.maxVersions ?? 10;
  if (!Number.isSafeInteger(maxVersions) || maxVersions < 1 || maxVersions > 1000) {
    return fail('invalid-input', 'maxVersions must be a positive integer between 1 and 1000');
  }

  let pendingPreviewExt: string | null = null;
  let pendingPreviewBytes: Uint8Array | null = null;
  let pendingPreviewMime: string | null = null;
  if (options.previewFrame !== undefined) {
    if (
      !(options.previewFrame.bytes instanceof Uint8Array) ||
      options.previewFrame.bytes.byteLength < 1
    ) {
      return fail('invalid-input', 'Preview frame bytes must be non-empty');
    }
    const extRaw = (options.previewFrame.extension ?? 'png').replace(/^\./, '').toLowerCase();
    if (!/^[a-z0-9]{1,8}$/u.test(extRaw)) {
      return fail('invalid-input', 'Invalid preview frame extension');
    }
    pendingPreviewExt = extRaw;
    pendingPreviewBytes = options.previewFrame.bytes;
    pendingPreviewMime = options.previewFrame.mimeType ?? 'image/png';
  }

  const opened = await openProjectFolderDiscover(options.projectFolder, 'write');
  if (!opened.ok) return fail(opened.code as LifecycleErrorCode, opened.message);

  const previewsToUnlink: string[] = [];
  try {
    const now = options.now ?? (() => new Date().toISOString());
    const versionId = `ver-${randomUUID()}`;

    const op = await withProjectFolderOperation(
      opened.value,
      opened.value.projectId,
      true,
      (db) => {
        const lifecycle = readSavedProjectLifecycleFromDatabase(db, opened.value.projectId);
        if (lifecycle.kind !== 'found' || lifecycle.state !== 'active') {
          return fail('wrong-project', 'Saved versions require an active saved project head');
        }
        if (
          options.expectedRevision !== undefined &&
          lifecycle.head.revision !== options.expectedRevision
        ) {
          return fail('stale', 'Project revision changed before creating saved version');
        }

        ensureSavedVersionSchema(db);
        if (options.pinned !== true) {
          const pinnedCountRow = db
            .prepare(
              "SELECT COUNT(*) AS cnt FROM joy_saved_versions WHERE project_id = ? AND kind = 'manual' AND pinned = 1",
            )
            .get(opened.value.projectId) as { readonly cnt: number };
          if (pinnedCountRow.cnt >= maxVersions) {
            return fail(
              'invalid-input',
              `Cannot save unpinned version: ${pinnedCountRow.cnt} pinned version(s) already meet retention cap ${maxVersions}`,
            );
          }
        }

        let previewRelPath: string | null = null;
        let previewSha256 = '';
        let previewBytes: number | null = null;
        let previewMimeType: string | null = null;
        let writtenPreviewAbs: string | null = null;

        if (pendingPreviewBytes !== null && pendingPreviewExt !== null) {
          const versionsDir = join(opened.value.root, 'versions');
          const previewsDir = join(versionsDir, 'previews');
          mkdirSync(previewsDir, { recursive: true });
          const checkTree = assertCanonicalSubtreeSafe(versionsDir);
          if (!checkTree.ok) return fail(checkTree.code as LifecycleErrorCode, checkTree.message);
          previewRelPath = `versions/previews/${versionId}.${pendingPreviewExt}`;
          const absPreview = join(opened.value.root, previewRelPath);
          writeAtomicFileSync(absPreview, pendingPreviewBytes);
          writtenPreviewAbs = absPreview;
          previewSha256 = createHash('sha256').update(pendingPreviewBytes).digest('hex');
          previewBytes = pendingPreviewBytes.byteLength;
          previewMimeType = pendingPreviewMime;
        }

        const bundleJson = JSON.stringify(lifecycle.head.bundle);
        const snapshotSha256 = createHash('sha256').update(bundleJson, 'utf8').digest('hex');
        if (!previewSha256) {
          previewSha256 = snapshotSha256;
        }

        const seqRow = db
          .prepare(
            'SELECT COALESCE(MAX(sequence_number), 0) AS max_seq FROM joy_saved_versions WHERE project_id = ?',
          )
          .get(opened.value.projectId) as { readonly max_seq: number };
        const expSeqRow = db
          .prepare(
            'SELECT COALESCE(MAX(sequence_number), 0) AS max_seq FROM joy_saved_version_expirations WHERE project_id = ?',
          )
          .get(opened.value.projectId) as { readonly max_seq: number };
        const sequenceNumber = Math.max(seqRow.max_seq, expSeqRow.max_seq) + 1;
        const createdAt = now();

        const newlyExpired: ExpiredSavedVersionRecord[] = [];
        db.exec('BEGIN IMMEDIATE');
        try {
          db.prepare(
            `INSERT INTO joy_saved_versions
             (version_id, project_id, sequence_number, source_revision, label, pinned, kind, created_at, snapshot_sha256, bundle_json, preview_relative_path, preview_sha256, preview_bytes, preview_mime_type)
           VALUES (?, ?, ?, ?, ?, ?, 'manual', ?, ?, ?, ?, ?, ?, ?)`,
          ).run(
            versionId,
            opened.value.projectId,
            sequenceNumber,
            lifecycle.head.revision,
            options.label.trim(),
            options.pinned === true ? 1 : 0,
            createdAt,
            snapshotSha256,
            bundleJson,
            previewRelPath,
            previewSha256,
            previewBytes,
            previewMimeType,
          );

          for (;;) {
            const countRow = db
              .prepare(
                "SELECT COUNT(*) AS cnt FROM joy_saved_versions WHERE project_id = ? AND kind = 'manual'",
              )
              .get(opened.value.projectId) as { readonly cnt: number };
            if (countRow.cnt <= maxVersions) break;
            const victim = db
              .prepare(
                `SELECT version_id, project_id, sequence_number, source_revision, label, created_at, preview_relative_path
               FROM joy_saved_versions
               WHERE project_id = ? AND kind = 'manual' AND pinned = 0 AND version_id != ?
               ORDER BY sequence_number ASC
               LIMIT 1`,
              )
              .get(opened.value.projectId, versionId) as
              | {
                  readonly version_id: string;
                  readonly project_id: string;
                  readonly sequence_number: number;
                  readonly source_revision: string;
                  readonly label: string;
                  readonly created_at: string;
                  readonly preview_relative_path: string | null;
                }
              | undefined;
            if (victim === undefined) break;
            const expiredAt = now();
            db.prepare(
              `INSERT INTO joy_saved_version_expirations
               (version_id, project_id, sequence_number, source_revision, label, created_at, expired_at, reason)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'retention-cap')`,
            ).run(
              victim.version_id,
              victim.project_id,
              victim.sequence_number,
              victim.source_revision,
              victim.label,
              victim.created_at,
              expiredAt,
            );
            db.prepare('DELETE FROM joy_saved_versions WHERE version_id = ?').run(
              victim.version_id,
            );
            if (victim.preview_relative_path) previewsToUnlink.push(victim.preview_relative_path);
            newlyExpired.push({
              versionId: victim.version_id,
              projectId: victim.project_id,
              sequenceNumber: victim.sequence_number,
              sourceRevision: victim.source_revision,
              label: victim.label,
              createdAt: victim.created_at,
              expiredAt,
              reason: 'retention-cap',
            });
          }
          db.exec('COMMIT');
        } catch (error) {
          if (db.isTransaction) db.exec('ROLLBACK');
          if (writtenPreviewAbs !== null && existsNoFollow(writtenPreviewAbs)) {
            rmSync(writtenPreviewAbs, { force: true });
          }
          throw error;
        }

        db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
        const retainedRows = db
          .prepare(
            'SELECT * FROM joy_saved_versions WHERE project_id = ? ORDER BY sequence_number ASC',
          )
          .all(opened.value.projectId) as Record<string, unknown>[];
        const expiredRows = db
          .prepare(
            'SELECT * FROM joy_saved_version_expirations WHERE project_id = ? ORDER BY sequence_number ASC',
          )
          .all(opened.value.projectId) as Record<string, unknown>[];
        const createdRow = retainedRows.find((row) => row['version_id'] === versionId);
        if (!createdRow) {
          if (writtenPreviewAbs !== null && existsNoFollow(writtenPreviewAbs)) {
            rmSync(writtenPreviewAbs, { force: true });
          }
          return fail('io', 'Created version was unexpectedly evicted');
        }
        return {
          ok: true as const,
          value: {
            version: rowToSavedVersion(createdRow),
            retainedVersions: retainedRows.map(rowToSavedVersion),
            newlyExpiredVersions: newlyExpired,
            expiredVersions: expiredRows.map(rowToExpiredVersion),
          },
        };
      },
    );
    if (!op.ok) return fail(op.code as LifecycleErrorCode, op.message);
    if (!op.value.ok) return op.value;

    for (const relPath of previewsToUnlink) {
      const abs = join(opened.value.root, relPath);
      if (existsNoFollow(abs) && !lstatSync(abs).isSymbolicLink()) {
        rmSync(abs, { force: true });
      }
    }
    return op.value;
  } finally {
    await opened.value.close();
    cleanupWalSidecars(join(options.projectFolder, 'project.sqlite'));
  }
}

export async function listSavedVersions(projectFolder: string): Promise<
  LifecycleResult<{
    readonly projectId: string;
    readonly versions: readonly SavedVersionRecord[];
    readonly expiredVersions: readonly ExpiredSavedVersionRecord[];
  }>
> {
  const opened = await openProjectFolderDiscover(projectFolder, 'read-only');
  if (!opened.ok) return fail(opened.code as LifecycleErrorCode, opened.message);
  try {
    const res = await withProjectFolderOperation(
      opened.value,
      opened.value.projectId,
      false,
      (db) => {
        const hasVersions =
          db
            .prepare(
              "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'joy_saved_versions'",
            )
            .get() !== undefined;
        if (!hasVersions) {
          return { projectId: opened.value.projectId, versions: [], expiredVersions: [] };
        }
        const retainedRows = db
          .prepare(
            'SELECT * FROM joy_saved_versions WHERE project_id = ? ORDER BY sequence_number ASC',
          )
          .all(opened.value.projectId) as Record<string, unknown>[];
        const hasExpired =
          db
            .prepare(
              "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'joy_saved_version_expirations'",
            )
            .get() !== undefined;
        const expiredRows = hasExpired
          ? (db
              .prepare(
                'SELECT * FROM joy_saved_version_expirations WHERE project_id = ? ORDER BY sequence_number ASC',
              )
              .all(opened.value.projectId) as Record<string, unknown>[])
          : [];
        return {
          projectId: opened.value.projectId,
          versions: retainedRows.map(rowToSavedVersion),
          expiredVersions: expiredRows.map(rowToExpiredVersion),
        };
      },
    );
    if (!res.ok) return fail(res.code as LifecycleErrorCode, res.message);
    return { ok: true, value: res.value };
  } finally {
    await opened.value.close();
  }
}

export async function restoreSavedVersion(options: {
  readonly projectFolder: string;
  readonly versionId: string;
  readonly expectedRevision?: string;
  readonly preserveLabel?: string;
  readonly now?: () => string;
}): Promise<
  LifecycleResult<{
    readonly projectId: string;
    readonly restoredVersionId: string;
    readonly resultingRevision: string;
    readonly preservedCurrentVersion: SavedVersionRecord;
  }>
> {
  if (!options.versionId || typeof options.versionId !== 'string') {
    return fail('invalid-input', 'versionId is required');
  }
  const opened = await openProjectFolderDiscover(options.projectFolder, 'write');
  if (!opened.ok) return fail(opened.code as LifecycleErrorCode, opened.message);

  try {
    const now = options.now ?? (() => new Date().toISOString());
    const op = await withProjectFolderOperation(
      opened.value,
      opened.value.projectId,
      true,
      (db) => {
        const lifecycle = readSavedProjectLifecycleFromDatabase(db, opened.value.projectId);
        if (lifecycle.kind !== 'found' || lifecycle.state !== 'active') {
          return fail(
            'wrong-project',
            'Cannot restore saved version on an inactive or trashed project',
          );
        }
        if (
          options.expectedRevision !== undefined &&
          lifecycle.head.revision !== options.expectedRevision
        ) {
          return fail('stale', 'Project revision changed before version restore');
        }

        ensureSavedVersionSchema(db);
        const targetRow = db
          .prepare('SELECT * FROM joy_saved_versions WHERE project_id = ? AND version_id = ?')
          .get(opened.value.projectId, options.versionId) as Record<string, unknown> | undefined;
        if (targetRow === undefined) {
          return fail('missing', `Saved version "${options.versionId}" not found`);
        }

        const targetBundleJson = targetRow['bundle_json'] as string;
        const expectedSnapshotSha = targetRow['snapshot_sha256'] as string;
        if (
          createHash('sha256').update(targetBundleJson, 'utf8').digest('hex') !==
          expectedSnapshotSha
        ) {
          return fail('damaged', 'Saved version snapshot checksum verification failed');
        }
        const targetBundleRaw: unknown = JSON.parse(targetBundleJson);
        const targetRecord =
          typeof targetBundleRaw === 'object' &&
          targetBundleRaw !== null &&
          !Array.isArray(targetBundleRaw)
            ? (targetBundleRaw as Record<string, unknown>)
            : undefined;
        if (targetRecord === undefined) {
          return fail('damaged', 'Saved version snapshot bundle is not an object');
        }
        const targetTimeline =
          typeof targetRecord['timeline'] === 'object' &&
          targetRecord['timeline'] !== null &&
          !Array.isArray(targetRecord['timeline'])
            ? (targetRecord['timeline'] as Record<string, unknown>)
            : undefined;
        const targetVisual =
          typeof targetRecord['visual'] === 'object' &&
          targetRecord['visual'] !== null &&
          !Array.isArray(targetRecord['visual'])
            ? (targetRecord['visual'] as Record<string, unknown>)
            : undefined;
        const targetLooks =
          typeof targetRecord['lookInstances'] === 'object' &&
          targetRecord['lookInstances'] !== null &&
          !Array.isArray(targetRecord['lookInstances'])
            ? (targetRecord['lookInstances'] as Record<string, unknown>)
            : undefined;

        // Capture and preserve the current pre-restore edit BEFORE applying the restore.
        const preRestoreId = `ver-prerestore-${randomUUID()}`;
        const preRestoreJson = JSON.stringify(lifecycle.head.bundle);
        const preRestoreSha = createHash('sha256').update(preRestoreJson, 'utf8').digest('hex');
        const seqRow = db
          .prepare(
            'SELECT COALESCE(MAX(sequence_number), 0) AS max_seq FROM joy_saved_versions WHERE project_id = ?',
          )
          .get(opened.value.projectId) as { readonly max_seq: number };
        const expSeqRow = db
          .prepare(
            'SELECT COALESCE(MAX(sequence_number), 0) AS max_seq FROM joy_saved_version_expirations WHERE project_id = ?',
          )
          .get(opened.value.projectId) as { readonly max_seq: number };
        const nextSeq = Math.max(seqRow.max_seq, expSeqRow.max_seq) + 1;
        const createdAt = now();
        const preserveLabel =
          options.preserveLabel ?? `Pre-restore (${String(targetRow['label'])})`;

        const prevUpdatedMs = Date.parse(lifecycle.head.bundle.visual.updatedAt);
        const targetUpdatedAt =
          typeof targetVisual?.['updatedAt'] === 'string' ? targetVisual['updatedAt'] : '';
        const targetUpdatedMs = Date.parse(targetUpdatedAt);
        const nowMs = Date.now();
        const safeUpdatedAt = new Date(
          Math.max(
            nowMs,
            Number.isFinite(prevUpdatedMs) ? prevUpdatedMs + 1 : 0,
            Number.isFinite(targetUpdatedMs) ? targetUpdatedMs + 1 : 0,
          ),
        ).toISOString();
        const restoredBundle = {
          ...targetRecord,
          ...(targetTimeline === undefined
            ? {}
            : { timeline: { ...targetTimeline, id: opened.value.projectId } }),
          ...(targetVisual === undefined
            ? {}
            : {
                visual: { ...targetVisual, id: opened.value.projectId, updatedAt: safeUpdatedAt },
              }),
          ...(targetLooks === undefined
            ? {}
            : { lookInstances: { ...targetLooks, id: opened.value.projectId } }),
        } as unknown as typeof lifecycle.head.bundle;

        const headStore = new SqliteProjectHeadStore({ database: db });
        let resultingRevision: string;
        try {
          const receipt = headStore.commitWithUndo(
            {
              projectId: opened.value.projectId,
              requestKey: `restore-version-${options.versionId}-${randomUUID()}`,
              expectedRevision: lifecycle.head.revision,
              policyDigest: 'joy-saved-version-restore-v1',
              operationDigest: createHash('sha256')
                .update(
                  JSON.stringify({
                    versionId: options.versionId,
                    snapshotSha256: expectedSnapshotSha,
                  }),
                  'utf8',
                )
                .digest('hex'),
              bundle: restoredBundle,
            },
            undefined,
            undefined,
            (txDb) => {
              txDb
                .prepare(
                  `INSERT INTO joy_saved_versions
                   (version_id, project_id, sequence_number, source_revision, label, pinned, kind, created_at, snapshot_sha256, bundle_json, preview_relative_path, preview_sha256, preview_bytes, preview_mime_type)
                 VALUES (?, ?, ?, ?, ?, 1, 'pre-restore-auto', ?, ?, ?, NULL, ?, NULL, NULL)`,
                )
                .run(
                  preRestoreId,
                  opened.value.projectId,
                  nextSeq,
                  lifecycle.head.revision,
                  preserveLabel,
                  createdAt,
                  preRestoreSha,
                  preRestoreJson,
                  preRestoreSha,
                );
            },
          );
          resultingRevision = receipt.resultingRevision;
        } catch (error) {
          if (error instanceof StaleProjectHeadError) {
            return fail('stale', error.message);
          }
          return fail(
            'damaged',
            error instanceof Error ? error.message : 'Failed to commit restored version',
          );
        } finally {
          headStore.close();
        }
        db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
        const preservedRow = db
          .prepare('SELECT * FROM joy_saved_versions WHERE version_id = ?')
          .get(preRestoreId) as Record<string, unknown>;
        return {
          ok: true as const,
          value: {
            projectId: opened.value.projectId,
            restoredVersionId: options.versionId,
            resultingRevision,
            preservedCurrentVersion: rowToSavedVersion(preservedRow),
          },
        };
      },
    );
    if (!op.ok) return fail(op.code as LifecycleErrorCode, op.message);
    return op.value;
  } finally {
    await opened.value.close();
    cleanupWalSidecars(join(options.projectFolder, 'project.sqlite'));
  }
}

export { projectFolderName };
