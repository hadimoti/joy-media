import {
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { confirmDialog } from './app-dialogs.js';
import { AuthorizedDerivativeResolver } from './asset-resolver.js';
import {
  BrowserControlPlaneClient,
  type BrowserAsset,
  type BrowserDerivative,
} from './control-plane-client.js';
import { describeMedia, importMediaFile } from './media-import.js';
import {
  assetCollectionId,
  assetCollectionLabel,
  assetCollectionsForCategory,
  assetLibraryItemKey,
  ASSET_RENDER_PAGE_SIZE,
  filterAssetLibrary,
  includeOwnedAsset,
  indexAssetLibraryCatalogs,
  importedAssetRevealState,
  type AssetAvailability,
  type AssetCategory,
  type AssetCollectionId,
  type AssetLibraryItem,
  type AssetLibrarySource,
  type AssetSort,
  type AssetViewMode,
} from './asset-library-state.js';
import { openOpfsDerivativeCache } from './opfs-asset-cache.js';
import {
  openOpfsOriginalAssetCache,
  sha256Hex,
  type OpfsOriginalAssetCache,
} from './opfs-original-asset-cache.js';
import { verifyOriginalRecoveryCandidate } from './asset-original-recovery.js';
import { resolveAssetThumb, type AssetThumbSource } from './asset-card-preview.js';
import {
  releaseMediaObjectUrl,
  usePendingObjectUrlOwner,
  useReleasableObjectUrl,
} from './media-object-url.js';
import {
  CloseIcon,
  ImageIcon,
  PlayIcon,
  PlusIcon,
  RefreshIcon,
  AiEffectIcon,
  FilterIcon,
  UploadIcon,
  CheckIcon,
  GridDenseIcon,
  GridUiIcon,
  ListIcon,
  TrashIcon,
  FolderIcon,
} from './icons.js';
import {
  isDesktopHost,
  getDesktopAssetLibraryCatalog,
  getDesktopAssetLibrarySettings,
  readDesktopLibraryOriginal,
  resolveDesktopAssetUrl,
} from './desktop-client.js';
import { PanelShell, type PanelTabSpec } from './PanelShell.js';
import { DroppedImportProgress, type DroppedImportProgressState } from './DroppedImportProgress.js';
import { panelTabIconUrl } from './panel-tab-icons.js';
import { AgentPreviewBadge } from './AgentPreviewBadge.js';
import { MissingMediaSection } from './MissingMediaSection.js';
import type { MissingMediaHost } from './missing-media-host.js';
import {
  libraryMediaSourceKey,
  MAX_MISSING_LIBRARY_MEDIA_ATTEMPTS,
  missingLibraryMediaCache,
} from './missing-library-media-cache.js';
import { ASSET_CATEGORY_ICONS, assetCollectionIconUrl } from './asset-library-icons.js';
import { beginEditorPointerDrag } from './editor-pointer-dnd.js';
import {
  LIBRARY_CATALOG_ASSET_ID_PATTERN,
  type LibraryPlacementFence,
  type LibraryPlacementResolution,
  type LibraryPlacementSurfaceGuard,
  type WitnessedLibrarySource,
} from './owned-library-import.js';
import {
  summarizeBulkDeleteOutcomes,
  type BulkDeleteOutcome,
} from './asset-library-bulk-delete.js';
import {
  loadEditorUiPreferences,
  saveEditorUiPreferences,
  type UiPreferenceStorage,
} from './ui-preferences.js';

type AssetLibraryStorage = UiPreferenceStorage & { removeItem(key: string): void };

const categories: readonly {
  readonly id: AssetCategory;
  readonly label: string;
}[] = [
  { id: 'all', label: 'All' },
  { id: 'image', label: 'Images' },
  { id: 'video', label: 'Video' },
  { id: 'audio', label: 'Audio' },
];

interface Preview {
  readonly derivativeId: string;
  readonly displayName: string;
  readonly mimeType: string;
  readonly url: string;
  readonly revoke: () => void;
  readonly source: AssetThumbSource;
}

const ASSET_TIMELINE_OPERATION_TIMEOUT_MS = 15_000;
const LIBRARY_ROOT_CHANGED = 'The asset library folder changed. Refresh and try again.';
const LIBRARY_CONTEXT_CHANGED = 'Delete stopped because the asset library or project changed.';

interface CatalogContext {
  readonly projectId: string;
  readonly root: string;
  readonly witness: string;
}

/**
 * Bound catalog association/insertion work so a stalled control-plane request
 * cannot leave the panel claiming that an asset is still being prepared
 * forever. The underlying request is intentionally not aborted: the API may
 * complete successfully after the UI timeout, but the caller gets a bounded,
 * actionable failure and can retry safely.
 */
export function withAssetTimelineTimeout<T>(
  operation: PromiseLike<T> | T,
  label: string,
  timeoutMs = ASSET_TIMELINE_OPERATION_TIMEOUT_MS,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`${label} timed out after ${timeoutMs / 1_000} seconds`)),
      timeoutMs,
    );
    Promise.resolve(operation).then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/** Window event: files were added to the library catalog outside the panel (defect 206). */
export const ASSET_LIBRARY_CHANGED_EVENT = 'joy-media:asset-library-changed';

/**
 * Asset discovery stays metadata-only. A preview is hydrated through the
 * authenticated API, verified, then cached in OPFS by AuthorizedDerivativeResolver.
 */
export function AssetLibraryPanel({
  projectId,
  projectTitle = 'Editor project',
  storage,
  onAddSticker: _onAddSticker,
  onAddToTimeline,
  onEditWithAi,
  onOpenAssetSettings,
  onImportFiles,
  onImportFilesToTimeline,
  onImportLibraryToTimeline,
  folderProjectBound = false,
  onResolveLibraryAssetForPlacement,
  droppedImportProgress,
  onCancelDroppedImport,
  missingMedia,
}: {
  readonly projectId: string;
  readonly projectTitle?: string;
  /** Root writer-gated browser persistence for UI preferences and session state. */
  readonly storage: AssetLibraryStorage;
  readonly onAddSticker?: (asset: {
    readonly assetId: string;
    readonly displayName?: string;
    readonly blob?: Blob;
  }) => void;
  readonly onAddToTimeline?: (
    asset: {
      readonly assetId: string;
      readonly kind: 'image' | 'video' | 'audio';
      readonly displayName: string;
      /** Import-time integrity metadata required by the observation bridge. */
      readonly sha256: BrowserAsset['sha256'];
      readonly bytes: BrowserAsset['bytes'];
      readonly descriptor: BrowserAsset['descriptor'];
    },
    fence?: LibraryPlacementFence,
  ) => void | Promise<void>;
  /** Add image/video to the active Joy Code draft. False means its session is unavailable. */
  readonly onEditWithAi?: (asset: {
    readonly assetId: string;
    readonly kind: 'image' | 'video';
    readonly displayName: string;
  }) => boolean | void;
  readonly onOpenAssetSettings?: () => void;
  /** Import OS-dropped files through the shared desktop bridge flow. */
  readonly onImportFiles?: (files: readonly File[]) => void | Promise<void>;
  /** Import small, verified library originals into the active saved project. */
  readonly onImportFilesToTimeline?: (files: readonly File[]) => void | Promise<void>;
  /** Stream a large, witnessed library original into the active saved project. */
  readonly onImportLibraryToTimeline?: (
    witness: string,
    asset: BrowserAsset,
  ) => void | Promise<void>;
  /** True when the active Desktop project is bound to a native `.joyproj` folder. */
  readonly folderProjectBound?: boolean;
  /** Imports or reuses a witnessed library original inside the active `.joyproj` folder before placement. */
  readonly onResolveLibraryAssetForPlacement?: (
    source: WitnessedLibrarySource,
    commitInQueue?: (
      resolution: Extract<LibraryPlacementResolution, { kind: 'resolved' | 'passthrough' }>,
    ) => void | Promise<void>,
    surfaceGuard?: LibraryPlacementSurfaceGuard,
  ) => Promise<LibraryPlacementResolution>;
  readonly droppedImportProgress?: DroppedImportProgressState;
  readonly onCancelDroppedImport?: () => void;
  /** Missing project media, relinked from the panel's Missing media section. */
  readonly missingMedia?: {
    readonly host: MissingMediaHost;
    readonly revision: string;
    readonly onChanged?: (() => void) | undefined;
    /** Raised by the export dialog's Relink; the section opens its Review dialog. */
    readonly reviewRequested?: boolean | undefined;
    readonly reviewTargetAssetId?: string | undefined;
    readonly onReviewRequestHandled?: (() => void) | undefined;
  };
}) {
  const client = useMemo(() => new BrowserControlPlaneClient(), []);
  const resolver = useMemo(
    () =>
      openOpfsDerivativeCache().then(
        (cache) =>
          new AuthorizedDerivativeResolver(cache, {
            fetch: ({ projectId: requestedProjectId, assetId, derivative }) =>
              client.derivativeBytes(requestedProjectId, assetId, derivative.derivativeId),
          }),
      ),
    [client],
  );
  const originalAssetCache = useMemo(() => openOpfsOriginalAssetCache(), []);
  const timelineAddRef = useRef<Set<string>>(new Set());
  const mountedRef = useRef(true);
  const surfaceAbortRef = useRef<AbortController>(new AbortController());
  const refreshSeqRef = useRef(0);
  const deleteNoticeSeqRef = useRef(0);
  const previewSeqRef = useRef(0);
  const activeCatalogContextRef = useRef<CatalogContext | undefined>(undefined);
  const selectionContextRef = useRef<CatalogContext | undefined>(undefined);
  const [catalogView, setCatalogView] = useState<{
    readonly context: CatalogContext | undefined;
    readonly items: readonly AssetLibraryItem[];
  }>({ context: undefined, items: [] });
  const { context: catalogContext, items } = catalogView;
  const [mediaRetryKey, setMediaRetryKey] = useState(0);
  const [libraryRoot, setLibraryRoot] = useState('');
  const [libraryIdentityError, setLibraryIdentityError] = useState<string | undefined>();
  const initialUiPreferences = useRef(loadEditorUiPreferences(storage));
  const [selectedAssetKeys, setSelectedAssetKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [category, setCategory] = useState<AssetCategory>(
    initialUiPreferences.current.assetLibrary.category,
  );
  const [collection, setCollection] = useState<AssetCollectionId>('browse');
  const [query, setQuery] = useState('');
  const deferredQuery = useDeferredValue(query);
  const [availability, setAvailability] = useState<AssetAvailability>('all');
  const [sort, setSort] = useState<AssetSort>('name');
  const [viewMode, setViewMode] = useState<AssetViewMode>(
    initialUiPreferences.current.assetLibrary.view,
  );
  const [renderLimit, setRenderLimit] = useState(ASSET_RENDER_PAGE_SIZE);
  const [status, setStatus] = useState<string | undefined>(undefined);
  const [preview, setPreview] = useState<Preview | undefined>(undefined);
  const [audioPreviewPlaying, setAudioPreviewPlaying] = useState(false);
  // Owns an async preview URL from creation until the hook adopts it on commit.
  const pendingPreviewOwner = usePendingObjectUrlOwner();
  const previewMediaRef = useReleasableObjectUrl<HTMLMediaElement | HTMLImageElement>(
    preview?.url,
    undefined,
    preview?.revoke,
    pendingPreviewOwner,
  );
  const [selectedFile, setSelectedFile] = useState<File | undefined>(undefined);
  const [filterOpen, setFilterOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [importProgress, setImportProgress] = useState<number | undefined>(undefined);
  const [dropActive, setDropActive] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const assetLibraryContentRef = useRef<HTMLDivElement | null>(null);
  const filterActive = availability !== 'all' || sort !== 'name';
  const canImport = selectedFile !== undefined && importProgress === undefined;

  useEffect(() => {
    const current = loadEditorUiPreferences(storage);
    saveEditorUiPreferences(storage, {
      ...current,
      assetLibrary: {
        ...current.assetLibrary,
        category,
        view: viewMode,
        sort,
        collectionByCategory: {
          ...current.assetLibrary.collectionByCategory,
          [category]: collection,
        },
      },
    });
  }, [category, collection, sort, storage, viewMode]);

  const clearPreview = useCallback(() => {
    previewSeqRef.current += 1;
    // A superseded or cleared request may own a URL React never committed.
    pendingPreviewOwner.revokePending();
    setPreview(undefined);
    setAudioPreviewPlaying(false);
  }, [pendingPreviewOwner]);
  useLayoutEffect(() => {
    activeCatalogContextRef.current = undefined;
    return () => {
      activeCatalogContextRef.current = undefined;
      refreshSeqRef.current += 1;
    };
  }, [projectId]);

  const refresh = useCallback(
    async (retryMedia = false) => {
      const requestId = ++refreshSeqRef.current;
      const deleteNoticeAtStart = deleteNoticeSeqRef.current;
      // A confirmation made against the previous catalog must not outlive a reload.
      activeCatalogContextRef.current = undefined;
      if (retryMedia) setMediaRetryKey((current) => current + 1);
      if (!isDesktopHost()) {
        selectionContextRef.current = undefined;
        setSelectedAssetKeys(new Set());
        setCatalogView({ context: undefined, items: [] });
        setStatus('The asset library needs the JOY Media desktop app.');
        return;
      }
      try {
        const [catalog, librarySettings] = await Promise.all([
          getDesktopAssetLibraryCatalog(),
          getDesktopAssetLibrarySettings().catch(() => undefined),
        ]);
        const assets = catalog.assets as readonly BrowserAsset[];
        if (requestId !== refreshSeqRef.current) return;
        const catalogRoot =
          typeof catalog.libraryRoot === 'string' && catalog.libraryRoot.trim().length > 0
            ? catalog.libraryRoot
            : undefined;
        const witness =
          typeof catalog.libraryWitness === 'string' && catalog.libraryWitness.trim().length > 0
            ? catalog.libraryWitness
            : undefined;
        const nextContext =
          catalogRoot === undefined || witness === undefined
            ? undefined
            : { projectId, root: catalogRoot, witness };
        const source: AssetLibrarySource =
          nextContext ?? (catalogRoot === undefined ? {} : { root: catalogRoot });
        const extraRoots =
          catalogRoot === undefined || !Array.isArray(librarySettings?.additionalDirectories)
            ? []
            : [
                ...new Set(
                  librarySettings.additionalDirectories.filter(
                    (root): root is string =>
                      typeof root === 'string' && root.trim().length > 0 && root !== catalogRoot,
                  ),
                ),
              ];
        const extraCatalogs = await Promise.all(
          extraRoots.map(async (directory) => {
            try {
              const extra = await withAssetTimelineTimeout(
                getDesktopAssetLibraryCatalog(directory),
                'Reading library',
                3_000,
              );
              if (
                extra.libraryRoot !== directory ||
                typeof extra.libraryWitness !== 'string' ||
                extra.libraryWitness.length === 0 ||
                !Array.isArray(extra.assets)
              )
                return undefined;
              const validAssets = extra.assets.filter((value): value is BrowserAsset => {
                if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
                const item = value as Record<string, unknown>;
                const descriptor = item['descriptor'];
                if (!descriptor || typeof descriptor !== 'object' || Array.isArray(descriptor))
                  return false;
                const mimeType = (descriptor as Record<string, unknown>)['mimeType'];
                return (
                  typeof item['id'] === 'string' &&
                  /^joylib-[a-f0-9]{64}$/u.test(item['id']) &&
                  item['sha256'] === item['id'].slice('joylib-'.length) &&
                  (item['kind'] === 'image' ||
                    item['kind'] === 'audio' ||
                    item['kind'] === 'video') &&
                  typeof item['displayName'] === 'string' &&
                  typeof item['projectId'] === 'string' &&
                  Number.isSafeInteger(item['bytes']) &&
                  Number(item['bytes']) > 0 &&
                  typeof item['createdAt'] === 'number' &&
                  typeof mimeType === 'string' &&
                  mimeType.startsWith(`${String(item['kind'])}/`)
                );
              });
              const idCounts = new Map<string, number>();
              for (const asset of validAssets)
                idCounts.set(asset.id, (idCounts.get(asset.id) ?? 0) + 1);
              return {
                source: { root: directory, witness: extra.libraryWitness },
                assets: validAssets.filter((asset) => idCounts.get(asset.id) === 1),
              };
            } catch {
              return undefined;
            }
          }),
        );
        if (requestId !== refreshSeqRef.current) return;
        const missingAdditionalRoot = extraCatalogs.some((entry) => entry === undefined);
        const indexedItems = indexAssetLibraryCatalogs([
          { source, assets },
          ...extraCatalogs.filter(
            (entry): entry is NonNullable<typeof entry> => entry !== undefined,
          ),
        ]);
        const previousContext = selectionContextRef.current;
        if (
          nextContext === undefined ||
          previousContext?.root !== nextContext.root ||
          previousContext?.witness !== nextContext.witness ||
          previousContext?.projectId !== nextContext.projectId
        ) {
          setSelectedAssetKeys(new Set());
        } else {
          const indexedKeys = new Set(indexedItems.map(assetLibraryItemKey));
          setSelectedAssetKeys(
            (current) => new Set([...current].filter((key) => indexedKeys.has(key))),
          );
        }
        selectionContextRef.current = nextContext;
        activeCatalogContextRef.current = nextContext;
        setLibraryIdentityError(catalog.libraryIdentityError);
        setLibraryRoot(catalogRoot ?? librarySettings?.directory ?? '');
        // Render catalog metadata immediately. Derivatives only improve add-to-
        // timeline behavior and must not make the libraries appear empty while
        // their requests settle.
        setCatalogView({
          context: nextContext,
          items: indexedItems,
        });
        if (deleteNoticeAtStart === deleteNoticeSeqRef.current)
          setStatus(
            missingAdditionalRoot
              ? 'An additional library is unavailable. Reconnect it and refresh.'
              : undefined,
          );
        // The empty library shows its drop zone, which is the one way in. The
        // import drawer does not open on its own: one empty state, one message.

        void Promise.all(
          indexedItems.map(async ({ asset }) => {
            try {
              return [
                asset.id,
                await client.derivatives(asset.projectId || projectId, asset.id),
              ] as const;
            } catch {
              return [asset.id, [] as readonly BrowserDerivative[]] as const;
            }
          }),
        ).then((derivatives) => {
          if (requestId !== refreshSeqRef.current) return;
          const byAsset = new Map(derivatives);
          setCatalogView((current) => {
            if (requestId !== refreshSeqRef.current) return current;
            return {
              ...current,
              items: current.items.map((item) => ({
                ...item,
                derivatives: byAsset.get(item.asset.id) ?? item.derivatives,
              })),
            };
          });
        });
      } catch (error) {
        if (requestId !== refreshSeqRef.current) return;
        const detail = message(error);
        activeCatalogContextRef.current = undefined;
        selectionContextRef.current = undefined;
        setSelectedAssetKeys(new Set());
        setCatalogView({ context: undefined, items: [] });
        setStatus(`Failed to load media catalog: ${detail}`);
      }
    },
    [client, projectId],
  );

  useEffect(() => {
    void refresh();
  }, [refresh]);
  // A drop on the timeline adds files to the catalog outside this panel. The editor announces it on
  // the window, so the panel reloads without depending on props (defect 206).
  useEffect(() => {
    const reload = () => void refresh();
    window.addEventListener(ASSET_LIBRARY_CHANGED_EVENT, reload);
    return () => window.removeEventListener(ASSET_LIBRARY_CHANGED_EVENT, reload);
  }, [refresh]);
  useEffect(() => {
    mountedRef.current = true;
    const timelineAdd = timelineAddRef.current;
    const abortController = new AbortController();
    surfaceAbortRef.current = abortController;
    return () => {
      mountedRef.current = false;
      abortController.abort();
      timelineAdd.clear();
      refreshSeqRef.current += 1;
      previewSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    if (!filterOpen && !importOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const root = assetLibraryContentRef.current;
      if (root === null || root.contains(event.target as Node)) return;
      setFilterOpen(false);
      if (selectedFile === undefined) setImportOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      setFilterOpen(false);
      setImportOpen(false);
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [filterOpen, importOpen, selectedFile]);

  const editWithAi = useCallback(
    (asset: BrowserAsset) => {
      if (asset.kind !== 'image' && asset.kind !== 'video') {
        setStatus('AI editing supports images and video only.');
        return;
      }
      if (onEditWithAi === undefined) {
        setStatus('Attaching media to the JOY Agent Engine is not available in this session.');
        return;
      }
      const added = onEditWithAi({
        assetId: asset.id,
        kind: asset.kind,
        displayName: asset.displayName,
      });
      if (added === false) {
        setStatus('Open Joy Code and wait for its session, then try again.');
        return;
      }
      setStatus(`${asset.displayName} added to the current Joy Code draft.`);
    },
    [onEditWithAi],
  );

  const sourceItems = items;
  const collections = useMemo(
    () => assetCollectionsForCategory(sourceItems, category),
    [sourceItems, category],
  );
  useEffect(() => {
    if (collections.some((entry) => entry.id === collection)) return;
    setCollection('browse');
  }, [collection, collections]);
  const visible = useMemo(
    () => filterAssetLibrary(sourceItems, category, collection, deferredQuery, availability, sort),
    [sourceItems, category, collection, deferredQuery, availability, sort],
  );
  useEffect(() => {
    setRenderLimit(ASSET_RENDER_PAGE_SIZE);
  }, [sourceItems, category, collection, deferredQuery, availability, sort]);
  const rendered = useMemo(() => visible.slice(0, renderLimit), [visible, renderLimit]);
  /** Imports one media file: the same path the import drawer uses. */
  const importFile = useCallback(
    async (file: File) => {
      try {
        const imported = await importMediaFile({
          projectId,
          projectTitle,
          file,
          client,
          originalAssetCache,
          onProgress: ({ ratio, message: progressMessage }) => {
            setImportProgress(ratio);
            setStatus(progressMessage);
          },
        });
        setCatalogView((current) => ({
          ...current,
          items: includeOwnedAsset(current.items, new Set(), imported).items,
        }));
        const reveal = importedAssetRevealState(imported);
        setCategory(reveal.category);
        setCollection(reveal.collection);
        setQuery(reveal.query);
        setAvailability(reveal.availability);
        setSort(reveal.sort);
        setRenderLimit(reveal.renderLimit);
        setStatus(`${file.name} imported. Agent tags applied; catalog refreshing.`);
        setImportProgress(1);
        setSelectedFile(undefined);
        if (fileInputRef.current !== null) fileInputRef.current.value = '';
        setImportOpen(false);
        await refresh();
        window.setTimeout(() => setImportProgress(undefined), 350);
      } catch (error) {
        setImportProgress(undefined);
        setStatus(`Media import failed: ${message(error)}`);
      }
    },
    [client, originalAssetCache, projectId, projectTitle, refresh],
  );
  const registerSelectedAsset = useCallback(async () => {
    if (selectedFile === undefined) {
      setStatus('Choose a media file to register.');
      return;
    }
    await importFile(selectedFile);
  }, [importFile, selectedFile]);

  /** The empty library is a drop zone: a file dropped on it is imported. */
  const handleDropOver = useCallback((event: React.DragEvent) => {
    if (!event.dataTransfer.types.includes('Files')) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
    setDropActive(true);
  }, []);
  const handleDropLeave = useCallback((event: React.DragEvent<HTMLDivElement>) => {
    if (event.currentTarget.contains(event.relatedTarget as Node)) return;
    setDropActive(false);
  }, []);
  const handleDrop = useCallback(
    (event: React.DragEvent<HTMLDivElement>) => {
      if (!event.dataTransfer.types.includes('Files') && event.dataTransfer.files.length === 0)
        return;
      event.preventDefault();
      event.stopPropagation();
      setDropActive(false);
      const files = Array.from(event.dataTransfer.files ?? []);
      if (files.length === 0) return;
      if (onImportFiles !== undefined) {
        void Promise.resolve(onImportFiles(files))
          .then(() => refresh())
          .catch((error: unknown) => {
            setStatus(`Media import failed: ${message(error)}`);
          });
        return;
      }
      for (const file of files) void importFile(file);
    },
    [importFile, onImportFiles, refresh],
  );
  const addAssetToTimeline = useCallback(
    async (
      asset: {
        readonly assetId: string;
        readonly kind: 'image' | 'video' | 'audio';
        readonly displayName: string;
        readonly sha256: BrowserAsset['sha256'];
        readonly bytes: BrowserAsset['bytes'];
        readonly descriptor: BrowserAsset['descriptor'];
      },
      librarySource?: WitnessedLibrarySource,
      catalogItem?: AssetLibraryItem,
    ): Promise<'placed' | 'aborted'> => {
      const setMountedStatus = (next: string | undefined) => {
        if (mountedRef.current) setStatus(next);
      };
      if (
        LIBRARY_CATALOG_ASSET_ID_PATTERN.test(asset.assetId) &&
        ((folderProjectBound &&
          (librarySource === undefined || onResolveLibraryAssetForPlacement === undefined)) ||
          (isDesktopHost() &&
            onResolveLibraryAssetForPlacement !== undefined &&
            librarySource === undefined))
      ) {
        setMountedStatus(
          `Could not add ${asset.displayName} to this project: ${
            libraryIdentityError ?? 'Unable to verify the asset library. Refresh and try again.'
          }`,
        );
        return 'aborted';
      }
      if (librarySource !== undefined && onResolveLibraryAssetForPlacement !== undefined) {
        try {
          setMountedStatus(`Preparing ${asset.displayName} for this project…`);
          let committedInQueue = false;
          let queuedOutcome: 'placed' | 'aborted' = 'aborted';
          const commitResolvedOrPassthrough = async (
            resolution: Extract<LibraryPlacementResolution, { kind: 'resolved' | 'passthrough' }>,
          ) => {
            committedInQueue = true;
            if (
              !mountedRef.current ||
              surfaceAbortRef.current.signal.aborted ||
              Boolean(resolution.fence?.signal?.aborted) ||
              (resolution.fence !== undefined && !resolution.fence.isCurrent())
            ) {
              setMountedStatus(undefined);
              queuedOutcome = 'aborted';
              return;
            }
            if (resolution.kind === 'passthrough') {
              queuedOutcome = await placeDirectCatalogAsset(asset, catalogItem, resolution.fence, {
                serializedInQueue: true,
                ...(resolution.prepareAttachment === undefined
                  ? {}
                  : { prepareAttachment: resolution.prepareAttachment }),
              });
              return;
            }
            if (onAddToTimeline === undefined)
              throw new Error('Timeline insertion is unavailable; refresh the editor and retry.');
            await resolution.prepareAttachment?.();
            if (
              !mountedRef.current ||
              surfaceAbortRef.current.signal.aborted ||
              Boolean(resolution.fence?.signal?.aborted) ||
              (resolution.fence !== undefined && !resolution.fence.isCurrent())
            ) {
              await resolution.rollbackAttachment?.();
              setMountedStatus(undefined);
              queuedOutcome = 'aborted';
              return;
            }
            const resolvedAsset = {
              assetId: resolution.asset.id,
              kind: resolution.asset.kind,
              displayName: resolution.asset.displayName,
              sha256: resolution.asset.sha256,
              bytes: resolution.asset.bytes,
              descriptor: resolution.asset.descriptor,
            };
            try {
              await withAssetTimelineTimeout(
                onAddToTimeline(resolvedAsset, resolution.fence),
                `Adding ${resolvedAsset.displayName} to the timeline`,
              );
            } catch (placementError) {
              await resolution.rollbackAttachment?.();
              throw placementError;
            }
            resolution.markAttached?.();
            setMountedStatus(`${resolvedAsset.displayName} added to the timeline.`);
            queuedOutcome = 'placed';
          };
          const resolution = await onResolveLibraryAssetForPlacement(
            librarySource,
            commitResolvedOrPassthrough,
            {
              isCurrent: () => mountedRef.current,
              signal: surfaceAbortRef.current.signal,
            },
          );
          if (resolution.kind === 'aborted') {
            setMountedStatus(undefined);
            return 'aborted';
          }
          if (!committedInQueue) {
            await commitResolvedOrPassthrough(resolution);
          }
          return queuedOutcome;
        } catch (error) {
          setMountedStatus(`Could not add ${asset.displayName} to this project: ${message(error)}`);
          return 'aborted';
        }
      }
      return await placeDirectCatalogAsset(asset, catalogItem, undefined);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      client,
      folderProjectBound,
      items,
      libraryIdentityError,
      libraryRoot,
      onAddToTimeline,
      onResolveLibraryAssetForPlacement,
      originalAssetCache,
      projectId,
    ],
  );

  async function placeDirectCatalogAsset(
    asset: {
      readonly assetId: string;
      readonly kind: 'image' | 'video' | 'audio';
      readonly displayName: string;
      readonly sha256: BrowserAsset['sha256'];
      readonly bytes: BrowserAsset['bytes'];
      readonly descriptor: BrowserAsset['descriptor'];
    },
    catalogItem: AssetLibraryItem | undefined,
    fence: LibraryPlacementFence | undefined,
    options?: {
      readonly serializedInQueue?: boolean;
      readonly prepareAttachment?: () => Promise<void>;
    },
  ): Promise<'placed' | 'aborted'> {
    const setMountedStatus = (next: string | undefined) => {
      if (mountedRef.current) setStatus(next);
    };
    const trackInAddSet = options?.serializedInQueue !== true;
    if (trackInAddSet) {
      if (timelineAddRef.current.has(asset.assetId)) {
        setMountedStatus(`${asset.displayName} is already being prepared for this project.`);
        return 'aborted';
      }
      timelineAddRef.current.add(asset.assetId);
    }
    try {
      const isActive = () =>
        mountedRef.current &&
        !surfaceAbortRef.current.signal.aborted &&
        fence?.signal?.aborted !== true &&
        (fence === undefined || fence.isCurrent());
      const abortDirectPlacement = (): 'aborted' => {
        setMountedStatus(undefined);
        return 'aborted';
      };
      const cacheOriginalIfActive = async (
        cache: Awaited<typeof originalAssetCache>,
        cacheDescriptor: {
          readonly assetId: string;
          readonly sha256: string;
          readonly bytes: number;
          readonly mimeType: string;
        },
        blobToCache: Blob,
      ): Promise<void> => {
        if (!isActive()) return;
        if (typeof cache.supportsGuardedWrite === 'function' && cache.supportsGuardedWrite()) {
          if (typeof cache.putIfAbsentOrCorrupt === 'function') {
            await cache.putIfAbsentOrCorrupt(cacheDescriptor, blobToCache, {
              stillWanted: isActive,
            });
            return;
          }
          await cache.putIfAbsent(cacheDescriptor, blobToCache, { stillWanted: isActive });
          return;
        }
        if (!isActive()) return;
        await cache.put(cacheDescriptor, blobToCache);
      };
      if (!isActive()) {
        return abortDirectPlacement();
      }
      const catalogAsset = items.find(
        (candidate) =>
          (candidate.source?.root === undefined || candidate.source.root === libraryRoot) &&
          candidate.asset.id === asset.assetId,
      )?.asset;
      const effectiveCatalogAsset = catalogItem?.asset ?? catalogAsset;
      const isCatalogLibraryAsset =
        LIBRARY_CATALOG_ASSET_ID_PATTERN.test(asset.assetId) ||
        effectiveCatalogAsset?.relativePath !== undefined ||
        catalogItem?.source?.witness !== undefined;
      const expectedSha256 = effectiveCatalogAsset?.sha256 ?? asset.sha256;
      const expectedBytes = effectiveCatalogAsset?.bytes ?? asset.bytes;
      const defaultFolder = asset.kind === 'image' ? 'images' : asset.kind;
      const relativePath =
        effectiveCatalogAsset?.relativePath || `${defaultFolder}/${asset.assetId}`;
      const isVerifiedCatalogBlob = async (candidate: Blob | undefined): Promise<boolean> => {
        if (candidate === undefined || candidate.size !== expectedBytes) return false;
        const digest = await sha256Hex(candidate).catch(() => undefined);
        return digest === expectedSha256;
      };
      const fetchInit = fence?.signal === undefined ? undefined : { signal: fence.signal };
      let descriptor = asset.descriptor;
      let desktopFetchedBlob: Blob | undefined;
      if (
        (asset.kind === 'video' || asset.kind === 'audio') &&
        descriptor.durationUs === undefined
      ) {
        setMountedStatus(`Reading ${asset.displayName} duration…`);
        try {
          const cache = await originalAssetCache;
          if (!isActive()) {
            return abortDirectPlacement();
          }
          let blob = await cache.get(asset.assetId);
          if (!isActive()) {
            return abortDirectPlacement();
          }
          if (!(await isVerifiedCatalogBlob(blob))) {
            blob = undefined;
          }
          if (!isActive()) {
            return abortDirectPlacement();
          }
          if (blob === undefined) {
            if (isDesktopHost() && isCatalogLibraryAsset && expectedBytes <= 32 * 1024 * 1024) {
              try {
                const res = await fetch(resolveDesktopAssetUrl(relativePath), fetchInit);
                if (!isActive()) {
                  return abortDirectPlacement();
                }
                if (res.ok) {
                  const candidateBlob = await res.blob();
                  if (!isActive()) {
                    return abortDirectPlacement();
                  }
                  if (await isVerifiedCatalogBlob(candidateBlob)) {
                    blob = candidateBlob;
                    desktopFetchedBlob = candidateBlob;
                  }
                }
              } catch {
                // Handled by fail-closed Desktop original verification below.
              }
            }
            if (!isActive()) {
              return abortDirectPlacement();
            }
            if (blob === undefined && !isDesktopHost()) {
              blob = await client.originalBytes(projectId, asset.assetId);
            }
          }
          if (!isActive()) {
            return abortDirectPlacement();
          }
          if (blob !== undefined) {
            const file = new File([blob], asset.displayName, { type: descriptor.mimeType });
            descriptor = await describeMedia(file, asset.kind, descriptor.mimeType);
          }
        } catch {
          if (!isActive()) {
            return abortDirectPlacement();
          }
          setMountedStatus(
            `Could not read ${asset.displayName} duration; using the default timeline segment.`,
          );
        }
      }
      if (!isActive()) {
        return abortDirectPlacement();
      }
      if (isDesktopHost() && isCatalogLibraryAsset) {
        const cache = await originalAssetCache;
        if (!isActive()) {
          return abortDirectPlacement();
        }
        const existing = await cache.get(asset.assetId).catch(() => undefined);
        if (!isActive()) {
          return abortDirectPlacement();
        }
        const existingVerified =
          options?.serializedInQueue === true &&
          expectedBytes > 32 * 1024 * 1024 &&
          existing !== undefined &&
          existing.size === expectedBytes
            ? true
            : await isVerifiedCatalogBlob(existing);
        if (!isActive()) {
          return abortDirectPlacement();
        }
        if (!existingVerified) {
          if (
            desktopFetchedBlob === undefined &&
            expectedBytes > 32 * 1024 * 1024 &&
            typeof cache.putStreamIfAbsentOrCorrupt === 'function'
          ) {
            const streamOutcome = await cache.putStreamIfAbsentOrCorrupt(
              {
                assetId: asset.assetId,
                sha256: expectedSha256,
                bytes: expectedBytes,
                mimeType:
                  effectiveCatalogAsset?.descriptor.mimeType ||
                  descriptor.mimeType ||
                  'application/octet-stream',
              },
              async () => {
                const res = await fetch(resolveDesktopAssetUrl(relativePath), fetchInit);
                if (!isActive()) {
                  await res.body?.cancel().catch(() => undefined);
                  throw new Error('aborted');
                }
                if (!res.ok) {
                  await res.body?.cancel().catch(() => undefined);
                  throw new Error(
                    `The library original for ${asset.displayName} is unavailable (HTTP ${res.status}). Refresh Media and try again.`,
                  );
                }
                if (res.body !== null && typeof res.body?.getReader === 'function') {
                  return res.body;
                }
                const fallback = await res.blob();
                const sliceBytes = 8 * 1024 * 1024;
                let offset = 0;
                return new ReadableStream<Uint8Array>({
                  async pull(streamController) {
                    if (!isActive() || offset >= fallback.size) {
                      streamController.close();
                      return;
                    }
                    const nextEnd = Math.min(fallback.size, offset + sliceBytes);
                    const buf = await fallback.slice(offset, nextEnd).arrayBuffer();
                    offset = nextEnd;
                    streamController.enqueue(new Uint8Array(buf));
                  },
                });
              },
              {
                stillWanted: isActive,
                ...(fence?.signal === undefined ? {} : { signal: fence.signal }),
              },
            );
            if (!isActive()) {
              return abortDirectPlacement();
            }
            if (!streamOutcome.verified) {
              throw new Error(
                `The library original for ${asset.displayName} failed SHA-256 verification. Refresh Media and try again.`,
              );
            }
            if (
              (typeof cache.isAvailable !== 'function' || cache.isAvailable()) &&
              !streamOutcome.cached
            ) {
              throw new Error(
                `Could not cache a verified local copy of ${asset.displayName}. Refresh Media and try again.`,
              );
            }
            if (
              streamOutcome.cached &&
              (asset.kind === 'video' || asset.kind === 'audio') &&
              descriptor.durationUs === undefined
            ) {
              try {
                const cachedBlob = await cache.get(asset.assetId);
                if (cachedBlob !== undefined && isActive()) {
                  const file = new File([cachedBlob], asset.displayName, {
                    type: descriptor.mimeType,
                  });
                  descriptor = await describeMedia(file, asset.kind, descriptor.mimeType);
                }
              } catch {
                // Keep catalog or default timeline segment duration when browser decoding fails.
              }
            }
          } else {
            let verifiedBlob = desktopFetchedBlob;
            if (verifiedBlob === undefined) {
              let fetchFailure: unknown;
              try {
                const res = await fetch(resolveDesktopAssetUrl(relativePath), fetchInit);
                if (!isActive()) {
                  return abortDirectPlacement();
                }
                if (!res.ok) {
                  throw new Error(
                    `The library original for ${asset.displayName} is unavailable (HTTP ${res.status}). Refresh Media and try again.`,
                  );
                }
                const candidateBlob = await res.blob();
                if (!isActive()) {
                  return abortDirectPlacement();
                }
                if (candidateBlob.size !== expectedBytes) {
                  throw new Error(
                    `The library original for ${asset.displayName} changed size (${candidateBlob.size} vs ${expectedBytes} bytes). Refresh Media and try again.`,
                  );
                }
                const actualSha256 = await sha256Hex(candidateBlob);
                if (!isActive()) {
                  return abortDirectPlacement();
                }
                if (actualSha256 !== expectedSha256) {
                  throw new Error(
                    `The library original for ${asset.displayName} failed SHA-256 verification. Refresh Media and try again.`,
                  );
                }
                verifiedBlob = candidateBlob;
              } catch (err) {
                if (!isActive()) {
                  return abortDirectPlacement();
                }
                fetchFailure = err;
              }
              if (
                verifiedBlob === undefined &&
                catalogItem?.source?.witness !== undefined &&
                effectiveCatalogAsset !== undefined &&
                expectedBytes <= 32 * 1024 * 1024
              ) {
                try {
                  verifiedBlob = await readDesktopLibraryOriginal(
                    catalogItem.source.witness,
                    effectiveCatalogAsset,
                  );
                } catch {
                  // Preserve primary fetch failure when witnessed read is also unavailable.
                }
                if (!isActive()) {
                  return abortDirectPlacement();
                }
              }
              if (verifiedBlob === undefined) {
                throw fetchFailure instanceof Error
                  ? fetchFailure
                  : new Error(
                      `The library original for ${asset.displayName} is unavailable. Refresh Media and try again.`,
                    );
              }
            }
            if (typeof cache.isAvailable !== 'function' || cache.isAvailable()) {
              await cacheOriginalIfActive(
                cache,
                {
                  assetId: asset.assetId,
                  sha256: expectedSha256,
                  bytes: verifiedBlob.size,
                  mimeType:
                    effectiveCatalogAsset?.descriptor.mimeType ||
                    descriptor.mimeType ||
                    verifiedBlob.type ||
                    'application/octet-stream',
                },
                verifiedBlob,
              );
              if (!isActive()) {
                return abortDirectPlacement();
              }
              const cachedAfterWrite = await cache.get(asset.assetId).catch(() => undefined);
              if (!isActive()) {
                return abortDirectPlacement();
              }
              if (!(await isVerifiedCatalogBlob(cachedAfterWrite))) {
                if (!isActive()) {
                  return abortDirectPlacement();
                }
                throw new Error(
                  `Could not cache a verified local copy of ${asset.displayName}. Refresh Media and try again.`,
                );
              }
            }
          }
        }
      }
      if (!isActive()) {
        return abortDirectPlacement();
      }
      let scopedAsset = asset;
      if (catalogAsset !== undefined && catalogAsset.projectId !== projectId) {
        if (!isDesktopHost()) {
          setMountedStatus(`Preparing ${asset.displayName} for this project…`);
          const associated = await withAssetTimelineTimeout(
            client.associateAsset(projectId, catalogAsset.id),
            `Preparing ${asset.displayName}`,
          );
          scopedAsset = {
            ...asset,
            assetId: associated.id,
            kind: associated.kind,
            displayName: associated.displayName,
            sha256: associated.sha256,
            bytes: associated.bytes,
            descriptor: associated.descriptor,
          };
        }
      }
      if (!isActive()) {
        return abortDirectPlacement();
      }
      await options?.prepareAttachment?.();
      if (!isActive()) {
        return abortDirectPlacement();
      }
      if (onAddToTimeline === undefined)
        throw new Error('Timeline insertion is unavailable; refresh the editor and retry.');
      await withAssetTimelineTimeout(
        onAddToTimeline({ ...scopedAsset, descriptor }, fence),
        `Adding ${scopedAsset.displayName} to the timeline`,
      );
      if (mountedRef.current) {
        setStatus(`${scopedAsset.displayName} added to the timeline.`);
      }
      return 'placed';
    } catch (error) {
      if (mountedRef.current) {
        setStatus(`Could not add ${asset.displayName} to this project: ${message(error)}`);
      }
      return 'aborted';
    } finally {
      if (trackInAddSet) {
        timelineAddRef.current.delete(asset.assetId);
      }
    }
  }

  const addAdditionalLibraryAsset = useCallback(
    async (item: AssetLibraryItem) => {
      const setMountedStatus = (next: string | undefined) => {
        if (mountedRef.current) setStatus(next);
      };
      const witness = item.source?.witness;
      if (
        !witness ||
        (onResolveLibraryAssetForPlacement === undefined &&
          onImportFilesToTimeline === undefined &&
          onImportLibraryToTimeline === undefined)
      ) {
        setMountedStatus('This library item is unavailable. Refresh and try again.');
        return;
      }
      const generation = refreshSeqRef.current;
      try {
        setMountedStatus(`Verifying ${item.asset.displayName} from its library…`);
        if (onResolveLibraryAssetForPlacement !== undefined && onAddToTimeline !== undefined) {
          let committedInQueue = false;
          let placedDisplayName: string | undefined;
          const commitAdditional = async (
            resolution: Extract<LibraryPlacementResolution, { kind: 'resolved' | 'passthrough' }>,
          ) => {
            committedInQueue = true;
            if (resolution.kind === 'passthrough') {
              return;
            }
            const isAttachmentActive = () =>
              mountedRef.current &&
              !surfaceAbortRef.current.signal.aborted &&
              resolution.fence?.signal?.aborted !== true &&
              (resolution.fence === undefined || resolution.fence.isCurrent());
            if (!isAttachmentActive()) {
              await resolution.rollbackAttachment?.();
              return;
            }
            await resolution.prepareAttachment?.();
            if (!isAttachmentActive()) {
              await resolution.rollbackAttachment?.();
              return;
            }
            const resolvedAsset = {
              assetId: resolution.asset.id,
              kind: resolution.asset.kind,
              displayName: resolution.asset.displayName,
              sha256: resolution.asset.sha256,
              bytes: resolution.asset.bytes,
              descriptor: resolution.asset.descriptor,
            };
            try {
              await withAssetTimelineTimeout(
                onAddToTimeline(resolvedAsset, resolution.fence),
                `Adding ${resolvedAsset.displayName} to the timeline`,
              );
            } catch (placementError) {
              await resolution.rollbackAttachment?.();
              throw placementError;
            }
            resolution.markAttached?.();
            placedDisplayName = resolvedAsset.displayName;
          };
          const resolution = await onResolveLibraryAssetForPlacement(
            { witness, asset: item.asset, isAdditional: true },
            commitAdditional,
            {
              isCurrent: () => mountedRef.current,
              signal: surfaceAbortRef.current.signal,
            },
          );
          if (resolution.kind === 'aborted') {
            setMountedStatus(undefined);
            return;
          }
          if (!committedInQueue) {
            await commitAdditional(resolution);
          }
          if (resolution.kind === 'resolved') {
            if (placedDisplayName === undefined) {
              setMountedStatus(undefined);
              return;
            }
            setMountedStatus(`${placedDisplayName} added to the timeline.`);
            return;
          }
          setMountedStatus(
            `Could not import ${item.asset.displayName}: Unable to verify project folder binding.`,
          );
          return;
        }
        if (!mountedRef.current || surfaceAbortRef.current.signal.aborted) {
          return;
        }
        if (item.asset.bytes > 32 * 1024 * 1024) {
          if (onImportLibraryToTimeline === undefined)
            throw new Error(
              'A saved project folder is required to import library files larger than 32 MB.',
            );
          await onImportLibraryToTimeline(witness, item.asset);
        } else {
          if (onImportFilesToTimeline === undefined)
            throw new Error('This library item is unavailable. Refresh and try again.');
          const file = await readDesktopLibraryOriginal(witness, item.asset);
          if (
            !mountedRef.current ||
            surfaceAbortRef.current.signal.aborted ||
            generation !== refreshSeqRef.current
          ) {
            if (mountedRef.current && !surfaceAbortRef.current.signal.aborted) {
              setMountedStatus('The libraries changed. Refresh and try again.');
            }
            return;
          }
          await onImportFilesToTimeline([file]);
        }
        if (mountedRef.current && !surfaceAbortRef.current.signal.aborted) {
          setMountedStatus('Import request finished. See project notifications for its result.');
        }
      } catch (error) {
        if (mountedRef.current && !surfaceAbortRef.current.signal.aborted) {
          setMountedStatus(`Could not import ${item.asset.displayName}: ${message(error)}`);
        }
      }
    },
    [
      onAddToTimeline,
      onImportFilesToTimeline,
      onImportLibraryToTimeline,
      onResolveLibraryAssetForPlacement,
    ],
  );

  const openPreview = useCallback(
    async (asset: BrowserAsset, assetDerivatives: readonly BrowserDerivative[]) => {
      // A picture already shows on its card, and a big copy above the grid only pushes the cards down.
      // Sound and video keep their player here so they can be heard and watched before use.
      if (asset.kind === 'image') return;
      const stopAudio =
        asset.kind === 'audio' && audioPreviewPlaying && preview?.derivativeId === asset.id;
      clearPreview();
      if (stopAudio) {
        setStatus(undefined);
        return;
      }
      const requestId = previewSeqRef.current;
      setStatus(`Opening ${asset.kind} preview…`);
      try {
        const [resolverInstance, originalCache] = await Promise.all([resolver, originalAssetCache]);
        const outcome = await resolveAssetThumb({
          asset,
          derivatives: assetDerivatives,
          projectId,
          resolver: resolverInstance,
          originalCache,
          ...(isDesktopHost() ? { libraryUrl: resolveDesktopAssetUrl } : {}),
        });
        if (requestId !== previewSeqRef.current) {
          outcome.revoke();
          return;
        }
        if (outcome.url === undefined) {
          setStatus(
            `Preview unavailable for ${asset.displayName}. Check that the original file is accessible.`,
          );
          return;
        }
        const nextPreview: Preview = {
          derivativeId: asset.id,
          displayName: asset.displayName,
          mimeType: outcome.mimeType ?? asset.descriptor.mimeType,
          url: outcome.url,
          revoke: outcome.revoke,
          source: outcome.source,
        };
        pendingPreviewOwner.track(outcome.url, () => outcome.revoke());
        setPreview(nextPreview);
        setStatus(
          outcome.source === 'derivative'
            ? `Preview for ${asset.displayName} is shown from this browser’s verified local cache.`
            : outcome.source === 'library'
              ? `Preview for ${asset.displayName} is shown from your asset library folder.`
              : `Preview for ${asset.displayName} is shown from this browser’s local copy.`,
        );
      } catch (error) {
        if (requestId !== previewSeqRef.current) return;
        setStatus(`Failed to open preview: ${message(error)}`);
      }
    },
    [
      audioPreviewPlaying,
      clearPreview,
      originalAssetCache,
      pendingPreviewOwner,
      preview?.derivativeId,
      projectId,
      resolver,
    ],
  );

  const toggleSelected = useCallback((key: string) => {
    setSelectedAssetKeys((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const recoverOriginal = useCallback(
    async (asset: BrowserAsset, file: File) => {
      if (asset.kind !== 'video') return;
      try {
        setStatus(`Verifying ${asset.displayName} before recovery…`);
        await verifyOriginalRecoveryCandidate(asset, file);
        setStatus(`Uploading the verified original for ${asset.displayName}…`);
        await client.uploadAssetOriginal(asset.projectId || projectId, asset, file);
        await refresh();
        setStatus(`${asset.displayName} original uploaded.`);
      } catch (error) {
        setStatus(`Original recovery stopped: ${message(error)}`);
      }
    },
    [client, projectId, refresh],
  );

  const deleteAsset = useCallback(
    async (item: AssetLibraryItem) => {
      const { asset } = item;
      const context = catalogContext;
      if (
        context === undefined ||
        item.source !== context ||
        activeCatalogContextRef.current !== context ||
        context.projectId !== projectId
      ) {
        deleteNoticeSeqRef.current += 1;
        setStatus(
          libraryIdentityError ?? 'Unable to verify the asset library. Refresh and try again.',
        );
        return;
      }
      const ok = await confirmDialog({
        message: `Delete “${asset.displayName}” from the catalog?`,
        confirmLabel: 'Delete',
        tone: 'danger',
      });
      if (!ok) return;
      if (activeCatalogContextRef.current !== context) {
        deleteNoticeSeqRef.current += 1;
        setStatus(LIBRARY_CONTEXT_CHANGED);
        return;
      }
      try {
        const result = await client.deleteAsset(
          asset.projectId || projectId,
          asset.id,
          context.witness,
        );
        if (activeCatalogContextRef.current !== context) {
          deleteNoticeSeqRef.current += 1;
          setStatus(
            result.removed
              ? 'The library or project changed while deletion was in progress. The item was removed from the original catalog.'
              : 'The library or project changed while deletion was in progress. The item was already absent from the original catalog.',
          );
          return;
        }
        setSelectedAssetKeys((current) => {
          const key = assetLibraryItemKey(item);
          if (!current.has(key)) return current;
          const next = new Set(current);
          next.delete(key);
          return next;
        });
        await refresh();
        setStatus(
          result.removed
            ? `${asset.displayName} deleted.`
            : `${asset.displayName} was already absent from the catalog.`,
        );
      } catch (error) {
        if (activeCatalogContextRef.current !== context) {
          deleteNoticeSeqRef.current += 1;
          setStatus(
            'The library or project changed while deletion was in progress. Check the original catalog for the result.',
          );
        } else {
          setStatus(`Failed to delete media: ${message(error)}`);
        }
      }
    },
    [catalogContext, client, libraryIdentityError, projectId, refresh],
  );

  const bulkEditWithAi = useCallback(() => {
    if (onEditWithAi === undefined) {
      setStatus('Attaching media to the JOY Agent Engine is not available in this session.');
      return;
    }
    let attached = 0;
    let sessionUnavailable = false;
    for (const item of visible) {
      const { asset } = item;
      if (item.source?.root !== undefined && item.source.root !== libraryRoot) continue;
      if (!selectedAssetKeys.has(assetLibraryItemKey(item))) continue;
      if (asset.kind !== 'image' && asset.kind !== 'video') continue;
      const added = onEditWithAi({
        assetId: asset.id,
        kind: asset.kind,
        displayName: asset.displayName,
      });
      if (added === false) {
        sessionUnavailable = true;
        continue;
      }
      attached += 1;
    }
    setStatus(
      sessionUnavailable
        ? 'Open Joy Code and wait for its session, then try again.'
        : attached === 0
          ? 'No selected images or videos to attach.'
          : `${attached} media item(s) added to the current Joy Code draft.`,
    );
  }, [libraryRoot, onEditWithAi, selectedAssetKeys, visible]);

  const bulkDelete = useCallback(async () => {
    const targets = visible.filter(
      (item) =>
        (item.source?.root === undefined || item.source.root === libraryRoot) &&
        selectedAssetKeys.has(assetLibraryItemKey(item)),
    );
    if (targets.length === 0) return;
    const context = catalogContext;
    if (
      context === undefined ||
      targets.some((item) => item.source !== context) ||
      activeCatalogContextRef.current !== context ||
      context.projectId !== projectId
    ) {
      deleteNoticeSeqRef.current += 1;
      setStatus(
        libraryIdentityError ?? 'Unable to verify the asset library. Refresh and try again.',
      );
      return;
    }
    const ok = await confirmDialog({
      message: `Delete ${targets.length} selected media item(s) from the catalog?`,
      confirmLabel: 'Delete',
      tone: 'danger',
    });
    if (!ok) return;
    if (activeCatalogContextRef.current !== context) {
      deleteNoticeSeqRef.current += 1;
      setStatus(LIBRARY_CONTEXT_CHANGED);
      return;
    }
    const outcomes: BulkDeleteOutcome[] = [];
    const completedKeys: string[] = [];
    let stopped = false;
    for (const item of targets) {
      const { asset } = item;
      if (activeCatalogContextRef.current !== context) {
        stopped = true;
        break;
      }
      try {
        const result = await client.deleteAsset(
          asset.projectId || projectId,
          asset.id,
          context.witness,
        );
        outcomes.push({
          assetId: asset.id,
          outcome: result.removed ? 'removed' : 'absent',
        });
        completedKeys.push(assetLibraryItemKey(item));
      } catch (error) {
        const detail = message(error);
        outcomes.push({ assetId: asset.id, outcome: 'failed', message: detail });
        if (detail === LIBRARY_ROOT_CHANGED) {
          stopped = true;
          break;
        }
      }
    }
    const summary = summarizeBulkDeleteOutcomes(outcomes);
    if (activeCatalogContextRef.current !== context) {
      deleteNoticeSeqRef.current += 1;
      setStatus(
        `${LIBRARY_CONTEXT_CHANGED} Confirmed ${summary.removedCount} of ${targets.length} selected media items removed. Check the original catalog for any item already in progress.`,
      );
      return;
    }
    setSelectedAssetKeys((current) => {
      const next = new Set(current);
      for (const key of completedKeys) next.delete(key);
      return next;
    });
    await refresh();
    setStatus(
      stopped
        ? `${LIBRARY_ROOT_CHANGED} Deleted ${summary.removedCount} of ${targets.length} selected media items.`
        : summary.status,
    );
  }, [
    catalogContext,
    client,
    libraryIdentityError,
    libraryRoot,
    projectId,
    refresh,
    selectedAssetKeys,
    visible,
  ]);

  const visibleKeys = useMemo(
    () =>
      rendered
        .filter((item) => item.source?.root === undefined || item.source.root === libraryRoot)
        .map(assetLibraryItemKey),
    [libraryRoot, rendered],
  );
  const allVisibleSelected =
    visibleKeys.length > 0 && visibleKeys.every((key) => selectedAssetKeys.has(key));
  const selectedCount = visible.filter(
    (item) =>
      (item.source?.root === undefined || item.source.root === libraryRoot) &&
      selectedAssetKeys.has(assetLibraryItemKey(item)),
  ).length;
  const outsideResultsCount = selectedAssetKeys.size - selectedCount;

  // The top level is intentionally media-specific. Collections below it are
  // driven by category-* tags, so future videos and audio inherit the same UI.
  const categoryTabs: readonly PanelTabSpec[] = categories.map((entry) => {
    const count =
      entry.id === 'all'
        ? sourceItems.length
        : sourceItems.filter(({ asset }) => asset.kind === entry.id).length;
    return {
      id: entry.id,
      label: entry.label,
      count,
      icon: ASSET_CATEGORY_ICONS[entry.id],
      ariaLabel: `${entry.label}, ${count} ${count === 1 ? 'asset' : 'assets'}`,
      tooltip: `${entry.label}: ${count} ${count === 1 ? 'asset' : 'assets'}`,
    };
  });

  return (
    <PanelShell
      title="Assets"
      iconUrl={panelTabIconUrl('media')}
      className="asset-library"
      tabs={categoryTabs}
      activeTab={category}
      onTabChange={(id) => {
        setCategory(id as AssetCategory);
        setCollection('browse');
      }}
      search={{ value: query, onChange: setQuery, placeholder: 'Search media…' }}
      note={status}
      onDismissNote={() => setStatus(undefined)}
      leadingActions={
        <>
          {isDesktopHost() && onOpenAssetSettings && (
            <button
              type="button"
              className="icon-button"
              aria-label="Asset Library Folder Settings"
              title="Configure asset library folder…"
              onClick={onOpenAssetSettings}
            >
              <FolderIcon />
            </button>
          )}
          <button
            type="button"
            className="icon-button"
            aria-label="Import media"
            title="Import media"
            aria-expanded={importOpen}
            aria-pressed={importOpen}
            data-active={importOpen ? 'true' : undefined}
            onClick={() => {
              setFilterOpen(false);
              setImportOpen((open) => !open);
            }}
          >
            <UploadIcon />
          </button>
          <button
            type="button"
            className="icon-button"
            aria-label="Filter and sort"
            title="Filter and sort"
            aria-expanded={filterOpen}
            aria-pressed={filterActive || filterOpen}
            data-active={filterActive || filterOpen ? 'true' : undefined}
            onClick={() => {
              setImportOpen(false);
              setFilterOpen((open) => !open);
            }}
          >
            <FilterIcon />
            {filterActive && <span className="asset-filter-count">1</span>}
          </button>
          <button
            type="button"
            className="icon-button asset-refresh"
            onClick={() => void refresh(true)}
            aria-label="Refresh assets"
            title="Refresh assets"
          >
            <RefreshIcon />
          </button>
        </>
      }
      actions={
        <>
          <div className="asset-view-switch" role="group" aria-label="Asset view">
            <button
              type="button"
              className="icon-button"
              aria-label="Large previews"
              title="Large previews"
              aria-pressed={viewMode === 'large'}
              data-active={viewMode === 'large' ? 'true' : undefined}
              onClick={() => {
                setViewMode('large');
                writeAssetViewMode(storage, 'large');
              }}
            >
              <GridUiIcon />
            </button>
            <button
              type="button"
              className="icon-button"
              aria-label="Compact grid"
              title="Compact grid"
              aria-pressed={viewMode === 'medium'}
              data-active={viewMode === 'medium' ? 'true' : undefined}
              onClick={() => {
                setViewMode('medium');
                writeAssetViewMode(storage, 'medium');
              }}
            >
              <GridDenseIcon />
            </button>
            <button
              type="button"
              className="icon-button"
              aria-label="List view"
              title="List view"
              aria-pressed={viewMode === 'list'}
              data-active={viewMode === 'list' ? 'true' : undefined}
              onClick={() => {
                setViewMode('list');
                writeAssetViewMode(storage, 'list');
              }}
            >
              <ListIcon />
            </button>
          </div>
        </>
      }
    >
      <AgentPreviewBadge surface="Assets" />
      <div className="asset-library-content" ref={assetLibraryContentRef}>
        <aside className="asset-library-sidebar" aria-label={`${category} collections`}>
          <span className="asset-library-sidebar-title">Collections</span>
          <div
            className="asset-library-collections"
            role="tablist"
            aria-label={`${category} collections`}
          >
            {collections.map((entry) => {
              const collectionIcon = assetCollectionIconUrl(entry.id);
              return (
                <button
                  key={entry.id}
                  type="button"
                  role="tab"
                  className="asset-library-collection-tab"
                  aria-label={`${entry.label} (${entry.count})`}
                  title={`${entry.label} (${entry.count})`}
                  aria-selected={collection === entry.id}
                  onClick={() => setCollection(entry.id)}
                >
                  {collectionIcon !== undefined && (
                    <span
                      className="asset-library-collection-tab-icon"
                      style={{
                        maskImage: `url(${collectionIcon})`,
                        WebkitMaskImage: `url(${collectionIcon})`,
                      }}
                      aria-hidden="true"
                    />
                  )}
                </button>
              );
            })}
          </div>
        </aside>
        <div
          className={`asset-library-main${dropActive ? ' is-file-drop-target' : ''}`}
          onDragOver={handleDropOver}
          onDragLeave={handleDropLeave}
          onDrop={(event) => void handleDrop(event)}
        >
          {droppedImportProgress !== undefined && onCancelDroppedImport !== undefined && (
            <DroppedImportProgress
              progress={droppedImportProgress}
              onCancel={onCancelDroppedImport}
            />
          )}
          {missingMedia !== undefined && (
            <MissingMediaSection
              host={missingMedia.host}
              projectId={projectId}
              revision={missingMedia.revision}
              onChanged={() => {
                setMediaRetryKey((current) => current + 1);
                missingMedia.onChanged?.();
              }}
              reviewRequested={missingMedia.reviewRequested}
              reviewTargetAssetId={missingMedia.reviewTargetAssetId}
              onReviewRequestHandled={missingMedia.onReviewRequestHandled}
            />
          )}
          {importProgress !== undefined && (
            <div
              className="asset-upload-progress"
              role="progressbar"
              aria-label="Asset upload progress"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(importProgress * 100)}
            >
              <span style={{ width: `${Math.min(100, importProgress * 100).toFixed(1)}%` }} />
            </div>
          )}
          {importOpen && (
            <div className="asset-import-drawer" role="dialog" aria-label="Import media">
              <div className="asset-filter-drawer-head">
                <strong>Import media</strong>
                <button
                  type="button"
                  className="icon-button"
                  aria-label="Close import"
                  title="Close import"
                  onClick={() => setImportOpen(false)}
                >
                  <CloseIcon />
                </button>
              </div>
              <div className="asset-import-row">
                <input
                  ref={fileInputRef}
                  className="sr-only"
                  type="file"
                  accept="video/*,audio/*,image/*"
                  disabled={importProgress !== undefined}
                  onChange={(event) => setSelectedFile(event.currentTarget.files?.[0])}
                  aria-label="Media file"
                  aria-hidden="true"
                  tabIndex={-1}
                />
                <button
                  type="button"
                  className="icon-button"
                  aria-label="Choose media"
                  title="Choose media"
                  disabled={importProgress !== undefined}
                  data-active={selectedFile !== undefined ? 'true' : undefined}
                  onClick={() => fileInputRef.current?.click()}
                >
                  <PlusIcon />
                </button>
                <span className="asset-import-file" title={selectedFile?.name}>
                  {selectedFile?.name ?? 'Choose file'}
                </span>
                <button
                  type="button"
                  className="icon-button"
                  disabled={!canImport}
                  aria-label="Confirm import"
                  title="Import media"
                  onClick={() => void registerSelectedAsset()}
                >
                  <CheckIcon />
                </button>
              </div>
              {importProgress !== undefined && (
                <div
                  className="asset-upload-progress asset-upload-progress--inline"
                  role="progressbar"
                  aria-label="Asset upload progress"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={Math.round(importProgress * 100)}
                >
                  <span style={{ width: `${Math.min(100, importProgress * 100).toFixed(1)}%` }} />
                </div>
              )}
            </div>
          )}
          {filterOpen && (
            <div className="asset-filter-drawer" role="dialog" aria-label="Asset filters">
              <div className="asset-filter-drawer-head">
                <strong>Filters</strong>
                <button
                  type="button"
                  className="icon-button"
                  aria-label="Close filters"
                  title="Close filters"
                  onClick={() => setFilterOpen(false)}
                >
                  <CloseIcon />
                </button>
              </div>
              <label className="asset-filter-field">
                <span>Availability</span>
                <select
                  value={availability}
                  onChange={(event) => setAvailability(event.target.value as AssetAvailability)}
                  aria-label="Filter by availability"
                >
                  <option value="all">Any status</option>
                  <option value="available-local">Cached locally</option>
                  <option value="pending">Processing</option>
                  <option value="evicted">Cache evicted</option>
                  <option value="invalid">Needs repair</option>
                  <option value="none">No derivative</option>
                </select>
              </label>
              <label className="asset-filter-field">
                <span>Sort</span>
                <select
                  value={sort}
                  onChange={(event) => setSort(event.target.value as AssetSort)}
                  aria-label="Sort assets"
                >
                  <option value="recent">Newest</option>
                  <option value="name">Name</option>
                  <option value="tags">Tags</option>
                  <option value="size">Largest file</option>
                </select>
              </label>
              {filterActive && (
                <button
                  type="button"
                  className="asset-filter-reset"
                  onClick={() => {
                    setAvailability('all');
                    setSort('name');
                  }}
                >
                  Reset filters
                </button>
              )}
            </div>
          )}
          {filterActive && (
            <div className="asset-filter-summary" aria-label="Active asset filters">
              <span>Active filters</span>
              {availability !== 'all' && <span className="asset-filter-chip">{availability}</span>}
              {sort !== 'name' && <span className="asset-filter-chip">Sort: {sort}</span>}
              <button
                type="button"
                className="asset-filter-summary-clear"
                onClick={() => {
                  setAvailability('all');
                  setSort('name');
                }}
              >
                Clear all
              </button>
            </div>
          )}
          {preview !== undefined && (
            <section className="asset-preview" aria-label={`Preview: ${preview.displayName}`}>
              <div>
                <strong>{preview.displayName}</strong>
                <span>
                  {preview.source === 'library'
                    ? 'Library original'
                    : preview.source === 'opfs'
                      ? 'Local original'
                      : 'Verified private derivative'}
                </span>
              </div>
              <button
                type="button"
                className="icon-button"
                aria-label="Close preview"
                title="Close preview"
                onClick={clearPreview}
              >
                <CloseIcon />
              </button>
              {preview.mimeType.startsWith('video/') ? (
                <video
                  ref={previewMediaRef}
                  key={preview.derivativeId}
                  src={preview.url}
                  controls
                  autoPlay
                />
              ) : preview.mimeType.startsWith('audio/') ? (
                <audio
                  ref={previewMediaRef}
                  key={preview.derivativeId}
                  src={preview.url}
                  controls
                  autoPlay
                  onPlaying={() => setAudioPreviewPlaying(true)}
                  onPause={() => setAudioPreviewPlaying(false)}
                  onEnded={() => setAudioPreviewPlaying(false)}
                  onError={() => {
                    clearPreview();
                    setStatus(
                      `Could not play ${preview.displayName}. Check the original file and audio format.`,
                    );
                  }}
                />
              ) : (
                <img
                  ref={previewMediaRef}
                  src={preview.url}
                  alt={`Verified derivative preview for ${preview.displayName}`}
                />
              )}
            </section>
          )}
          {selectedAssetKeys.size > 0 && (
            <div className="asset-bulk-bar" role="toolbar" aria-label="Bulk asset actions">
              <span
                className="asset-bulk-count"
                aria-label={`${selectedCount} selected in current results`}
              >
                {selectedCount}
              </span>
              {outsideResultsCount > 0 && (
                <span className="asset-bulk-count">
                  {outsideResultsCount} outside current results
                </span>
              )}
              <button
                type="button"
                className="icon-button"
                aria-label="Edit selected with AI"
                title="Edit with AI"
                data-guide="Edit with AI"
                disabled={selectedCount === 0}
                onClick={bulkEditWithAi}
              >
                <AiEffectIcon />
              </button>
              <button
                type="button"
                className="icon-button"
                aria-label="Delete selected assets"
                title="Delete"
                data-guide="Delete"
                disabled={selectedCount === 0}
                onClick={() => void bulkDelete()}
              >
                <TrashIcon />
              </button>
              <button
                type="button"
                className="icon-button"
                aria-label="Clear all selections"
                title="Clear all selections"
                data-guide="Clear"
                onClick={() => setSelectedAssetKeys(new Set())}
              >
                <CloseIcon />
              </button>
            </div>
          )}
          {visible.length === 0 ? (
            <div className="asset-library-empty">
              {isDesktopHost() && status?.includes('Failed to load media catalog') ? (
                // The status line is the shell's note now — do not print it twice.
                <p>Failed to load media catalog.</p>
              ) : items.length === 0 ? (
                // An empty library says one thing and offers one way out: drop a
                // file here, or use the gold Import button.
                <div className={`asset-library-drop-zone${dropActive ? ' is-drag-active' : ''}`}>
                  <p className="asset-library-drop-hint">Drop video, audio or images here</p>
                  <button
                    type="button"
                    className="button-primary"
                    onClick={() => setImportOpen(true)}
                    disabled={importProgress !== undefined}
                  >
                    Import
                  </button>
                </div>
              ) : (
                <p>No library assets match the current filters.</p>
              )}
            </div>
          ) : (
            <>
              {viewMode === 'list' && (
                <div className="asset-list-header" aria-hidden={false}>
                  <label className="asset-card-tick">
                    <input
                      type="checkbox"
                      checked={allVisibleSelected}
                      aria-label={
                        allVisibleSelected ? 'Clear visible selection' : 'Select all visible'
                      }
                      onChange={() => {
                        setSelectedAssetKeys((current) => {
                          const next = new Set(current);
                          for (const key of visibleKeys) {
                            if (allVisibleSelected) next.delete(key);
                            else next.add(key);
                          }
                          return next;
                        });
                      }}
                    />
                  </label>
                  <span className="asset-list-header-thumb" />
                  <span className="asset-list-header-name">Name</span>
                  <span className="asset-list-header-collection">Collection</span>
                  <span className="asset-list-header-size">Size</span>
                  <span className="asset-list-header-actions">Actions</span>
                </div>
              )}
              <ul className={`asset-grid asset-grid--${viewMode}`} aria-label="Assets">
                {rendered.map((item) => {
                  const { asset, derivatives } = item;
                  const itemKey = assetLibraryItemKey(item);
                  const selected = selectedAssetKeys.has(itemKey);
                  const isAdditional =
                    item.source?.root !== undefined && item.source.root !== libraryRoot;
                  const assetCollection = assetCollectionLabel(assetCollectionId(asset));
                  const detailHint = [
                    asset.kind,
                    assetCollection,
                    asset.descriptor.mimeType,
                    formatBytes(asset.bytes),
                  ].join(' · ');
                  return (
                    <li
                      key={itemKey}
                      data-asset-id={asset.id}
                      className={`asset-card${selected ? ' is-selected' : ''}`}
                      onPointerDown={(event) => {
                        if (isAdditional) return;
                        if (
                          (event.target as HTMLElement).closest(
                            '.asset-card-actions, input, label, [data-no-drag]',
                          ) !== null
                        )
                          return;
                        beginEditorPointerDrag(
                          event.nativeEvent,
                          event.currentTarget,
                          {
                            kind: 'media',
                            asset: {
                              assetId: asset.id,
                              kind: asset.kind,
                              displayName: asset.displayName,
                              sha256: asset.sha256,
                              bytes: asset.bytes,
                              descriptor: asset.descriptor,
                            },
                            ...(item.source?.witness === undefined
                              ? {}
                              : { librarySource: { witness: item.source.witness, asset } }),
                          },
                          { allowInteractiveTarget: true },
                        );
                      }}
                      title={
                        isAdditional
                          ? `${asset.displayName} — ${detailHint}. Additional library: ${item.source?.root}. Use Add to copy the verified original into this project.`
                          : `${asset.displayName} — ${detailHint}. Drag onto the timeline or Monitor. Ctrl inserts; Alt replaces a clip.`
                      }
                      // The editor's pointer drag above moves the card; the browser's own image drag
                      // would start first on the thumbnail and drop it as a skipped file.
                      onDragStart={(event) => event.preventDefault()}
                      onClick={(event) => {
                        if (
                          isAdditional ||
                          (event.target as HTMLElement).closest('button, input, label') !== null
                        )
                          return;
                        if (asset.kind === 'video' || asset.kind === 'audio') {
                          void openPreview(asset, derivatives);
                        }
                      }}
                    >
                      <label
                        className="asset-card-tick"
                        onClick={(event) => event.stopPropagation()}
                        onPointerDown={(event) => event.stopPropagation()}
                      >
                        <input
                          type="checkbox"
                          checked={selected}
                          disabled={isAdditional}
                          aria-label={`Select ${asset.displayName}`}
                          onChange={() => toggleSelected(itemKey)}
                        />
                      </label>
                      <div className="asset-card-media-wrap">
                        {isAdditional ? (
                          <span aria-label="Additional library item">{asset.kind}</span>
                        ) : (
                          <AssetCardMedia
                            asset={asset}
                            derivatives={derivatives}
                            projectId={projectId}
                            resolverPromise={resolver}
                            originalCachePromise={originalAssetCache}
                            libraryRoot={libraryRoot}
                            retryKey={mediaRetryKey}
                            audioPlaying={audioPreviewPlaying && preview?.derivativeId === asset.id}
                            {...(asset.kind === 'video' || asset.kind === 'audio'
                              ? { onOpenDerivative: () => void openPreview(asset, derivatives) }
                              : {})}
                          />
                        )}
                      </div>
                      <strong className="asset-card-name" title={asset.displayName}>
                        {asset.displayName}
                      </strong>
                      <span
                        className="asset-card-collection"
                        title={isAdditional ? item.source?.root : assetCollection}
                      >
                        {isAdditional ? `Library: ${item.source?.root}` : assetCollection}
                      </span>
                      <span className="asset-card-meta">
                        {formatBytes(asset.bytes)}
                        {asset.descriptor.animation !== undefined ? ' · Animated' : ''}
                      </span>
                      <div className="asset-card-actions">
                        {!isAdditional && (asset.kind === 'image' || asset.kind === 'video') && (
                          <button
                            type="button"
                            className="icon-button"
                            aria-label={`Edit ${asset.displayName} with AI`}
                            title="Edit with AI"
                            data-guide="Edit with AI"
                            onClick={() => editWithAi(asset)}
                          >
                            <AiEffectIcon />
                          </button>
                        )}
                        {(onAddToTimeline !== undefined ||
                          (isAdditional &&
                            (onImportFilesToTimeline !== undefined ||
                              onResolveLibraryAssetForPlacement !== undefined))) && (
                          <button
                            type="button"
                            className="icon-button asset-card-add"
                            aria-label={
                              isAdditional
                                ? `Add ${asset.displayName} from ${item.source?.root} to timeline`
                                : `Add ${asset.displayName} to timeline`
                            }
                            title={
                              isAdditional
                                ? 'Copy verified original into this project and add to timeline'
                                : 'Add to timeline'
                            }
                            data-guide="Add to timeline"
                            onClick={(event) => {
                              event.stopPropagation();
                              if (isAdditional) {
                                void addAdditionalLibraryAsset(item);
                                return;
                              }
                              const witnessedSource =
                                item.source?.witness === undefined
                                  ? undefined
                                  : { witness: item.source.witness, asset };
                              void addAssetToTimeline(
                                {
                                  assetId: asset.id,
                                  kind: asset.kind,
                                  displayName: asset.displayName,
                                  sha256: asset.sha256,
                                  bytes: asset.bytes,
                                  descriptor: asset.descriptor,
                                },
                                witnessedSource,
                                item,
                              );
                            }}
                          >
                            <PlusIcon />
                          </button>
                        )}
                        {!isAdditional && asset.kind === 'video' && (
                          <AssetLocateOriginalButton
                            asset={asset}
                            originalCachePromise={originalAssetCache}
                            onRecover={(file) => void recoverOriginal(asset, file)}
                          />
                        )}
                        {!isAdditional && (
                          <button
                            type="button"
                            className="icon-button"
                            aria-label={`Delete ${asset.displayName}`}
                            title="Delete"
                            data-guide="Delete"
                            onClick={() => void deleteAsset(item)}
                          >
                            <TrashIcon />
                          </button>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
              {rendered.length < visible.length && (
                <AssetListEnd
                  onReached={() =>
                    setRenderLimit((current) =>
                      Math.min(visible.length, current + ASSET_RENDER_PAGE_SIZE),
                    )
                  }
                />
              )}
            </>
          )}
        </div>
      </div>
    </PanelShell>
  );
}

/**
 * An invisible marker after the last card shown. When scrolling brings it into view the next page of cards is
 * drawn, so a long library reads as one list and needs no "Load more" button.
 */
function AssetListEnd({ onReached }: { readonly onReached: () => void }) {
  const markerRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const marker = markerRef.current;
    if (marker === null || typeof IntersectionObserver === 'undefined') return undefined;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) onReached();
      },
      { rootMargin: '600px 0px' },
    );
    observer.observe(marker);
    return () => observer.disconnect();
  }, [onReached]);
  return <div ref={markerRef} className="asset-list-end" aria-hidden="true" />;
}

function AssetLocateOriginalButton({
  asset,
  originalCachePromise,
  onRecover,
}: {
  readonly asset: BrowserAsset;
  readonly originalCachePromise: Promise<OpfsOriginalAssetCache>;
  readonly onRecover: (file: File) => void;
}) {
  const [hasLocal, setHasLocal] = useState(true);
  const inputRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    let cancelled = false;
    void originalCachePromise.then((cache) =>
      cache.get(asset.id).then((blob) => {
        if (!cancelled) setHasLocal(blob !== undefined);
      }),
    );
    return () => {
      cancelled = true;
    };
  }, [asset.id, originalCachePromise]);
  if (hasLocal) return null;
  return (
    <>
      <input
        ref={inputRef}
        className="sr-only"
        type="file"
        accept="video/*"
        aria-label={`Locate original for ${asset.displayName}`}
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = '';
          if (file !== undefined) onRecover(file);
        }}
      />
      <button
        type="button"
        className="icon-button"
        aria-label={`Locate original for ${asset.displayName}`}
        title="Locate original"
        onClick={() => inputRef.current?.click()}
      >
        <UploadIcon />
      </button>
    </>
  );
}

export function AssetCardMedia({
  asset,
  derivatives,
  projectId,
  resolverPromise,
  originalCachePromise,
  libraryRoot = '',
  onOpenDerivative,
  audioPlaying = false,
  retryKey = 0,
}: {
  readonly asset: BrowserAsset;
  readonly derivatives: readonly BrowserDerivative[];
  readonly projectId: string;
  readonly resolverPromise: Promise<AuthorizedDerivativeResolver>;
  readonly originalCachePromise: Promise<OpfsOriginalAssetCache>;
  /** In-memory source identity only; never rendered or persisted. */
  readonly libraryRoot?: string;
  readonly onOpenDerivative?: () => void;
  readonly audioPlaying?: boolean;
  /** Incremented by explicit refresh only. */
  readonly retryKey?: number;
}) {
  const mediaRef = useRef<HTMLButtonElement | null>(null);
  const [nearViewport, setNearViewport] = useState(false);
  const [url, setUrl] = useState<string | undefined>(undefined);
  const [mimeType, setMimeType] = useState<string | undefined>(undefined);
  const [source, setSource] = useState<AssetThumbSource>('none');
  const [loading, setLoading] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);
  const [, setFailureVersion] = useState(0);
  const sourceKey = libraryMediaSourceKey(asset, libraryRoot);
  const derivativeKey = derivatives
    .map((item) => `${item.id}:${item.sha256}:${item.availability}:${item.verifiedAt}`)
    .join('|');
  const requestRef = useRef({ asset, derivatives, projectId });
  requestRef.current = { asset, derivatives, projectId };
  const previousRetryKey = useRef(retryKey);
  const libraryAttemptId = useRef<number | undefined>(undefined);
  const failure = missingLibraryMediaCache.get(sourceKey);
  const failureAttempts = failure?.attempts;
  const failureDeadline = failure?.nextRetryAt;
  const maxAutomaticAttempts = MAX_MISSING_LIBRARY_MEDIA_ATTEMPTS;

  useEffect(() => {
    if (asset.kind === 'audio') return;
    const element = mediaRef.current;
    if (element === null) return;
    if (typeof IntersectionObserver === 'undefined') {
      setNearViewport(true);
      return;
    }
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry?.isIntersecting) return;
        setNearViewport(true);
        observer.disconnect();
      },
      { rootMargin: '240px' },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [asset.kind]);

  useEffect(() => {
    if (!nearViewport || requestRef.current.asset.kind === 'audio') return;
    const tryLibrary = missingLibraryMediaCache.canTryLibrary(sourceKey);
    libraryAttemptId.current =
      tryLibrary && isDesktopHost()
        ? missingLibraryMediaCache.beginLibraryAttempt(sourceKey)
        : undefined;
    // The wrapper stays mounted; the img/video inside it is looked up at cleanup.
    const container = mediaRef.current;
    let cancelled = false;
    let revoke: () => void = () => undefined;
    let activeUrl: string | undefined;
    setLoading(true);
    setUrl(undefined);
    setMimeType(undefined);
    setSource('none');
    void (async () => {
      const [resolver, originalCache] = await Promise.all([resolverPromise, originalCachePromise]);
      const request = requestRef.current;
      const result = await resolveAssetThumb({
        asset: request.asset,
        derivatives: request.derivatives,
        projectId: request.projectId,
        resolver,
        originalCache,
        skipLibraryFallback: !tryLibrary,
        ...(isDesktopHost()
          ? {
              libraryUrl: (relativePath) =>
                `${resolveDesktopAssetUrl(relativePath)}?v=${encodeURIComponent(missingLibraryMediaCache.urlVersion(sourceKey))}`,
            }
          : {}),
      });
      if (cancelled) {
        result.revoke();
        return;
      }
      revoke = result.revoke;
      activeUrl = result.url;
      setUrl(result.url);
      setMimeType(result.mimeType);
      setSource(result.source);
      setLoading(false);
      if (result.source === 'opfs' || result.source === 'derivative') {
        missingLibraryMediaCache.clear(sourceKey);
        setFailureVersion((version) => version + 1);
      }
    })().catch(() => {
      if (!cancelled) {
        setUrl(undefined);
        setSource('none');
        setLoading(false);
      }
    });
    return () => {
      cancelled = true;
      const media =
        container?.querySelector<HTMLImageElement | HTMLVideoElement>('img, video') ?? null;
      if (activeUrl !== undefined) releaseMediaObjectUrl(media, activeUrl, revoke);
      else revoke();
    };
  }, [sourceKey, derivativeKey, resolverPromise, originalCachePromise, nearViewport, retryNonce]);

  // Catalog reloads do not retry an unchanged missing source. New asset/root
  // identities naturally miss this cache; automatic retries cover late copies.
  useEffect(() => {
    if (failureAttempts === undefined || failureAttempts >= maxAutomaticAttempts) return undefined;
    const remaining = Math.max(0, (failureDeadline ?? 0) - Date.now());
    const timer = setTimeout(() => setRetryNonce((nonce) => nonce + 1), remaining);
    return () => clearTimeout(timer);
  }, [failureAttempts, failureDeadline, maxAutomaticAttempts, sourceKey]);

  useEffect(() => {
    if (previousRetryKey.current === retryKey) return;
    previousRetryKey.current = retryKey;
    missingLibraryMediaCache.clear(sourceKey);
    missingLibraryMediaCache.bumpUrlVersion(sourceKey);
    setFailureVersion((version) => version + 1);
    setRetryNonce((nonce) => nonce + 1);
  }, [retryKey, sourceKey]);

  const interactive = onOpenDerivative !== undefined;
  const previewLabel = audioPlaying
    ? `Stop preview of ${asset.displayName}`
    : `Preview ${asset.displayName}`;
  const handleMediaError = () => {
    if (source !== 'library') return;
    setUrl(undefined);
    setSource('none');
    missingLibraryMediaCache.recordFailure(sourceKey, libraryAttemptId.current);
    setFailureVersion((version) => version + 1);
  };
  const handleMediaLoaded = () => {
    if (source !== 'library') return;
    missingLibraryMediaCache.clear(sourceKey);
    setFailureVersion((version) => version + 1);
  };

  return (
    <>
      <button
        ref={mediaRef}
        type="button"
        className={`asset-card-media asset-card-media--${asset.kind}${loading ? ' is-loading' : ''}`}
        aria-label={interactive ? previewLabel : `${asset.kind} preview for ${asset.displayName}`}
        disabled={!interactive}
        onClick={() => onOpenDerivative?.()}
        data-source={source}
      >
        {asset.kind === 'audio' ? (
          <span className={`asset-audio-bars${audioPlaying ? ' is-playing' : ''}`} aria-hidden>
            <span />
            <span />
            <span />
            <span />
            <span />
            <span />
            <span />
          </span>
        ) : url !== undefined && mimeType?.startsWith('video/') ? (
          <video
            src={url}
            muted
            playsInline
            preload="metadata"
            onError={handleMediaError}
            onLoadedData={handleMediaLoaded}
          />
        ) : url !== undefined && mimeType?.startsWith('image/') ? (
          <img
            src={url}
            alt=""
            loading="lazy"
            decoding="async"
            onError={handleMediaError}
            onLoad={handleMediaLoaded}
          />
        ) : (
          <span className="asset-card-placeholder" aria-hidden>
            {asset.kind === 'video' ? <PlayIcon /> : <ImageIcon />}
          </span>
        )}
      </button>
      {asset.kind !== 'audio' && failure !== undefined && (
        <span className="asset-card-media-status" role="status">
          {failure.attempts >= maxAutomaticAttempts
            ? 'File unavailable. Check whether the asset library folder or drive is connected.'
            : 'Checking the asset library…'}
          <button
            type="button"
            aria-label={`Retry ${asset.displayName}`}
            onClick={() => {
              missingLibraryMediaCache.clear(sourceKey);
              missingLibraryMediaCache.bumpUrlVersion(sourceKey);
              setFailureVersion((version) => version + 1);
              setRetryNonce((nonce) => nonce + 1);
            }}
          >
            Retry
          </button>
        </span>
      )}
    </>
  );
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const ASSET_VIEW_KEY = 'joy-media.asset-view.v1';

function writeAssetViewMode(storage: UiPreferenceStorage, mode: AssetViewMode): void {
  try {
    storage.setItem(ASSET_VIEW_KEY, mode);
  } catch {
    /* ignore */
  }
}
