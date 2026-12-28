import type { AssetRecordV1 } from '@joy-media/project-schema';
import { AssetCardAudition, handleAuditionKey } from './AssetCardAudition.js';
import { libraryAudioAudition, type AuditionSource } from './library-audio-audition.js';
import { LibraryWaveform, ProjectWaveform } from './LibraryWaveform.js';
import type { ProjectWaveformWitness } from './witnessed-waveform.js';
import { initialAssetLibraryView, readAssetScope } from './asset-library-preferences.js';
import {
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
} from 'react';
import { confirmDialog } from './app-dialogs.js';
import { AuthorizedDerivativeResolver } from './asset-resolver.js';
import { sha256OfBlob } from './blob-sha256.js';
import {
  BrowserControlPlaneClient,
  type BrowserAsset,
  type BrowserDerivative,
} from './control-plane-client.js';
import { describeMedia, importMediaFile } from './media-import.js';
import {
  canExtractVideoPosterInEnvironment,
  sharedVideoPosterExtractor,
} from './video-poster-extractor.js';
import {
  assetCollectionsForCategory,
  assetLibraryItemKey,
  filterAssetLibrary,
  includeOwnedAsset,
  indexAssetLibraryCatalogs,
  importedAssetRevealState,
  type AssetCategory,
  type AssetCollectionId,
  type AssetLibraryItem,
  type AssetLibrarySource,
  type AssetSort,
  type AssetViewMode,
} from './asset-library-state.js';
import {
  buildAssetCatalogSnapshot,
  createAssetIdentityToken,
  createAsyncAssetActionGuard,
  createJoyCodeAssetAttachmentPayload,
  reconcileRootAwareSelection,
  resolveRootAwareAssetAction,
  validateAssetIdentity,
  type AssetIdentityToken,
  type AssetRootCatalogSnapshot,
  type AsyncAssetActionGuard,
} from './asset-library-identity.js';
import { VirtualAssetGrid } from './VirtualAssetGrid.js';
import { TimelineContextMenu } from './TimelineContextMenu.js';
import { StockThumbnail } from './StockThumbnail.js';
import { openOpfsDerivativeCache } from './opfs-asset-cache.js';
import {
  openOpfsOriginalAssetCache,
  sha256Hex,
  type OpfsOriginalAssetCache,
} from './opfs-original-asset-cache.js';
import { verifyOriginalRecoveryCandidate } from './asset-original-recovery.js';
import {
  previewMimeType,
  resolveAssetThumb,
  resolveMatchingProjectAssetId,
  type AssetThumbSource,
} from './asset-card-preview.js';
import {
  releaseMediaObjectUrl,
  usePendingObjectUrlOwner,
  useReleasableObjectUrl,
  revokeDetachedObjectUrl,
} from './media-object-url.js';
import './library-panels.css';
import {
  AudioIcon,
  CloseIcon,
  CloudSearchIcon,
  CubeIcon,
  DownloadIcon,
  ImageIcon,
  PlayIcon,
  PlusIcon,
  RefreshIcon,
  AiEffectIcon,
  FilterIcon,
  ImportMediaIcon,
  GridDenseIcon,
  GridUiIcon,
  ListIcon,
  TrashIcon,
  FolderIcon,
} from './icons.js';
import {
  buildStockPreviewUrl,
  cancelDesktopStockDownload,
  cancelDesktopStockSearch,
  DESKTOP_STOCK_PROVIDERS,
  downloadDesktopStockAsset,
  isDesktopHost,
  hasDesktopStockBridge,
  getDesktopAssetLibrary3dIndex,
  getDesktopAssetLibraryCatalog,
  getDesktopAssetLibrarySettings,
  listDesktopStockProviders,
  normalizeDesktop3dModelIndex,
  openDesktopStockAttribution,
  readDesktopLibraryOriginal,
  resolveDesktopAssetUrl,
  searchDesktopStockPage,
  type Desktop3dModelEntry,
  type DesktopStockAssetItem,
  type DesktopStockProviderError,
  type DesktopStockProviderStatus,
  type StockProviderId,
  type StockSearchKind,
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
import { ASSET_CATEGORY_ICONS } from './asset-library-icons.js';
import { renderCategoryRailIcon } from './asset-category-rail-icons.js';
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

if (import.meta.env.DEV && typeof window !== 'undefined') {
  (
    window as unknown as {
      __joyCreateQualification?: {
        runFullMatrix: () => Promise<unknown>;
      };
    }
  ).__joyCreateQualification = {
    runFullMatrix: () =>
      import('./audio/c127-create-qualification.js').then((m) =>
        m.runC127CreateQualificationMatrix(),
      ),
  };
}

type AssetLibraryStorage = UiPreferenceStorage & { removeItem(key: string): void };

type ConcreteAssetCategory = Exclude<AssetCategory, 'all'>;

const categories: readonly {
  readonly id: ConcreteAssetCategory;
  readonly label: string;
}[] = [
  { id: 'image', label: 'Images' },
  { id: 'video', label: 'Video' },
  { id: 'audio', label: 'Audio' },
  { id: '3d', label: '3D' },
];

type Library3dModelItem = Desktop3dModelEntry & { readonly libraryRoot?: string };
const MODELS_3D_PAGE_SIZE = 120;

const GENERIC_3D_PACK_TITLE_RE =
  /^all\s+(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty)\s+(?:models?|vehicles?|assets?|items?|props?|characters?|objects?|pieces?|buildings?|trees?|animations?)$/i;

function format3dCategoryLabel(slug: string): string {
  return slug.replace(/[-_]+/g, ' ').replace(/\b\w/g, (letter) => letter.toUpperCase());
}

/** Formats large tab counts compactly so all media tabs fit comfortably in the dock. */
export function formatCompactTabCount(count: number): string {
  if (count >= 1_000_000) {
    const value = count / 1_000_000;
    return `${value >= 100 ? Math.round(value) : value.toFixed(1).replace(/\.0$/, '')}M`;
  }
  if (count >= 1_000) {
    const value = count / 1_000;
    return `${value >= 100 ? Math.round(value) : value.toFixed(1).replace(/\.0$/, '')}K`;
  }
  return String(count);
}

/** Replaces generic pack-count titles like "All eight models" with a humanized model basename. */
export function format3dModelDisplayTitle(
  model: Pick<Desktop3dModelEntry, 'title' | 'relativePath'>,
): string {
  const trimmed = model.title.trim();
  if (trimmed.length > 0 && !GENERIC_3D_PACK_TITLE_RE.test(trimmed)) {
    return trimmed;
  }
  const normalizedPath = model.relativePath.replace(/\\/g, '/');
  const basename = normalizedPath.slice(normalizedPath.lastIndexOf('/') + 1);
  const stem = basename.replace(/\.(?:glb|gltf)$/i, '').trim();
  if (stem.length === 0) return trimmed;
  return format3dCategoryLabel(stem);
}

interface Preview {
  readonly derivativeId: string;
  readonly displayName: string;
  readonly mimeType: string;
  readonly url: string;
  readonly revoke: () => void;
  readonly source: AssetThumbSource;
  readonly identity?: AssetIdentityToken;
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
/** Window event: cloud stock provider API keys changed in Settings. */
export const STOCK_PROVIDERS_CHANGED_EVENT = 'joy-media:stock-providers-changed';
const PROJECT_SOURCE_ROOT = '__project__';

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
  onAdd3dModelToTimeline,
  onEditWithAi,
  onOpenAssetSettings,
  onImportFiles,
  onImportFilesToTimeline,
  onImportLibraryToTimeline,
  folderProjectBound = false,
  onResolveLibraryAssetForPlacement,
  onCapturePlacementFence,
  droppedImportProgress,
  onCancelDroppedImport,
  missingMedia,
  getProjectWaveformWitness,
  projectAssets,
  loadProjectAssetBlob,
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
  /** Place a local 3D GLB model from the Asset Library onto the timeline. */
  readonly onAdd3dModelToTimeline?: (
    model: Desktop3dModelEntry & { readonly libraryRoot?: string },
  ) => void | Promise<unknown>;
  /** Add image/video to the active Joy Code draft. False means its session is unavailable. */
  readonly onEditWithAi?: (asset: {
    readonly assetId: string;
    readonly kind: 'image' | 'video';
    readonly displayName: string;
  }) => boolean | void;
  readonly onOpenAssetSettings?: (section?: 'folders' | 'stock') => void;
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
    fence?: LibraryPlacementFence,
  ) => Promise<LibraryPlacementResolution>;
  /** Captures the active project/composition destination fence before an async stock download starts. */
  readonly onCapturePlacementFence?: () => LibraryPlacementFence;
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
  /** Verified project-folder waveform witness for project-owned audio cards. */
  readonly getProjectWaveformWitness?:
    ((assetId: string) => ProjectWaveformWitness | undefined) | undefined;
  /** Media assets already attached to the open project (e.g., dropped directly onto Timeline/Monitor). */
  readonly projectAssets?: Readonly<Record<string, AssetRecordV1>> | undefined;
  /** Reads a project-owned media blob for inline card previews and audition. */
  readonly loadProjectAssetBlob?:
    ((assetId: string, signal?: AbortSignal) => Promise<Blob | undefined>) | undefined;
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
  const auditionOwner = useRef(Symbol('library audition')).current;
  const surfaceAbortRef = useRef<AbortController>(new AbortController());
  const refreshSeqRef = useRef(0);
  const deleteNoticeSeqRef = useRef(0);
  const previewSeqRef = useRef(0);
  const activeCatalogContextRef = useRef<CatalogContext | undefined>(undefined);
  const activeCatalogSnapshotRef = useRef<AssetRootCatalogSnapshot | undefined>(undefined);
  const selectionContextRef = useRef<CatalogContext | undefined>(undefined);
  const [catalogView, setCatalogView] = useState<{
    readonly context: CatalogContext | undefined;
    readonly items: readonly AssetLibraryItem[];
    readonly generation: number;
  }>({ context: undefined, items: [], generation: 0 });
  const { context: catalogContext, items } = catalogView;
  const [assetMenu, setAssetMenu] = useState<{
    item: AssetLibraryItem;
    x: number;
    y: number;
    opener: HTMLElement;
    projectId: string;
    context: CatalogContext | undefined;
    identity: AssetIdentityToken | undefined;
  }>();
  const menuAction = useRef(false);
  useEffect(() => {
    setAssetMenu(undefined);
  }, [projectId, catalogContext, catalogView.generation]);

  const [mediaRetryKey, setMediaRetryKey] = useState(0);
  const [hoveredVideoCardKey, setHoveredVideoCardKey] = useState<string | null>(null);
  useEffect(() => {
    setHoveredVideoCardKey(null);
  }, [catalogView.generation, projectId]);
  const [libraryRoot, setLibraryRoot] = useState('');
  const [libraryIdentityError, setLibraryIdentityError] = useState<string | undefined>();
  const initialUiPreferences = useRef(loadEditorUiPreferences(storage));
  const [selectedAssetKeys, setSelectedAssetKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [models3d, setModels3d] = useState<readonly Library3dModelItem[]>([]);
  const [models3dTotal, setModels3dTotal] = useState<number>(0);
  const models3dLoadedRef = useRef(false);
  const models3dSeqRef = useRef(0);
  const [category3d, setCategory3d] = useState<string>('all');
  const [mediaCollection, setMediaCollection] = useState<AssetCollectionId>('browse');
  const [page3d, setPage3d] = useState<number>(1);
  const [busy3dId, setBusy3dId] = useState<string | undefined>(undefined);
  const [category, setCategory] = useState<ConcreteAssetCategory>(() => {
    const scopeKind = readAssetScope(initialUiPreferences.current.assetLibrary).mediaKind;
    return scopeKind === 'image' ||
      scopeKind === 'video' ||
      scopeKind === 'audio' ||
      scopeKind === '3d'
      ? scopeKind
      : 'image';
  });
  const categoryRef = useRef<ConcreteAssetCategory>(category);
  categoryRef.current = category;
  const [query, setQuery] = useState('');
  const deferredQuery = useDeferredValue(query);
  const [sort, setSort] = useState<AssetSort>(
    () => initialAssetLibraryView(initialUiPreferences.current.assetLibrary).sort,
  );
  const [viewMode, setViewMode] = useState<AssetViewMode>(
    initialUiPreferences.current.assetLibrary.view,
  );
  const [importRevealVersion, setImportRevealVersion] = useState(0);
  const [status, setStatus] = useState<string | { error: string; catalogFailed?: true }>();
  const [preview, setPreview] = useState<Preview | undefined>(undefined);
  const previewRef = useRef<Preview | undefined>(undefined);
  previewRef.current = preview;
  // Owns an async preview URL from creation until the hook adopts it on commit.
  const pendingPreviewOwner = usePendingObjectUrlOwner();
  const previewMediaRef = useReleasableObjectUrl<HTMLMediaElement | HTMLImageElement>(
    preview?.url,
    undefined,
    preview?.revoke,
    pendingPreviewOwner,
  );
  const [filterOpen, setFilterOpen] = useState(false);
  const [importProgress, setImportProgress] = useState<number | undefined>(undefined);
  const [dropActive, setDropActive] = useState(false);
  const [cloudOpen, setCloudOpen] = useState(
    () => readAssetScope(initialUiPreferences.current.assetLibrary).location === 'stock',
  );
  const [cloudQuery, setCloudQuery] = useState('');
  const [cloudProvider, setCloudProvider] = useState<'all' | StockProviderId>('all');
  const [cloudProviders, setCloudProviders] = useState<readonly DesktopStockProviderStatus[]>([]);
  const [cloudProvidersLoaded, setCloudProvidersLoaded] = useState(false);
  const [cloudItems, setCloudItems] = useState<readonly DesktopStockAssetItem[]>([]);
  const [cloudErrors, setCloudErrors] = useState<readonly DesktopStockProviderError[]>([]);
  const [cloudLoading, setCloudLoading] = useState(false);
  const [cloudSearchError, setCloudSearchError] = useState<string>();
  const [cloudSavedIds, setCloudSavedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [cloudBusyIds, setCloudBusyIds] = useState<ReadonlySet<string>>(() => new Set());
  const [cloudHasMore, setCloudHasMore] = useState(false);
  const cloudSearchRef = useRef<
    { id: string; cursor: string | undefined; busy: boolean } | undefined
  >(undefined);
  const cloudSearchTimerRef = useRef<number | undefined>(undefined);
  const cancelCloudSearch = useCallback(() => {
    window.clearTimeout(cloudSearchTimerRef.current);
    const current = cloudSearchRef.current;
    cloudSearchRef.current = undefined;
    if (current !== undefined) void cancelDesktopStockSearch(current.id).catch(() => undefined);
  }, []);
  const projectGenerationRef = useRef(0);
  const activeProjectIdRef = useRef(projectId);
  activeProjectIdRef.current = projectId;
  const cloudInputRef = useRef<HTMLInputElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const assetLibraryContentRef = useRef<HTMLDivElement | null>(null);
  const stockBridgeAvailable = hasDesktopStockBridge();
  const cloudKind: StockSearchKind | undefined =
    category === 'image' ? 'image' : category === 'video' ? 'video' : undefined;
  const filterActive = sort !== 'name';

  const lastSavedAssetView = useRef({ category, sort, viewMode, cloudOpen });
  useEffect(() => {
    const previous = lastSavedAssetView.current;
    if (
      previous.category === category &&
      previous.sort === sort &&
      previous.viewMode === viewMode &&
      previous.cloudOpen === cloudOpen
    )
      return;
    lastSavedAssetView.current = { category, sort, viewMode, cloudOpen };
    const current = loadEditorUiPreferences(storage);
    saveEditorUiPreferences(storage, {
      ...current,
      assetLibrary: {
        ...current.assetLibrary,
        ...(previous.cloudOpen !== cloudOpen
          ? { location: cloudOpen ? ('stock' as const) : ('library' as const) }
          : {}),
        ...(previous.category !== category
          ? {
              mediaKind: category,
              ...(category !== '3d' ? { category } : {}),
            }
          : {}),
        ...(previous.viewMode !== viewMode ? { view: viewMode } : {}),
        ...(previous.sort !== sort ? { sort } : {}),
      },
    });
  }, [category, sort, storage, viewMode, cloudOpen]);

  const clearPreview = useCallback(() => {
    previewSeqRef.current += 1;
    // A superseded or cleared request may own a URL React never committed.
    pendingPreviewOwner.revokePending();
    setPreview(undefined);
  }, [pendingPreviewOwner]);
  useLayoutEffect(
    () => () => {
      libraryAudioAudition.stop(auditionOwner);
    },
    [auditionOwner, projectId, cloudOpen, category],
  );
  useLayoutEffect(() => {
    activeCatalogContextRef.current = undefined;
    activeCatalogSnapshotRef.current = undefined;
    projectGenerationRef.current += 1;
    return () => {
      activeCatalogContextRef.current = undefined;
      activeCatalogSnapshotRef.current = undefined;
      refreshSeqRef.current += 1;
      cancelCloudSearch();
      projectGenerationRef.current += 1;
    };
  }, [cancelCloudSearch, projectId]);

  const load3dIndex = useCallback(async () => {
    const seq = ++models3dSeqRef.current;
    if (!isDesktopHost()) {
      models3dLoadedRef.current = false;
      setModels3d([]);
      setModels3dTotal(0);
      return;
    }
    try {
      const index3d = await getDesktopAssetLibrary3dIndex().catch(() => undefined);
      if (seq !== models3dSeqRef.current) return;
      const safeIndex3d = normalizeDesktop3dModelIndex(index3d);
      const root3d = safeIndex3d.libraryRoot;
      models3dLoadedRef.current = true;
      setModels3dTotal(safeIndex3d.models.length);
      setModels3d(
        safeIndex3d.models.map((entry) =>
          root3d !== undefined ? { ...entry, libraryRoot: root3d } : entry,
        ),
      );
    } catch {
      if (seq !== models3dSeqRef.current) return;
      models3dLoadedRef.current = true;
      setModels3dTotal(0);
      setModels3d([]);
    }
  }, []);

  const refresh = useCallback(
    async (retryMedia = false) => {
      libraryAudioAudition.stop(auditionOwner);
      const requestId = ++refreshSeqRef.current;
      const deleteNoticeAtStart = deleteNoticeSeqRef.current;
      const previousSnapshot = activeCatalogSnapshotRef.current;
      // A confirmation made against the previous catalog must not outlive a reload.
      activeCatalogContextRef.current = undefined;
      if (retryMedia) setMediaRetryKey((current) => current + 1);
      if (!isDesktopHost()) {
        selectionContextRef.current = undefined;
        activeCatalogSnapshotRef.current = undefined;
        models3dLoadedRef.current = false;
        models3dSeqRef.current += 1;
        setSelectedAssetKeys(new Set());
        setModels3d([]);
        setModels3dTotal(0);
        setCatalogView({ context: undefined, items: [], generation: requestId });
        setStatus('The asset library needs the JOY Media desktop app.');
        return;
      }
      try {
        const shouldFetch3d = categoryRef.current === '3d';
        if (!shouldFetch3d) {
          models3dLoadedRef.current = false;
          models3dSeqRef.current += 1;
        }
        const [catalog, librarySettings, index3d] = await Promise.all([
          getDesktopAssetLibraryCatalog(),
          getDesktopAssetLibrarySettings().catch(() => undefined),
          shouldFetch3d ? getDesktopAssetLibrary3dIndex().catch(() => undefined) : undefined,
        ]);
        const assets = catalog.assets as readonly BrowserAsset[];
        if (requestId !== refreshSeqRef.current) return;
        if (shouldFetch3d) {
          const safeIndex3d = normalizeDesktop3dModelIndex(index3d);
          const root3d = safeIndex3d.libraryRoot;
          models3dLoadedRef.current = true;
          models3dSeqRef.current += 1;
          setModels3dTotal(safeIndex3d.models.length);
          setModels3d(
            safeIndex3d.models.map((entry) =>
              root3d !== undefined ? { ...entry, libraryRoot: root3d } : entry,
            ),
          );
        } else {
          setModels3dTotal(
            typeof catalog.models3dTotal === 'number' && Number.isFinite(catalog.models3dTotal)
              ? Math.max(0, Math.floor(catalog.models3dTotal))
              : 0,
          );
        }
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
        const nextSnapshot = buildAssetCatalogSnapshot({
          projectId,
          projectGeneration: projectGenerationRef.current,
          catalogGeneration: requestId,
          primaryRoot: catalogRoot,
          primaryWitness: witness,
          items: indexedItems,
        });
        const previousContext = selectionContextRef.current;
        if (
          nextContext === undefined ||
          previousContext?.root !== nextContext.root ||
          previousContext?.witness !== nextContext.witness ||
          previousContext?.projectId !== nextContext.projectId
        ) {
          setSelectedAssetKeys(new Set());
        } else {
          setSelectedAssetKeys((current) =>
            reconcileRootAwareSelection(current, previousSnapshot, nextSnapshot),
          );
        }
        selectionContextRef.current = nextContext;
        activeCatalogContextRef.current = nextContext;
        activeCatalogSnapshotRef.current = nextSnapshot;
        if (
          previewRef.current?.identity !== undefined &&
          !validateAssetIdentity(previewRef.current.identity, nextSnapshot, {
            allowGenerationAdvance: true,
          }).ok
        ) {
          clearPreview();
        }
        setLibraryIdentityError(catalog.libraryIdentityError);
        setLibraryRoot(catalogRoot ?? librarySettings?.directory ?? '');
        // Render catalog metadata immediately. Derivatives only improve add-to-
        // timeline behavior and must not make the libraries appear empty while
        // their requests settle.
        setCatalogView({
          context: nextContext,
          items: indexedItems,
          generation: requestId,
        });
        if (deleteNoticeAtStart === deleteNoticeSeqRef.current)
          setStatus(
            missingAdditionalRoot
              ? 'An additional library is unavailable. Reconnect it and refresh.'
              : undefined,
          );
        // The empty library shows its drop zone, which is the one way in. The
        // import drawer does not open on its own: one empty state, one message.

        // Query active derivative jobs once in O(K) instead of fanning out one
        // promise per catalog asset across 37k+ library entries.
        if (indexedItems.length > 0) {
          const projectIds = new Set<string>();
          for (const item of indexedItems) {
            projectIds.add(item.asset.projectId || projectId);
          }
          void Promise.all([...projectIds].map((pid) => client.jobs(pid).catch(() => []))).then(
            async (jobLists) => {
              if (requestId !== refreshSeqRef.current) return;
              const activeKeys = new Set<string>();
              for (const list of jobLists) {
                for (const job of list) {
                  if (job.state === 'completed' && job.derivative !== undefined && job.assetId) {
                    activeKeys.add(`${job.projectId}\0${job.assetId}`);
                  }
                }
              }
              if (activeKeys.size === 0) return;
              const targets = indexedItems.filter((item) =>
                activeKeys.has(`${item.asset.projectId || projectId}\0${item.asset.id}`),
              );
              if (targets.length === 0) return;
              const derivatives = await Promise.all(
                targets.map(async (item) => {
                  const key = assetLibraryItemKey(item);
                  try {
                    return [
                      key,
                      await client.derivatives(item.asset.projectId || projectId, item.asset.id),
                    ] as const;
                  } catch {
                    return [key, [] as readonly BrowserDerivative[]] as const;
                  }
                }),
              );
              if (requestId !== refreshSeqRef.current) return;
              const byItemKey = new Map(derivatives);
              setCatalogView((current) => {
                if (requestId !== refreshSeqRef.current) return current;
                let changed = false;
                const nextItems = current.items.map((item) => {
                  const nextDerivatives = byItemKey.get(assetLibraryItemKey(item));
                  if (nextDerivatives === undefined) return item;
                  const prev = item.derivatives;
                  const same =
                    prev.length === nextDerivatives.length &&
                    prev.every((entry, idx) => {
                      const other = nextDerivatives[idx];
                      return (
                        other !== undefined &&
                        entry.id === other.id &&
                        entry.availability === other.availability &&
                        entry.verifiedAt === other.verifiedAt
                      );
                    });
                  if (same) return item;
                  changed = true;
                  return { ...item, derivatives: nextDerivatives };
                });
                if (!changed) return current;
                if (activeCatalogSnapshotRef.current?.catalogGeneration === requestId) {
                  activeCatalogSnapshotRef.current = buildAssetCatalogSnapshot({
                    projectId,
                    projectGeneration: activeCatalogSnapshotRef.current.projectGeneration,
                    catalogGeneration: requestId,
                    primaryRoot: activeCatalogSnapshotRef.current.primaryRoot,
                    primaryWitness: activeCatalogSnapshotRef.current.primaryWitness,
                    items: nextItems,
                  });
                }
                return {
                  ...current,
                  items: nextItems,
                };
              });
            },
          );
        }
      } catch (error) {
        if (requestId !== refreshSeqRef.current) return;
        const detail = message(error);
        activeCatalogContextRef.current = undefined;
        activeCatalogSnapshotRef.current = undefined;
        selectionContextRef.current = undefined;
        models3dLoadedRef.current = false;
        models3dSeqRef.current += 1;
        setSelectedAssetKeys(new Set());
        setModels3d([]);
        setModels3dTotal(0);
        setCatalogView({ context: undefined, items: [], generation: requestId });
        setStatus({ error: `Failed to load media catalog: ${detail}`, catalogFailed: true });
      }
    },
    [auditionOwner, clearPreview, client, projectId],
  );

  useEffect(() => {
    void refresh();
  }, [refresh]);
  useEffect(() => {
    if (category === '3d' && !models3dLoadedRef.current && isDesktopHost()) {
      void load3dIndex();
    }
  }, [category, load3dIndex]);
  // A drop on the timeline adds files to the catalog outside this panel. The editor announces it on
  // the window, so the panel reloads without depending on props (defect 206).
  useEffect(() => {
    const reload = () => void refresh();
    window.addEventListener(ASSET_LIBRARY_CHANGED_EVENT, reload);
    return () => window.removeEventListener(ASSET_LIBRARY_CHANGED_EVENT, reload);
  }, [refresh]);

  useEffect(() => {
    if (!preview?.derivativeId.startsWith('stock:')) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      clearPreview();
    };
    window.addEventListener('keydown', closeOnEscape, true);
    return () => window.removeEventListener('keydown', closeOnEscape, true);
  }, [preview, clearPreview]);

  const loadCloudProviders = useCallback(async () => {
    if (!stockBridgeAvailable) {
      setCloudProviders([]);
      setCloudProvidersLoaded(true);
      return;
    }
    try {
      const list = await listDesktopStockProviders();
      if (mountedRef.current) {
        setCloudProviders(list);
        setCloudProvidersLoaded(true);
      }
    } catch {
      if (mountedRef.current) {
        setCloudProviders([]);
        setCloudProvidersLoaded(true);
      }
    }
  }, [stockBridgeAvailable]);

  useEffect(() => {
    if (!cloudOpen) return;
    void loadCloudProviders();
    window.setTimeout(() => cloudInputRef.current?.focus(), 0);
  }, [cloudOpen, loadCloudProviders]);

  const invalidateCloudResults = useCallback(() => {
    cancelCloudSearch();
    setCloudItems([]);
    setCloudErrors([]);
    setCloudLoading(false);
    setCloudHasMore(false);
    setCloudSearchError(undefined);
  }, [cancelCloudSearch]);

  useEffect(() => {
    const refreshProviders = () => {
      invalidateCloudResults();
      if (cloudOpen) void loadCloudProviders();
    };
    window.addEventListener(STOCK_PROVIDERS_CHANGED_EVENT, refreshProviders);
    return () => window.removeEventListener(STOCK_PROVIDERS_CHANGED_EVENT, refreshProviders);
  }, [cloudOpen, invalidateCloudResults, loadCloudProviders]);

  const configuredCloudProviders = useMemo(
    () => cloudProviders.filter((provider) => provider.configured),
    [cloudProviders],
  );
  const hasConfiguredCloudProvider = configuredCloudProviders.length > 0;

  const runCloudSearch = useCallback(
    async (
      queryText: string,
      providerChoice: 'all' | StockProviderId,
      kindChoice?: StockSearchKind,
      append = false,
    ) => {
      const query = queryText.trim();
      if (!append) invalidateCloudResults();
      if (!query || kindChoice === undefined || !stockBridgeAvailable) return;

      if (!append) {
        cloudSearchRef.current = { id: crypto.randomUUID(), cursor: undefined, busy: false };
      }
      const search = cloudSearchRef.current;
      if (search === undefined || search.busy || (append && search.cursor === undefined)) return;
      search.busy = true;
      setCloudSearchError(undefined);
      setCloudLoading(true);
      try {
        const res = await searchDesktopStockPage({
          query,
          kind: kindChoice,
          provider: providerChoice,
          limit: 18,
          searchId: search.id,
          ...(search.cursor === undefined ? {} : { cursor: search.cursor }),
        });
        if (!mountedRef.current || search !== cloudSearchRef.current) return;
        search.cursor = res.nextCursor;
        setCloudHasMore(res.nextCursor !== undefined);
        setCloudItems((current) => (append ? [...current, ...res.items] : res.items));
        setCloudErrors(res.providerErrors);
      } catch (error) {
        if (!mountedRef.current || search !== cloudSearchRef.current) return;
        setCloudSearchError(message(error));
      } finally {
        search.busy = false;
        if (mountedRef.current && search === cloudSearchRef.current) setCloudLoading(false);
      }
    },
    [invalidateCloudResults, stockBridgeAvailable],
  );

  useEffect(() => {
    invalidateCloudResults();
    if (!cloudOpen || !stockBridgeAvailable) {
      setCloudLoading(false);
      return;
    }
    if (cloudProvidersLoaded && !hasConfiguredCloudProvider) {
      setCloudLoading(false);
      return;
    }
    const trimmed = cloudQuery.trim();
    if (!trimmed || cloudKind === undefined) {
      setCloudLoading(false);
      return;
    }
    cloudSearchTimerRef.current = window.setTimeout(() => {
      void runCloudSearch(trimmed, cloudProvider, cloudKind);
    }, 400);
    return cancelCloudSearch;
  }, [
    cloudOpen,
    stockBridgeAvailable,
    cancelCloudSearch,
    invalidateCloudResults,
    projectId,
    cloudQuery,
    cloudProvider,
    cloudKind,
    cloudProvidersLoaded,
    configuredCloudProviders,
    hasConfiguredCloudProvider,
    runCloudSearch,
  ]);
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
    if (!filterOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const root = assetLibraryContentRef.current;
      if (root === null || root.contains(event.target as Node)) return;
      setFilterOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      setFilterOpen(false);
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [filterOpen]);

  const editWithAi = useCallback(
    (item: AssetLibraryItem, capturedToken?: AssetIdentityToken) => {
      const { asset } = item;
      if (asset.kind !== 'image' && asset.kind !== 'video') {
        setStatus('AI editing supports images and video only.');
        return;
      }
      if (onEditWithAi === undefined) {
        setStatus('Attaching media to the JOY Agent Engine is not available in this session.');
        return;
      }
      const snapshot = activeCatalogSnapshotRef.current;
      const token =
        capturedToken ??
        (snapshot === undefined ? undefined : createAssetIdentityToken(item, snapshot));
      if (token !== undefined) {
        const check = resolveRootAwareAssetAction(token, snapshot, 'joycode-attach');
        if (!check.ok) {
          setStatus({ error: check.message });
          return;
        }
      }
      const payload =
        token !== undefined
          ? createJoyCodeAssetAttachmentPayload(
              { id: asset.id, kind: asset.kind, displayName: asset.displayName },
              token,
            )
          : {
              assetId: asset.id,
              kind: asset.kind,
              displayName: asset.displayName,
            };
      const added = onEditWithAi(payload);
      if (added === false) {
        setStatus('Open Joy Code and wait for its session, then try again.');
        return;
      }
      setStatus(`${asset.displayName} added to the current Joy Code draft.`);
    },
    [onEditWithAi],
  );

  const projectItems = useMemo<readonly AssetLibraryItem[]>(() => {
    if (projectAssets === undefined) return [];
    const catalogIds = new Set(items.map((item) => item.asset.id));
    const catalogHashes = new Set(items.map((item) => `${item.asset.kind}:${item.asset.sha256}`));
    const result: AssetLibraryItem[] = [];
    for (const record of Object.values(projectAssets)) {
      if (record.kind !== 'image' && record.kind !== 'video' && record.kind !== 'audio') continue;
      if (catalogIds.has(record.id)) continue;
      if (record.sha256 !== undefined && catalogHashes.has(`${record.kind}:${record.sha256}`))
        continue;
      const mimeType =
        record.descriptor?.mimeType ??
        (record.kind === 'image'
          ? 'image/png'
          : record.kind === 'video'
            ? 'video/mp4'
            : 'audio/mpeg');
      const asset: BrowserAsset = {
        id: record.id,
        projectId,
        kind: record.kind,
        displayName: record.displayName || record.id,
        bytes: typeof record.bytes === 'number' && Number.isFinite(record.bytes) ? record.bytes : 0,
        sha256: record.sha256 ?? record.id,
        cloudBacked: false,
        createdAt: 0,
        descriptor: {
          ...(record.descriptor ?? {}),
          mimeType,
        },
      };
      result.push({
        asset,
        derivatives: [],
        source: { root: PROJECT_SOURCE_ROOT },
      });
    }
    return result;
  }, [items, projectAssets, projectId]);

  const sourceItems = useMemo(() => [...projectItems, ...items], [items, projectItems]);
  // 1A-04: Obsolete VPS bucket collections and cache-only availability filters are retired;
  // always browse the full scope while keeping legacy `category-*` tags searchable via `query`.
  const mediaCollections = useMemo(
    () =>
      category === 'image' || category === 'video' || category === 'audio'
        ? assetCollectionsForCategory(sourceItems, category)
        : [],
    [sourceItems, category],
  );
  const activeMediaCollection: AssetCollectionId = useMemo(() => {
    if (mediaCollections.length <= 2) return 'browse';
    return mediaCollections.some((entry) => entry.id === mediaCollection)
      ? mediaCollection
      : 'browse';
  }, [mediaCollections, mediaCollection]);
  const visible = useMemo(
    () =>
      filterAssetLibrary(sourceItems, category, activeMediaCollection, deferredQuery, 'all', sort),
    [sourceItems, category, activeMediaCollection, deferredQuery, sort],
  );
  /** Imports one media file directly into the local library. */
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
        setCategory(reveal.category === 'all' ? 'image' : reveal.category);
        setQuery(reveal.query);
        setSort(reveal.sort);
        setImportRevealVersion((version) => version + 1);
        setStatus(`${file.name} imported. Agent tags applied; catalog refreshing.`);
        setImportProgress(1);
        if (fileInputRef.current !== null) fileInputRef.current.value = '';
        await refresh();
        window.setTimeout(() => setImportProgress(undefined), 350);
      } catch (error) {
        setImportProgress(undefined);
        setStatus({ error: `Media import failed: ${message(error)}` });
      }
    },
    [client, originalAssetCache, projectId, projectTitle, refresh],
  );
  const importPickedFiles = useCallback(
    (files: readonly File[], source: 'picker' | 'drop' = 'picker') => {
      if (files.length === 0) return;
      if (onImportFiles !== undefined && (source === 'drop' || folderProjectBound)) {
        void Promise.resolve(onImportFiles(files))
          .then(() => refresh())
          .catch((error: unknown) => {
            setStatus({ error: `Media import failed: ${message(error)}` });
          });
        return;
      }
      void (async () => {
        for (const file of files) await importFile(file);
      })();
    },
    [folderProjectBound, importFile, onImportFiles, refresh],
  );
  const openMediaFilePicker = useCallback(() => {
    setFilterOpen(false);
    fileInputRef.current?.click();
  }, []);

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
      importPickedFiles(files, 'drop');
    },
    [importPickedFiles],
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
      preCapturedFence?: LibraryPlacementFence,
    ): Promise<'placed' | 'aborted'> => {
      const setMountedStatus = (next: typeof status) => {
        if (mountedRef.current) setStatus(next);
      };
      if (catalogItem?.source?.root === PROJECT_SOURCE_ROOT) {
        if (onAddToTimeline === undefined) {
          setMountedStatus({
            error: 'Timeline insertion is unavailable; refresh the editor and retry.',
          });
          return 'aborted';
        }
        try {
          await withAssetTimelineTimeout(
            onAddToTimeline(asset, preCapturedFence),
            `Adding ${asset.displayName} to the timeline`,
          );
          setMountedStatus(`${asset.displayName} added to the timeline.`);
          return 'placed';
        } catch (error) {
          setMountedStatus({
            error: `Could not add ${asset.displayName} to this project: ${message(error)}`,
          });
          return 'aborted';
        }
      }
      const snapshotAtStart = activeCatalogSnapshotRef.current;
      const identityGuard: AsyncAssetActionGuard | undefined =
        catalogItem !== undefined &&
        snapshotAtStart !== undefined &&
        snapshotAtStart.itemsByKey.has(assetLibraryItemKey(catalogItem))
          ? createAsyncAssetActionGuard(
              createAssetIdentityToken(catalogItem, snapshotAtStart),
              () => activeCatalogSnapshotRef.current,
            )
          : undefined;
      if (
        LIBRARY_CATALOG_ASSET_ID_PATTERN.test(asset.assetId) &&
        ((folderProjectBound &&
          (librarySource === undefined || onResolveLibraryAssetForPlacement === undefined)) ||
          (isDesktopHost() &&
            onResolveLibraryAssetForPlacement !== undefined &&
            librarySource === undefined))
      ) {
        setMountedStatus({
          error: `Could not add ${asset.displayName} to this project: ${
            libraryIdentityError ?? 'Unable to verify the asset library. Refresh and try again.'
          }`,
        });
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
              identityGuard?.isCurrent() === false ||
              Boolean(resolution.fence?.signal?.aborted) ||
              (resolution.fence !== undefined && !resolution.fence.isCurrent())
            ) {
              if (resolution.kind === 'resolved') {
                await resolution.rollbackAttachment?.();
              }
              setMountedStatus(
                identityGuard?.isCurrent() === false
                  ? 'The libraries changed. Refresh and try again.'
                  : undefined,
              );
              queuedOutcome = 'aborted';
              return;
            }
            if (resolution.kind === 'passthrough') {
              queuedOutcome = await placeDirectCatalogAsset(asset, catalogItem, resolution.fence, {
                serializedInQueue: true,
                ...(identityGuard === undefined ? {} : { identityGuard }),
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
              identityGuard?.isCurrent() === false ||
              Boolean(resolution.fence?.signal?.aborted) ||
              (resolution.fence !== undefined && !resolution.fence.isCurrent())
            ) {
              await resolution.rollbackAttachment?.();
              setMountedStatus(
                identityGuard?.isCurrent() === false
                  ? 'The libraries changed. Refresh and try again.'
                  : undefined,
              );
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
              isCurrent: () => mountedRef.current && identityGuard?.isCurrent() !== false,
              signal: surfaceAbortRef.current.signal,
            },
            preCapturedFence,
          );
          if (resolution.kind === 'aborted') {
            setMountedStatus(
              identityGuard?.isCurrent() === false
                ? 'The libraries changed. Refresh and try again.'
                : undefined,
            );
            return 'aborted';
          }
          if (!committedInQueue) {
            await commitResolvedOrPassthrough(resolution);
          }
          return queuedOutcome;
        } catch (error) {
          setMountedStatus({
            error: `Could not add ${asset.displayName} to this project: ${message(error)}`,
          });
          return 'aborted';
        }
      }
      return await placeDirectCatalogAsset(
        asset,
        catalogItem,
        preCapturedFence,
        identityGuard === undefined ? undefined : { identityGuard },
      );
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

  const previewStockItem = useCallback(
    (item: DesktopStockAssetItem) => {
      previewSeqRef.current += 1;
      pendingPreviewOwner.revokePending();
      setPreview({
        derivativeId: `stock:${item.id}`,
        displayName: `${item.title} (${item.author})`,
        mimeType: item.kind === 'video' ? 'video/mp4' : 'image/jpeg',
        url: buildStockPreviewUrl(item.previewToken),
        revoke: () => undefined,
        source: 'library',
      });
    },
    [pendingPreviewOwner],
  );

  const setCloudItemBusy = useCallback((stockId: string, busy: boolean) => {
    setCloudBusyIds((current) => {
      const next = new Set(current);
      if (busy) next.add(stockId);
      else next.delete(stockId);
      return next;
    });
  }, []);

  const saveStockItemToLibrary = useCallback(
    async (item: DesktopStockAssetItem) => {
      const requestId =
        typeof crypto?.randomUUID === 'function' ? `stock-save-${crypto.randomUUID()}` : undefined;
      const surfaceSignal = surfaceAbortRef.current.signal;
      const onSurfaceAbort = () => {
        if (requestId !== undefined) {
          void cancelDesktopStockDownload(requestId).catch(() => undefined);
        }
      };
      surfaceSignal.addEventListener('abort', onSurfaceAbort, { once: true });
      setCloudItemBusy(item.id, true);
      try {
        setStatus(`Saving ${item.title} to Asset Library…`);
        const downloaded = await downloadDesktopStockAsset(
          item.id,
          requestId === undefined ? undefined : { requestId },
        );
        if (!mountedRef.current || surfaceSignal.aborted) return;
        void refresh(true);
        setCloudSavedIds((current) => new Set(current).add(item.id));
        if (downloaded.provider === 'unsplash' && downloaded.attributionTracked === false) {
          setStatus(`Saved ${item.title} (Unsplash download tracking could not be confirmed).`);
        } else {
          setStatus(
            downloaded.alreadyInLibrary
              ? `${item.title} is already in Asset Library`
              : `Saved ${item.title} to Asset Library`,
          );
        }
      } catch (error) {
        if (mountedRef.current && !surfaceSignal.aborted) {
          setStatus({ error: `Could not save ${item.title}: ${message(error)}` });
        }
      } finally {
        surfaceSignal.removeEventListener('abort', onSurfaceAbort);
        if (mountedRef.current) setCloudItemBusy(item.id, false);
      }
    },
    [refresh, setCloudItemBusy],
  );

  const handleAddStockToTimeline = useCallback(
    async (item: DesktopStockAssetItem) => {
      // Capture placement destination, playhead time, & project identity BEFORE starting network download.
      const capturedProjectId = projectId;
      const capturedGeneration = projectGenerationRef.current;
      const capturedFence = onCapturePlacementFence?.();
      const getDestinationMismatch = (): 'project' | 'destination' | undefined => {
        if (
          activeProjectIdRef.current !== capturedProjectId ||
          projectGenerationRef.current !== capturedGeneration
        ) {
          return 'project';
        }
        if (
          capturedFence !== undefined &&
          (!capturedFence.isCurrent() || capturedFence.signal?.aborted === true)
        ) {
          return 'destination';
        }
        return undefined;
      };

      const requestId =
        typeof crypto?.randomUUID === 'function' ? `stock-add-${crypto.randomUUID()}` : undefined;
      const surfaceSignal = surfaceAbortRef.current.signal;
      const onSurfaceAbort = () => {
        if (requestId !== undefined) {
          void cancelDesktopStockDownload(requestId).catch(() => undefined);
        }
      };
      surfaceSignal.addEventListener('abort', onSurfaceAbort, { once: true });
      setCloudItemBusy(item.id, true);
      try {
        setStatus(`Downloading ${item.title}…`);
        const downloaded = await downloadDesktopStockAsset(
          item.id,
          requestId === undefined ? undefined : { requestId },
        );
        if (!mountedRef.current || surfaceSignal.aborted) return;
        const trackingNote =
          downloaded.provider === 'unsplash' && downloaded.attributionTracked === false
            ? ' (Unsplash download tracking could not be confirmed)'
            : '';

        const mismatchAfterDownload = getDestinationMismatch();
        if (mismatchAfterDownload !== undefined) {
          void refresh(true);
          setStatus(
            `Saved ${item.title} to Asset Library (${mismatchAfterDownload} changed before placement).${trackingNote}`,
          );
          return;
        }

        const [, freshCatalog] = await Promise.all([
          refresh(true),
          getDesktopAssetLibraryCatalog(),
        ]);
        if (!mountedRef.current || surfaceSignal.aborted) return;

        const mismatchAfterRefresh = getDestinationMismatch();
        if (mismatchAfterRefresh !== undefined) {
          setStatus(
            `Saved ${item.title} to Asset Library (${mismatchAfterRefresh} changed before placement).${trackingNote}`,
          );
          return;
        }

        const matchedAsset = (freshCatalog.assets as readonly BrowserAsset[]).find(
          (asset) => asset.id === downloaded.assetId,
        );
        if (matchedAsset === undefined) {
          throw new Error('Downloaded asset was not found in the refreshed library catalog.');
        }
        const catalogSource: AssetLibrarySource = {
          ...(typeof freshCatalog.libraryRoot === 'string' && freshCatalog.libraryRoot.length > 0
            ? { root: freshCatalog.libraryRoot }
            : {}),
          ...(typeof freshCatalog.libraryWitness === 'string' &&
          freshCatalog.libraryWitness.length > 0
            ? { witness: freshCatalog.libraryWitness }
            : {}),
        };
        const witnessedSource =
          typeof catalogSource.witness === 'string'
            ? { witness: catalogSource.witness, asset: matchedAsset }
            : undefined;
        const outcome = await addAssetToTimeline(
          {
            assetId: matchedAsset.id,
            kind: matchedAsset.kind,
            displayName: matchedAsset.displayName,
            sha256: matchedAsset.sha256,
            bytes: matchedAsset.bytes,
            descriptor: matchedAsset.descriptor,
          },
          witnessedSource,
          { source: catalogSource, asset: matchedAsset, derivatives: [] },
          capturedFence,
        );
        if (mountedRef.current && outcome === 'placed' && trackingNote.length > 0) {
          setStatus(`${matchedAsset.displayName} added to the timeline.${trackingNote}`);
        }
      } catch (error) {
        if (mountedRef.current && !surfaceSignal.aborted) {
          setStatus({ error: `Could not add ${item.title} to timeline: ${message(error)}` });
        }
      } finally {
        surfaceSignal.removeEventListener('abort', onSurfaceAbort);
        if (mountedRef.current) setCloudItemBusy(item.id, false);
      }
    },
    [addAssetToTimeline, onCapturePlacementFence, projectId, refresh, setCloudItemBusy],
  );

  const openStockAttributionLink = useCallback(
    (event: MouseEvent<HTMLAnchorElement>, provider: StockProviderId, url: string) => {
      event.stopPropagation();
      if (!isDesktopHost() || !stockBridgeAvailable) return;
      event.preventDefault();
      void openDesktopStockAttribution(provider, url).catch((error) => {
        if (mountedRef.current) {
          setStatus({ error: `Could not open attribution link: ${message(error)}` });
        }
      });
    },
    [stockBridgeAvailable],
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
      readonly identityGuard?: AsyncAssetActionGuard;
    },
  ): Promise<'placed' | 'aborted'> {
    const setMountedStatus = (next: typeof status) => {
      if (mountedRef.current) setStatus(next);
    };
    const identityGuard = options?.identityGuard;
    const addTrackingKey =
      identityGuard?.actionKey ??
      (catalogItem !== undefined ? assetLibraryItemKey(catalogItem) : asset.assetId);
    const trackInAddSet = options?.serializedInQueue !== true;
    if (trackInAddSet) {
      if (timelineAddRef.current.has(addTrackingKey)) {
        setMountedStatus(`${asset.displayName} is already being prepared for this project.`);
        return 'aborted';
      }
      timelineAddRef.current.add(addTrackingKey);
    }
    try {
      const isActive = () =>
        mountedRef.current &&
        !surfaceAbortRef.current.signal.aborted &&
        identityGuard?.isCurrent() !== false &&
        fence?.signal?.aborted !== true &&
        (fence === undefined || fence.isCurrent());
      const abortDirectPlacement = (): 'aborted' => {
        setMountedStatus(
          identityGuard?.isCurrent() === false
            ? 'The libraries changed. Refresh and try again.'
            : undefined,
        );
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
      const catalogAsset =
        catalogItem !== undefined
          ? catalogItem.asset
          : items.find(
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
        setStatus({
          error: `Could not add ${asset.displayName} to this project: ${message(error)}`,
        });
      }
      return 'aborted';
    } finally {
      if (trackInAddSet) {
        timelineAddRef.current.delete(addTrackingKey);
      }
    }
  }

  const addAdditionalLibraryAsset = useCallback(
    async (item: AssetLibraryItem) => {
      const setMountedStatus = (next: typeof status) => {
        if (mountedRef.current) setStatus(next);
      };
      const snapshot = activeCatalogSnapshotRef.current;
      const token = snapshot === undefined ? undefined : createAssetIdentityToken(item, snapshot);
      const actionResolution =
        token === undefined
          ? undefined
          : resolveRootAwareAssetAction(token, snapshot, 'add-to-timeline');
      if (actionResolution !== undefined && !actionResolution.ok) {
        setMountedStatus({ error: actionResolution.message });
        return;
      }
      const witness =
        actionResolution?.ok === true ? actionResolution.witness : item.source?.witness;
      if (
        !witness ||
        (onResolveLibraryAssetForPlacement === undefined &&
          onImportFilesToTimeline === undefined &&
          onImportLibraryToTimeline === undefined)
      ) {
        setMountedStatus({ error: 'This library item is unavailable. Refresh and try again.' });
        return;
      }
      const generation = refreshSeqRef.current;
      const identityGuard =
        token === undefined
          ? undefined
          : createAsyncAssetActionGuard(token, () => activeCatalogSnapshotRef.current);
      const isIdentityCurrent = () =>
        generation === refreshSeqRef.current && identityGuard?.isCurrent() !== false;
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
              isIdentityCurrent() &&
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
              isCurrent: () => mountedRef.current && isIdentityCurrent(),
              signal: surfaceAbortRef.current.signal,
            },
          );
          if (resolution.kind === 'aborted') {
            setMountedStatus(
              !isIdentityCurrent() ? 'The libraries changed. Refresh and try again.' : undefined,
            );
            return;
          }
          if (!committedInQueue) {
            await commitAdditional(resolution);
          }
          if (resolution.kind === 'resolved') {
            if (placedDisplayName === undefined) {
              setMountedStatus(
                !isIdentityCurrent() ? 'The libraries changed. Refresh and try again.' : undefined,
              );
              return;
            }
            setMountedStatus(`${placedDisplayName} added to the timeline.`);
            return;
          }
          setMountedStatus({
            error: `Could not import ${item.asset.displayName}: Unable to verify project folder binding.`,
          });
          return;
        }
        if (!mountedRef.current || surfaceAbortRef.current.signal.aborted) {
          return;
        }
        if (!isIdentityCurrent()) {
          setMountedStatus('The libraries changed. Refresh and try again.');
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
            !isIdentityCurrent()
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
          setMountedStatus({
            error: `Could not import ${item.asset.displayName}: ${message(error)}`,
          });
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
    async (item: AssetLibraryItem, capturedToken?: AssetIdentityToken) => {
      const { asset, derivatives: assetDerivatives } = item;
      if (asset.kind !== 'video') return;
      const snapshot = activeCatalogSnapshotRef.current;
      const token =
        capturedToken ??
        (snapshot === undefined ? undefined : createAssetIdentityToken(item, snapshot));
      if (token !== undefined) {
        const check = resolveRootAwareAssetAction(token, snapshot, 'preview');
        if (!check.ok) {
          setStatus({ error: check.message });
          return;
        }
      }
      const identityGuard =
        token === undefined
          ? undefined
          : createAsyncAssetActionGuard(token, () => activeCatalogSnapshotRef.current);
      libraryAudioAudition.stop(auditionOwner);
      clearPreview();
      const requestId = previewSeqRef.current;
      setStatus(`Opening ${asset.kind} preview…`);
      try {
        const [resolverInstance, originalCache] = await Promise.all([resolver, originalAssetCache]);
        const matchedProjectAssetId = resolveMatchingProjectAssetId(projectAssets, asset);
        const outcome = await resolveAssetThumb({
          asset,
          derivatives: assetDerivatives,
          projectId,
          resolver: resolverInstance,
          originalCache,
          ...(isDesktopHost() ? { libraryUrl: resolveDesktopAssetUrl } : {}),
          ...(loadProjectAssetBlob !== undefined && matchedProjectAssetId !== undefined
            ? { loadProjectOriginal: (sig) => loadProjectAssetBlob(matchedProjectAssetId, sig) }
            : {}),
        });
        if (requestId !== previewSeqRef.current || identityGuard?.isCurrent() === false) {
          outcome.revoke();
          if (requestId === previewSeqRef.current && identityGuard?.isCurrent() === false) {
            setStatus('The libraries changed. Refresh and try again.');
          }
          return;
        }
        if (outcome.url === undefined) {
          setStatus({
            error: `Preview unavailable for ${asset.displayName}. Check that the original file is accessible.`,
          });
          return;
        }
        const nextPreview: Preview = {
          derivativeId: asset.id,
          displayName: asset.displayName,
          mimeType: outcome.mimeType ?? asset.descriptor.mimeType,
          url: outcome.url,
          revoke: outcome.revoke,
          source: outcome.source,
          ...(token === undefined ? {} : { identity: token }),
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
        if (requestId !== previewSeqRef.current || identityGuard?.isCurrent() === false) return;
        setStatus({ error: `Failed to open preview: ${message(error)}` });
      }
    },
    [
      auditionOwner,
      clearPreview,
      loadProjectAssetBlob,
      originalAssetCache,
      pendingPreviewOwner,
      projectAssets,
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
        setStatus({ error: `Original recovery stopped: ${message(error)}` });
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
        setStatus({
          error:
            libraryIdentityError ?? 'Unable to verify the asset library. Refresh and try again.',
        });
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
          setStatus({ error: `Failed to delete media: ${message(error)}` });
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
    const snapshot = activeCatalogSnapshotRef.current;
    let attached = 0;
    let sessionUnavailable = false;
    for (const item of visible) {
      const { asset } = item;
      if (item.source?.root !== undefined && item.source.root !== libraryRoot) continue;
      if (!selectedAssetKeys.has(assetLibraryItemKey(item))) continue;
      if (asset.kind !== 'image' && asset.kind !== 'video') continue;
      const token = snapshot === undefined ? undefined : createAssetIdentityToken(item, snapshot);
      if (
        token !== undefined &&
        !resolveRootAwareAssetAction(token, snapshot, 'joycode-attach').ok
      ) {
        continue;
      }
      const payload =
        token !== undefined
          ? createJoyCodeAssetAttachmentPayload(
              { id: asset.id, kind: asset.kind, displayName: asset.displayName },
              token,
            )
          : {
              assetId: asset.id,
              kind: asset.kind,
              displayName: asset.displayName,
            };
      const added = onEditWithAi(payload);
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
      setStatus({
        error: libraryIdentityError ?? 'Unable to verify the asset library. Refresh and try again.',
      });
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

  const matchingSelectableKeys = useMemo(
    () =>
      visible
        .filter((item) => item.source?.root === undefined || item.source.root === libraryRoot)
        .map(assetLibraryItemKey),
    [libraryRoot, visible],
  );
  const allMatchingSelected =
    matchingSelectableKeys.length > 0 &&
    matchingSelectableKeys.every((key) => selectedAssetKeys.has(key));
  const selectedCount = useMemo(() => {
    if (selectedAssetKeys.size === 0) return 0;
    let count = 0;
    for (const item of visible) {
      if (
        (item.source?.root === undefined || item.source.root === libraryRoot) &&
        selectedAssetKeys.has(assetLibraryItemKey(item))
      ) {
        count += 1;
      }
    }
    return count;
  }, [libraryRoot, selectedAssetKeys, visible]);
  const outsideResultsCount = selectedAssetKeys.size - selectedCount;

  const categories3d = useMemo(() => {
    const counts = new Map<string, number>();
    for (const model of models3d) {
      counts.set(model.category, (counts.get(model.category) ?? 0) + 1);
    }
    return [...counts.entries()].sort((left, right) => right[1] - left[1]);
  }, [models3d]);

  const filteredModels3d = useMemo(() => {
    const searchTerms = deferredQuery
      .normalize('NFC')
      .trim()
      .toLocaleLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    const list = models3d.filter((model) => {
      if (category3d !== 'all' && model.category !== category3d) return false;
      if (searchTerms.length === 0) return true;
      const displayTitle = format3dModelDisplayTitle(model);
      const searchable =
        `${displayTitle} ${model.title} ${model.relativePath} ${model.category} ${model.subcategory ?? ''} ${model.pack ?? ''} ${model.source ?? ''} ${(model.tags ?? []).join(' ')}`
          .normalize('NFC')
          .toLocaleLowerCase();
      return searchTerms.every((term) => searchable.includes(term));
    });
    if (sort === 'size') return [...list].sort((a, b) => b.bytes - a.bytes);
    if (sort === 'tags')
      return [...list].sort(
        (a, b) =>
          a.category.localeCompare(b.category) ||
          format3dModelDisplayTitle(a).localeCompare(format3dModelDisplayTitle(b)),
      );
    return list;
  }, [category3d, deferredQuery, models3d, sort]);

  useEffect(() => {
    setPage3d(1);
  }, [category3d, deferredQuery, sort]);

  const handleAdd3dModel = useCallback(
    async (model: Library3dModelItem) => {
      if (!onAdd3dModelToTimeline || busy3dId !== undefined) return;
      setBusy3dId(model.id);
      setStatus(undefined);
      try {
        await onAdd3dModelToTimeline(model);
      } catch (error) {
        setStatus({
          error: `Failed to add 3D model "${format3dModelDisplayTitle(model)}": ${message(error)}`,
        });
      } finally {
        if (mountedRef.current) setBusy3dId(undefined);
      }
    },
    [busy3dId, onAdd3dModelToTimeline],
  );

  // The top level is intentionally media-specific. Collections below it are
  // driven by category-* tags, so future videos and audio inherit the same UI.
  const categoryTabs: readonly PanelTabSpec[] = useMemo(() => {
    const counts: Record<ConcreteAssetCategory, number> = {
      image: 0,
      video: 0,
      audio: 0,
      '3d': models3dLoadedRef.current ? models3d.length : models3dTotal,
    };
    for (const { asset } of sourceItems) {
      counts[asset.kind] += 1;
    }
    return categories.map((entry) => {
      const count = counts[entry.id];
      return {
        id: entry.id,
        label: entry.label,
        count,
        countLabel: formatCompactTabCount(count),
        icon: ASSET_CATEGORY_ICONS[entry.id],
        ariaLabel: `${entry.label}, ${count} ${count === 1 ? 'asset' : 'assets'}`,
        tooltip: `${entry.label}: ${count} ${count === 1 ? 'asset' : 'assets'}`,
      };
    });
  }, [models3d.length, models3dTotal, sourceItems]);

  return (
    <PanelShell
      title="Assets"
      iconUrl={panelTabIconUrl('media')}
      className="asset-library"
      tabs={categoryTabs}
      activeTab={category}
      onTabChange={(id) => {
        if (id !== category) {
          invalidateCloudResults();
        }
        const nextCategory = id as ConcreteAssetCategory;
        setCategory(nextCategory);
        setMediaCollection('browse');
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
              onClick={() => onOpenAssetSettings('folders')}
            >
              <FolderIcon />
            </button>
          )}
          <button
            type="button"
            className="icon-button"
            aria-label="Import media"
            title="Import media"
            disabled={importProgress !== undefined}
            onClick={openMediaFilePicker}
          >
            <ImportMediaIcon />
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
          {isDesktopHost() && (
            <button
              type="button"
              className="icon-button"
              aria-label="Cloud stock search"
              title="Search cloud stock (Pexels, Pixabay, Unsplash, Coverr)"
              aria-expanded={cloudOpen}
              aria-pressed={cloudOpen}
              data-active={cloudOpen ? 'true' : undefined}
              onClick={() => {
                const next = !cloudOpen;
                invalidateCloudResults();
                if (!next && preview?.derivativeId.startsWith('stock:')) {
                  clearPreview();
                }
                setCloudOpen(next);
              }}
            >
              <CloudSearchIcon />
            </button>
          )}
        </>
      }
    >
      <AgentPreviewBadge surface="Assets" />
      <div
        className={`asset-library-content${cloudOpen ? ' asset-library-content--cloud' : ''}${
          !cloudOpen &&
          ((category === '3d' && categories3d.length > 0) || mediaCollections.length > 2)
            ? ' asset-library-content--with-rail'
            : ''
        }`}
        ref={assetLibraryContentRef}
      >
        {!cloudOpen && category === '3d' && categories3d.length > 0 && (
          <nav
            className="asset-category-rail"
            role="tablist"
            aria-orientation="vertical"
            aria-label="3D model categories"
          >
            <button
              type="button"
              role="tab"
              aria-selected={category3d === 'all'}
              className={`asset-category-rail-btn${category3d === 'all' ? ' is-active' : ''}`}
              aria-label={`All 3D models (${models3d.length})`}
              title={`All 3D models (${models3d.length})`}
              onClick={() => setCategory3d('all')}
            >
              {renderCategoryRailIcon('all')}
            </button>
            {categories3d.map(([slug, count]) => {
              const label = format3dCategoryLabel(slug);
              return (
                <button
                  key={slug}
                  type="button"
                  role="tab"
                  aria-selected={category3d === slug}
                  className={`asset-category-rail-btn${category3d === slug ? ' is-active' : ''}`}
                  aria-label={`${label} (${count})`}
                  title={`${label} (${count})`}
                  onClick={() => setCategory3d(slug)}
                >
                  {renderCategoryRailIcon(slug)}
                </button>
              );
            })}
          </nav>
        )}
        {!cloudOpen && category !== '3d' && mediaCollections.length > 2 && (
          <nav
            className="asset-category-rail"
            role="tablist"
            aria-orientation="vertical"
            aria-label={`${category} categories`}
          >
            {mediaCollections.map((entry) => {
              const slug = entry.id === 'browse' ? 'browse' : entry.id.slice('category:'.length);
              const label = entry.id === 'browse' ? 'All' : entry.label;
              const selected = activeMediaCollection === entry.id;
              return (
                <button
                  key={entry.id}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  className={`asset-category-rail-btn${selected ? ' is-active' : ''}`}
                  aria-label={`${label} (${entry.count})`}
                  title={`${label} (${entry.count})`}
                  onClick={() => setMediaCollection(entry.id)}
                >
                  {renderCategoryRailIcon(slug)}
                </button>
              );
            })}
          </nav>
        )}
        <div
          className={`asset-library-main${dropActive ? ' is-file-drop-target' : ''}`}
          onDragOver={handleDropOver}
          onDragLeave={handleDropLeave}
          onDrop={(event) => void handleDrop(event)}
        >
          {cloudOpen && (
            <section className="asset-cloud-stock-bar" aria-label="Cloud stock search">
              <div className="asset-cloud-stock-input-row">
                <input
                  ref={cloudInputRef}
                  type="search"
                  dir="auto"
                  className="asset-cloud-stock-input"
                  value={cloudQuery}
                  onChange={(event) => {
                    const nextQuery = event.currentTarget.value;
                    invalidateCloudResults();
                    setCloudQuery(nextQuery);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault();
                      void runCloudSearch(cloudQuery, cloudProvider, cloudKind);
                    } else if (event.key === 'Escape') {
                      invalidateCloudResults();
                      setCloudOpen(false);
                      if (preview?.derivativeId.startsWith('stock:')) clearPreview();
                    }
                  }}
                  placeholder="Search Pixabay, Pexels, Coverr, Unsplash…"
                  aria-label="Search cloud stock query"
                />
                {cloudQuery.length > 0 && (
                  <button
                    type="button"
                    className="icon-button"
                    aria-label="Clear cloud stock search"
                    title="Clear search"
                    onClick={() => {
                      invalidateCloudResults();
                      setCloudQuery('');
                      cloudInputRef.current?.focus();
                    }}
                  >
                    <RefreshIcon />
                  </button>
                )}
                <button
                  type="button"
                  className="icon-button"
                  aria-label="Close cloud stock search"
                  title="Close cloud stock search"
                  onClick={() => {
                    invalidateCloudResults();
                    setCloudOpen(false);
                    if (preview?.derivativeId.startsWith('stock:')) clearPreview();
                  }}
                >
                  <CloseIcon />
                </button>
              </div>
              <div className="asset-cloud-stock-toolbar">
                <div className="asset-cloud-stock-pills" role="group" aria-label="Stock providers">
                  {(
                    [
                      { id: 'all', label: 'All' },
                      ...DESKTOP_STOCK_PROVIDERS.map((entry) => ({
                        id: entry.id,
                        label: entry.label,
                      })),
                    ] as const
                  ).map((pill) => (
                    <button
                      key={pill.id}
                      type="button"
                      className={`asset-cloud-stock-pill${cloudProvider === pill.id ? ' is-active' : ''}`}
                      aria-pressed={cloudProvider === pill.id}
                      onClick={() => {
                        if (pill.id === cloudProvider) return;
                        invalidateCloudResults();
                        setCloudProvider(pill.id);
                      }}
                    >
                      {pill.label}
                    </button>
                  ))}
                </div>
                {onOpenAssetSettings && (
                  <button
                    type="button"
                    className="asset-cloud-stock-keys-btn"
                    onClick={() => onOpenAssetSettings('stock')}
                  >
                    Keys
                  </button>
                )}
              </div>
              {cloudKind === undefined && (
                <p className="asset-cloud-stock-hint">
                  Cloud stock supports Images &amp; Video. Switch to Images or Video to search.
                </p>
              )}
              {cloudSearchError && (
                <p className="asset-cloud-stock-hint" role="alert">
                  {cloudSearchError}
                </p>
              )}
              {cloudErrors.length > 0 && (
                <p className="asset-cloud-stock-hint">
                  {cloudErrors.map((err) => `${err.provider}: ${err.message}`).join(' · ')}
                </p>
              )}
            </section>
          )}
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
          <input
            ref={fileInputRef}
            className="sr-only"
            type="file"
            multiple
            accept="video/*,audio/*,image/*"
            disabled={importProgress !== undefined}
            onChange={(event) => {
              const files = Array.from(event.currentTarget.files ?? []);
              event.currentTarget.value = '';
              importPickedFiles(files);
            }}
            aria-label="Media file"
            aria-hidden="true"
            tabIndex={-1}
          />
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
              <span className="asset-filter-chip">Sort: {sort}</span>
              <button
                type="button"
                className="asset-filter-summary-clear"
                onClick={() => {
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
                  {preview.derivativeId.startsWith('stock:')
                    ? 'Cloud stock preview'
                    : preview.source === 'library'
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
              ) : (
                <img
                  ref={previewMediaRef}
                  src={preview.url}
                  alt={`Verified derivative preview for ${preview.displayName}`}
                />
              )}
            </section>
          )}
          {cloudOpen ? (
            !stockBridgeAvailable || (cloudProvidersLoaded && !hasConfiguredCloudProvider) ? (
              <div className="asset-cloud-stock-empty">
                <p>
                  Add a free Pexels, Pixabay, Unsplash, or Coverr API key to search stock photos
                  &amp; footage
                </p>
                {onOpenAssetSettings && (
                  <button
                    type="button"
                    className="button-primary"
                    onClick={() => onOpenAssetSettings('stock')}
                  >
                    Configure API Keys
                  </button>
                )}
              </div>
            ) : cloudLoading && cloudItems.length === 0 ? (
              <div className="asset-cloud-stock-empty">
                <p role="status">Searching cloud stock…</p>
              </div>
            ) : cloudItems.length === 0 ? (
              <div className="asset-cloud-stock-empty">
                <p>
                  {cloudKind === undefined
                    ? 'Switch to Images or Video to search cloud stock.'
                    : cloudProvider === 'unsplash' && cloudKind === 'video'
                      ? 'Unsplash provides images only. Switch to Images or choose another provider.'
                      : cloudProvider === 'coverr' && cloudKind === 'image'
                        ? 'Coverr provides videos only. Switch to Video or choose another provider.'
                        : cloudQuery.trim().length > 0
                          ? 'No matching cloud stock assets found.'
                          : 'Enter keywords above to search Pexels, Pixabay, Unsplash, or Coverr.'}
                </p>
              </div>
            ) : (
              <ul className={`asset-grid asset-grid--${viewMode}`} aria-label="Cloud stock results">
                {cloudItems.map((item) => {
                  const busy = cloudBusyIds.has(item.id);
                  const providerMeta = DESKTOP_STOCK_PROVIDERS.find(
                    (entry) => entry.id === item.provider,
                  );
                  const providerLabel = providerMeta?.label ?? item.provider;
                  const safeHttpsUrl = (raw?: string): string | undefined =>
                    raw !== undefined && /^https:\/\//i.test(raw) ? raw : undefined;
                  const providerHref = safeHttpsUrl(item.sourceUrl) ?? providerMeta?.homeUrl;
                  const authorHref = safeHttpsUrl(item.authorUrl) ?? safeHttpsUrl(item.sourceUrl);
                  const resolutionLabel =
                    item.height >= 2160
                      ? '4K'
                      : item.height >= 1080
                        ? '1080p'
                        : item.height >= 720
                          ? '720p'
                          : `${item.width}×${item.height}`;
                  const durationLabel =
                    item.durationSec !== undefined && item.durationSec > 0
                      ? item.durationSec < 1
                        ? '< 0:01'
                        : `${Math.floor(item.durationSec / 60)}:${String(
                            Math.round(item.durationSec) % 60,
                          ).padStart(2, '0')}`
                      : undefined;
                  const badgeText =
                    durationLabel === undefined
                      ? resolutionLabel
                      : `${resolutionLabel} · ${durationLabel}`;
                  return (
                    <li
                      key={item.id}
                      className="asset-card asset-card--stock"
                      title={`${item.title} by ${item.author} (${providerLabel}, ${item.width}×${item.height})`}
                    >
                      <span className="asset-card-tick sr-only" aria-hidden="true" />
                      <div className="asset-card-media-wrap">
                        <div className="asset-card-media">
                          {item.provider === 'coverr' ? (
                            <StockThumbnail
                              key={`${item.thumbnailToken}:${item.thumbnailFallbackToken ?? ''}`}
                              src={buildStockPreviewUrl(item.thumbnailToken)}
                              fallbackSrc={
                                item.thumbnailFallbackToken
                                  ? buildStockPreviewUrl(item.thumbnailFallbackToken)
                                  : undefined
                              }
                              title={item.title}
                            />
                          ) : (
                            <img
                              src={buildStockPreviewUrl(item.thumbnailToken)}
                              alt={item.title}
                              loading="lazy"
                              draggable={false}
                            />
                          )}
                        </div>
                        <span className="asset-stock-provider-pill">{providerLabel}</span>
                        <span className="asset-stock-badge">{badgeText}</span>
                      </div>
                      <strong className="asset-card-name" dir="auto" title={item.title}>
                        {item.title}
                      </strong>
                      <span
                        className="asset-card-collection"
                        title={`${providerLabel} · ${item.author}`}
                      >
                        {providerHref !== undefined ? (
                          <a
                            className="asset-stock-attr-link"
                            href={providerHref}
                            target="_blank"
                            rel="noopener noreferrer"
                            onClick={(event) =>
                              openStockAttributionLink(event, item.provider, providerHref)
                            }
                          >
                            {providerLabel}
                          </a>
                        ) : (
                          providerLabel
                        )}
                        {' · '}
                        {authorHref !== undefined ? (
                          <a
                            className="asset-stock-attr-link"
                            href={authorHref}
                            target="_blank"
                            rel="noopener noreferrer"
                            onClick={(event) =>
                              openStockAttributionLink(event, item.provider, authorHref)
                            }
                          >
                            {item.author}
                          </a>
                        ) : (
                          item.author
                        )}
                      </span>
                      <span className="asset-card-meta">{badgeText}</span>
                      {cloudSavedIds.has(item.id) && (
                        <span className="asset-stock-saved" role="status">
                          Saved ✓
                        </span>
                      )}
                      <div className="asset-card-actions">
                        <button
                          type="button"
                          className="icon-button"
                          aria-label={`Preview ${item.title}`}
                          title="Preview"
                          disabled={busy}
                          onClick={(event) => {
                            event.stopPropagation();
                            previewStockItem(item);
                          }}
                        >
                          <PlayIcon />
                        </button>
                        <button
                          type="button"
                          className="icon-button"
                          aria-label={`Save ${item.title} to Asset Library`}
                          title="Save to Asset Library"
                          disabled={busy}
                          onClick={(event) => {
                            event.stopPropagation();
                            void saveStockItemToLibrary(item);
                          }}
                        >
                          <DownloadIcon />
                        </button>
                        <button
                          type="button"
                          className="icon-button asset-card-add"
                          aria-label={`Add ${item.title} to timeline`}
                          title="Add to Timeline"
                          disabled={busy}
                          onClick={(event) => {
                            event.stopPropagation();
                            void handleAddStockToTimeline(item);
                          }}
                        >
                          <PlusIcon />
                        </button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )
          ) : (
            selectedAssetKeys.size > 0 && (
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
            )
          )}
          {cloudOpen && cloudHasMore && (
            <button
              type="button"
              className="button-primary asset-cloud-load-more"
              disabled={cloudLoading}
              onClick={() => void runCloudSearch(cloudQuery, cloudProvider, cloudKind, true)}
            >
              {cloudLoading ? 'Loading more…' : 'Load more'}
            </button>
          )}
          {!cloudOpen && category === '3d' && (
            <div className="asset-3d-browser">
              {filteredModels3d.length === 0 ? (
                <div className="asset-library-empty">
                  <p>
                    {models3d.length === 0
                      ? 'No local 3D models found in your Asset Library.'
                      : 'No 3D models match the current search.'}
                  </p>
                </div>
              ) : (
                <div className="asset-3d-scroll">
                  <ul className={`asset-3d-grid asset-3d-grid--${viewMode}`} aria-label="3D models">
                    {filteredModels3d.slice(0, page3d * MODELS_3D_PAGE_SIZE).map((model) => (
                      <Asset3dModelCard
                        key={model.id}
                        model={model}
                        busy={busy3dId === model.id}
                        disabled={busy3dId === model.id || onAdd3dModelToTimeline === undefined}
                        onSelect={() => void handleAdd3dModel(model)}
                      />
                    ))}
                  </ul>
                  {filteredModels3d.length > page3d * MODELS_3D_PAGE_SIZE && (
                    <div className="asset-3d-load-more-wrap">
                      <button
                        type="button"
                        className="button-secondary asset-3d-load-more"
                        onClick={() => setPage3d((current) => current + 1)}
                      >
                        Load more ({filteredModels3d.length - page3d * MODELS_3D_PAGE_SIZE}{' '}
                        remaining)
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
          {!cloudOpen &&
            category !== '3d' &&
            (visible.length === 0 ? (
              <div className="asset-library-empty">
                {isDesktopHost() && typeof status === 'object' && status.catalogFailed ? (
                  // The status line is the shell's note now — do not print it twice.
                  <p>Failed to load media catalog.</p>
                ) : sourceItems.length === 0 ? (
                  // An empty library says one thing and offers one way out: drop a
                  // file here, or use the gold Import button.
                  <div className={`asset-library-drop-zone${dropActive ? ' is-drag-active' : ''}`}>
                    <p className="asset-library-drop-hint">Drop video, audio or images here</p>
                    <button
                      type="button"
                      className="button-primary"
                      onClick={openMediaFilePicker}
                      disabled={importProgress !== undefined}
                    >
                      <ImportMediaIcon />
                      <span>Import</span>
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
                        checked={allMatchingSelected}
                        aria-label={
                          allMatchingSelected
                            ? 'Clear matching selection'
                            : 'Select all matching assets'
                        }
                        onChange={() => {
                          setSelectedAssetKeys((current) => {
                            const next = new Set(current);
                            for (const key of matchingSelectableKeys) {
                              if (allMatchingSelected) next.delete(key);
                              else next.add(key);
                            }
                            return next;
                          });
                        }}
                      />
                    </label>
                    <span className="asset-list-header-thumb" />
                    <span className="asset-list-header-name">Name</span>
                    <span className="asset-list-header-size">Size</span>
                    <span className="asset-list-header-actions">Actions</span>
                  </div>
                )}
                <VirtualAssetGrid
                  items={visible}
                  viewMode={viewMode}
                  resetKey={JSON.stringify([
                    projectId,
                    libraryRoot,
                    category,
                    activeMediaCollection,
                    deferredQuery,
                    sort,
                    importRevealVersion,
                  ])}
                  renderItem={(item, index) => {
                    const { asset, derivatives } = item;
                    const itemKey = assetLibraryItemKey(item);
                    const isProjectAsset = item.source?.root === PROJECT_SOURCE_ROOT;
                    const matchedProjectAssetId = isProjectAsset
                      ? asset.id
                      : resolveMatchingProjectAssetId(projectAssets, asset);
                    const selected = selectedAssetKeys.has(itemKey);
                    const libraryWitness = item.source?.witness;
                    const durationUs = asset.descriptor.durationUs ?? 0;
                    const readOriginal = async (signal: AbortSignal) => {
                      signal.throwIfAborted();
                      if (
                        (isProjectAsset ||
                          (libraryWitness === undefined && matchedProjectAssetId !== undefined)) &&
                        loadProjectAssetBlob !== undefined
                      ) {
                        const projectBlob = await loadProjectAssetBlob(
                          matchedProjectAssetId ?? asset.id,
                          signal,
                        );
                        signal.throwIfAborted();
                        if (!projectBlob) throw new Error('Audio original unavailable');
                        return projectBlob;
                      }
                      const blob =
                        libraryWitness !== undefined
                          ? await readDesktopLibraryOriginal(libraryWitness, asset)
                          : await (await originalAssetCache).get(asset.id);
                      signal.throwIfAborted();
                      if (
                        !blob ||
                        blob.size !== asset.bytes ||
                        (libraryWitness === undefined &&
                          (await sha256OfBlob(blob, { signal })) !== asset.sha256)
                      )
                        throw new Error('Audio original unavailable');
                      signal.throwIfAborted();
                      return blob;
                    };
                    const audition: AuditionSource | undefined =
                      asset.kind !== 'audio'
                        ? undefined
                        : {
                            owner: auditionOwner,
                            key: JSON.stringify([
                              projectId,
                              itemKey,
                              libraryWitness,
                              asset.sha256,
                              asset.bytes,
                            ]),
                            ...(Number.isFinite(durationUs) && durationUs > 0
                              ? { duration: durationUs / 1_000_000 }
                              : {}),
                            readOriginal,
                            async resolve(signal) {
                              const blob = await readOriginal(signal);
                              signal.throwIfAborted();
                              const url = URL.createObjectURL(blob);
                              return { url, revoke: () => revokeDetachedObjectUrl(url) };
                            },
                          };
                    const isAdditional =
                      !isProjectAsset &&
                      item.source?.root !== undefined &&
                      item.source.root !== libraryRoot;
                    const canAdd =
                      onAddToTimeline !== undefined ||
                      (isAdditional &&
                        (onImportFilesToTimeline !== undefined ||
                          onResolveLibraryAssetForPlacement !== undefined));
                    const addLabel = isAdditional
                      ? `Add ${asset.displayName} from ${item.source?.root} to timeline`
                      : `Add ${asset.displayName} to timeline`;
                    const addCardAsset = () => {
                      if (!canAdd) return;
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
                    };
                    const detailHint = [
                      asset.kind,
                      asset.descriptor.mimeType,
                      formatBytes(asset.bytes),
                    ].join(' · ');
                    return (
                      <li
                        key={itemKey}
                        data-asset-id={asset.id}
                        data-asset-root={item.source?.root ?? ''}
                        data-asset-key={itemKey}
                        data-asset-index={index}
                        role="listitem"
                        aria-posinset={index + 1}
                        aria-setsize={visible.length}
                        tabIndex={0}
                        onContextMenu={(event) => {
                          if (isAdditional || isProjectAsset) return;
                          event.preventDefault();
                          event.stopPropagation();
                          menuAction.current = false;
                          const snapshot = activeCatalogSnapshotRef.current;
                          setAssetMenu({
                            item,
                            projectId,
                            context: catalogContext,
                            identity:
                              snapshot === undefined
                                ? undefined
                                : createAssetIdentityToken(item, snapshot),
                            x: event.clientX,
                            y: event.clientY,
                            opener:
                              event.target instanceof HTMLElement
                                ? event.target
                                : event.currentTarget,
                          });
                        }}
                        className={`asset-card${selected ? ' is-selected' : ''}`}
                        onPointerDown={(event) => {
                          if (isAdditional) return;
                          if (
                            (event.target as HTMLElement).closest(
                              '.asset-card-actions, input, label, [data-no-drag]',
                            ) !== null
                          )
                            return;
                          const snapshot = activeCatalogSnapshotRef.current;
                          const dragToken =
                            snapshot === undefined
                              ? undefined
                              : createAssetIdentityToken(item, snapshot);
                          const dragGuard =
                            dragToken === undefined
                              ? undefined
                              : createAsyncAssetActionGuard(
                                  dragToken,
                                  () => activeCatalogSnapshotRef.current,
                                );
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
                                : {
                                    librarySource: {
                                      witness: item.source.witness,
                                      asset,
                                      ...(dragToken?.root === undefined
                                        ? {}
                                        : { root: dragToken.root }),
                                      ...(dragToken === undefined
                                        ? {}
                                        : {
                                            itemKey: dragToken.itemKey,
                                            catalogGeneration: dragToken.catalogGeneration,
                                          }),
                                      ...(dragGuard === undefined
                                        ? {}
                                        : { isCurrent: () => dragGuard.isCurrent() }),
                                    },
                                  }),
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
                        onKeyDown={(event) => {
                          if (
                            !isAdditional &&
                            (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10'))
                          ) {
                            event.preventDefault();
                            event.stopPropagation();
                            const rect = event.currentTarget.getBoundingClientRect();
                            menuAction.current = false;
                            const snapshot = activeCatalogSnapshotRef.current;
                            setAssetMenu({
                              item,
                              projectId,
                              context: catalogContext,
                              identity:
                                snapshot === undefined
                                  ? undefined
                                  : createAssetIdentityToken(item, snapshot),
                              x: rect.left + 12,
                              y: rect.top + 12,
                              opener:
                                event.target instanceof HTMLElement
                                  ? event.target
                                  : event.currentTarget,
                            });
                            return;
                          }
                          if (!canAdd && audition && event.target === event.currentTarget) {
                            handleAuditionKey(event, audition);
                            return;
                          }
                          if (
                            canAdd &&
                            event.target === event.currentTarget &&
                            (event.key === 'Enter' || event.key === ' ')
                          ) {
                            event.preventDefault();
                            if (!event.repeat) addCardAsset();
                          }
                        }}
                        onMouseEnter={() => {
                          if (asset.kind === 'video') setHoveredVideoCardKey(itemKey);
                        }}
                        onMouseLeave={() => {
                          if (asset.kind === 'video') {
                            setHoveredVideoCardKey((prev) => (prev === itemKey ? null : prev));
                          }
                        }}
                        onClick={(event) => {
                          if (!canAdd) {
                            if ((event.target as HTMLElement).closest('button, input, label'))
                              return;
                            if (audition) libraryAudioAudition.toggle(audition);
                            else if (!isAdditional && asset.kind === 'video')
                              void openPreview(item);
                            return;
                          }
                          if (event.defaultPrevented || event.detail > 1) return;
                          const target = event.target as HTMLElement;
                          if (
                            target.closest(
                              'input, label, .asset-card-actions, .asset-card-audition-toggle, .asset-card-media-status',
                            )
                          )
                            return;
                          if (target.closest('button') && !target.closest('.asset-card-media'))
                            return;
                          addCardAsset();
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
                            disabled={isAdditional || isProjectAsset}
                            aria-label={`Select ${asset.displayName}`}
                            onChange={() => toggleSelected(itemKey)}
                          />
                        </label>
                        <div className="asset-card-media-wrap">
                          {audition !== undefined ? (
                            <AssetCardAudition
                              name={asset.displayName}
                              addLabel={canAdd ? addLabel : undefined}
                              assetId={asset.id}
                              source={audition}
                              libraryWitness={libraryWitness}
                              projectWitness={
                                libraryWitness === undefined
                                  ? getProjectWaveformWitness?.(asset.id)
                                  : undefined
                              }
                              rootId={item.source?.root ?? libraryRoot}
                              streamVersion={asset.sha256}
                            />
                          ) : isAdditional ? (
                            <button
                              type="button"
                              className="asset-card-media"
                              aria-label={addLabel}
                              disabled={!canAdd}
                            >
                              <span aria-hidden="true">{asset.kind}</span>
                            </button>
                          ) : (
                            <AssetCardMedia
                              asset={asset}
                              derivatives={derivatives}
                              projectId={projectId}
                              resolverPromise={resolver}
                              originalCachePromise={originalAssetCache}
                              libraryRoot={item.source?.root ?? libraryRoot}
                              {...(item.source?.witness
                                ? { libraryWitness: item.source.witness }
                                : {})}
                              projectWitness={
                                item.source?.witness === undefined
                                  ? getProjectWaveformWitness?.(asset.id)
                                  : undefined
                              }
                              {...(matchedProjectAssetId !== undefined &&
                              loadProjectAssetBlob !== undefined
                                ? {
                                    loadProjectAssetBlob,
                                    projectAssetBlobId: matchedProjectAssetId,
                                  }
                                : {})}
                              retryKey={mediaRetryKey}
                              hoverActive={
                                asset.kind === 'video' && hoveredVideoCardKey === itemKey
                              }
                              {...(canAdd
                                ? { addLabel }
                                : asset.kind === 'video'
                                  ? { onOpenDerivative: () => void openPreview(item) }
                                  : {})}
                            />
                          )}
                          {asset.kind === 'video' && (asset.descriptor.durationUs ?? 0) > 0 && (
                            <span className="asset-card-duration-pill" aria-hidden="true">
                              {(asset.descriptor.durationUs ?? 0) < 1_000_000
                                ? '< 0:01'
                                : `${Math.floor((asset.descriptor.durationUs ?? 0) / 60_000_000)}:${String(
                                    Math.round(
                                      ((asset.descriptor.durationUs ?? 0) / 1_000_000) % 60,
                                    ),
                                  ).padStart(2, '0')}`}
                            </span>
                          )}
                        </div>
                        <strong className="asset-card-name" dir="auto" title={asset.displayName}>
                          {asset.displayName}
                        </strong>
                        {isProjectAsset ? (
                          <span className="asset-card-source">Project</span>
                        ) : isAdditional ? (
                          <span className="asset-card-source" dir="auto" title={item.source?.root}>
                            {`Library: ${item.source?.root}`}
                          </span>
                        ) : null}
                        <span className="asset-card-meta">
                          <bdi>{formatBytes(asset.bytes)}</bdi>
                          {asset.descriptor.animation !== undefined ? ' · Animated' : ''}
                        </span>
                        <div className="asset-card-actions">
                          {shouldShowLocateOriginalButton({
                            kind: asset.kind,
                            isAdditional,
                            isProjectAsset,
                            hasLibraryWitness: item.source?.witness !== undefined,
                          }) && (
                            <AssetLocateOriginalButton
                              asset={asset}
                              originalCachePromise={originalAssetCache}
                              onRecover={(file) => void recoverOriginal(asset, file)}
                            />
                          )}
                        </div>
                      </li>
                    );
                  }}
                />
              </>
            ))}
        </div>
      </div>
      {assetMenu && (
        <TimelineContextMenu
          autoFocus
          menu={{
            x: assetMenu.x,
            y: assetMenu.y,
            items: [
              ...(assetMenu.item.asset.kind === 'video'
                ? [
                    {
                      label: 'Preview',
                      icon: PlayIcon,
                      action: () => {
                        menuAction.current = true;
                        if (
                          assetMenu.projectId !== projectId ||
                          assetMenu.context !== activeCatalogContextRef.current ||
                          (assetMenu.identity !== undefined &&
                            !validateAssetIdentity(
                              assetMenu.identity,
                              activeCatalogSnapshotRef.current,
                            ).ok)
                        )
                          return;
                        void openPreview(assetMenu.item, assetMenu.identity);
                      },
                    },
                  ]
                : []),
              ...(assetMenu.item.asset.kind === 'image' || assetMenu.item.asset.kind === 'video'
                ? [
                    {
                      label: 'Edit with AI',
                      icon: AiEffectIcon,
                      action: () => {
                        menuAction.current = true;
                        if (
                          assetMenu.projectId !== projectId ||
                          assetMenu.context !== activeCatalogContextRef.current ||
                          (assetMenu.identity !== undefined &&
                            !validateAssetIdentity(
                              assetMenu.identity,
                              activeCatalogSnapshotRef.current,
                            ).ok)
                        )
                          return;
                        editWithAi(assetMenu.item, assetMenu.identity);
                      },
                    },
                  ]
                : []),
              {
                label: 'Remove',
                icon: TrashIcon,
                action: () => {
                  menuAction.current = true;
                  if (
                    assetMenu.identity !== undefined &&
                    !validateAssetIdentity(assetMenu.identity, activeCatalogSnapshotRef.current).ok
                  )
                    return;
                  void deleteAsset(assetMenu.item);
                },
              },
            ],
          }}
          onClose={() => {
            const opener = assetMenu.opener;
            setAssetMenu(undefined);
            if (!menuAction.current && opener.isConnected) opener.focus();
          }}
        />
      )}
    </PanelShell>
  );
}

function Asset3dModelCard({
  model,
  busy,
  disabled,
  onSelect,
}: {
  readonly model: Library3dModelItem;
  readonly busy: boolean;
  readonly disabled: boolean;
  readonly onSelect: () => void;
}) {
  const cardRef = useRef<HTMLLIElement | null>(null);
  const [thumbUrl, setThumbUrl] = useState<string | null>(null);

  useEffect(() => {
    const node = cardRef.current;
    if (!node) return;
    let cancelled = false;
    let requested = false;

    const trigger = () => {
      if (requested || cancelled) return;
      requested = true;
      void import('./three-d-thumbnail-renderer.js')
        .then(({ request3dModelThumbnail }) => request3dModelThumbnail(model))
        .then((url) => {
          if (!cancelled && url !== null) setThumbUrl(url);
        })
        .catch(() => undefined);
    };

    if (typeof IntersectionObserver === 'undefined') {
      trigger();
      return () => {
        cancelled = true;
      };
    }

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          observer.disconnect();
          trigger();
        }
      },
      { rootMargin: '220px' },
    );
    observer.observe(node);
    return () => {
      cancelled = true;
      observer.disconnect();
    };
  }, [model]);

  const displayTitle = format3dModelDisplayTitle(model);

  return (
    <li ref={cardRef} className="asset-3d-card">
      <button
        type="button"
        className="asset-3d-card-btn"
        disabled={disabled}
        aria-label={`Add 3D model ${displayTitle} to timeline`}
        title={`${displayTitle} (${model.pack || model.category}) · ${formatBytes(model.bytes)} · ${model.license}`}
        onClick={onSelect}
      >
        <div className="asset-3d-thumb">
          {thumbUrl !== null ? (
            <img className="asset-3d-preview" src={thumbUrl} alt="" loading="lazy" />
          ) : (
            <CubeIcon />
          )}
          <span className="asset-3d-badge">{busy ? 'Adding…' : 'GLB'}</span>
        </div>
        <strong className="asset-3d-title" dir="auto">
          {displayTitle}
        </strong>
        <span className="asset-3d-meta">
          <span>{format3dCategoryLabel(model.subcategory || model.category)}</span>
          <bdi>{formatBytes(model.bytes)}</bdi>
        </span>
      </button>
    </li>
  );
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
        <FolderIcon />
      </button>
    </>
  );
}

let activeHoverVideoKey: string | null = null;
const hoverVideoListeners = new Map<string, Set<(active: boolean) => void>>();

function subscribeActiveHoverVideo(key: string, listener: (active: boolean) => void): () => void {
  let set = hoverVideoListeners.get(key);
  if (!set) {
    set = new Set();
    hoverVideoListeners.set(key, set);
  }
  set.add(listener);
  return () => {
    set?.delete(listener);
    if (set?.size === 0) hoverVideoListeners.delete(key);
    if (activeHoverVideoKey === key) activeHoverVideoKey = null;
  };
}

function claimActiveHoverVideo(key: string): void {
  if (activeHoverVideoKey === key) return;
  const previous = activeHoverVideoKey;
  activeHoverVideoKey = key;
  if (previous !== null) {
    hoverVideoListeners.get(previous)?.forEach((listener) => listener(false));
  }
}

function releaseActiveHoverVideo(key: string): void {
  if (activeHoverVideoKey === key) {
    activeHoverVideoKey = null;
  }
}

export function AssetCardMedia({
  asset,
  derivatives,
  projectId,
  resolverPromise,
  originalCachePromise,
  libraryRoot = '',
  libraryWitness,
  projectWitness,
  loadProjectAssetBlob,
  projectAssetBlobId,
  onOpenDerivative,
  addLabel,
  audioPlaying = false,
  retryKey = 0,
  hoverActive = false,
}: {
  readonly asset: BrowserAsset;
  readonly derivatives: readonly BrowserDerivative[];
  readonly projectId: string;
  readonly resolverPromise: Promise<AuthorizedDerivativeResolver>;
  readonly originalCachePromise: Promise<OpfsOriginalAssetCache>;
  /** In-memory source identity only; never rendered or persisted. */
  readonly libraryRoot?: string;
  readonly libraryWitness?: string;
  readonly projectWitness?: ProjectWaveformWitness | undefined;
  readonly loadProjectAssetBlob?:
    ((assetId: string, signal?: AbortSignal) => Promise<Blob | undefined>) | undefined;
  readonly projectAssetBlobId?: string | undefined;
  readonly onOpenDerivative?: () => void;
  readonly addLabel?: string;
  readonly audioPlaying?: boolean;
  /** Incremented by explicit refresh only. */
  readonly retryKey?: number;
  /** Controlled hover state from the enclosing video card so hovering anywhere on the tile plays inline. */
  readonly hoverActive?: boolean;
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

  const loadProjectAssetBlobRef = useRef(loadProjectAssetBlob);
  loadProjectAssetBlobRef.current = loadProjectAssetBlob;
  const hasProjectAssetBlobLoader = loadProjectAssetBlob !== undefined;
  const targetProjectAssetBlobId = projectAssetBlobId ?? asset.id;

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
    const abortController = new AbortController();
    setLoading(true);
    setUrl(undefined);
    setMimeType(undefined);
    setSource('none');
    void (async () => {
      const request = requestRef.current;
      const loadProjectBlob = loadProjectAssetBlobRef.current;
      if (
        loadProjectBlob !== undefined &&
        !(
          isDesktopHost() &&
          typeof request.asset.relativePath === 'string' &&
          request.asset.relativePath.length > 0
        )
      ) {
        const projectBlob = await loadProjectBlob(targetProjectAssetBlobId, abortController.signal);
        if (cancelled) return;
        if (projectBlob !== undefined) {
          const objectUrl = URL.createObjectURL(projectBlob);
          revoke = () => revokeDetachedObjectUrl(objectUrl);
          activeUrl = objectUrl;
          setUrl(objectUrl);
          setMimeType(previewMimeType(request.asset, projectBlob));
          setSource('opfs');
          setLoading(false);
          return;
        }
      }
      const [resolver, originalCache] = await Promise.all([resolverPromise, originalCachePromise]);
      const result = await resolveAssetThumb({
        asset: request.asset,
        derivatives: request.derivatives,
        projectId: request.projectId,
        resolver,
        originalCache,
        skipLibraryFallback: !tryLibrary,
        signal: abortController.signal,
        ...(loadProjectBlob !== undefined
          ? {
              loadProjectOriginal: (sig) => loadProjectBlob(targetProjectAssetBlobId, sig),
            }
          : {}),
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
      abortController.abort();
      const media =
        container?.querySelector<HTMLImageElement | HTMLVideoElement>('img, video') ?? null;
      if (activeUrl !== undefined) releaseMediaObjectUrl(media, activeUrl, revoke);
      else revoke();
    };
  }, [
    sourceKey,
    derivativeKey,
    resolverPromise,
    originalCachePromise,
    hasProjectAssetBlobLoader,
    targetProjectAssetBlobId,
    nearViewport,
    retryNonce,
  ]);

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

  const interactive = addLabel !== undefined || onOpenDerivative !== undefined;
  const previewLabel = audioPlaying
    ? `Stop preview of ${asset.displayName}`
    : `Preview ${asset.displayName}`;
  const handleMediaError = useCallback(() => {
    if (source !== 'library') return;
    setUrl(undefined);
    setSource('none');
    missingLibraryMediaCache.recordFailure(sourceKey, libraryAttemptId.current);
    setFailureVersion((version) => version + 1);
  }, [source, sourceKey]);
  const handleMediaLoaded = useCallback(() => {
    if (source !== 'library') return;
    missingLibraryMediaCache.clear(sourceKey);
    setFailureVersion((version) => version + 1);
  }, [source, sourceKey]);

  const normalizedMime = mimeType?.trim().toLowerCase();
  const isVideoStreamUrl =
    url !== undefined &&
    (normalizedMime?.startsWith('video/') === true ||
      (asset.kind === 'video' && normalizedMime?.startsWith('image/') !== true));
  const fallbackDesktopVideoUrl =
    asset.kind === 'video' &&
    isDesktopHost() &&
    source !== 'none' &&
    typeof asset.relativePath === 'string' &&
    asset.relativePath.length > 0 &&
    failureAttempts === undefined
      ? `${resolveDesktopAssetUrl(asset.relativePath)}?v=${encodeURIComponent(missingLibraryMediaCache.urlVersion(sourceKey))}`
      : undefined;
  const playableHoverVideoUrl = isVideoStreamUrl ? url : fallbackDesktopVideoUrl;
  const canHoverPlayVideo = playableHoverVideoUrl !== undefined;
  const useSerializedVideoPoster = useMemo(() => canExtractVideoPosterInEnvironment(), []);
  const [videoPosterUrl, setVideoPosterUrl] = useState<string | undefined>(() =>
    useSerializedVideoPoster && isVideoStreamUrl && url !== undefined
      ? sharedVideoPosterExtractor.getCachedPoster(url)
      : undefined,
  );
  const [posterFailed, setPosterFailed] = useState(false);
  const [localHoverPlaying, setLocalHoverPlaying] = useState(false);
  const hoverVideoRef = useRef<HTMLVideoElement | null>(null);
  const hoverSlotKey = `${sourceKey}:${asset.id}`;
  const hoverPlaying = Boolean(canHoverPlayVideo && (hoverActive || localHoverPlaying));

  useEffect(() => {
    setPosterFailed(false);
  }, [url, mimeType]);

  useEffect(() => {
    return subscribeActiveHoverVideo(hoverSlotKey, (isActive) => {
      if (!isActive) setLocalHoverPlaying(false);
    });
  }, [hoverSlotKey]);

  useEffect(() => {
    if (!hoverPlaying) return undefined;
    claimActiveHoverVideo(hoverSlotKey);
    const video = hoverVideoRef.current;
    if (!video) return undefined;
    if (
      playableHoverVideoUrl !== undefined &&
      video.getAttribute('src') !== playableHoverVideoUrl
    ) {
      video.setAttribute('src', playableHoverVideoUrl);
    }
    const startPlayback = () => {
      try {
        const maybePromise = video.play();
        if (maybePromise && typeof maybePromise.catch === 'function') {
          void maybePromise.catch(() => undefined);
        }
      } catch {
        // Ignore autoplay errors in non-media/jsdom environments.
      }
    };
    startPlayback();
    video.addEventListener('canplay', startPlayback, { once: true });
    return () => {
      video.removeEventListener('canplay', startPlayback);
      releaseActiveHoverVideo(hoverSlotKey);
      try {
        video.pause();
        if (!video.isConnected) {
          video.removeAttribute('src');
          video.load();
        }
      } catch {
        // Ignore teardown errors.
      }
    };
  }, [hoverPlaying, hoverSlotKey, playableHoverVideoUrl]);

  useEffect(() => {
    if (!useSerializedVideoPoster || !isVideoStreamUrl || url === undefined) {
      setVideoPosterUrl(undefined);
      return undefined;
    }
    const cached = sharedVideoPosterExtractor.getCachedPoster(url);
    if (cached !== undefined) {
      setVideoPosterUrl(cached);
      setPosterFailed(false);
      handleMediaLoaded();
      return undefined;
    }
    const controller = new AbortController();
    let active = true;
    void sharedVideoPosterExtractor.requestPoster(url, controller.signal).then((result) => {
      if (!active || controller.signal.aborted) return;
      if (result.status === 'ready') {
        setVideoPosterUrl(result.posterUrl);
        setPosterFailed(false);
        handleMediaLoaded();
      } else if (result.status === 'error') {
        setVideoPosterUrl(undefined);
        // Fall back to native <video preload="metadata"> instead of wiping `url`
        // so transient seek/canvas failures still render a frame; only a real
        // <video onError> records a missing library file.
        setPosterFailed(true);
      }
    });
    return () => {
      active = false;
      controller.abort();
    };
  }, [useSerializedVideoPoster, isVideoStreamUrl, url, handleMediaLoaded]);

  const videoCrossOrigin =
    url !== undefined && !/^(?:blob|data):/i.test(url) ? ('anonymous' as const) : undefined;
  const hoverVideoCrossOrigin =
    playableHoverVideoUrl !== undefined && !/^(?:blob|data):/i.test(playableHoverVideoUrl)
      ? ('anonymous' as const)
      : undefined;

  return (
    <>
      <button
        ref={mediaRef}
        type="button"
        className={`asset-card-media asset-card-media--${asset.kind}${loading ? ' is-loading' : ''}${hoverPlaying ? ' is-hover-playing' : ''}`}
        aria-label={
          addLabel ??
          (interactive ? previewLabel : `${asset.kind} preview for ${asset.displayName}`)
        }
        disabled={!interactive}
        onClick={() => {
          if (!addLabel) onOpenDerivative?.();
        }}
        onMouseEnter={() => {
          if (!canHoverPlayVideo) return;
          claimActiveHoverVideo(hoverSlotKey);
          setLocalHoverPlaying(true);
        }}
        onMouseLeave={() => {
          if (!localHoverPlaying) return;
          releaseActiveHoverVideo(hoverSlotKey);
          setLocalHoverPlaying(false);
        }}
        data-source={source}
        data-hover-playing={hoverPlaying ? 'true' : undefined}
      >
        {asset.kind === 'audio' ? (
          projectWitness ? (
            <ProjectWaveform
              projectId={projectWitness.source.projectId}
              projectAssetId={projectWitness.source.projectAssetId}
              revision={projectWitness.source.revision}
              expectedHash={projectWitness.expectedHash}
              expectedBytes={projectWitness.expectedBytes}
              streamVersion={asset.sha256}
              playing={audioPlaying}
            />
          ) : libraryWitness ? (
            <LibraryWaveform
              libraryWitness={libraryWitness}
              rootId={libraryRoot}
              streamVersion={asset.sha256}
              assetId={asset.id}
              playing={audioPlaying}
            />
          ) : (
            <span className="asset-card-placeholder" aria-hidden="true">
              <AudioIcon />
            </span>
          )
        ) : hoverPlaying && playableHoverVideoUrl !== undefined ? (
          <video
            ref={hoverVideoRef}
            className="asset-card-hover-video"
            src={playableHoverVideoUrl}
            poster={
              videoPosterUrl ?? (normalizedMime?.startsWith('image/') === true ? url : undefined)
            }
            crossOrigin={hoverVideoCrossOrigin}
            autoPlay
            muted
            loop
            playsInline
            preload="auto"
            onError={source === 'library' ? handleMediaError : undefined}
            onLoadedData={source === 'library' ? handleMediaLoaded : undefined}
          />
        ) : isVideoStreamUrl ? (
          useSerializedVideoPoster && !posterFailed ? (
            videoPosterUrl !== undefined ? (
              <img
                src={videoPosterUrl}
                alt=""
                decoding="async"
                data-video-poster="true"
                onError={() => {
                  if (url !== undefined) sharedVideoPosterExtractor.evict(url);
                  setVideoPosterUrl(undefined);
                  setPosterFailed(true);
                }}
              />
            ) : (
              <span className="asset-card-placeholder" aria-hidden="true">
                <PlayIcon />
              </span>
            )
          ) : (
            <video
              src={url}
              crossOrigin={videoCrossOrigin}
              muted
              playsInline
              preload="metadata"
              onError={handleMediaError}
              onLoadedData={handleMediaLoaded}
            />
          )
        ) : url !== undefined && normalizedMime?.startsWith('image/') === true ? (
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

export function shouldShowLocateOriginalButton(input: {
  readonly kind: string;
  readonly isAdditional: boolean;
  readonly isProjectAsset: boolean;
  readonly hasLibraryWitness: boolean;
}): boolean {
  return (
    input.kind === 'video' &&
    !input.isAdditional &&
    !input.isProjectAsset &&
    !input.hasLibraryWitness
  );
}
