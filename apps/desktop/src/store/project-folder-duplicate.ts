import { createHash } from 'node:crypto';
import { lstat, mkdir } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import {
  deriveFolderDuplicateBundle,
  folderDuplicateCanonicalJson,
  FOLDER_DUPLICATE_POLICY,
  FOLDER_DUPLICATE_ADOPTION_MAX_BUNDLE_BYTES,
  type FolderDuplicateRequest,
  type FolderDuplicateOutcome,
} from '@joy-media/project-persistence';
import {
  assertValidProjectHeadCommitRequest,
  createFolderProject,
  materializeProjectFolderAsset,
  MAX_FOLDER_ORIGINAL_BYTES,
  openProjectFolder,
  readSavedProjectLifecycleFromDatabase,
  readSavedProjectOperationReceiptFromDatabase,
  resolveNonSymlinkRealPath,
  sameProjectFolderBinding,
  validateFolderProjectInitialOriginals,
  withProjectFolderOperation,
  type MaterializedFolderAsset,
  type ProjectFolderHandle,
  type ProjectHeadCommitRequest,
  type SqliteProjectFolderCatalog,
} from '@joy-media/project-persistence/desktop';

import { ProjectFolderServiceError } from './project-folder-worker-protocol.js';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

interface DuplicateContext {
  readonly catalog: SqliteProjectFolderCatalog;
  readonly catalogPath: string;
  readonly projectsRoot: string;
  readonly scratchRoot?: string | undefined;
  readonly openBound: (projectId: string) => Promise<ProjectFolderHandle | undefined>;
}

function contains(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
}

function unavailableDirectory(error: unknown): boolean {
  return (
    error instanceof Error &&
    ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'EROFS', 'ENAMETOOLONG', 'EINVAL'].includes(
      (error as NodeJS.ErrnoException).code ?? '',
    )
  );
}

/** Ordinary application adapter over existing approved folder APIs. No paths,
 * originals, or saved bundle are admitted from the renderer. */
export async function duplicateSavedFolder(
  context: DuplicateContext,
  request: FolderDuplicateRequest,
): Promise<FolderDuplicateOutcome> {
  const { catalog, catalogPath, projectsRoot, openBound } = context;
  const id = {
    projectId: request.projectId,
    requestKey: request.requestKey,
    bundleSha256: request.bundleSha256,
  };
  const pending = (code: string): FolderDuplicateOutcome => ({ kind: 'pending', ...id, code });
  const refused = (code: string): FolderDuplicateOutcome => {
    // Only a definite pre-publication refusal with no destination intent may be
    // retired. An existing or uncertain destination always needs reconciliation.
    try {
      return catalog.projectDisposition(id.projectId).kind === 'unbound'
        ? { kind: 'refused', ...id, code }
        : pending(code);
    } catch {
      return pending('DUPLICATE_UNCONFIRMED');
    }
  };
  const identity = {
    projectId: id.projectId,
    requestKey: id.requestKey,
    expectedRevision: null,
    policyDigest: FOLDER_DUPLICATE_POLICY,
    operationDigest: sha(folderDuplicateCanonicalJson(request)),
  };
  let result: FolderDuplicateOutcome;
  const originals: MaterializedFolderAsset[] = [];
  try {
    const disposition = catalog.projectDisposition(id.projectId);
    if (disposition.kind === 'bound') {
      // Exact completed replay is independent of any later source edit. Never
      // recreate or overwrite the destination from the current source.
      const intent = catalog.readCreateIntent(id.projectId);
      if (
        !intent?.revision ||
        intent.requestKeyDigest !== sha(id.requestKey) ||
        !intent.binding ||
        !disposition.record.binding ||
        intent.root !== disposition.record.root ||
        !sameProjectFolderBinding(intent.binding, disposition.record.binding)
      )
        return pending('DUPLICATE_DESTINATION_CONFLICT');
      const target = await openProjectFolder(
        intent.root,
        id.projectId,
        'read-only',
        { token: intent.token, operationDigest: intent.operationDigest },
        intent.binding,
      );
      if (!target.ok) return pending('DUPLICATE_DESTINATION_CONFLICT');
      let replay: FolderDuplicateOutcome;
      try {
        const receipt = await withProjectFolderOperation(target.value, id.projectId, false, (db) =>
          readSavedProjectOperationReceiptFromDatabase(db, identity),
        );
        replay =
          !receipt.ok || !receipt.value || receipt.value.resultingRevision !== intent.revision
            ? pending('DUPLICATE_DESTINATION_CONFLICT')
            : { kind: 'created', ...id, revision: receipt.value.resultingRevision, replayed: true };
      } catch {
        replay = pending('DUPLICATE_UNCONFIRMED');
      }
      try {
        await target.value.close();
      } catch {
        return replay.kind === 'created'
          ? { ...replay, cleanupWarning: true }
          : pending('DUPLICATE_CLEANUP_UNCONFIRMED');
      }
      return replay;
    }
    if (disposition.kind === 'trashed') {
      return refused('DUPLICATE_DESTINATION_CONFLICT');
    }
    if (catalog.projectDisposition(request.sourceProjectId).kind === 'trashed') {
      return refused('DUPLICATE_SOURCE_UNAVAILABLE');
    }
    let source: ProjectFolderHandle | undefined;
    try {
      source = await openBound(request.sourceProjectId);
    } catch (error) {
      if (
        error instanceof ProjectFolderServiceError &&
        [
          'missing',
          'wrong-project',
          'damaged',
          'busy',
          'changed',
          'unsafe-path',
          'read-only',
          'closed',
          'unsupported',
          'recovery',
          'io',
        ].includes(error.code)
      )
        return refused('DUPLICATE_SOURCE_UNAVAILABLE');
      return pending('DUPLICATE_UNCONFIRMED');
    }
    if (!source) return refused('DUPLICATE_SOURCE_UNAVAILABLE');
    const read = () =>
      withProjectFolderOperation(source, request.sourceProjectId, false, (db) =>
        readSavedProjectLifecycleFromDatabase(db, request.sourceProjectId),
      );
    const before = await read();
    if (!before.ok || before.value.kind !== 'found' || before.value.state !== 'active')
      return refused('DUPLICATE_SOURCE_UNAVAILABLE');
    if (before.value.head.revision !== request.sourceRevision)
      return refused('DUPLICATE_SOURCE_CHANGED');
    const bundle = deriveFolderDuplicateBundle(before.value.head.bundle, request);
    if (sha(folderDuplicateCanonicalJson(bundle)) !== request.bundleSha256)
      return refused('DUPLICATE_SOURCE_CHANGED');
    if (
      Buffer.byteLength(JSON.stringify(bundle), 'utf8') > FOLDER_DUPLICATE_ADOPTION_MAX_BUNDLE_BYTES
    )
      return refused('DUPLICATE_ADOPTION_LIMIT');
    const commit: ProjectHeadCommitRequest = { ...identity, bundle };
    assertValidProjectHeadCommitRequest(commit);
    const root = resolve(projectsRoot);
    if (contains(source.root, root) || contains(source.root, resolve(catalogPath)))
      return refused('DUPLICATE_DESTINATION_UNAVAILABLE');
    let scratch: string;
    try {
      scratch = resolveNonSymlinkRealPath(context.scratchRoot ?? tmpdir());
    } catch (error) {
      if (unavailableDirectory(error)) return refused('DUPLICATE_DESTINATION_UNAVAILABLE');
      return refused('DUPLICATE_DESTINATION_UNAVAILABLE');
    }
    if (contains(source.root, scratch)) return refused('DUPLICATE_DESTINATION_UNAVAILABLE');
    // Materialize through the existing verified, streamed original service.
    // Explicit unresolved references stay unresolved; no library/cache fallback.
    result = await (async (): Promise<FolderDuplicateOutcome> => {
      for (const asset of Object.values(bundle.visual.assets)) {
        if (
          asset.originalIdentity?.state === 'unresolved-import' ||
          asset.id.startsWith('unresolved-import-')
        )
          continue;
        if (asset.kind === 'lut' || asset.kind === 'other') {
          if (asset.sha256 !== undefined || asset.bytes !== undefined)
            return refused('DUPLICATE_UNSUPPORTED_MEDIA');
          continue;
        }
        if (
          typeof asset.sha256 !== 'string' ||
          !/^[a-f0-9]{64}$/u.test(asset.sha256) ||
          typeof asset.bytes !== 'number' ||
          !Number.isSafeInteger(asset.bytes) ||
          asset.bytes < 1 ||
          asset.bytes > MAX_FOLDER_ORIGINAL_BYTES
        )
          return refused('DUPLICATE_ORIGINAL_UNAVAILABLE');
        const original = await materializeProjectFolderAsset(
          source,
          { id: asset.id, kind: asset.kind, sha256: asset.sha256, bytes: asset.bytes },
          scratch,
        );
        if (!original.ok) return refused('DUPLICATE_ORIGINAL_UNAVAILABLE');
        originals.push(original.value);
      }
      const after = await read();
      if (
        !after.ok ||
        after.value.kind !== 'found' ||
        after.value.state !== 'active' ||
        after.value.head.revision !== request.sourceRevision ||
        sha(
          folderDuplicateCanonicalJson(
            deriveFolderDuplicateBundle(after.value.head.bundle, request),
          ),
        ) !== request.bundleSha256
      )
        return refused('DUPLICATE_SOURCE_CHANGED');
      const validated = validateFolderProjectInitialOriginals(commit, {
        materializedOriginals: originals,
      });
      if (!validated.ok) return refused('DUPLICATE_ORIGINAL_UNAVAILABLE');
      let canonicalRoot: string;
      try {
        const parent = dirname(root);
        const canonicalParent = resolveNonSymlinkRealPath(parent);
        const rootTarget =
          parent === root ? canonicalParent : join(canonicalParent, basename(root));
        try {
          await mkdir(rootTarget);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
        const info = await lstat(rootTarget);
        if (!info.isDirectory() || info.isSymbolicLink())
          return refused('DUPLICATE_DESTINATION_UNAVAILABLE');
        canonicalRoot = resolveNonSymlinkRealPath(rootTarget);
      } catch (error) {
        if (unavailableDirectory(error)) return refused('DUPLICATE_DESTINATION_UNAVAILABLE');
        return refused('DUPLICATE_DESTINATION_UNAVAILABLE');
      }
      // After starting publication, never claim a definite refusal. Existing
      // creation intent and exact operation receipt own all reconciliation.
      const created = await createFolderProject({
        catalogPath,
        projectsRoot: canonicalRoot,
        title: request.title,
        commit,
        materializedOriginals: originals,
      });
      if (!created.ok || created.value.projectId !== id.projectId)
        return pending('DUPLICATE_PUBLICATION_UNCONFIRMED');
      return {
        kind: 'created',
        ...id,
        revision: created.value.revision,
        replayed: created.value.replayed,
        ...(created.cleanupWarning === true ? { cleanupWarning: true } : {}),
      };
    })();
  } catch {
    result = pending('DUPLICATE_UNCONFIRMED');
  }
  let cleanupWarning = false;
  for (const original of originals) {
    try {
      await original.dispose();
    } catch {
      cleanupWarning = true;
    }
  }
  if (cleanupWarning)
    return result.kind === 'created'
      ? { ...result, cleanupWarning: true }
      : pending('DUPLICATE_CLEANUP_UNCONFIRMED');
  return result;
}
