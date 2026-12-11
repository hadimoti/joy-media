import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  createFolderProject,
  materializeProjectFolderAsset,
  openProjectFolder,
  projectFolderName,
  readSavedProjectLifecycleFromDatabase,
  readSavedProjectOperationReceiptFromDatabase,
  rewriteProjectBundleIdentity,
  sameProjectFolderBinding,
  SqliteProjectFolderCatalog,
  StaleProjectHeadError,
  MAX_FOLDER_ORIGINAL_BYTES,
  validateFolderProjectInitialOriginals,
  verifyCanonicalProjectIdPositions,
  withProjectFolderOperation,
  ProjectHeadRequestConflictError,
  ProjectHeadRequestRetiredError,
  type ProjectFolderHandle,
  type ProjectHeadCommitRequest,
  type MaterializedFolderAsset,
} from '@joy-media/project-persistence/desktop';
import { CommandFailure, usageFailure } from '../utils/project-loader.js';
import { openSelectedFolder } from '../utils/project-folder-route.js';
import { FOLDER_DUPLICATE_CLEANUP_WARNING } from '../utils/folder-cleanup-warning.js';
export { FOLDER_DUPLICATE_CLEANUP_WARNING } from '../utils/folder-cleanup-warning.js';

const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');

interface DuplicateOptions {
  readonly catalogPath: string;
  readonly sourceProjectId: string;
  readonly expectedSourceRevision: string;
  readonly projectId: string;
  readonly requestKey: string;
  readonly title: string;
  readonly explicitFolder?: string | undefined;
  readonly projectsRoot?: string | undefined;
  readonly native?: boolean | undefined;
  readonly signal?: AbortSignal | undefined;
}
type DuplicateResult = { resultingRevision: string; replayed: boolean; cleanupWarning?: true };

export class FolderDuplicateCleanupFailure extends Error {
  constructor(readonly primary: unknown) {
    super(FOLDER_DUPLICATE_CLEANUP_WARNING);
  }
}

/** Never let a cleanup error erase a known publication receipt or primary failure. */
export async function withFolderDuplicateCleanup(
  work: () => Promise<DuplicateResult>,
  cleanup: () => Promise<void>,
): Promise<DuplicateResult> {
  let outcome: { ok: true; result: DuplicateResult } | { ok: false; primary: unknown };
  try {
    outcome = { ok: true, result: await work() };
  } catch (primary) {
    outcome = { ok: false, primary };
  }
  let cleanupFailed = false;
  try {
    await cleanup();
  } catch {
    cleanupFailed = true;
  }
  if (!outcome.ok)
    throw cleanupFailed && !(outcome.primary instanceof FolderDuplicateCleanupFailure)
      ? new FolderDuplicateCleanupFailure(outcome.primary)
      : outcome.primary;
  return cleanupFailed ? { ...outcome.result, cleanupWarning: true } : outcome.result;
}

function invalidSource(message: string): never {
  throw new CommandFailure('PROJECT_DUPLICATE_INVALID_SOURCE', message);
}
function conflict(): never {
  throw new CommandFailure(
    'PROJECT_HEAD_REQUEST_CONFLICT',
    'That idempotency key names a different folder duplication request.',
  );
}
function recovery(): never {
  throw new CommandFailure(
    'PROJECT_FOLDER_RECOVERY',
    'The duplicate requires reconciliation. Keep the retained folder intact and retry the exact original request.',
  );
}
function outside(source: string, destination: string): void {
  const relation = relative(source, destination);
  if (!isAbsolute(relation) && relation !== '..' && !relation.startsWith('..' + sep))
    throw usageFailure('Choose a destination outside the source folder.');
}
async function prospectiveCanonical(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || dirname(path) === path) throw error;
    const parent = dirname(path);
    return resolve(await prospectiveCanonical(parent), relative(parent, path));
  }
}
async function activeHead(folder: ProjectFolderHandle) {
  const read = await withProjectFolderOperation(folder, folder.projectId, false, (db) =>
    readSavedProjectLifecycleFromDatabase(db, folder.projectId),
  );
  if (!read.ok)
    throw new CommandFailure(
      'PROJECT_FOLDER_' + read.code.toUpperCase().replaceAll('-', '_'),
      read.message,
    );
  if (read.value.kind !== 'found')
    throw new CommandFailure('PROJECT_HEAD_NOT_FOUND', 'The saved folder project was not found.');
  if (read.value.state !== 'active')
    throw new CommandFailure(
      'PROJECT_TRASHED',
      'Only an active saved folder project may be duplicated.',
    );
  return read.value.head;
}

/** Copy a verified current saved revision, not raw database files, cache, or session state.
 * Undefined means no folder route was selected; folder failures never fall back to native.
 */
export async function tryDuplicateFolderProject(
  options: DuplicateOptions,
): Promise<DuplicateResult | undefined> {
  try {
    return await duplicateFolderProject(options);
  } catch (error) {
    const cleanupFailed = error instanceof FolderDuplicateCleanupFailure;
    const original = cleanupFailed ? error.primary : error;
    const primary = options.signal?.aborted
      ? options.signal.reason
      : original instanceof CommandFailure || original instanceof StaleProjectHeadError
        ? original
        : new CommandFailure(
            'PROJECT_FOLDER_RECOVERY',
            'Folder duplication could not be confirmed. Retain the source and any destination and retry the original request.',
          );
    throw cleanupFailed ? new FolderDuplicateCleanupFailure(primary) : primary;
  }
}
async function duplicateFolderProject(
  options: DuplicateOptions,
): Promise<DuplicateResult | undefined> {
  const {
    catalogPath,
    sourceProjectId,
    expectedSourceRevision,
    projectId,
    requestKey,
    title,
    signal,
  } = options;
  const explicitFolder =
    options.explicitFolder === undefined ? undefined : resolve(options.explicitFolder);
  const explicitRoot =
    options.projectsRoot === undefined ? undefined : resolve(options.projectsRoot);
  const identity = {
    projectId,
    requestKey,
    expectedRevision: null,
    policyDigest: 'folder-project-duplicate-v1',
    operationDigest: hash(
      JSON.stringify({
        sourceProjectId,
        expectedSourceRevision,
        title,
        explicitFolder: explicitFolder ?? null,
        explicitRoot: explicitRoot ?? null,
      }),
    ),
  };
  let sourceDisposition: ReturnType<SqliteProjectFolderCatalog['projectDisposition']> = {
    kind: 'unbound',
  };
  let targetDisposition: ReturnType<SqliteProjectFolderCatalog['projectDisposition']> = {
    kind: 'unbound',
  };
  let intent: ReturnType<SqliteProjectFolderCatalog['readCreateIntent']>;
  if (existsSync(catalogPath)) {
    try {
      const catalog = new SqliteProjectFolderCatalog(catalogPath, { readOnly: true });
      try {
        sourceDisposition = catalog.projectDisposition(sourceProjectId);
        targetDisposition = catalog.projectDisposition(projectId);
        if (targetDisposition.kind !== 'unbound') {
          // An older catalog without intent storage cannot prove a duplicate receipt.
          try {
            intent = catalog.readCreateIntent(projectId);
          } catch {
            recovery();
          }
        }
      } finally {
        catalog.close();
      }
    } catch (error) {
      if (error instanceof CommandFailure) throw error;
      throw new CommandFailure(
        'PROJECT_FOLDER_CATALOG_UNREADABLE',
        'The project folder catalog could not be read.',
      );
    }
  }
  const folderRoute =
    explicitFolder !== undefined ||
    sourceDisposition.kind !== 'unbound' ||
    targetDisposition.kind !== 'unbound';
  if (!folderRoute) {
    if (explicitRoot !== undefined) throw usageFailure('--projects-root requires a folder source.');
    return undefined;
  }
  if (options.native) throw usageFailure('--native cannot select folder duplication.');
  if (sourceProjectId === projectId)
    invalidSource('Source and duplicate must be distinct projects.');
  if (targetDisposition.kind === 'trashed')
    throw new CommandFailure(
      'PROJECT_DUPLICATE_ID_CONFLICT',
      'Target project ID belongs to a trashed project folder.',
    );
  if (intent !== undefined && intent.requestKeyDigest !== hash(requestKey)) conflict();
  if (targetDisposition.kind === 'bound') {
    // The committed duplicate can be replayed even after the source changes.
    if (
      !intent?.revision ||
      !intent.binding ||
      !targetDisposition.record.binding ||
      targetDisposition.record.root !== intent.root ||
      !sameProjectFolderBinding(intent.binding, targetDisposition.record.binding)
    )
      recovery();
    const target = await openProjectFolder(
      intent.root,
      projectId,
      'read-only',
      { token: intent.token, operationDigest: intent.operationDigest },
      intent.binding,
    );
    if (!target.ok) recovery();
    return withFolderDuplicateCleanup(
      async () => {
        try {
          const read = await withProjectFolderOperation(target.value, projectId, false, (db) =>
            readSavedProjectOperationReceiptFromDatabase(db, identity),
          );
          if (
            !read.ok ||
            read.value === undefined ||
            read.value.resultingRevision !== intent.revision
          )
            recovery();
          return { resultingRevision: read.value.resultingRevision, replayed: true };
        } catch (error) {
          if (error instanceof ProjectHeadRequestConflictError) conflict();
          if (error instanceof ProjectHeadRequestRetiredError)
            throw new CommandFailure(
              'PROJECT_HEAD_REQUEST_RETIRED',
              'That duplication request was retired.',
            );
          if (error instanceof CommandFailure) throw error;
          recovery();
        }
      },
      () => target.value.close(),
    );
  }
  if (targetDisposition.kind === 'pending' && intent === undefined) recovery();
  if (explicitFolder === undefined && sourceDisposition.kind === 'pending') recovery();
  if (explicitFolder === undefined && sourceDisposition.kind === 'trashed')
    throw new CommandFailure(
      'PROJECT_TRASHED',
      'Trashed folder projects must be restored before duplicating.',
    );
  signal?.throwIfAborted();
  const source = await openSelectedFolder(
    catalogPath,
    sourceProjectId,
    explicitFolder,
    'read-only',
  );
  if (source === undefined)
    throw new CommandFailure('PROJECT_HEAD_NOT_FOUND', 'The saved source folder was not found.');
  let commit: ProjectHeadCommitRequest;
  let projectsRoot: string;
  const originals: MaterializedFolderAsset[] = [];
  let scratch: string | undefined;
  return withFolderDuplicateCleanup(
    async () => {
      const sourceRoot = await realpath(source.root);
      try {
        projectsRoot =
          explicitRoot === undefined ? dirname(sourceRoot) : await realpath(explicitRoot);
        if (!(await stat(projectsRoot)).isDirectory())
          throw usageFailure('Choose an existing destination directory.');
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'ENOTDIR')
          throw usageFailure('Choose an existing destination directory.');
        throw error;
      }
      outside(sourceRoot, projectsRoot);
      outside(sourceRoot, await prospectiveCanonical(catalogPath));
      // Ordinary destination preflight avoids leaving a fresh reservation for an
      // already occupied name. The creation service still owns final publication
      // and reconciliation; this check is not a replacement for its guarantees.
      if (intent === undefined) {
        const destination = join(projectsRoot, projectFolderName(title, projectId));
        const occupied = await lstat(destination).then(
          () => true,
          (error) => {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
            throw error;
          },
        );
        if (occupied)
          throw new CommandFailure(
            'PROJECT_DUPLICATE_ID_CONFLICT',
            'The duplicate destination is already occupied. Choose another title or destination.',
          );
      }
      const head = await activeHead(source);
      if (head.revision !== expectedSourceRevision) throw new StaleProjectHeadError(head.revision);
      const updatedAtMs = Date.parse(head.bundle.visual.updatedAt);
      if (!Number.isFinite(updatedAtMs)) invalidSource('The source update timestamp is invalid.');
      const updatedAt = new Date(updatedAtMs + 1).toISOString();
      const rewritten = rewriteProjectBundleIdentity(
        head.bundle as unknown as Record<string, unknown>,
        projectId,
        { newTitle: title, timestamp: updatedAt },
      ) as unknown as typeof head.bundle;
      const verifiedIdentity = verifyCanonicalProjectIdPositions(rewritten, projectId);
      if (!verifiedIdentity.ok) invalidSource(verifiedIdentity.message);
      commit = { ...identity, bundle: rewritten };
      for (const asset of Object.values(head.bundle.visual.assets)) {
        signal?.throwIfAborted();
        if (
          asset.originalIdentity?.state === 'unresolved-import' ||
          asset.id.startsWith('unresolved-import-')
        )
          continue;
        if (asset.kind === 'lut' || asset.kind === 'other') {
          if (asset.sha256 !== undefined || asset.bytes !== undefined)
            invalidSource('This duplicate route does not support binary non-media assets.');
          continue;
        }
        if (
          typeof asset.sha256 !== 'string' ||
          !/^[a-f0-9]{64}$/u.test(asset.sha256) ||
          typeof asset.bytes !== 'number' ||
          !Number.isSafeInteger(asset.bytes) ||
          asset.bytes < 1
        )
          invalidSource('A source original lacks verified identity; relink it before duplicating.');
        if (asset.bytes > MAX_FOLDER_ORIGINAL_BYTES)
          throw new CommandFailure(
            'PROJECT_DUPLICATE_MEDIA_LIMIT',
            'A source original exceeds the 5 GiB per-original duplication limit.',
          );
        if (scratch === undefined) {
          const scratchRoot = await realpath(tmpdir());
          outside(sourceRoot, scratchRoot);
          scratch = await mkdtemp(resolve(scratchRoot, 'joy-folder-duplicate-'));
        }
        const owned = await materializeProjectFolderAsset(
          source,
          { id: asset.id, kind: asset.kind, sha256: asset.sha256, bytes: asset.bytes },
          scratch,
        );
        if (!owned.ok)
          throw new CommandFailure(
            'PROJECT_FOLDER_' + owned.code.toUpperCase().replaceAll('-', '_'),
            'A verified source original is unavailable; no duplicate was published.',
          );
        // Retain the verified copy until the destination importer completes.
        // No original is loaded into a single buffer or retained in process memory.
        const verified = owned.value;
        originals.push(verified);
        if (
          verified.asset.bytes !== asset.bytes ||
          verified.asset.sha256 !== asset.sha256 ||
          (await stat(verified.path)).size !== asset.bytes
        )
          invalidSource('A copied original does not match its saved identity.');
      }
      const finalHead = await activeHead(source);
      if (finalHead.revision !== head.revision) throw new StaleProjectHeadError(finalHead.revision);
      const validated = validateFolderProjectInitialOriginals(commit, {
        materializedOriginals: originals,
      });
      if (!validated.ok)
        invalidSource('The saved revision cannot be duplicated with its original media.');
      signal?.throwIfAborted();
      await mkdir(dirname(catalogPath), { recursive: true });
      const result = await createFolderProject({
        catalogPath,
        projectsRoot,
        title,
        commit,
        materializedOriginals: originals,
      });
      if (!result.ok) {
        const failure = result.reservationConflict
          ? new CommandFailure(
              'PROJECT_HEAD_REQUEST_CONFLICT',
              'That idempotency key names a different folder duplication request.',
            )
          : new CommandFailure(
              'PROJECT_FOLDER_' + result.code.toUpperCase().replaceAll('-', '_'),
              'The folder duplicate did not complete; retain the destination and retry the original request.',
            );
        throw result.cleanupWarning === true ? new FolderDuplicateCleanupFailure(failure) : failure;
      }
      return {
        resultingRevision: result.value.revision,
        replayed: result.value.replayed,
        ...(result.cleanupWarning === true ? { cleanupWarning: true as const } : {}),
      };
    },
    async () => {
      let cleanupFailed = false;
      for (const original of originals) {
        try {
          await original.dispose();
        } catch {
          cleanupFailed = true;
        }
      }
      try {
        if (scratch !== undefined) await rm(scratch, { recursive: true, force: true });
      } catch {
        cleanupFailed = true;
      }
      try {
        await source.close();
      } catch {
        cleanupFailed = true;
      }
      if (cleanupFailed) throw new Error(FOLDER_DUPLICATE_CLEANUP_WARNING);
    },
  );
}
