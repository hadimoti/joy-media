import { createHash, randomUUID } from 'node:crypto';
import { isAbsolute, join, normalize } from 'node:path';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import {
  importProjectFolderAsset,
  type MaterializedFolderAsset,
} from './project-folder-resolver.js';
import {
  folderError,
  MAX_FOLDER_ORIGINAL_BYTES,
  type FolderResult,
  type ProjectFolderHandle,
} from './project-folder-contract.js';
import { SqliteProjectFolderCatalog } from './project-folder-catalog.js';
import {
  createProjectFolder,
  openProjectFolder,
  resumeProjectFolder,
  projectFolderName,
  projectDirectoryIdentity,
  withProjectFolderOperation,
  captureProjectFolderBinding,
  sameProjectFolderBinding,
} from './project-folder-store.js';
import {
  SqliteProjectHeadStore,
  readProjectHeadRequestFromDatabase,
  readSavedProjectLifecycleFromDatabase,
  assertValidProjectHeadCommitRequest,
  type ProjectHeadCommitRequest,
} from './project-head-store.js';

export interface CreateFolderProjectOptions {
  readonly catalogPath: string;
  readonly projectsRoot: string;
  readonly parentIdentity?: string;
  readonly title: string;
  readonly commit: ProjectHeadCommitRequest;
  /** Optional already-verified package originals, matched to saved asset metadata. */
  readonly originals?: readonly { readonly assetId: string; readonly bytes: Uint8Array }[];
  /** Trusted in-process verified copies, held by the caller through this operation.
   * Never accepted from an IPC or package payload. The existing importer rechecks
   * each copy's full digest and size before it publishes the destination original. */
  readonly materializedOriginals?: readonly MaterializedFolderAsset[];
}
export interface CreatedFolderProject {
  readonly projectId: string;
  readonly revision: string;
  readonly replayed: boolean;
}

/** A reservation conflict is not a failure to reconcile an existing intent. */
export type CreateFolderProjectResult = (
  | { readonly ok: true; readonly value: CreatedFolderProject }
  | (Extract<FolderResult<never>, { readonly ok: false }> & { readonly reservationConflict?: true })
) & { readonly cleanupWarning?: true };

/** Application-level outcome handling: attempt both releases, preserving a
 * confirmed receipt or the original refusal. Never infer successful publication
 * merely from a cleanup warning. */
export async function finishFolderCreation(
  outcome: CreateFolderProjectResult,
  closeFolder: () => Promise<void>,
  closeCatalog: () => void,
): Promise<CreateFolderProjectResult> {
  let cleanupFailed = false;
  try {
    await closeFolder();
  } catch {
    cleanupFailed = true;
  }
  try {
    closeCatalog();
  } catch {
    cleanupFailed = true;
  }
  return cleanupFailed ? { ...outcome, cleanupWarning: true } : outcome;
}

/**
 * Reserve a hidden identity before filesystem work. A replay only adopts the
 * exact folder whose metadata carries the reserved token and operation digest.
 */
export async function createFolderProject(
  options: CreateFolderProjectOptions,
): Promise<CreateFolderProjectResult> {
  const { catalogPath, projectsRoot, parentIdentity, title } = options;
  let commit = options.commit;
  if (
    !isAbsolute(projectsRoot) ||
    normalize(projectsRoot) !== projectsRoot ||
    typeof title !== 'string' ||
    title.trim().length === 0 ||
    title.length > 255 ||
    !commit ||
    typeof commit.projectId !== 'string' ||
    typeof commit.requestKey !== 'string' ||
    !commit.requestKey ||
    commit.expectedRevision !== null
  )
    return folderError('invalid-input', 'Invalid project creation request');
  if (parentIdentity !== undefined && projectDirectoryIdentity(projectsRoot) !== parentIdentity)
    return folderError('changed', 'The selected project location has changed');
  let serialized: string;
  let originals: PreparedOriginal[] | undefined;
  try {
    if (options.originals !== undefined && options.materializedOriginals !== undefined)
      return folderError('invalid-input', 'Choose one initial-original source');
    if (options.originals !== undefined || options.materializedOriginals !== undefined) {
      // Freeze the application-level import request before asynchronous work.
      commit = JSON.parse(JSON.stringify(commit)) as ProjectHeadCommitRequest;
      assertValidProjectHeadCommitRequest(commit);
      const prepared =
        options.materializedOriginals === undefined
          ? prepareInitialOriginals(commit, options.originals!)
          : prepareMaterializedOriginals(commit, options.materializedOriginals);
      if (!prepared.ok) return prepared;
      originals = prepared.value;
    }
    // Preserve the exact legacy create intent digest when no import is supplied.
    serialized = JSON.stringify({
      projectsRoot,
      title,
      commit,
      ...(parentIdentity === undefined ? {} : { parentIdentity }),
      // Keep the digest of identical bytes independent of the transfer mechanism.
      ...(originals === undefined
        ? {}
        : {
            originals: originals.map((original) => ({
              id: original.id,
              sha256: original.sha256,
              bytes: originalLength(original),
            })),
          }),
    });
  } catch {
    return folderError('invalid-input', 'Invalid project creation request');
  }
  const operationDigest = createHash('sha256').update(serialized).digest('hex');
  const requestKeyDigest = createHash('sha256').update(commit.requestKey).digest('hex');
  const root = join(projectsRoot, projectFolderName(title, commit.projectId));
  const catalog = new SqliteProjectFolderCatalog(catalogPath);
  let handle: Awaited<ReturnType<typeof openProjectFolder>> extends FolderResult<infer T>
    ? T
    : never;
  let opened = false;
  const outcome = await (async (): Promise<CreateFolderProjectResult> => {
    try {
      const proposed = {
        projectId: commit.projectId,
        root,
        token: randomUUID(),
        requestKeyDigest,
        operationDigest,
        ...(parentIdentity === undefined ? {} : { parentIdentity }),
      };
      const reservation = catalog.reserveCreate(proposed);
      if (reservation === 'conflict')
        return {
          ok: false,
          code: 'changed',
          message: 'Project creation conflicts with an existing request',
          reservationConflict: true,
        };
      const intent = catalog.readCreateIntent(commit.projectId);
      if (intent === undefined)
        return folderError('changed', 'Project creation intent is unavailable');
      const identity = { token: intent.token, operationDigest: intent.operationDigest };
      const recovery = {
        path: intent.root,
        projectId: commit.projectId,
        operationId: intent.operationDigest,
        action: 'Keep the folder intact and inspect the saved creation request before retrying.',
      };
      // A completed project is never recreated or rewritten on replay. The original
      // receipt must still exist in the original token-bound folder.
      if (intent.revision !== undefined) {
        const locator = catalog.get(commit.projectId);
        if (
          intent.binding === undefined ||
          locator?.binding === undefined ||
          locator.root !== intent.root ||
          !sameProjectFolderBinding(intent.binding, locator.binding)
        )
          return folderError('changed', 'Project folder identity changed; recovery is required');
        const existing = await openProjectFolder(
          intent.root,
          commit.projectId,
          'read-only',
          identity,
          intent.binding,
        );
        if (!existing.ok) return existing;
        handle = existing.value;
        opened = true;
        const captured = captureProjectFolderBinding(handle);
        if (!captured.ok) return captured;
        if (
          intent.binding === undefined ||
          locator?.binding === undefined ||
          !sameProjectFolderBinding(intent.binding, captured.value) ||
          !sameProjectFolderBinding(locator.binding, captured.value)
        )
          return folderError('changed', 'Project folder identity changed; recovery is required');
        const receipt = await withProjectFolderOperation(
          handle,
          commit.projectId,
          false,
          (database) => readProjectHeadRequestFromDatabase(database, commit),
        );
        if (!receipt.ok) return receipt;
        if (
          receipt.value.kind !== 'found' ||
          receipt.value.receipt.resultingRevision !== intent.revision
        )
          return folderError(
            'changed',
            'Completed project receipt is missing or changed; recovery is required',
          );
        return {
          ok: true,
          value: { projectId: commit.projectId, revision: intent.revision, replayed: true },
        };
      }
      let result;
      if (reservation === 'reserved') {
        result = await createProjectFolder(
          projectsRoot,
          title,
          commit.projectId,
          identity,
          (binding) => {
            if (!catalog.bindCreateIntent(intent, binding))
              throw new Error('Creation binding conflict');
          },
          parentIdentity,
        );
      } else {
        // An unbound prior reservation may have left an unknown partial folder or
        // an original that was moved away. It is never recreated or adopted.
        if (intent.binding === undefined)
          return {
            ok: false,
            code: 'recovery',
            message: 'Incomplete project requires manual recovery; retained data was not changed',
            recovery,
          };
        result = await openProjectFolder(
          intent.root,
          commit.projectId,
          'write',
          identity,
          intent.binding,
        );
        if (
          !result.ok &&
          (result.code === 'missing' || result.code === 'damaged' || result.code === 'recovery')
        )
          result = await resumeProjectFolder(
            intent.root,
            commit.projectId,
            identity,
            intent.binding,
          );
      }
      if (!result.ok)
        return {
          ...result,
          recovery: {
            ...(result.recovery ?? recovery),
            projectId: commit.projectId,
            operationId: intent.operationDigest,
          },
        };
      handle = result.value;
      opened = true;
      const initialBinding = captureProjectFolderBinding(handle);
      if (!initialBinding.ok) return initialBinding;
      const boundIntent = catalog.readCreateIntent(commit.projectId);
      if (
        boundIntent?.binding === undefined ||
        !sameProjectFolderBinding(boundIntent.binding, initialBinding.value)
      )
        return folderError('changed', 'Project creation binding changed; recovery is required');
      const saved = await withProjectFolderOperation(
        handle,
        commit.projectId,
        true,
        async (database) => {
          const store = new SqliteProjectHeadStore({ database });
          try {
            const previous = store.readReceiptForRequest(commit);
            if (previous.kind === 'retired') throw new Error('Creation receipt retired');
            if (previous.kind === 'found')
              return { ok: true as const, value: { receipt: previous.receipt, replayed: true } };
            if (originals !== undefined) {
              if (
                readSavedProjectLifecycleFromDatabase(database, commit.projectId).kind !== 'missing'
              )
                return folderError('changed', 'The import target already has a saved project');
              const imported = await importInitialOriginals(handle, originals);
              if (!imported.ok) return imported;
            }
            return { ok: true as const, value: { receipt: store.commit(commit), replayed: false } };
          } finally {
            store.close();
          }
        },
      );
      if (!saved.ok) return saved;
      if (!saved.value.ok) return { ...saved.value, recovery: saved.value.recovery ?? recovery };
      const revision = saved.value.value.receipt.resultingRevision;
      if (intent.revision !== undefined && intent.revision !== revision)
        return folderError('changed', 'Saved creation receipt does not match its intent');
      const captured = captureProjectFolderBinding(handle);
      if (!captured.ok) return captured;
      if (!catalog.completeCreate(intent, revision, captured.value))
        return folderError('changed', 'Project creation requires reconciliation');
      const after = captureProjectFolderBinding(handle);
      if (!after.ok || !sameProjectFolderBinding(captured.value, after.value))
        return folderError(
          'changed',
          'Project folder changed after registration; recovery is required',
        );
      return {
        ok: true,
        value: { projectId: commit.projectId, revision, replayed: saved.value.value.replayed },
      };
    } catch {
      return folderError('changed', 'Project creation requires reconciliation');
    }
  })();
  return finishFolderCreation(
    outcome,
    async () => {
      if (opened) await handle!.close();
    },
    () => catalog.close(),
  );
}

interface PreparedInitialOriginal {
  readonly id: string;
  readonly kind: string;
  readonly displayName: string;
  readonly sha256: string;
  readonly bytes: Uint8Array;
}

interface PreparedMaterializedOriginal {
  readonly id: string;
  readonly kind: string;
  readonly displayName: string;
  readonly sha256: string;
  readonly byteCount: number;
  readonly path: string;
}
type PreparedOriginal = PreparedInitialOriginal | PreparedMaterializedOriginal;
const originalLength = (value: PreparedOriginal): number =>
  'bytes' in value ? value.bytes.byteLength : value.byteCount;

/** The materializer already verified the source; freeze its identity and path.
 * The destination importer verifies the same identity independently. */
function prepareMaterializedOriginals(
  commit: ProjectHeadCommitRequest,
  originals: readonly MaterializedFolderAsset[],
): FolderResult<PreparedMaterializedOriginal[]> {
  if (
    !Array.isArray(originals) ||
    originals.length > 10_000 ||
    commit.bundle.timeline.id !== commit.projectId ||
    commit.bundle.visual.id !== commit.projectId ||
    commit.bundle.lookInstances.id !== commit.projectId
  )
    return folderError('invalid-input', 'Invalid initial original scope');
  const seen = new Set<string>();
  const prepared: PreparedMaterializedOriginal[] = [];
  for (const original of originals) {
    const owned = original?.asset;
    if (
      !owned ||
      typeof owned.id !== 'string' ||
      seen.has(owned.id) ||
      !Object.hasOwn(commit.bundle.visual.assets, owned.id) ||
      typeof original.path !== 'string' ||
      !isAbsolute(original.path)
    )
      return folderError('invalid-input', 'Invalid materialized original reference');
    const asset = commit.bundle.visual.assets[owned.id]!;
    if (
      asset.id !== owned.id ||
      !['audio', 'image', 'video'].includes(asset.kind) ||
      asset.kind !== owned.kind ||
      asset.originalIdentity?.state === 'unresolved-import' ||
      asset.id.startsWith('unresolved-import-') ||
      typeof asset.displayName !== 'string' ||
      !asset.displayName.trim() ||
      asset.displayName.length > 1024 ||
      asset.displayName.includes('\0') ||
      typeof asset.sha256 !== 'string' ||
      !/^[a-f0-9]{64}$/u.test(asset.sha256) ||
      asset.sha256 !== owned.sha256 ||
      asset.bytes !== owned.bytes ||
      !Number.isSafeInteger(owned.bytes) ||
      owned.bytes < 1 ||
      owned.bytes > MAX_FOLDER_ORIGINAL_BYTES
    )
      return folderError('invalid-input', 'Materialized original identity is invalid');
    seen.add(asset.id);
    prepared.push({
      id: asset.id,
      kind: asset.kind,
      displayName: asset.displayName,
      sha256: asset.sha256,
      byteCount: owned.bytes,
      path: original.path,
    });
  }
  prepared.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { ok: true, value: prepared };
}

/** Validate the same initial-original constraints for preview and apply, without writes. */
export function validateFolderProjectInitialOriginals(
  commit: ProjectHeadCommitRequest,
  originals:
    | NonNullable<CreateFolderProjectOptions['originals']>
    | { readonly materializedOriginals: readonly MaterializedFolderAsset[] },
): FolderResult<true> {
  try {
    assertValidProjectHeadCommitRequest(commit);
    const prepared =
      'materializedOriginals' in originals
        ? prepareMaterializedOriginals(commit, originals.materializedOriginals)
        : prepareInitialOriginals(commit, originals, false);
    return prepared.ok ? { ok: true, value: true } : prepared;
  } catch {
    return folderError('invalid-input', 'Invalid project creation request');
  }
}

/** Match the bounded package payload against the new-project documents.
 * Creation freezes a private copy; pure preview only inspects the supplied bytes. */
function prepareInitialOriginals(
  commit: ProjectHeadCommitRequest,
  originals: NonNullable<CreateFolderProjectOptions['originals']>,
  copy = true,
): FolderResult<PreparedInitialOriginal[]> {
  if (
    !Array.isArray(originals) ||
    originals.length > 10_000 ||
    commit.bundle.timeline.id !== commit.projectId ||
    commit.bundle.visual.id !== commit.projectId ||
    commit.bundle.lookInstances.id !== commit.projectId
  )
    return folderError('invalid-input', 'Invalid initial original scope');
  const seen = new Set<string>();
  const prepared: PreparedInitialOriginal[] = [];
  let total = 0;
  for (const entry of originals) {
    if (
      !entry ||
      typeof entry.assetId !== 'string' ||
      seen.has(entry.assetId) ||
      !Object.hasOwn(commit.bundle.visual.assets, entry.assetId) ||
      !(entry.bytes instanceof Uint8Array)
    )
      return folderError('invalid-input', 'Invalid initial original reference');
    const asset = commit.bundle.visual.assets[entry.assetId]!;
    total += entry.bytes.byteLength;
    if (
      !Number.isSafeInteger(total) ||
      total > 128 * 1024 * 1024 ||
      entry.bytes.byteLength < 1 ||
      asset.id !== entry.assetId ||
      !['audio', 'image', 'video'].includes(asset.kind) ||
      asset.originalIdentity?.state === 'unresolved-import' ||
      asset.id.startsWith('unresolved-import-') ||
      typeof asset.displayName !== 'string' ||
      !asset.displayName.trim() ||
      asset.displayName.length > 1024 ||
      asset.displayName.includes('\0') ||
      asset.bytes !== entry.bytes.byteLength ||
      typeof asset.sha256 !== 'string'
    )
      return folderError('invalid-input', 'Initial original identity is invalid');
    const bytes = copy ? Buffer.from(entry.bytes) : entry.bytes;
    if (createHash('sha256').update(bytes).digest('hex') !== asset.sha256)
      return folderError('changed', 'Initial original contents differ from the saved asset');
    seen.add(asset.id);
    prepared.push({
      id: asset.id,
      kind: asset.kind,
      displayName: asset.displayName,
      sha256: asset.sha256,
      bytes,
    });
  }
  prepared.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { ok: true, value: prepared };
}

/** Feed the existing owned-original import API only private package-derived files. */
async function importInitialOriginals(
  handle: ProjectFolderHandle,
  originals: readonly PreparedOriginal[],
): Promise<FolderResult<true>> {
  if (originals.length === 0) return { ok: true, value: true };
  let scratch: string | undefined;
  let result: FolderResult<true> = { ok: true, value: true };
  try {
    for (const [index, asset] of originals.entries()) {
      let path: string;
      if ('bytes' in asset) {
        scratch ??= await mkdtemp(join(tmpdir(), 'joy-folder-initial-originals-'));
        path = join(scratch, String(index) + '.bin');
        await writeFile(path, asset.bytes, { flag: 'wx', mode: 0o600 });
      } else {
        path = asset.path;
      }
      const imported = await importProjectFolderAsset(handle, {
        id: asset.id,
        kind: asset.kind,
        displayName: asset.displayName,
        path,
        expectedSha256: asset.sha256,
        expectedBytes: originalLength(asset),
      });
      if (!imported.ok) {
        result = imported;
        break;
      }
    }
  } catch {
    result = folderError(
      'io',
      'Initial originals could not be imported; retry the same creation request.',
    );
  } finally {
    if (scratch !== undefined) {
      try {
        await rm(scratch, { recursive: true, force: true });
      } catch {
        if (result.ok)
          result = folderError(
            'io',
            'Initial original scratch cleanup failed; retry the same creation request.',
          );
      }
    }
  }
  return result;
}
