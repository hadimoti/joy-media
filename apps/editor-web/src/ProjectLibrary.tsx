import { WindowControls } from './WindowControls.js';
import './designer-ui-polish.css';
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import type { BrowserKeyValueStore } from '@joy-media/project-persistence';
import {
  listCatalogProjects,
  listTrashedCatalogProjects,
  restoreCatalogProject,
  trashCatalogProject,
  type ProjectCatalogEntry,
} from './project-catalog.js';
import { isProjectHeadProjectId, readDesktopProjectLifecycle } from './project-head-client.js';
import { usePopupManager } from './popup-manager.js';
import { promptDialog } from './app-dialogs.js';
import { POPUP_IDS } from './popup-ids.js';
import {
  loadEditorUiPreferences,
  saveEditorUiPreferences,
  type EditorUiPreferencesV2,
} from './ui-preferences.js';
import {
  AspectRatioIcon,
  CheckIcon,
  CloseIcon,
  DuplicateIcon,
  EditIcon,
  FolderIcon,
  FolderPlusIcon,
  GridLargeIcon,
  ListIcon,
  MoreVerticalIcon,
  OpenFileIcon,
  PlusLargeIcon,
  TrashIcon,
  WarningIcon,
} from './icons.js';
import { JOY_MEDIA_NAME } from './product-identity.js';
import { projectCardView } from './project-card.js';
import {
  CUSTOM_CANVAS_MAX_SIDE,
  CUSTOM_CANVAS_MIN_SIDE,
  CUSTOM_DEFAULT_CANVAS,
  DEFAULT_NEW_PROJECT_FORMAT_ID,
  NEW_PROJECT_FORMATS,
  newProjectPresetLabel,
  newProjectSpecFor,
  type NewProjectFormatId,
  type NewProjectSpec,
} from './new-project-format.js';

type ProjectOperationResult = void | ProjectCatalogEntry;
import {
  pickProjectCreationLocation,
  pickSavedFolderProjectId,
  PROJECT_DIRECTORY_PICKER_CHANNEL,
  type ProjectCreationLocation,
} from './project-directory-picker.js';

type ProjectAction = 'rename' | 'duplicate' | 'trash' | 'restore' | 'purge';
type DialogState =
  | {
      readonly kind: 'rename' | 'duplicate';
      readonly entry: ProjectCatalogEntry;
      readonly title: string;
    }
  | { readonly kind: 'trash' | 'purge'; readonly entry: ProjectCatalogEntry };

export function ProjectLibrary({
  storage,
  onOpen,
  onOpenSaved,
  onCreate,
  pendingFolderCreate,
  onRetryFolderCreate,
  folderCreateBusy = false,
  onRename,
  onDuplicate,
  onTrash,
  onRestore,
  onPurge,
}: {
  readonly storage: BrowserKeyValueStore;
  readonly onOpen: (
    entry: ProjectCatalogEntry,
  ) =>
    | void
    | 'opened'
    | 'unavailable'
    | 'draft-blocked'
    | Promise<void | 'opened' | 'unavailable' | 'draft-blocked'>;
  readonly onOpenSaved?: (projectId: string, signal: AbortSignal) => Promise<void>;
  readonly onCreate: (
    title: string,
    spec: NewProjectSpec,
    locationToken?: string,
  ) => void | Promise<void>;
  readonly pendingFolderCreate?: {
    readonly title: string;
    readonly projectId: string | undefined;
    readonly message: string;
  };
  readonly onRetryFolderCreate?: () => Promise<void>;
  readonly folderCreateBusy?: boolean;
  readonly onRename: (
    entry: ProjectCatalogEntry,
    title: string,
  ) => ProjectOperationResult | Promise<ProjectOperationResult>;
  readonly onDuplicate: (
    entry: ProjectCatalogEntry,
    title: string,
  ) => ProjectOperationResult | Promise<ProjectOperationResult>;
  readonly onTrash: (entry: ProjectCatalogEntry) => void | Promise<void>;
  readonly onRestore: (entry: ProjectCatalogEntry) => void | Promise<void>;
  readonly onPurge: (entry: ProjectCatalogEntry) => void | Promise<void>;
}) {
  const [catalogRevision, setTick] = useState(0);
  const lifecycleMutationEpoch = useRef(0);
  const pendingLifecycleProjects = useRef(new Set<string>());
  const [lifecycleRefreshCycle, setLifecycleRefreshCycle] = useState(0);
  const [draftTitle, setDraftTitle] = useState('');
  const [creating, setCreating] = useState(false);
  const [submittingCreate, setSubmittingCreate] = useState(false);
  const createSubmittingRef = useRef(false);
  const createOwner = useRef(false);
  useEffect(() => {
    createOwner.current = true;
    return () => {
      createOwner.current = false;
    };
  }, []);
  const supportsDirectoryPicker =
    window.joyDesktop?.channels?.includes(PROJECT_DIRECTORY_PICKER_CHANNEL) === true;
  const [location, setLocation] = useState<ProjectCreationLocation>();
  const [choosingLocation, setChoosingLocation] = useState(false);
  const choosingLocationRef = useRef(false);
  const creationBusy = submittingCreate || folderCreateBusy || choosingLocation;
  const [openingSaved, setOpeningSaved] = useState(false);
  const openSavedRequest = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => openSavedRequest.current?.abort(), []);
  useEffect(() => {
    const bridge = window.joyDesktop;
    if (!bridge?.channels?.includes('desktop.media.project.lifecycle.get')) return;
    let active = true;
    const epoch = lifecycleMutationEpoch.current;
    void (async () => {
      let changed = false;
      const entries = [...listCatalogProjects(storage), ...listTrashedCatalogProjects(storage)];
      const candidates = entries.filter(
        (entry) =>
          isProjectHeadProjectId(entry.id) && !pendingLifecycleProjects.current.has(entry.id),
      );
      const concurrency = Math.min(8, candidates.length);
      let nextIndex = 0;
      await Promise.all(
        Array.from({ length: concurrency }, async () => {
          while (nextIndex < candidates.length) {
            const entry = candidates[nextIndex++]!;
            if (!active || lifecycleMutationEpoch.current !== epoch) return;
            const state = await readDesktopProjectLifecycle(bridge, entry.id);
            if (!active || lifecycleMutationEpoch.current !== epoch) return;
            // Another row may have completed and triggered this pass while this
            // project still has an in-flight operation based on an older snapshot.
            if (pendingLifecycleProjects.current.has(entry.id)) continue;
            if (state.kind !== 'found') continue;
            if (state.state === 'trashed' && entry.trashedAt === undefined) {
              trashCatalogProject(storage, entry.id);
              changed = true;
            } else if (state.state === 'active' && entry.trashedAt !== undefined) {
              restoreCatalogProject(storage, entry.id);
              changed = true;
            }
          }
        }),
      );
      if (active && changed) setTick((tick) => tick + 1);
    })();
    return () => {
      active = false;
    };
  }, [lifecycleRefreshCycle, storage]);
  const [createError, setCreateError] = useState<string | undefined>(undefined);
  const [formatId, setFormatId] = useState<NewProjectFormatId>(DEFAULT_NEW_PROJECT_FORMAT_ID);
  const [customWidth, setCustomWidth] = useState(String(CUSTOM_DEFAULT_CANVAS.width));
  const [customHeight, setCustomHeight] = useState(String(CUSTOM_DEFAULT_CANVAS.height));
  const [showTrash, setShowTrash] = useState(false);
  const initialUiPreferences = useRef(loadEditorUiPreferences(storage));
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<EditorUiPreferencesV2['projectLibrary']['sort']>(
    initialUiPreferences.current.projectLibrary.sort,
  );
  const [view, setView] = useState<EditorUiPreferencesV2['projectLibrary']['view']>(
    initialUiPreferences.current.projectLibrary.view,
  );
  const [menuEntryId, setMenuEntryId] = useState<string | null>(null);
  // The project action menu is one popup among the app's popups (OB-18).
  const popups = usePopupManager();
  const { open: openPopup, close: closePopup } = popups;
  // The menu is the popup's root: unmounting it while open clears the manager's open id.
  const registerProjectMenuRoot = popups.registerRoot(POPUP_IDS.projectMenu);
  const menuProjectId = popups.openId === POPUP_IDS.projectMenu ? menuEntryId : null;
  const [menuPosition, setMenuPosition] = useState({ top: 0, left: 0 });
  const [dialog, setDialog] = useState<DialogState | undefined>(undefined);
  const [busyProjectId, setBusyProjectId] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ kind: 'success' | 'error'; text: string }>();
  const [highlightProjectId, setHighlightProjectId] = useState<string | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const triggerRefs = useRef(new Map<string, HTMLButtonElement>());
  const activeProjects = useMemo(
    () => listCatalogProjects(storage),
    // catalogRevision invalidates localStorage reads after every catalog mutation.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [storage, catalogRevision],
  );
  const trashedProjects = useMemo(
    () => listTrashedCatalogProjects(storage),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [storage, catalogRevision],
  );
  const trashedCount = trashedProjects.length;
  const projectCount = activeProjects.length;
  const projects = (showTrash ? trashedProjects : activeProjects)
    .filter((entry) => {
      const normalized = query.trim().toLocaleLowerCase();
      return normalized.length === 0 || entry.title.toLocaleLowerCase().includes(normalized);
    })
    .sort((left, right) => {
      if (showTrash) {
        return (right.trashedAt ?? '').localeCompare(left.trashedAt ?? '');
      }
      if (sort === 'name-asc') return left.title.localeCompare(right.title);
      if (sort === 'name-desc') return right.title.localeCompare(left.title);
      if (sort === 'created-desc') return right.createdAt.localeCompare(left.createdAt);
      return right.updatedAt.localeCompare(left.updatedAt);
    });

  useEffect(() => {
    const current = loadEditorUiPreferences(storage);
    saveEditorUiPreferences(storage, {
      ...current,
      projectLibrary: { view, sort },
    });
  }, [sort, storage, view]);

  async function chooseSavedProject(browse = false): Promise<void> {
    if (onOpenSaved === undefined || openSavedRequest.current !== undefined) return;
    const controller = new AbortController();
    openSavedRequest.current = controller;
    setOpeningSaved(true);
    setNotice(undefined);
    try {
      const projectId = browse
        ? await pickSavedFolderProjectId()
        : await promptDialog({
            title: 'Open saved project',
            message: 'Project ID',
            confirmLabel: 'Open',
          });
      if (typeof projectId === 'string' && !controller.signal.aborted)
        await onOpenSaved(projectId.trim(), controller.signal);
    } catch (error) {
      if (!controller.signal.aborted)
        setNotice({
          kind: 'error',
          text: error instanceof Error ? error.message : 'The saved project could not be opened.',
        });
    } finally {
      openSavedRequest.current = undefined;
      if (!controller.signal.aborted) setOpeningSaved(false);
    }
  }

  const closeMenu = useCallback(
    (restoreFocus: boolean) => {
      const projectId = menuProjectId;
      setMenuEntryId(null);
      closePopup(POPUP_IDS.projectMenu, { restoreFocus: false });
      if (restoreFocus && projectId !== null) {
        window.setTimeout(() => triggerRefs.current.get(projectId)?.focus(), 0);
      }
    },
    [closePopup, menuProjectId],
  );

  useEffect(() => {
    if (menuProjectId === null) return;
    const trigger = triggerRefs.current.get(menuProjectId);
    if (trigger === undefined) return;
    const menuWidth = 184;
    const menuHeight = showTrash ? 96 : 144;
    const rect = trigger.getBoundingClientRect();
    setMenuPosition({
      left: Math.max(8, Math.min(rect.right - menuWidth, window.innerWidth - menuWidth - 8)),
      top: Math.max(8, Math.min(rect.bottom + 4, window.innerHeight - menuHeight - 8)),
    });
    const reposition = () => {
      const next = trigger.getBoundingClientRect();
      setMenuPosition({
        left: Math.max(8, Math.min(next.right - menuWidth, window.innerWidth - menuWidth - 8)),
        top: Math.max(8, Math.min(next.bottom + 4, window.innerHeight - menuHeight - 8)),
      });
    };
    window.addEventListener('resize', reposition);
    window.addEventListener('scroll', reposition, true);
    return () => {
      window.removeEventListener('resize', reposition);
      window.removeEventListener('scroll', reposition, true);
    };
  }, [menuProjectId, showTrash]);

  useEffect(() => {
    if (menuProjectId === null) return;
    const first = menuRef.current?.querySelector<HTMLButtonElement>('button');
    first?.focus();
    const closeOnOutside = (event: PointerEvent) => {
      const target = event.target as Node;
      const trigger = triggerRefs.current.get(menuProjectId);
      if (menuRef.current?.contains(target) || trigger?.contains(target)) return;
      closeMenu(false);
    };
    const handleKeys = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeMenu(true);
        return;
      }
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
      const buttons = [...(menuRef.current?.querySelectorAll<HTMLButtonElement>('button') ?? [])];
      if (buttons.length === 0) return;
      event.preventDefault();
      const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
      const delta = event.key === 'ArrowDown' ? 1 : -1;
      buttons[(current + delta + buttons.length) % buttons.length]?.focus();
    };
    document.addEventListener('pointerdown', closeOnOutside);
    document.addEventListener('keydown', handleKeys);
    return () => {
      document.removeEventListener('pointerdown', closeOnOutside);
      document.removeEventListener('keydown', handleKeys);
    };
  }, [closeMenu, menuProjectId]);

  const runOperation = async (
    entry: ProjectCatalogEntry,
    action: ProjectAction,
    operation: () => ProjectOperationResult | Promise<ProjectOperationResult>,
  ): Promise<ProjectOperationResult | undefined> => {
    const lifecycleAction = action === 'trash' || action === 'restore' || action === 'purge';
    if (lifecycleAction) {
      if (pendingLifecycleProjects.current.has(entry.id)) return undefined;
      lifecycleMutationEpoch.current += 1;
      pendingLifecycleProjects.current.add(entry.id);
    }
    setBusyProjectId(entry.id);
    setNotice(undefined);
    try {
      const result = await operation();
      setTick((value) => value + 1);
      if (
        action === 'duplicate' &&
        result !== undefined &&
        typeof result === 'object' &&
        'id' in result
      ) {
        setHighlightProjectId(result.id);
        window.setTimeout(() => setHighlightProjectId(null), 1800);
      }
      const labels: Record<ProjectAction, string> = {
        rename: 'Project renamed.',
        duplicate: 'Project duplicated.',
        trash: 'Project moved to Trash.',
        restore: 'Project restored.',
        purge: 'Project permanently deleted.',
      };
      setNotice({ kind: 'success', text: labels[action] });
      return result;
    } catch (error) {
      setNotice({
        kind: 'error',
        text: error instanceof Error ? error.message : 'Project action failed. Try again.',
      });
      return undefined;
    } finally {
      setBusyProjectId(null);
      if (lifecycleAction) {
        // Reject in-flight responses before releasing ownership, even when
        // their continuations run before React cleans up the prior effect.
        lifecycleMutationEpoch.current += 1;
        pendingLifecycleProjects.current.delete(entry.id);
        setLifecycleRefreshCycle((cycle) => cycle + 1);
      }
    }
  };

  const chooseProjectLocation = async () => {
    if (choosingLocationRef.current || creationBusy) return;
    choosingLocationRef.current = true;
    setChoosingLocation(true);
    setCreateError(undefined);
    try {
      const chosen = await pickProjectCreationLocation();
      if (createOwner.current && chosen !== undefined) setLocation(chosen);
    } catch (error) {
      if (createOwner.current)
        setCreateError(
          error instanceof Error ? error.message : 'Could not select the project location.',
        );
    } finally {
      choosingLocationRef.current = false;
      if (createOwner.current) setChoosingLocation(false);
    }
  };

  const resetCreateForm = () => {
    setCreating(false);
    setLocation(undefined);
    setDraftTitle('');
    setCreateError(undefined);
    setFormatId(DEFAULT_NEW_PROJECT_FORMAT_ID);
    setCustomWidth(String(CUSTOM_DEFAULT_CANVAS.width));
    setCustomHeight(String(CUSTOM_DEFAULT_CANVAS.height));
  };

  const runCreate = async (action: () => void | Promise<void>) => {
    if (createSubmittingRef.current || folderCreateBusy) return;
    createSubmittingRef.current = true;
    setSubmittingCreate(true);
    setCreateError(undefined);
    try {
      await action();
      if (createOwner.current) {
        resetCreateForm();
        setTick((tick) => tick + 1);
      }
    } catch (error) {
      if (createOwner.current)
        setCreateError(error instanceof Error ? error.message : 'Project creation failed.');
    } finally {
      createSubmittingRef.current = false;
      if (createOwner.current) setSubmittingCreate(false);
    }
  };
  const submitCreate = () => {
    if (creationBusy || pendingFolderCreate !== undefined) return;
    const spec = newProjectSpecFor(formatId, customWidth, customHeight);
    if ('error' in spec) {
      setCreateError(spec.error);
      return;
    }
    const title = draftTitle.trim();
    if (title.length === 0) {
      setCreateError('Enter a project name before creating it.');
      return;
    }
    void runCreate(() =>
      location === undefined ? onCreate(title, spec) : onCreate(title, spec, location.token),
    );
  };

  const startCreate = () => {
    if (creationBusy || pendingFolderCreate !== undefined) return;
    setCreateError(undefined);
    setCreating(true);
  };

  const now = new Date();

  const openMenu = (entry: ProjectCatalogEntry, trigger: HTMLButtonElement) => {
    triggerRefs.current.set(entry.id, trigger);
    setMenuEntryId(entry.id);
    openPopup(POPUP_IDS.projectMenu, trigger);
  };

  const menuEntry =
    menuProjectId === null ? undefined : projects.find(({ id }) => id === menuProjectId);

  return (
    <div className="project-library">
      <header className="project-library-header">
        <div className="project-library-brand app-brand">
          <img
            className="app-brand-logo"
            src="/assets/JoyCodeNew_32x32.png"
            alt=""
            width={26}
            height={26}
            decoding="async"
          />
          <strong>{JOY_MEDIA_NAME}</strong>
        </div>
        <div className="project-library-header-actions">
          <div className="project-library-tabs" role="group" aria-label="Project library">
            <button
              type="button"
              aria-pressed={!showTrash}
              aria-label={`Projects (${projectCount})`}
              title={`Projects (${projectCount})`}
              className={!showTrash ? 'is-active' : undefined}
              onClick={() => {
                setShowTrash(false);
                setMenuEntryId(null);
                closePopup(POPUP_IDS.projectMenu, { restoreFocus: false });
                setNotice(undefined);
              }}
            >
              <FolderIcon />
              <span className="project-library-tab-count" aria-hidden="true">
                {projectCount}
              </span>
            </button>
            <button
              type="button"
              aria-pressed={showTrash}
              aria-label={`Trash (${trashedCount})`}
              title={`Trash (${trashedCount})`}
              className={showTrash ? 'is-active' : undefined}
              onClick={() => {
                setShowTrash((active) => !active);
                setMenuEntryId(null);
                closePopup(POPUP_IDS.projectMenu, { restoreFocus: false });
                setNotice(undefined);
              }}
            >
              <TrashIcon />
              <span className="project-library-tab-count" aria-hidden="true">
                {trashedCount}
              </span>
            </button>
          </div>
          <WindowControls />
        </div>
      </header>

      <div className="project-library-shell">
        <div className="project-library-surface">
          <div className="project-library-scroll">
            <main className="project-library-main">
              <div className="project-library-intro">
                <h1 className="project-library-heading">
                  <span className="project-library-heading-icon" aria-hidden="true">
                    {showTrash ? <TrashIcon /> : <FolderIcon />}
                  </span>
                  <span>{showTrash ? 'Trash' : 'Projects'}</span>
                </h1>
                <p>
                  {showTrash
                    ? 'Restore a project or permanently remove it.'
                    : 'Open a recent project or create a new one to enter the editor.'}
                </p>
              </div>

              {notice !== undefined && (
                <p className={`project-library-notice is-${notice.kind}`} role="status">
                  {notice.text}
                </p>
              )}

              {!showTrash && (
                <div className="project-library-toolbar" role="search">
                  <label className="project-library-search">
                    <span className="sr-only">Search projects</span>
                    <input
                      value={query}
                      placeholder="Search projects"
                      onChange={(event) => setQuery(event.currentTarget.value)}
                    />
                  </label>
                  <label className="project-library-sort">
                    <span className="sr-only">Sort projects</span>
                    <select
                      aria-label="Sort projects"
                      value={sort}
                      onChange={(event) =>
                        setSort(
                          event.currentTarget
                            .value as EditorUiPreferencesV2['projectLibrary']['sort'],
                        )
                      }
                    >
                      <option value="updated-desc">Recently updated</option>
                      <option value="created-desc">Recently created</option>
                      <option value="name-asc">Name A–Z</option>
                      <option value="name-desc">Name Z–A</option>
                    </select>
                  </label>
                  <div className="project-library-view" role="group" aria-label="Project view">
                    <button
                      type="button"
                      aria-label="Grid view"
                      title="Grid view"
                      aria-pressed={view === 'grid'}
                      onClick={() => setView('grid')}
                    >
                      <GridLargeIcon />
                    </button>
                    <button
                      type="button"
                      aria-label="List view"
                      title="List view"
                      aria-pressed={view === 'list'}
                      onClick={() => setView('list')}
                    >
                      <ListIcon />
                    </button>
                  </div>
                </div>
              )}

              <div
                data-testid="folder-create-status"
                role="status"
                className={
                  !showTrash && pendingFolderCreate !== undefined && creationBusy
                    ? 'project-library-notice'
                    : undefined
                }
              >
                {!showTrash && pendingFolderCreate !== undefined && creationBusy && (
                  <>
                    <strong>Creating project…</strong>
                    <p>{pendingFolderCreate.title}</p>
                  </>
                )}
              </div>
              {!showTrash && pendingFolderCreate !== undefined && !creationBusy && (
                <div className="project-library-notice is-error" role="alert">
                  <strong>{pendingFolderCreate.title}</strong>
                  <p>{pendingFolderCreate.message}</p>
                  {pendingFolderCreate.projectId !== undefined && (
                    <p>Project ID: {pendingFolderCreate.projectId}</p>
                  )}
                  {createError !== undefined && createError !== pendingFolderCreate.message && (
                    <p>{createError}</p>
                  )}
                  {onRetryFolderCreate !== undefined && (
                    <button
                      type="button"
                      disabled={creationBusy}
                      onClick={() => {
                        void runCreate(onRetryFolderCreate);
                      }}
                    >
                      Retry pending project creation
                    </button>
                  )}
                </div>
              )}
              {projects.length === 0 && (
                <div className="project-library-empty" role="status">
                  <strong>{showTrash ? 'Trash is empty' : 'No projects yet'}</strong>
                  <span>
                    {showTrash
                      ? 'Deleted projects will stay here until you remove them permanently.'
                      : 'Create a project to get started.'}
                  </span>
                </div>
              )}
              {(projects.length > 0 || !showTrash) && (
                <ul
                  className={`project-library-grid${view === 'list' ? ' is-list' : ''}`}
                  style={
                    view === 'list'
                      ? ({
                          '--project-library-action-cols': String(
                            showTrash
                              ? 1
                              : 1 +
                                  (onOpenSaved !== undefined ? 1 : 0) +
                                  (onOpenSaved !== undefined && supportsDirectoryPicker ? 1 : 0),
                          ),
                        } as CSSProperties)
                      : undefined
                  }
                >
                  {!showTrash && (
                    <li className="project-library-action-item">
                      <button
                        type="button"
                        className="project-library-new-tile"
                        aria-label="New project"
                        data-guide="New project"
                        disabled={creationBusy || pendingFolderCreate !== undefined}
                        onClick={startCreate}
                      >
                        <PlusLargeIcon />
                        <span>New project</span>
                      </button>
                    </li>
                  )}
                  {!showTrash && onOpenSaved !== undefined && supportsDirectoryPicker && (
                    <li className="project-library-action-item">
                      <button
                        type="button"
                        className="project-library-new-tile"
                        disabled={openingSaved || creationBusy}
                        onClick={() => void chooseSavedProject(true)}
                      >
                        <FolderIcon />
                        <span>Open project folder</span>
                      </button>
                    </li>
                  )}
                  {!showTrash && onOpenSaved !== undefined && (
                    <li className="project-library-action-item">
                      <button
                        type="button"
                        className="project-library-new-tile"
                        disabled={openingSaved || creationBusy}
                        onClick={() => {
                          void chooseSavedProject();
                        }}
                      >
                        <OpenFileIcon />
                        <span>Open saved project</span>
                      </button>
                    </li>
                  )}
                  {projects.map((entry) => {
                    const busy = busyProjectId === entry.id;
                    const pendingCreation =
                      pendingFolderCreate !== undefined &&
                      (pendingFolderCreate.projectId === undefined ||
                        pendingFolderCreate.projectId === entry.id);
                    const card = projectCardView(entry, now, showTrash);
                    return (
                      <li
                        key={entry.id}
                        className={highlightProjectId === entry.id ? 'is-highlighted' : undefined}
                      >
                        <button
                          type="button"
                          className="project-library-card"
                          aria-label={
                            card.meta.length === 0 ? entry.title : `${entry.title}, ${card.meta}`
                          }
                          disabled={busy || creationBusy || pendingCreation}
                          onClick={() => {
                            if (!showTrash && !creationBusy && !pendingCreation) {
                              setNotice(undefined);
                              void Promise.resolve(onOpen(entry)).then((result) => {
                                if (result === 'unavailable') {
                                  setNotice({
                                    kind: 'error',
                                    text: `Could not open “${entry.title}”. Close any other window using it or try again.`,
                                  });
                                }
                              });
                            }
                          }}
                        >
                          <span className="project-library-card-thumb" aria-hidden="true">
                            {card.coverUrl !== undefined ? (
                              <img
                                className="project-library-card-cover"
                                src={card.coverUrl}
                                alt=""
                                decoding="async"
                                draggable={false}
                              />
                            ) : (
                              <span
                                className={`project-library-card-placeholder ${card.aspect >= PLACEHOLDER_WIDE_ASPECT ? 'is-wide' : 'is-tall'}`}
                                style={{ aspectRatio: String(card.aspect) }}
                              >
                                <AspectRatioIcon />
                                {card.format !== undefined && <span>{card.format}</span>}
                              </span>
                            )}
                          </span>
                          <span className="project-library-card-body">
                            <span className="project-library-card-title">
                              <strong dir="auto" title={entry.title}>
                                {entry.title}
                              </strong>
                            </span>
                            {card.meta.length > 0 && (
                              <span className="project-library-card-meta">{card.meta}</span>
                            )}
                          </span>
                        </button>
                        <button
                          type="button"
                          className="project-library-actions-trigger"
                          aria-label={`Project actions for ${entry.title}`}
                          title={`Project actions for ${entry.title}`}
                          aria-haspopup="menu"
                          aria-expanded={menuProjectId === entry.id}
                          disabled={busy || pendingCreation}
                          ref={(element) => {
                            if (element === null) triggerRefs.current.delete(entry.id);
                            else triggerRefs.current.set(entry.id, element);
                          }}
                          onClick={(event) => {
                            event.stopPropagation();
                            if (menuProjectId === entry.id) closeMenu(true);
                            else openMenu(entry, event.currentTarget);
                          }}
                          onKeyDown={(event) => {
                            if (
                              event.key !== 'ArrowDown' &&
                              event.key !== 'Enter' &&
                              event.key !== ' '
                            )
                              return;
                            event.preventDefault();
                            openMenu(entry, event.currentTarget);
                          }}
                        >
                          {busy ? (
                            <span className="project-library-spinner" aria-hidden="true" />
                          ) : (
                            <MoreVerticalIcon />
                          )}
                        </button>
                        {menuEntry?.id === entry.id && (
                          <div
                            ref={(element) => {
                              menuRef.current = element;
                              registerProjectMenuRoot(element);
                            }}
                            className="project-library-action-menu"
                            role="menu"
                            aria-label={`Actions for ${entry.title}`}
                            style={{ top: menuPosition.top, left: menuPosition.left }}
                          >
                            {showTrash ? (
                              <>
                                <button
                                  type="button"
                                  role="menuitem"
                                  onClick={() => {
                                    closeMenu(true);
                                    void runOperation(entry, 'restore', () => onRestore(entry));
                                  }}
                                >
                                  <CheckIcon /> Restore
                                </button>
                                <button
                                  type="button"
                                  role="menuitem"
                                  className="is-destructive"
                                  onClick={() => {
                                    closeMenu(true);
                                    setDialog({ kind: 'purge', entry });
                                  }}
                                >
                                  <TrashIcon /> Delete permanently
                                </button>
                              </>
                            ) : (
                              <>
                                <button
                                  type="button"
                                  role="menuitem"
                                  onClick={() => {
                                    closeMenu(true);
                                    setDialog({ kind: 'rename', entry, title: entry.title });
                                  }}
                                >
                                  <EditIcon /> Rename
                                </button>
                                <button
                                  type="button"
                                  role="menuitem"
                                  onClick={() => {
                                    closeMenu(true);
                                    setDialog({
                                      kind: 'duplicate',
                                      entry,
                                      title: uniqueCopyTitle(
                                        entry.title,
                                        listCatalogProjects(storage),
                                      ),
                                    });
                                  }}
                                >
                                  <DuplicateIcon /> Duplicate
                                </button>
                                <button
                                  type="button"
                                  role="menuitem"
                                  className="is-destructive"
                                  onClick={() => {
                                    closeMenu(true);
                                    setDialog({ kind: 'trash', entry });
                                  }}
                                >
                                  <TrashIcon /> Move to Trash
                                </button>
                              </>
                            )}
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </main>
          </div>
        </div>
      </div>

      {!showTrash && creating && pendingFolderCreate === undefined && (
        <div
          className="project-library-create-backdrop"
          onMouseDown={() => {
            if (!creationBusy) resetCreateForm();
          }}
        >
          <form
            className="project-library-create"
            role="dialog"
            aria-modal="true"
            aria-labelledby="new-project-dialog-title"
            // Our own messages explain the limits; the browser's bubble would not match the app.
            noValidate
            onMouseDown={(event) => event.stopPropagation()}
            onKeyDown={(event) => {
              if (event.key === 'Escape' && !creationBusy) {
                event.preventDefault();
                resetCreateForm();
              }
            }}
            onSubmit={(event) => {
              event.preventDefault();
              submitCreate();
            }}
          >
            <div className="new-project-dialog-header">
              <div className="new-project-dialog-heading">
                <h2 id="new-project-dialog-title" className="new-project-dialog-title">
                  <span className="new-project-dialog-icon" aria-hidden="true">
                    <FolderPlusIcon />
                  </span>
                  <span>New project</span>
                </h2>
                <p>Name your project, choose where it lives, and pick a canvas format.</p>
              </div>
              <button
                type="button"
                className="new-project-dialog-close"
                aria-label="Close new project dialog"
                title="Close"
                disabled={creationBusy}
                onClick={resetCreateForm}
              >
                <CloseIcon />
              </button>
            </div>

            <div
              className={
                supportsDirectoryPicker ? 'new-project-top-row has-location' : 'new-project-top-row'
              }
            >
              <div className="new-project-field new-project-name">
                <label htmlFor="new-project-name-input">Project name</label>
                <div className="new-project-input-control">
                  <input
                    id="new-project-name-input"
                    autoFocus
                    value={draftTitle}
                    disabled={creationBusy}
                    placeholder="Project name"
                    aria-invalid={createError !== undefined}
                    aria-describedby={
                      createError !== undefined ? 'project-create-error' : undefined
                    }
                    onChange={(event) => {
                      setDraftTitle(event.currentTarget.value);
                      if (createError !== undefined) setCreateError(undefined);
                    }}
                  />
                </div>
              </div>

              {supportsDirectoryPicker && (
                <div className="new-project-field new-project-location-field">
                  <label htmlFor="new-project-location-input">Location</label>
                  <div className="new-project-location-control">
                    <button
                      type="button"
                      id="new-project-location-input"
                      className="new-project-location-display"
                      aria-describedby="new-project-location-hint"
                      title={
                        location?.path !== undefined
                          ? `${location.path} — Click or use Browse… to choose a project folder.`
                          : 'Default project folder — Click or use Browse… to choose a project folder.'
                      }
                      disabled={creationBusy}
                      onClick={() => void chooseProjectLocation()}
                    >
                      <span dir="auto">{location?.path ?? 'Default project folder'}</span>
                    </button>
                    <span id="new-project-location-hint" className="sr-only">
                      Uses the native folder picker. Activate this field or click Browse… to choose
                      a different folder.
                    </span>
                    <button
                      type="button"
                      className="new-project-browse-btn"
                      aria-label="Browse…"
                      title="Browse folder…"
                      disabled={creationBusy}
                      onClick={() => void chooseProjectLocation()}
                    >
                      <FolderIcon />
                    </button>
                    {location !== undefined && (
                      <button
                        type="button"
                        className="new-project-reset-location-btn"
                        disabled={creationBusy}
                        onClick={() => setLocation(undefined)}
                      >
                        Use default
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>

            <fieldset className="new-project-formats" disabled={creationBusy}>
              <legend id="new-project-format-legend">Format</legend>
              <div
                className="new-project-format-grid"
                role="radiogroup"
                aria-label="Format"
                aria-labelledby="new-project-format-legend"
              >
                {NEW_PROJECT_FORMATS.map((choice, index) => {
                  const selected = choice.id === formatId;
                  const isCustom = choice.size === undefined;
                  const shape = choice.size ?? CUSTOM_DEFAULT_CANVAS;
                  const detailId = `new-project-format-detail-${choice.id}`;
                  return (
                    <button
                      key={choice.id}
                      id={`new-project-format-${choice.id}`}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      aria-label={choice.label}
                      aria-describedby={detailId}
                      data-format-id={choice.id}
                      tabIndex={selected ? 0 : -1}
                      disabled={creationBusy}
                      className={selected ? 'new-project-format is-selected' : 'new-project-format'}
                      onClick={() => {
                        setFormatId(choice.id);
                        setCreateError(undefined);
                      }}
                      onKeyDown={(event) => {
                        if (event.key === ' ' || event.key === 'Enter') {
                          event.preventDefault();
                          setFormatId(choice.id);
                          setCreateError(undefined);
                          return;
                        }
                        const delta =
                          event.key === 'ArrowRight' || event.key === 'ArrowDown'
                            ? 1
                            : event.key === 'ArrowLeft' || event.key === 'ArrowUp'
                              ? -1
                              : 0;
                        if (delta === 0) return;
                        event.preventDefault();
                        const next =
                          NEW_PROJECT_FORMATS[
                            (index + delta + NEW_PROJECT_FORMATS.length) %
                              NEW_PROJECT_FORMATS.length
                          ]!;
                        setFormatId(next.id);
                        setCreateError(undefined);
                        event.currentTarget.parentElement
                          ?.querySelector<HTMLButtonElement>(`[data-format-id="${next.id}"]`)
                          ?.focus();
                      }}
                    >
                      <span className="new-project-format-indicator" aria-hidden="true" />
                      <span className="new-project-format-frame" aria-hidden="true">
                        <span
                          className={
                            isCustom
                              ? 'new-project-format-picture is-custom'
                              : 'new-project-format-picture'
                          }
                          style={{ aspectRatio: `${shape.width} / ${shape.height}` }}
                        />
                      </span>
                      <span className="new-project-format-name">{choice.label}</span>
                      <span id={detailId} className="new-project-format-detail">
                        {isCustom
                          ? 'Set your own size'
                          : `${shape.width}×${shape.height} · ${newProjectPresetLabel(choice)}`}
                      </span>
                    </button>
                  );
                })}
              </div>
            </fieldset>

            {formatId === 'custom' && (
              <div className="new-project-custom-size">
                <label>
                  <span>Width (px)</span>
                  <input
                    type="number"
                    inputMode="numeric"
                    min={CUSTOM_CANVAS_MIN_SIDE}
                    max={CUSTOM_CANVAS_MAX_SIDE}
                    step={1}
                    value={customWidth}
                    disabled={creationBusy}
                    aria-invalid={createError !== undefined}
                    onChange={(event) => {
                      setCustomWidth(event.currentTarget.value);
                      if (createError !== undefined) setCreateError(undefined);
                    }}
                  />
                </label>
                <label>
                  <span>Height (px)</span>
                  <input
                    type="number"
                    inputMode="numeric"
                    min={CUSTOM_CANVAS_MIN_SIDE}
                    max={CUSTOM_CANVAS_MAX_SIDE}
                    step={1}
                    value={customHeight}
                    disabled={creationBusy}
                    aria-invalid={createError !== undefined}
                    onChange={(event) => {
                      setCustomHeight(event.currentTarget.value);
                      if (createError !== undefined) setCreateError(undefined);
                    }}
                  />
                </label>
              </div>
            )}

            <div className="new-project-dialog-footer">
              <div className="new-project-dialog-feedback">
                {createError !== undefined && (
                  <p id="project-create-error" className="new-project-error" role="alert">
                    {createError}
                  </p>
                )}
              </div>
              <div className="new-project-dialog-actions">
                <button
                  type="button"
                  className="new-project-btn"
                  aria-label="Cancel"
                  title="Cancel"
                  data-guide="Cancel"
                  disabled={creationBusy}
                  onClick={resetCreateForm}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="new-project-btn is-primary"
                  aria-label="Create project"
                  disabled={creationBusy}
                  title="Create project"
                  data-guide="Create"
                >
                  <CheckIcon />
                  <span>Create project</span>
                </button>
              </div>
            </div>
          </form>
        </div>
      )}

      {dialog?.kind === 'rename' || dialog?.kind === 'duplicate' ? (
        <ProjectNameDialog
          kind={dialog.kind}
          initialTitle={dialog.title}
          onCancel={() => setDialog(undefined)}
          onSubmit={async (title) => {
            setDialog(undefined);
            await runOperation(dialog.entry, dialog.kind, () =>
              dialog.kind === 'rename'
                ? onRename(dialog.entry, title)
                : onDuplicate(dialog.entry, title),
            );
          }}
        />
      ) : dialog?.kind === 'trash' ? (
        <ProjectConfirmDialog
          title={`Move “${dialog.entry.title}” to Trash?`}
          body="Active jobs will be cancelled. You can restore this project from Trash later."
          actionLabel="Move to Trash"
          destructive
          onCancel={() => setDialog(undefined)}
          onConfirm={async () => {
            setDialog(undefined);
            await runOperation(dialog.entry, 'trash', () => onTrash(dialog.entry));
          }}
        />
      ) : dialog?.kind === 'purge' ? (
        <ProjectConfirmDialog
          title={`Delete “${dialog.entry.title}” permanently?`}
          body="This removes the project’s local documents and server records. Type the project name to continue."
          actionLabel="Delete permanently"
          requiredText={dialog.entry.title}
          destructive
          onCancel={() => setDialog(undefined)}
          onConfirm={async () => {
            setDialog(undefined);
            await runOperation(dialog.entry, 'purge', () => onPurge(dialog.entry));
          }}
        />
      ) : null}
    </div>
  );
}

function ProjectNameDialog({
  kind,
  initialTitle,
  onCancel,
  onSubmit,
}: {
  readonly kind: 'rename' | 'duplicate';
  readonly initialTitle: string;
  readonly onCancel: () => void;
  readonly onSubmit: (title: string) => void | Promise<void>;
}) {
  const [title, setTitle] = useState(initialTitle);
  const [error, setError] = useState<string>();
  const titleId = `project-${kind}-title`;
  return (
    <div className="project-library-modal-backdrop" onMouseDown={onCancel}>
      <div
        className="project-library-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="project-library-modal-head">
          <span className="project-library-modal-icon is-accent" aria-hidden="true">
            {kind === 'rename' ? <EditIcon /> : <DuplicateIcon />}
          </span>
          <h2 id={titleId}>{kind === 'rename' ? 'Rename project' : 'Duplicate project'}</h2>
        </div>
        <label>
          <span>Project name</span>
          <input
            autoFocus
            value={title}
            aria-invalid={error !== undefined}
            aria-describedby={error !== undefined ? `${titleId}-error` : undefined}
            onChange={(event) => {
              setTitle(event.currentTarget.value);
              setError(undefined);
            }}
            onKeyDown={(event) => {
              if (event.key === 'Escape') onCancel();
            }}
          />
        </label>
        {error !== undefined && (
          <p id={`${titleId}-error`} role="alert" className="empty-hint">
            {error}
          </p>
        )}
        <div className="project-library-modal-actions">
          <button type="button" onClick={onCancel}>
            Cancel
          </button>
          <button
            type="button"
            className="is-primary"
            onClick={() => {
              const clean = title.trim();
              if (!clean) {
                setError('Enter a project name.');
                return;
              }
              void onSubmit(clean);
            }}
          >
            {kind === 'rename' ? 'Rename' : 'Duplicate'}
          </button>
        </div>
      </div>
    </div>
  );
}

function ProjectConfirmDialog({
  title,
  body,
  actionLabel,
  requiredText,
  destructive = false,
  onCancel,
  onConfirm,
}: {
  readonly title: string;
  readonly body: string;
  readonly actionLabel: string;
  readonly requiredText?: string;
  readonly destructive?: boolean;
  readonly onCancel: () => void;
  readonly onConfirm: () => void | Promise<void>;
}) {
  const [typed, setTyped] = useState('');
  const ready = requiredText === undefined || typed === requiredText;
  return (
    <div className="project-library-modal-backdrop" onMouseDown={onCancel}>
      <div
        className="project-library-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="project-confirm-title"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="project-library-modal-head">
          <span
            className={
              destructive
                ? 'project-library-modal-icon is-destructive'
                : 'project-library-modal-icon is-accent'
            }
            aria-hidden="true"
          >
            {destructive ? <TrashIcon /> : <WarningIcon />}
          </span>
          <h2 id="project-confirm-title">{title}</h2>
        </div>
        <p>{body}</p>
        {requiredText !== undefined && (
          <label>
            <span>
              Type <bdi>{requiredText}</bdi> to confirm
            </span>
            <input
              autoFocus
              value={typed}
              onChange={(event) => setTyped(event.currentTarget.value)}
            />
          </label>
        )}
        <div className="project-library-modal-actions">
          <button type="button" onClick={onCancel}>
            Cancel
          </button>
          <button
            type="button"
            className={destructive ? 'is-destructive' : 'is-primary'}
            disabled={!ready}
            onClick={() => void onConfirm()}
          >
            {actionLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

function uniqueCopyTitle(title: string, projects: readonly ProjectCatalogEntry[]): string {
  const existing = new Set(projects.map((entry) => entry.title.trim().toLocaleLowerCase()));
  const base = `${title.trim()} copy`;
  if (!existing.has(base.toLocaleLowerCase())) return base;
  let index = 2;
  while (existing.has(`${base} ${index}`.toLocaleLowerCase())) index += 1;
  return `${base} ${index}`;
}

/** At or above this width / height the placeholder frame is sized by its width, below by its height. */
const PLACEHOLDER_WIDE_ASPECT = 1.55;
