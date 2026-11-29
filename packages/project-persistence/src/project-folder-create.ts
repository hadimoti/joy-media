import { createHash, randomUUID } from 'node:crypto';
import { isAbsolute, join, normalize } from 'node:path';
import { folderError, type FolderResult } from './project-folder-contract.js';
import { SqliteProjectFolderCatalog } from './project-folder-catalog.js';
import { createProjectFolder, openProjectFolder, resumeProjectFolder, projectFolderName, withProjectFolderOperation, captureProjectFolderBinding, sameProjectFolderBinding } from './project-folder-store.js';
import { SqliteProjectHeadStore, readProjectHeadRequestFromDatabase, type ProjectHeadCommitRequest } from './project-head-store.js';

export interface CreateFolderProjectOptions {
  readonly catalogPath: string;
  readonly projectsRoot: string;
  readonly title: string;
  readonly commit: ProjectHeadCommitRequest;
}
export interface CreatedFolderProject {
  readonly projectId: string;
  readonly revision: string;
  readonly replayed: boolean;
}

/**
 * Reserve a hidden identity before filesystem work. A replay only adopts the
 * exact folder whose metadata carries the reserved token and operation digest.
 */
export async function createFolderProject(options: CreateFolderProjectOptions): Promise<FolderResult<CreatedFolderProject>> {
  const { catalogPath, projectsRoot, title, commit } = options;
  if (!isAbsolute(projectsRoot) || normalize(projectsRoot) !== projectsRoot ||
      typeof title !== 'string' || title.trim().length === 0 || title.length > 255 ||
      !commit || typeof commit.projectId !== 'string' || typeof commit.requestKey !== 'string' ||
      !commit.requestKey || commit.expectedRevision !== null) return folderError('invalid-input', 'Invalid project creation request');
  let serialized: string;
  try { serialized = JSON.stringify({ projectsRoot, title, commit }); }
  catch { return folderError('invalid-input', 'Invalid project creation request'); }
  const operationDigest = createHash('sha256').update(serialized).digest('hex');
  const requestKeyDigest = createHash('sha256').update(commit.requestKey).digest('hex');
  const root = join(projectsRoot, projectFolderName(title, commit.projectId));
  const catalog = new SqliteProjectFolderCatalog(catalogPath);
  let handle: Awaited<ReturnType<typeof openProjectFolder>> extends FolderResult<infer T> ? T : never;
  let opened = false;
  try {
    const proposed = { projectId: commit.projectId, root, token: randomUUID(), requestKeyDigest, operationDigest };
    const reservation = catalog.reserveCreate(proposed);
    if (reservation === 'conflict') return folderError('changed', 'Project creation conflicts with an existing request');
    const intent = catalog.readCreateIntent(commit.projectId);
    if (intent === undefined) return folderError('changed', 'Project creation intent is unavailable');
    const identity = { token: intent.token, operationDigest: intent.operationDigest };
    const recovery = { path: intent.root, projectId: commit.projectId, operationId: intent.operationDigest,
      action: 'Keep the folder intact and inspect the saved creation request before retrying.' };
    // A completed project is never recreated or rewritten on replay. The original
    // receipt must still exist in the original token-bound folder.
    if (intent.revision !== undefined) {
      const locator = catalog.get(commit.projectId);
      if (intent.binding === undefined || locator?.binding === undefined || locator.root !== intent.root ||
          !sameProjectFolderBinding(intent.binding, locator.binding))
        return folderError('changed', 'Project folder identity changed; recovery is required');
      const existing = await openProjectFolder(intent.root, commit.projectId, 'read-only', identity, intent.binding);
      if (!existing.ok) return existing;
      handle = existing.value;
      opened = true;
      const captured = captureProjectFolderBinding(handle);
      if (!captured.ok) return captured;
      if (intent.binding === undefined || locator?.binding === undefined ||
          !sameProjectFolderBinding(intent.binding, captured.value) ||
          !sameProjectFolderBinding(locator.binding, captured.value))
        return folderError('changed', 'Project folder identity changed; recovery is required');
      const receipt = await withProjectFolderOperation(handle, commit.projectId, false,
        database => readProjectHeadRequestFromDatabase(database, commit));
      if (!receipt.ok) return receipt;
      if (receipt.value.kind !== 'found' || receipt.value.receipt.resultingRevision !== intent.revision)
        return folderError('changed', 'Completed project receipt is missing or changed; recovery is required');
      return { ok: true, value: { projectId: commit.projectId, revision: intent.revision, replayed: true } };
    }
    let result;
    if (reservation === 'reserved') {
      result = await createProjectFolder(projectsRoot, title, commit.projectId, identity, binding => {
        if (!catalog.bindCreateIntent(intent, binding)) throw new Error('Creation binding conflict');
      });
    } else {
      // An unbound prior reservation may have left an unknown partial folder or
      // an original that was moved away. It is never recreated or adopted.
      if (intent.binding === undefined)
        return { ok: false, code: 'recovery', message: 'Incomplete project requires manual recovery; retained data was not changed', recovery };
      result = await openProjectFolder(intent.root, commit.projectId, 'write', identity, intent.binding);
      if (!result.ok && (result.code === 'missing' || result.code === 'damaged' || result.code === 'recovery'))
        result = await resumeProjectFolder(intent.root, commit.projectId, identity, intent.binding);
    }
    if (!result.ok) return { ...result, recovery: {
      ...(result.recovery ?? recovery), projectId: commit.projectId, operationId: intent.operationDigest,
    } };
    handle = result.value;
    opened = true;
    const initialBinding = captureProjectFolderBinding(handle);
    if (!initialBinding.ok) return initialBinding;
    const boundIntent = catalog.readCreateIntent(commit.projectId);
    if (boundIntent?.binding === undefined || !sameProjectFolderBinding(boundIntent.binding, initialBinding.value))
      return folderError('changed', 'Project creation binding changed; recovery is required');
    const saved = await withProjectFolderOperation(handle, commit.projectId, true, database => {
      const store = new SqliteProjectHeadStore({ database });
      try {
        const previous = store.readReceiptForRequest(commit);
        if (previous.kind === 'retired') throw new Error('Creation receipt retired');
        if (previous.kind === 'found') return { receipt: previous.receipt, replayed: true };
        return { receipt: store.commit(commit), replayed: false };
      } finally { store.close(); }
    });
    if (!saved.ok) return saved;
    const revision = saved.value.receipt.resultingRevision;
    if (intent.revision !== undefined && intent.revision !== revision)
      return folderError('changed', 'Saved creation receipt does not match its intent');
    const captured = captureProjectFolderBinding(handle);
    if (!captured.ok) return captured;
    if (!catalog.completeCreate(intent, revision, captured.value))
      return folderError('changed', 'Project creation requires reconciliation');
    const after = captureProjectFolderBinding(handle);
    if (!after.ok || !sameProjectFolderBinding(captured.value, after.value))
      return folderError('changed', 'Project folder changed after registration; recovery is required');
    return { ok: true, value: { projectId: commit.projectId, revision, replayed: saved.value.replayed } };
  } catch {
    return folderError('changed', 'Project creation requires reconciliation');
  } finally {
    if (opened) await handle!.close();
    catalog.close();
  }
}
