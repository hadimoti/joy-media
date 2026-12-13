import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import {
  readSavedProjectLifecycleFromDatabase,
  captureProjectFolderBinding,
  commitWithStockOriginals,
  recoverStockParts,
  sameProjectFolderBinding,
  SqliteProjectHeadStore,
  withProjectFolderOperation,
  type ProjectFolderHandle,
  type ProjectFolderBinding,
  type ProjectHead,
  type PendingStockOriginal,
} from '@joy-media/project-persistence/desktop';
import type { JoyDocumentOperation, JoyTimelineOperation } from '@joy-media/joy-agent-engine';
import type { StockDownloadResult } from '@joy-media/project-persistence/stock-providers';
import { CommandFailure, locateProject } from './project-loader.js';
import { folderProfile, openSelectedFolder } from './project-folder-route.js';

export interface FolderProjectSnapshot {
  projectId: string;
  path: string;
  head: ProjectHead;
  binding: ProjectFolderBinding;
}

export async function selectFolderSnapshot(
  project: string | undefined,
  folderPath: string | undefined,
  sqlitePath: string | undefined,
): Promise<FolderProjectSnapshot | undefined> {
  const { catalogPath } = folderProfile(sqlitePath);
  const selector = folderProjectSelector(project, folderPath, catalogPath);
  if (!selector) return undefined;
  const handle = await openSelectedFolder(catalogPath, selector.id, selector.path, 'read-only');
  if (!handle) return undefined;
  try {
    const head = await activeHead(handle);
    const binding = captureProjectFolderBinding(handle);
    if (!binding.ok) throw new CommandFailure('PROJECT_FOLDER_CHANGED', binding.message);
    return { projectId: handle.projectId, path: handle.root, head, binding: binding.value };
  } finally {
    await handle.close();
  }
}

function folderProjectSelector(
  project: string | undefined,
  folderPath: string | undefined,
  catalogPath: string,
) {
  if (project && basename(resolve(project)).toLowerCase().endsWith('.joyproj')) {
    if (folderPath !== undefined && resolve(project) !== resolve(folderPath))
      throw new CommandFailure(
        'PROJECT_FOLDER_WRONG_PROJECT',
        'Two different project folders were given.',
      );
    return { path: project };
  }
  if (folderPath !== undefined) return { id: project, path: folderPath };
  // Existing legacy file paths must not be interpreted as catalog IDs.
  if (!project || locateProject(project, catalogPath).source === 'file') return undefined;
  return { id: project };
}

async function activeHead(handle: ProjectFolderHandle): Promise<ProjectHead> {
  const result = await withProjectFolderOperation(handle, handle.projectId, false, (db) =>
    readSavedProjectLifecycleFromDatabase(db, handle.projectId),
  );
  if (!result.ok)
    throw new CommandFailure(
      'PROJECT_FOLDER_' + result.code.toUpperCase().replaceAll('-', '_'),
      result.message,
    );
  if (result.value.kind !== 'found' || result.value.state !== 'active')
    throw new CommandFailure('PROJECT_HEAD_UNAVAILABLE', 'The folder has no active saved project.');
  return result.value.head;
}

export async function commitFolderAgentEdit(
  target: FolderProjectSnapshot,
  sqlitePath: string | undefined,
  operations: {
    timelineOps: readonly JoyTimelineOperation[];
    documentOps: readonly JoyDocumentOperation[];
  },
  stagedStock?: ReadonlyMap<string, StockDownloadResult>,
): Promise<ProjectHead> {
  const { catalogPath } = folderProfile(sqlitePath);
  const handle = await openSelectedFolder(catalogPath, target.projectId, target.path, 'write');
  if (!handle)
    throw new CommandFailure('PROJECT_HEAD_UNAVAILABLE', 'The folder could not be opened.');
  try {
    const binding = captureProjectFolderBinding(handle);
    if (!binding.ok || !sameProjectFolderBinding(binding.value, target.binding))
      throw new CommandFailure(
        'PROJECT_FOLDER_CHANGED',
        'The saved folder binding changed while the agent was running.',
      );
    const head = await activeHead(handle);
    if (head.revision !== target.head.revision)
      throw new CommandFailure(
        'REVISION_CONFLICT',
        'The saved folder project changed while the agent was running. Re-run the command.',
      );
    const { compileAgentTimelineEdit, compileMcpEditorOperation } =
      await import('../commands/edit-cmd.js');
    const requestKey = randomUUID();
    let bundle = head.bundle;
    const pending = new Map<string, PendingStockOriginal>();
    for (const [index, op] of operations.timelineOps.entries()) {
      const downloaded = op.kind === 'insert' ? stagedStock?.get(op.assetId) : undefined;
      if (op.kind === 'insert' && downloaded !== undefined && !pending.has(op.assetId)) {
        const { buildStockAssetRecord } = await import('../commands/stock-project-import.js');
        const asset = { ...buildStockAssetRecord(downloaded), id: op.assetId };
        const mimeType = asset.descriptor?.mimeType;
        if (mimeType === undefined || bundle.visual.assets[asset.id] !== undefined)
          throw new CommandFailure(
            'INVALID_PROPOSAL',
            'The approved stock asset has an invalid or conflicting identity.',
          );
        pending.set(asset.id, {
          root: handle.root,
          path: downloaded.absolutePath,
          request: {
            expectedRevision: head.revision,
            assetId: asset.id,
            mediaKind: downloaded.kind,
            mimeType,
            sha256: downloaded.sha256,
            bytes: downloaded.bytes,
            displayName: asset.displayName,
          },
        });
        bundle = {
          ...bundle,
          visual: { ...bundle.visual, assets: { ...bundle.visual.assets, [asset.id]: asset } },
        };
      }
      bundle = compileAgentTimelineEdit({ ...head, bundle }, op, `${requestKey}-${index}`);
    }
    for (const [index, op] of operations.documentOps.entries()) {
      if (op.kind !== 'set-text')
        throw new CommandFailure(
          'INVALID_PROPOSAL',
          `Document operation ${op.kind} is not supported by the CLI.`,
        );
      bundle = compileMcpEditorOperation(
        { ...head, bundle },
        {
          id: op.id,
          dependsOn: op.dependsOn,
          kind: 'text.setContent',
          objectId: op.objectId,
          content: op.text,
        },
        `${requestKey}-doc-${index}`,
      );
    }
    bundle = { ...bundle, visual: { ...bundle.visual, updatedAt: new Date().toISOString() } };
    if (pending.size !== 0) mkdirSync(dirname(catalogPath), { recursive: true });
    const result = await withProjectFolderOperation(handle, handle.projectId, true, (db) => {
      const store = new SqliteProjectHeadStore({ database: db });
      try {
        const savedHistory = db
          .prepare('SELECT 1 FROM project_head_command_history WHERE project_id = ? LIMIT 1')
          .get(head.projectId);
        if (savedHistory !== undefined) {
          throw new CommandFailure(
            'EDIT_HISTORY_CONFLICT',
            'This edit cannot proceed while saved Undo or Redo history exists.',
          );
        }
        if (pending.size !== 0) recoverStockParts(handle, catalogPath);
        const request = {
          projectId: head.projectId,
          requestKey,
          expectedRevision: head.revision,
          bundle,
          policyDigest: 'cli-agent-v1',
          operationDigest: 'cli-agent-edit-v1',
        };
        try {
          return commitWithStockOriginals(handle, store, request, true, pending, catalogPath);
        } catch (error) {
          if (pending.size === 0) throw error;
          throw new CommandFailure(
            'STOCK_PLACEMENT_FAILED',
            'The stock original could not be verified and committed. Check the saved project before retrying.',
          );
        }
      } finally {
        store.close();
      }
    });
    if (!result.ok)
      throw new CommandFailure(
        'PROJECT_FOLDER_' + result.code.toUpperCase().replaceAll('-', '_'),
        result.message,
      );
    return { projectId: head.projectId, revision: result.value.resultingRevision, bundle };
  } finally {
    await handle.close();
  }
}
