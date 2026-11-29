import { createHash, randomUUID } from 'node:crypto';
import { isAbsolute, join, normalize } from 'node:path';
import { folderError, type FolderResult } from './project-folder-contract.js';
import { SqliteProjectFolderCatalog } from './project-folder-catalog.js';
import { createProjectFolder, openProjectFolder, projectFolderName, withProjectFolderOperation } from './project-folder-store.js';
import { SqliteProjectHeadStore, type ProjectHeadCommitRequest } from './project-head-store.js';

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
    let result = await openProjectFolder(intent.root, commit.projectId, 'write', identity);
    if (!result.ok && result.code === 'missing') {
      result = await createProjectFolder(projectsRoot, title, commit.projectId, identity);
      if (!result.ok && result.code === 'exists')
        result = await openProjectFolder(intent.root, commit.projectId, 'write', identity);
    }
    if (!result.ok) return result;
    handle = result.value;
    opened = true;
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
    if (!catalog.completeCreate(intent, revision))
      return folderError('changed', 'Project creation requires reconciliation');
    return { ok: true, value: { projectId: commit.projectId, revision, replayed: saved.value.replayed } };
  } catch {
    return folderError('changed', 'Project creation requires reconciliation');
  } finally {
    if (opened) await handle!.close();
    catalog.close();
  }
}
