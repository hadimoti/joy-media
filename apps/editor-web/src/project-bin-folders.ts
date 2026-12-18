/**
 * Project-first Media bin, stable project folders, direct multi-file import recovery,
 * matte card fit policy, and distinct kind/origin/sort filtering (1B-01, 1B-03, 1B-05, 1B-06).
 *
 * Pure browser-safe module (zero `node:*` imports). Folders hold references only —
 * renaming, moving, or removing a bin reference NEVER deletes an original file or
 * shared Library record.
 */

export type MediaBinScope = 'project' | 'library' | 'stock';
export type MediaKindFilter = 'all' | 'video' | 'image' | 'audio' | 'scene';
export type MediaOriginFilter = 'all' | 'imported' | 'recorded' | 'tts' | 'stock' | 'agent-scene';
export type MediaSortOrder = 'newest' | 'name' | 'duration' | 'size' | 'kind';

export interface ProjectBinFolder {
  readonly id: string;
  readonly projectId: string;
  readonly name: string;
  readonly createdAt: string;
}

export interface ProjectBinReference {
  readonly assetId: string;
  readonly projectId: string;
  readonly folderId?: string;
  readonly displayName: string;
  readonly kind: Exclude<MediaKindFilter, 'all'>;
  readonly origin: Exclude<MediaOriginFilter, 'all'>;
  readonly createdAt: string;
  readonly durationUs?: number;
  readonly sizeBytes?: number;
  readonly hasAlpha?: boolean;
  readonly offline?: boolean;
  readonly legacyTags?: readonly string[];
}

export interface ProjectBinState {
  readonly projectId: string;
  readonly defaultScope: MediaBinScope;
  readonly folders: readonly ProjectBinFolder[];
  readonly references: readonly ProjectBinReference[];
}

export function createProjectBinState(
  projectId: string,
  options?: { readonly online?: boolean },
): ProjectBinState {
  // 1B-01: New and offline projects always open in Project scope first.
  void options;
  return {
    projectId,
    defaultScope: 'project',
    folders: [],
    references: [],
  };
}

/** Reconcile imports, recordings, TTS, stock, and agent-created scenes by stable project+asset identity. */
export function reconcileProjectBinAssets(
  state: ProjectBinState,
  incoming: readonly ProjectBinReference[],
): ProjectBinState {
  const byAssetId = new Map<string, ProjectBinReference>();
  for (const existing of state.references) {
    if (existing.projectId === state.projectId) {
      byAssetId.set(existing.assetId, existing);
    }
  }
  for (const item of incoming) {
    if (item.projectId !== state.projectId) continue; // Zero cross-project leakage.
    const prev = byAssetId.get(item.assetId);
    byAssetId.set(item.assetId, {
      ...prev,
      ...item,
      ...(item.folderId !== undefined
        ? { folderId: item.folderId }
        : prev?.folderId !== undefined
          ? { folderId: prev.folderId }
          : {}),
    });
  }
  return {
    ...state,
    references: [...byAssetId.values()],
  };
}

export function createProjectFolder(
  state: ProjectBinState,
  folder: { readonly id: string; readonly name: string; readonly createdAt: string },
): ProjectBinState {
  const trimmed = folder.name.trim();
  if (trimmed.length === 0) return state;
  if (state.folders.some((f) => f.id === folder.id)) return state;
  return {
    ...state,
    folders: [
      ...state.folders,
      {
        id: folder.id,
        projectId: state.projectId,
        name: trimmed,
        createdAt: folder.createdAt,
      },
    ],
  };
}

export function renameProjectFolder(
  state: ProjectBinState,
  folderId: string,
  nextName: string,
): ProjectBinState {
  const trimmed = nextName.trim();
  if (trimmed.length === 0) return state;
  return {
    ...state,
    folders: state.folders.map((folder) =>
      folder.id === folderId && folder.projectId === state.projectId
        ? { ...folder, name: trimmed }
        : folder,
    ),
  };
}

export function moveAssetToProjectFolder(
  state: ProjectBinState,
  assetId: string,
  folderId: string | undefined,
): ProjectBinState {
  if (
    folderId !== undefined &&
    !state.folders.some((f) => f.id === folderId && f.projectId === state.projectId)
  ) {
    return state;
  }
  return {
    ...state,
    references: state.references.map((ref) => {
      if (ref.assetId !== assetId || ref.projectId !== state.projectId) return ref;
      if (folderId === undefined) {
        const { folderId: _removed, ...rest } = ref;
        return rest;
      }
      return { ...ref, folderId };
    }),
  };
}

/** Removes only the project bin reference; never touches original files or shared Library records. */
export function removeBinReference(
  state: ProjectBinState,
  assetId: string,
): {
  readonly nextState: ProjectBinState;
  readonly removedAssetId: string | undefined;
  readonly originalDeleted: false;
  readonly sharedLibraryDeleted: false;
} {
  const exists = state.references.some(
    (ref) => ref.assetId === assetId && ref.projectId === state.projectId,
  );
  return {
    nextState: exists
      ? {
          ...state,
          references: state.references.filter(
            (ref) => !(ref.assetId === assetId && ref.projectId === state.projectId),
          ),
        }
      : state,
    removedAssetId: exists ? assetId : undefined,
    originalDeleted: false,
    sharedLibraryDeleted: false,
  };
}

export interface MultiFileImportOutcome {
  readonly fileName: string;
  readonly status: 'imported' | 'duplicate' | 'failed' | 'canceled';
  readonly assetId?: string;
  readonly reason?: string;
}

export interface MultiFileImportBatchResult {
  readonly scope: MediaBinScope;
  readonly outcomes: readonly MultiFileImportOutcome[];
  readonly importedCount: number;
  readonly duplicateCount: number;
  readonly failedCount: number;
  readonly canceledCount: number;
  readonly originalsUntouched: true;
}

/**
 * Direct multi-file import reconciliation (1B-03):
 * Preserves successful siblings when a peer fails or cancels, deduplicates by stable identity,
 * and never silently drops or duplicates files.
 */
export function reconcileMultiFileImportBatch(
  scope: MediaBinScope,
  existingKeys: ReadonlySet<string>,
  candidates: readonly {
    readonly fileName: string;
    readonly identityKey: string;
    readonly assetId?: string;
    readonly error?: string;
    readonly canceled?: boolean;
  }[],
): MultiFileImportBatchResult {
  const seen = new Set(existingKeys);
  const outcomes: MultiFileImportOutcome[] = [];
  let importedCount = 0;
  let duplicateCount = 0;
  let failedCount = 0;
  let canceledCount = 0;

  for (const item of candidates) {
    if (item.canceled) {
      canceledCount += 1;
      outcomes.push({ fileName: item.fileName, status: 'canceled', reason: 'Import canceled' });
      continue;
    }
    if (item.error !== undefined && item.error.length > 0) {
      failedCount += 1;
      outcomes.push({ fileName: item.fileName, status: 'failed', reason: item.error });
      continue;
    }
    if (seen.has(item.identityKey)) {
      duplicateCount += 1;
      outcomes.push({
        fileName: item.fileName,
        status: 'duplicate',
        ...(item.assetId === undefined ? {} : { assetId: item.assetId }),
        reason: 'Already in target scope',
      });
      continue;
    }
    seen.add(item.identityKey);
    importedCount += 1;
    outcomes.push({
      fileName: item.fileName,
      status: 'imported',
      ...(item.assetId === undefined ? {} : { assetId: item.assetId }),
    });
  }

  return {
    scope,
    outcomes,
    importedCount,
    duplicateCount,
    failedCount,
    canceledCount,
    originalsUntouched: true,
  };
}

/** 1B-05: Cover for opaque video/photo, contain + checkerboard ONLY for verified alpha transparency. */
export function resolveMediaCardFit(item: {
  readonly kind: Exclude<MediaKindFilter, 'all'>;
  readonly hasAlpha?: boolean;
}): {
  readonly objectFit: 'cover' | 'contain';
  readonly showCheckerboard: boolean;
} {
  if (item.hasAlpha === true && (item.kind === 'image' || item.kind === 'video')) {
    return { objectFit: 'contain', showCheckerboard: true };
  }
  return { objectFit: 'cover', showCheckerboard: false };
}

/** 1B-06: Distinct kind + origin filters, legacy searchable tags, deterministic sort. */
export function filterAndSortMediaItems(
  items: readonly ProjectBinReference[],
  filter: {
    readonly kind: MediaKindFilter;
    readonly origin: MediaOriginFilter;
    readonly query: string;
    readonly sort: MediaSortOrder;
    readonly folderId?: string;
  },
): readonly ProjectBinReference[] {
  const q = filter.query.trim().toLowerCase();
  const matched = items.filter((item) => {
    if (filter.folderId !== undefined && item.folderId !== filter.folderId) return false;
    if (filter.kind !== 'all' && item.kind !== filter.kind) return false;
    if (filter.origin !== 'all' && item.origin !== filter.origin) return false;
    if (q.length === 0) return true;
    const haystack = [item.displayName, item.kind, item.origin, ...(item.legacyTags ?? [])]
      .join(' ')
      .toLowerCase();
    return haystack.includes(q);
  });

  const sorted = [...matched];
  sorted.sort((a, b) => {
    switch (filter.sort) {
      case 'name':
        return a.displayName.localeCompare(b.displayName);
      case 'duration':
        return (
          (b.durationUs ?? 0) - (a.durationUs ?? 0) || a.displayName.localeCompare(b.displayName)
        );
      case 'size':
        return (
          (b.sizeBytes ?? 0) - (a.sizeBytes ?? 0) || a.displayName.localeCompare(b.displayName)
        );
      case 'kind':
        return a.kind.localeCompare(b.kind) || a.displayName.localeCompare(b.displayName);
      case 'newest':
      default:
        return b.createdAt.localeCompare(a.createdAt) || a.displayName.localeCompare(b.displayName);
    }
  });
  return sorted;
}
