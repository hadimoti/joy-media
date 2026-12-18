export type ProjectBinScope = 'project' | 'library' | 'stock';

export const DEFAULT_PROJECT_BIN_SCOPE: ProjectBinScope = 'project';

export type ProjectBinItemOrigin =
  | 'import'
  | 'recording'
  | 'tts'
  | 'stock'
  | 'agent-html-scene'
  | 'agent-motion-scene'
  | 'agent-3d-scene';

export type ProjectBinItemKind = 'video' | 'audio' | 'image' | 'html-scene' | 'motion' | 'scene3d';

export interface ProjectBinItem {
  /** Stable project-scoped identity (never aliased across projects). */
  readonly id: string;
  readonly projectId: string;
  readonly kind: ProjectBinItemKind;
  readonly origin: ProjectBinItemOrigin;
  readonly displayName: string;
  /** Reference to original asset or scene ID (folders/bins hold references, never duplicate originals). */
  readonly sourceRefId: string;
  readonly sha256?: string;
  readonly bytes?: number;
  readonly missing?: boolean;
  readonly createdAt: number;
}

export interface ProjectBinFolder {
  readonly id: string;
  readonly projectId: string;
  readonly name: string;
  readonly parentFolderId: string | null;
  /** Reference list of `ProjectBinItem.id`s (never duplicates originals or library records). */
  readonly itemIds: readonly string[];
}

export interface ProjectBinDocument {
  readonly version: 1;
  readonly projectId: string;
  readonly scope: ProjectBinScope;
  readonly items: readonly ProjectBinItem[];
  readonly folders: readonly ProjectBinFolder[];
}

export interface ProjectBinMutationReceipt {
  readonly ok: boolean;
  readonly deletedOriginalFiles: 0;
  readonly mutatedSharedLibrary: false;
  readonly reason?: string;
}

export interface ProjectBinStore {
  getActiveProjectId(): string;
  getDocument(projectId?: string): ProjectBinDocument;
  switchProject(projectId: string): ProjectBinDocument;
  setScope(scope: ProjectBinScope): ProjectBinDocument;
  reconcileItems(
    incoming: readonly Omit<ProjectBinItem, 'projectId'>[],
    options?: { readonly projectId?: string },
  ): ProjectBinDocument;
  createFolder(
    name: string,
    parentFolderId?: string | null,
  ): {
    readonly folder?: ProjectBinFolder;
    readonly receipt: ProjectBinMutationReceipt;
  };
  renameFolder(folderId: string, nextName: string): ProjectBinMutationReceipt;
  moveItemToFolder(itemId: string, folderId: string | null): ProjectBinMutationReceipt;
  removeItemFromBin(itemId: string): ProjectBinMutationReceipt;
  markItemMissing(itemId: string, missing: boolean): ProjectBinMutationReceipt;
  relinkMissingItem(
    itemId: string,
    replacement: {
      readonly sourceRefId: string;
      readonly sha256?: string;
      readonly bytes?: number;
    },
  ): ProjectBinMutationReceipt;
  undo(): boolean;
  redo(): boolean;
  serialize(projectId?: string): string;
  restoreSerialized(json: string): ProjectBinDocument;
}

function cloneDoc(doc: ProjectBinDocument): ProjectBinDocument {
  return {
    version: 1,
    projectId: doc.projectId,
    scope: doc.scope,
    items: doc.items.map((item) => ({ ...item })),
    folders: doc.folders.map((folder) => ({ ...folder, itemIds: [...folder.itemIds] })),
  };
}

function emptyProjectBin(projectId: string): ProjectBinDocument {
  return {
    version: 1,
    projectId,
    scope: DEFAULT_PROJECT_BIN_SCOPE,
    items: [],
    folders: [],
  };
}

function stableProjectItemKey(item: Pick<ProjectBinItem, 'kind' | 'sourceRefId' | 'id'>): string {
  return `${item.kind}::${item.sourceRefId || item.id}`;
}

/**
 * Project-first bin and stable reference-only folder store (1B-01):
 * - New/offline projects always open in `project` scope.
 * - Imports, recordings, TTS, stock, and agent-created HTML/Motion/3D scenes reconcile by stable identity.
 * - Folders hold item references only; rename/move/bin-remove NEVER deletes originals or shared Library records.
 * - Per-project state + Undo/Redo + save/reopen + missing-media recovery with zero cross-project leakage.
 */
export function createProjectBinStore(initialProjectId: string): ProjectBinStore {
  let activeProjectId = initialProjectId;
  const docs = new Map<string, ProjectBinDocument>([
    [initialProjectId, emptyProjectBin(initialProjectId)],
  ]);
  const undoStacks = new Map<string, ProjectBinDocument[]>();
  const redoStacks = new Map<string, ProjectBinDocument[]>();
  let folderSeq = 0;

  const ensureDoc = (projectId: string): ProjectBinDocument => {
    let existing = docs.get(projectId);
    if (existing === undefined) {
      existing = emptyProjectBin(projectId);
      docs.set(projectId, existing);
    }
    return existing;
  };

  const commit = (projectId: string, next: ProjectBinDocument, recordUndo = true): void => {
    const prev = ensureDoc(projectId);
    if (recordUndo) {
      const stack = undoStacks.get(projectId) ?? [];
      stack.push(cloneDoc(prev));
      undoStacks.set(projectId, stack);
      redoStacks.set(projectId, []);
    }
    docs.set(projectId, cloneDoc(next));
  };

  return {
    getActiveProjectId(): string {
      return activeProjectId;
    },
    getDocument(projectId = activeProjectId): ProjectBinDocument {
      return cloneDoc(ensureDoc(projectId));
    },
    switchProject(projectId: string): ProjectBinDocument {
      activeProjectId = projectId;
      return cloneDoc(ensureDoc(projectId));
    },
    setScope(scope: ProjectBinScope): ProjectBinDocument {
      const current = ensureDoc(activeProjectId);
      commit(activeProjectId, { ...current, scope }, false);
      return cloneDoc(ensureDoc(activeProjectId));
    },
    reconcileItems(incoming, options = {}): ProjectBinDocument {
      const projectId = options.projectId ?? activeProjectId;
      const current = ensureDoc(projectId);
      const byKey = new Map<string, ProjectBinItem>();
      for (const item of current.items) {
        byKey.set(stableProjectItemKey(item), item);
      }
      const nextItems = [...current.items];
      for (const raw of incoming) {
        const key = stableProjectItemKey(raw);
        const existing = byKey.get(key);
        if (existing !== undefined) {
          const idx = nextItems.findIndex((item) => item.id === existing.id);
          if (idx >= 0) {
            nextItems[idx] = {
              ...existing,
              displayName: raw.displayName,
              ...(raw.sha256 === undefined ? {} : { sha256: raw.sha256 }),
              ...(raw.bytes === undefined ? {} : { bytes: raw.bytes }),
              ...(raw.missing === undefined ? {} : { missing: raw.missing }),
            };
          }
          continue;
        }
        const created: ProjectBinItem = {
          ...raw,
          projectId,
        };
        byKey.set(key, created);
        nextItems.push(created);
      }
      commit(projectId, { ...current, items: nextItems }, false);
      return cloneDoc(ensureDoc(projectId));
    },
    createFolder(name: string, parentFolderId: string | null = null) {
      const trimmed = name.trim();
      if (trimmed.length === 0) {
        return {
          receipt: {
            ok: false,
            deletedOriginalFiles: 0,
            mutatedSharedLibrary: false,
            reason: 'Folder name cannot be empty',
          },
        };
      }
      const current = ensureDoc(activeProjectId);
      if (
        parentFolderId !== null &&
        !current.folders.some((folder) => folder.id === parentFolderId)
      ) {
        return {
          receipt: {
            ok: false,
            deletedOriginalFiles: 0,
            mutatedSharedLibrary: false,
            reason: 'Parent folder not found in active project',
          },
        };
      }
      folderSeq += 1;
      const folder: ProjectBinFolder = {
        id: `bin-folder-${activeProjectId}-${folderSeq}`,
        projectId: activeProjectId,
        name: trimmed,
        parentFolderId,
        itemIds: [],
      };
      commit(activeProjectId, { ...current, folders: [...current.folders, folder] }, true);
      return {
        folder,
        receipt: { ok: true, deletedOriginalFiles: 0, mutatedSharedLibrary: false },
      };
    },
    renameFolder(folderId: string, nextName: string): ProjectBinMutationReceipt {
      const trimmed = nextName.trim();
      if (trimmed.length === 0) {
        return {
          ok: false,
          deletedOriginalFiles: 0,
          mutatedSharedLibrary: false,
          reason: 'Folder name cannot be empty',
        };
      }
      const current = ensureDoc(activeProjectId);
      if (!current.folders.some((folder) => folder.id === folderId)) {
        return {
          ok: false,
          deletedOriginalFiles: 0,
          mutatedSharedLibrary: false,
          reason: 'Folder not found',
        };
      }
      commit(
        activeProjectId,
        {
          ...current,
          folders: current.folders.map((folder) =>
            folder.id === folderId ? { ...folder, name: trimmed } : folder,
          ),
        },
        true,
      );
      return { ok: true, deletedOriginalFiles: 0, mutatedSharedLibrary: false };
    },
    moveItemToFolder(itemId: string, folderId: string | null): ProjectBinMutationReceipt {
      const current = ensureDoc(activeProjectId);
      if (!current.items.some((item) => item.id === itemId)) {
        return {
          ok: false,
          deletedOriginalFiles: 0,
          mutatedSharedLibrary: false,
          reason: 'Item not found in active project bin',
        };
      }
      if (folderId !== null && !current.folders.some((folder) => folder.id === folderId)) {
        return {
          ok: false,
          deletedOriginalFiles: 0,
          mutatedSharedLibrary: false,
          reason: 'Target folder not found in active project',
        };
      }
      const nextFolders = current.folders.map((folder) => {
        const without = folder.itemIds.filter((id) => id !== itemId);
        if (folder.id === folderId) {
          return { ...folder, itemIds: [...without, itemId] };
        }
        return { ...folder, itemIds: without };
      });
      commit(activeProjectId, { ...current, folders: nextFolders }, true);
      return { ok: true, deletedOriginalFiles: 0, mutatedSharedLibrary: false };
    },
    removeItemFromBin(itemId: string): ProjectBinMutationReceipt {
      const current = ensureDoc(activeProjectId);
      if (!current.items.some((item) => item.id === itemId)) {
        return {
          ok: false,
          deletedOriginalFiles: 0,
          mutatedSharedLibrary: false,
          reason: 'Item not found in active project bin',
        };
      }
      // Removes ONLY project-bin membership & folder references; NEVER touches originals or shared Library.
      commit(
        activeProjectId,
        {
          ...current,
          items: current.items.filter((item) => item.id !== itemId),
          folders: current.folders.map((folder) => ({
            ...folder,
            itemIds: folder.itemIds.filter((id) => id !== itemId),
          })),
        },
        true,
      );
      return { ok: true, deletedOriginalFiles: 0, mutatedSharedLibrary: false };
    },
    markItemMissing(itemId: string, missing: boolean): ProjectBinMutationReceipt {
      const current = ensureDoc(activeProjectId);
      if (!current.items.some((item) => item.id === itemId)) {
        return {
          ok: false,
          deletedOriginalFiles: 0,
          mutatedSharedLibrary: false,
          reason: 'Item not found',
        };
      }
      commit(
        activeProjectId,
        {
          ...current,
          items: current.items.map((item) => (item.id === itemId ? { ...item, missing } : item)),
        },
        false,
      );
      return { ok: true, deletedOriginalFiles: 0, mutatedSharedLibrary: false };
    },
    relinkMissingItem(itemId, replacement): ProjectBinMutationReceipt {
      const current = ensureDoc(activeProjectId);
      if (!current.items.some((item) => item.id === itemId)) {
        return {
          ok: false,
          deletedOriginalFiles: 0,
          mutatedSharedLibrary: false,
          reason: 'Item not found',
        };
      }
      commit(
        activeProjectId,
        {
          ...current,
          items: current.items.map((item) =>
            item.id === itemId
              ? {
                  ...item,
                  sourceRefId: replacement.sourceRefId,
                  ...(replacement.sha256 === undefined ? {} : { sha256: replacement.sha256 }),
                  ...(replacement.bytes === undefined ? {} : { bytes: replacement.bytes }),
                  missing: false,
                }
              : item,
          ),
        },
        true,
      );
      return { ok: true, deletedOriginalFiles: 0, mutatedSharedLibrary: false };
    },
    undo(): boolean {
      const stack = undoStacks.get(activeProjectId);
      if (stack === undefined || stack.length === 0) return false;
      const previous = stack.pop()!;
      const redo = redoStacks.get(activeProjectId) ?? [];
      redo.push(cloneDoc(ensureDoc(activeProjectId)));
      redoStacks.set(activeProjectId, redo);
      docs.set(activeProjectId, cloneDoc(previous));
      return true;
    },
    redo(): boolean {
      const stack = redoStacks.get(activeProjectId);
      if (stack === undefined || stack.length === 0) return false;
      const next = stack.pop()!;
      const undo = undoStacks.get(activeProjectId) ?? [];
      undo.push(cloneDoc(ensureDoc(activeProjectId)));
      undoStacks.set(activeProjectId, undo);
      docs.set(activeProjectId, cloneDoc(next));
      return true;
    },
    serialize(projectId = activeProjectId): string {
      return JSON.stringify(ensureDoc(projectId));
    },
    restoreSerialized(json: string): ProjectBinDocument {
      const parsed = JSON.parse(json) as ProjectBinDocument;
      if (
        parsed === null ||
        typeof parsed !== 'object' ||
        parsed.version !== 1 ||
        typeof parsed.projectId !== 'string' ||
        !Array.isArray(parsed.items) ||
        !Array.isArray(parsed.folders)
      ) {
        throw new Error('Invalid serialized project bin document');
      }
      // Enforce strict per-project isolation on restore.
      const sanitized: ProjectBinDocument = {
        version: 1,
        projectId: parsed.projectId,
        scope:
          parsed.scope === 'project' || parsed.scope === 'library' || parsed.scope === 'stock'
            ? parsed.scope
            : DEFAULT_PROJECT_BIN_SCOPE,
        items: parsed.items
          .filter((item) => item.projectId === parsed.projectId)
          .map((item) => ({ ...item })),
        folders: parsed.folders
          .filter((folder) => folder.projectId === parsed.projectId)
          .map((folder) => ({ ...folder, itemIds: [...folder.itemIds] })),
      };
      docs.set(sanitized.projectId, sanitized);
      undoStacks.set(sanitized.projectId, []);
      redoStacks.set(sanitized.projectId, []);
      activeProjectId = sanitized.projectId;
      return cloneDoc(sanitized);
    },
  };
}
