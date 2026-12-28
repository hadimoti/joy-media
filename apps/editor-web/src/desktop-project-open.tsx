import { useEffect, useRef, useState, type ReactNode } from 'react';
import { triggerBrowserDownload } from '@joy-media/renderer-pixi/browser-export';
import type { ProjectDocumentBundle } from '@joy-media/project-persistence';
import {
  getCatalogProject,
  upsertCatalogProject,
  type ProjectCatalogEntry,
} from './project-catalog.js';
import type { ProjectWriterHandle, ProjectWriterStorage } from './project-writer.js';
import type { ProjectHeadLifecycle } from './project-head-lifecycle.js';
import { watchProjectRevision } from './project-document-sync.js';
import {
  getPairedTitleBridge,
  invokePairedTitle,
  invokePreparedPlanImport,
  registerPreparedPlanMount,
  revokePreparedPlanImport,
  type PairedTitleInput,
  type PairedTitleStatus,
  type PreparedPlanReply,
} from './paired-title-client.js';
import {
  startDesktopSavedProjectFonts,
  supportsDesktopSavedProjectFonts,
} from './saved-project-fonts.js';
import type { AdoptedNativeDraftSession } from './native-editor-draft-adoption.js';
import {
  preparePairedTrackColor,
  type PairedTrackColorProjection,
} from './paired-track-color-projection.js';
import {
  hydrateLegacyEditorSessionDraft,
  hydrateNativeEditorSessionDraft,
  readCompleteEditorSessionBundle,
} from './editor-session-hydration.js';
import {
  createProjectPackageFromBundle,
  type CreateProjectPackageOptions,
} from './project-package.js';
import type {
  InPlaceHeadSyncRegistration,
  LiveHeadRefreshOutcome,
  LiveHeadRefreshRequest,
} from './joy-agent/live-head-refresh.js';
import {
  CheckIcon,
  DownloadIcon,
  FolderIcon,
  HistoryIcon,
  InfoIcon,
  WarningIcon,
} from './icons.js';

type OpenState =
  | { readonly kind: 'checking' }
  | { readonly kind: 'legacy' }
  | {
      readonly kind: 'native';
      readonly projectId: string;
      readonly requestSave: () => void;
      readonly flushSave: () => Promise<string | undefined>;
      readonly readConfirmedRevision: () => string;
      readonly confirmedRevision: string;
      readonly confirmedAssets: ProjectDocumentBundle['visual']['assets'] | undefined;
      readonly canReopen: () => boolean;
      readonly matchesSavedDraft: (
        revision: string,
        readDraft: () => ProjectDocumentBundle | undefined,
      ) => Promise<boolean>;
      readonly beginApprovedWrite: () => (() => void) | undefined;
      readonly acceptProjectedHead: (
        bundle: ProjectDocumentBundle,
        revision: string,
        isProjectionCurrent: () => boolean,
      ) => Promise<boolean>;
      readonly refreshHeadInPlace: (
        request?: LiveHeadRefreshRequest,
      ) => Promise<LiveHeadRefreshOutcome>;
      readonly registerInPlaceHeadSync: (sync: InPlaceHeadSyncRegistration | undefined) => void;
      readonly notice?: string;
      readonly recoveryHint?: string;
      readonly draft?: AdoptedNativeDraftSession;
      readonly runPairedTitle: RunPairedTitle;
      readonly runPreparedPlanImport: RunPreparedPlanImport;
    }
  | {
      readonly kind: 'recovery';
      readonly bundle: ProjectDocumentBundle;
      readonly localBundle?: ProjectDocumentBundle;
      readonly openSaved?: () => Promise<void>;
    }
  | { readonly kind: 'error' };

export interface DesktopProjectSaveStatus {
  readonly requestSave: () => void;
  readonly flushSave: () => Promise<string | undefined>;
  readonly readConfirmedRevision: () => string;
  readonly confirmedRevision: string;
  readonly confirmedAssets?: ProjectDocumentBundle['visual']['assets'] | undefined;
  readonly matchesSavedDraft?: (
    revision: string,
    readDraft: () => ProjectDocumentBundle | undefined,
  ) => Promise<boolean>;
  readonly beginApprovedWrite: () => (() => void) | undefined;
  readonly acceptProjectedHead: (
    bundle: ProjectDocumentBundle,
    revision: string,
    isProjectionCurrent: () => boolean,
  ) => Promise<boolean>;
  readonly refreshHeadInPlace?: (
    request?: LiveHeadRefreshRequest,
  ) => Promise<LiveHeadRefreshOutcome>;
  readonly registerInPlaceHeadSync?: (sync: InPlaceHeadSyncRegistration | undefined) => void;
  readonly notice?: string;
  readonly recoveryHint?: string;
  readonly reopen: () => void;
  readonly pairedTitle?: {
    readonly status: PairedTitleStatus | undefined;
    readonly run: RunPairedTitle;
    readonly importPlan: RunPreparedPlanImport;
  };
}

export type PairedTitleRunResult =
  | 'prepared'
  | 'draft'
  | 'check-revision'
  | 'unavailable'
  | 'rejected'
  | 'cancelled'
  | 'busy'
  | 'applied'
  | 'undone'
  | 'stale'
  | 'unknown'
  | 'conflict'
  | 'redo-blocked'
  | 'already-applied';

type RunPairedTitle = (
  input: PairedTitleInput,
  expectedRevision: string,
  readDraft: () => ProjectDocumentBundle | undefined,
  projection?: PairedTrackColorProjection,
) => Promise<PairedTitleRunResult>;

export type PreparedPlanImportResult =
  | { kind: 'rejected'; reason: Extract<PreparedPlanReply, { kind: 'rejected' }>['reason'] }
  | {
      kind:
        | 'applied'
        | 'applied-recovery-required'
        | 'already-applied'
        | 'already-applied-head-moved'
        | 'receipt-unattributed'
        | 'cancelled'
        | 'stale'
        | 'busy'
        | 'unavailable'
        | 'unknown'
        | 'draft'
        | 'redo-blocked'
        | 'check-revision';
    };

export function preparedPlanImportMessage(result: PreparedPlanImportResult): string | undefined {
  switch (result.kind) {
    case 'applied':
      return 'Edit plan applied.';
    case 'already-applied':
      return 'This edit plan was already applied.';
    case 'already-applied-head-moved':
      return 'This edit plan was already applied, but the saved project changed. Check saved revision.';
    case 'cancelled':
      return undefined;
    case 'rejected':
      switch (result.reason) {
        case 'invalid-plan':
          return 'This edit plan is invalid.';
        case 'too-large':
          return 'This edit plan is too large.';
        case 'not-a-file':
          return 'Choose a regular edit plan file.';
        case 'unreadable':
          return 'The edit plan could not be read.';
        case 'wrong-project':
          return 'This edit plan belongs to another project.';
        case 'operation-rejected':
          return 'This edit plan cannot be applied.';
        case 'unsafe-path':
          return 'Choose a plan file stored directly on a local drive.';
        case 'request-conflict':
          return 'This edit plan conflicts with an earlier request.';
        case 'request-retired':
          return 'This edit plan was already used and retired. Prepare a new plan.';
        case 'project-trashed':
          return 'This project is in the trash.';
        case 'project-changed':
          return 'The project folder changed. Reopen the project.';
      }
      break;
    case 'draft':
      return 'Wait for your draft to save before applying the edit plan.';
    case 'redo-blocked':
      return 'Finish or clear Redo before applying the edit plan.';
    case 'busy':
      return 'Another project operation is in progress.';
    case 'unavailable':
      return 'Edit plan import is unavailable.';
    case 'check-revision':
    case 'stale':
      return 'The saved revision changed. Check saved revision.';
    case 'unknown':
      return 'The edit plan outcome could not be confirmed. Check saved revision.';
    case 'applied-recovery-required':
      return 'Edit plan saved. Check saved revision to recover your local edits.';
    case 'receipt-unattributed':
      return 'An edit plan receipt was found. Check saved revision to recover your local edits.';
  }
}

type RunPreparedPlanImport = (
  expectedRevision: string,
  readDraft: () => ProjectDocumentBundle | undefined,
  projection: PairedTrackColorProjection,
) => Promise<PreparedPlanImportResult>;

interface DesktopProjectOpenGateProps {
  readonly entry: ProjectCatalogEntry;
  readonly createLifecycle: (projectId: string) => Promise<ProjectHeadLifecycle | undefined>;
  readonly storage: ProjectWriterStorage;
  readonly writer: ProjectWriterHandle;
  readonly assetBlobLoader?: CreateProjectPackageOptions['assetBlobLoader'];
  readonly preventReopen?: () => boolean;
  readonly onBack: () => void;
  readonly children: (
    nativeSave?: DesktopProjectSaveStatus,
    draft?: AdoptedNativeDraftSession,
  ) => ReactNode;
}

/** Resolve the saved revision before mounting the writable workspace. */
export function DesktopProjectOpenGate({
  entry,
  createLifecycle,
  storage,
  writer,
  assetBlobLoader,
  preventReopen,
  onBack,
  children,
}: DesktopProjectOpenGateProps) {
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<OpenState>({ kind: 'checking' });
  const [downloading, setDownloading] = useState(false);
  const [openingSaved, setOpeningSaved] = useState(false);
  const [notice, setNotice] = useState<string>();
  const [titleStatus, setTitleStatus] = useState<PairedTitleStatus>();
  const titleBridge = getPairedTitleBridge();
  const preventReopenRef = useRef(preventReopen);
  preventReopenRef.current = preventReopen;

  const fontRevision =
    state.kind === 'native' && state.projectId === entry.id && state.notice === undefined
      ? state.confirmedRevision
      : undefined;
  useEffect(() => {
    const bridge = window.joyDesktop;
    if (
      fontRevision === undefined ||
      !bridge ||
      !supportsDesktopSavedProjectFonts(window.location.origin, bridge.channels)
    )
      return;
    return startDesktopSavedProjectFonts(bridge, entry.id, fontRevision);
  }, [entry.id, fontRevision]);

  useEffect(() => {
    let active = true;
    setOpeningSaved(false);
    let lifecycle: ProjectHeadLifecycle | undefined;
    let stopWatching: (() => void) | undefined;
    let adoptedDraft: AdoptedNativeDraftSession | undefined;
    let adoptedDraftUnavailable = false;
    let revokeMount: (() => void) | undefined;
    const isWriterCurrent = () => {
      if (!active) return false;
      try {
        writer.assertActive();
        return true;
      } catch {
        return false;
      }
    };
    const readLocalBundle = () =>
      adoptedDraftUnavailable
        ? undefined
        : (adoptedDraft?.bundle ?? hydrateLegacyEditorSessionDraft(storage, entry, writer).bundle);
    const open = async () => {
      try {
        const adoption = await import('./native-editor-draft-adoption.js');
        if (adoption.hasAdoptedNativeEditorSessionDraftPointer(storage, entry.id)) {
          const loaded = adoption.loadAdoptedNativeEditorSessionDraft(storage, entry, writer);
          if (loaded.kind === 'found') adoptedDraft = loaded.draft;
          else adoptedDraftUnavailable = true;
        }
        lifecycle = await createLifecycle(entry.id);
        if (!isWriterCurrent()) return;
        if (lifecycle === undefined) {
          setState({ kind: 'legacy' });
          return;
        }
        const current = lifecycle;
        const result = await current.open(entry, readLocalBundle, isWriterCurrent);
        if (!isWriterCurrent()) return;
        if (result.kind === 'native-newer') {
          const draft = adoption.adoptNativeEditorSessionDraft(
            storage,
            entry,
            result.headBundle,
            writer,
          );
          adoptedDraft = draft;
          if (!isWriterCurrent() || draft.bundle === undefined)
            throw new Error('Adopted draft is incomplete.');
          const verifyLifecycle = await createLifecycle(entry.id);
          if (verifyLifecycle === undefined || !isWriterCurrent())
            throw new Error('Could not verify adopted draft.');
          const verified = await verifyLifecycle.open(entry, () => draft.bundle, isWriterCurrent);
          if (
            !isWriterCurrent() ||
            verified.kind !== 'bound' ||
            verified.revision !== result.headRevision ||
            verified.localState !== 'matched'
          ) {
            verifyLifecycle.cancel();
            throw new Error('Saved revision changed during draft adoption.');
          }
          // The re-open binds the confirmed native revision before the editor mounts.
          lifecycle = verifyLifecycle;
          let catalogNotice: string | undefined;
          try {
            const card = getCatalogProject(storage, entry.id);
            const title = draft.bundle.visual.title;
            if (
              card !== undefined &&
              card.id === entry.id &&
              card.trashedAt === undefined &&
              card.timelineProjectId === entry.timelineProjectId &&
              card.visualProjectId === entry.visualProjectId &&
              card.title === entry.title &&
              card.title !== title
            ) {
              writer.assertActive();
              upsertCatalogProject(storage, { ...card, title });
            }
          } catch {
            catalogNotice = 'The saved project reopened. Its library title could not be updated.';
          }
          mountNative(verifyLifecycle, verified.revision, draft, catalogNotice);
          return;
        }
        if (
          result.kind === 'conflict' ||
          (result.kind === 'bound' && result.localState === 'unavailable')
        ) {
          const bundle = result.kind === 'conflict' ? result.headBundle : result.bundle;
          const localBundle = result.kind === 'conflict' ? result.localBundle : undefined;
          const openSaved =
            result.kind === 'bound' && result.localState === 'unavailable'
              ? async () => {
                  setOpeningSaved(true);
                  setNotice(undefined);
                  let verifyLifecycle: ProjectHeadLifecycle | undefined;
                  try {
                    if (
                      !isWriterCurrent() ||
                      !(await current.verifyProjectedHead(bundle, result.revision, isWriterCurrent))
                    )
                      throw new Error('Saved revision changed');
                    const draft = adoption.adoptNativeEditorSessionDraft(
                      storage,
                      entry,
                      bundle,
                      writer,
                      { preservePrevious: true },
                    );
                    if (!isWriterCurrent() || draft.bundle === undefined)
                      throw new Error('Draft unavailable');
                    verifyLifecycle = await createLifecycle(entry.id);
                    if (verifyLifecycle === undefined || !isWriterCurrent())
                      throw new Error('Verification unavailable');
                    const verified = await verifyLifecycle.open(
                      entry,
                      () => draft.bundle,
                      isWriterCurrent,
                    );
                    if (
                      !isWriterCurrent() ||
                      verified.kind !== 'bound' ||
                      verified.projectId !== entry.id ||
                      verified.revision !== result.revision ||
                      verified.localState !== 'matched' ||
                      !(await verifyLifecycle.verifyProjectedHead(
                        bundle,
                        result.revision,
                        isWriterCurrent,
                      ))
                    )
                      throw new Error('Saved revision changed');
                    if (!isWriterCurrent()) throw new Error('Writer changed');
                    lifecycle = verifyLifecycle;
                    mountNative(verifyLifecycle, verified.revision, draft);
                    verifyLifecycle = undefined;
                  } catch {
                    verifyLifecycle?.cancel();
                    if (isWriterCurrent())
                      setNotice(
                        'Could not open this saved revision. Your recovery package remains available; return to the Library and reopen the project.',
                      );
                  } finally {
                    if (active) setOpeningSaved(false);
                  }
                }
              : undefined;
          if (
            hydrateNativeEditorSessionDraft(storage, entry, bundle, writer).bundle === undefined
          ) {
            setState({ kind: 'error' });
          } else {
            setState({
              kind: 'recovery',
              bundle,
              ...(localBundle === undefined ? {} : { localBundle }),
              ...(openSaved === undefined ? {} : { openSaved }),
            });
          }
          return;
        }
        switch (result.kind) {
          case 'legacy-recovery':
            setState({ kind: 'legacy' });
            return;
          case 'bound':
          case 'promoted':
          case 'local-draft': {
            mountNative(
              current,
              result.kind === 'local-draft' ? result.headRevision : result.revision,
              adoptedDraft,
            );
            return;
          }
          case 'cancelled':
            return;
        }

        function mountNative(
          nativeLifecycle: ProjectHeadLifecycle,
          initialRevision: string,
          draft?: AdoptedNativeDraftSession,
          initialNotice?: string,
        ): void {
          let mountId = crypto.randomUUID();
          const mountBridge = getPairedTitleBridge();
          let registration =
            mountBridge === undefined
              ? Promise.resolve(false)
              : registerPreparedPlanMount(mountBridge, entry.id, mountId, initialRevision);
          revokeMount = () => {
            const bridge = getPairedTitleBridge();
            if (bridge !== undefined)
              void revokePreparedPlanImport(bridge, entry.id, mountId).catch(() => undefined);
          };
          let queued = false;
          let saving = false;
          let activeSave: Promise<void> | undefined;
          let activeRevisionCheck: Promise<void> | undefined;
          let reconciling = false;
          let approvedWrite = false;
          let stopped = false;
          let revisionCheckFailed = false;
          let savedRevision = initialRevision;
          let pairedProjection: PairedTrackColorProjection | undefined;
          const revisionCheckNotice =
            'The saved revision could not be checked. Your local edits are kept while checking again.';
          const reportFailure = (message: string) => {
            if (!isWriterCurrent()) return;
            stopped = true;
            setState((current) =>
              current.kind === 'native' ? { ...current, notice: message } : current,
            );
          };
          const setConfirmedRevision = (confirmedRevision: string) => {
            savedRevision = confirmedRevision;
            setState((current) =>
              current.kind === 'native' && current.confirmedRevision !== confirmedRevision
                ? {
                    ...current,
                    confirmedRevision,
                    confirmedAssets: nativeLifecycle.confirmedAssets?.(confirmedRevision),
                  }
                : current,
            );
          };
          const drain = async () => {
            if (saving || reconciling || approvedWrite || stopped || revisionCheckFailed) return;
            saving = true;
            try {
              while (queued && isWriterCurrent()) {
                queued = false;
                const bundle =
                  draft === undefined
                    ? readLocalBundle()
                    : readCompleteEditorSessionBundle(draft.session);
                if (bundle === undefined) throw new Error('Incomplete Desktop draft');
                const saved = await nativeLifecycle.save(bundle, isWriterCurrent);
                if (!isWriterCurrent()) return;
                if (saved.kind !== 'saved') {
                  reportFailure(
                    saved.kind === 'stale'
                      ? 'A newer saved revision is available. Your local edits are kept.'
                      : 'The native save could not be confirmed. Your local edits are kept.',
                  );
                  return;
                }
                setConfirmedRevision(saved.revision);
              }
            } catch {
              reportFailure('The native save could not be confirmed. Your local edits are kept.');
            } finally {
              saving = false;
            }
          };
          const startSave = () => {
            if (activeSave !== undefined) return activeSave;
            activeSave = drain().finally(() => {
              activeSave = undefined;
              if (
                queued &&
                !reconciling &&
                !approvedWrite &&
                !stopped &&
                !revisionCheckFailed &&
                isWriterCurrent()
              )
                void startSave();
            });
            return activeSave;
          };
          let inPlaceHeadSync: InPlaceHeadSyncRegistration | undefined;
          const isBlockedByLocalWork = (canCommit?: () => boolean): boolean => {
            let blockedDraft = false;
            try {
              blockedDraft = preventReopenRef.current?.() === true;
            } catch {
              blockedDraft = true;
            }
            return (
              blockedDraft ||
              queued ||
              pairedProjection?.session.canRedo === true ||
              (canCommit !== undefined && !canCommit())
            );
          };
          const rebindPairedMount = (nextRevision: string): void => {
            const bridge = getPairedTitleBridge();
            if (bridge === undefined) return;
            const nextMountId = crypto.randomUUID();
            const prevMountId = mountId;
            mountId = nextMountId;
            registration = registerPreparedPlanMount(bridge, entry.id, nextMountId, nextRevision);
            void revokePreparedPlanImport(bridge, entry.id, prevMountId).catch(() => undefined);
          };
          stopWatching = watchProjectRevision(
            async () => {
              if (!isWriterCurrent() || saving || reconciling || approvedWrite || stopped)
                return false;
              reconciling = true;
              let finishRevisionCheck!: () => void;
              activeRevisionCheck = new Promise((resolve) => {
                finishRevisionCheck = resolve;
              });
              try {
                let changed = await nativeLifecycle.hasExternalRevision(isWriterCurrent);
                if (changed && inPlaceHeadSync !== undefined) {
                  const sync = inPlaceHeadSync;
                  if (!isBlockedByLocalWork(sync.canCommit)) {
                    const clean = await nativeLifecycle.matchesConfirmedDraft(
                      savedRevision,
                      sync.readCurrentBundle,
                      isWriterCurrent,
                    );
                    if (isWriterCurrent() && clean && !isBlockedByLocalWork(sync.canCommit)) {
                      const refreshed = await nativeLifecycle.refreshLatestHead(
                        isWriterCurrent,
                        () =>
                          !stopped && !revisionCheckFailed && !isBlockedByLocalWork(sync.canCommit),
                      );
                      if (
                        isWriterCurrent() &&
                        refreshed.kind === 'updated' &&
                        !isBlockedByLocalWork(sync.canCommit)
                      ) {
                        setConfirmedRevision(refreshed.revision);
                        rebindPairedMount(refreshed.revision);
                        sync.applyInPlace({
                          revision: refreshed.revision,
                          bundle: refreshed.bundle,
                        });
                        changed = false;
                      } else if (isWriterCurrent() && refreshed.kind === 'unchanged') {
                        changed = false;
                      }
                    }
                  }
                }
                if (changed) stopped = true;
                if (revisionCheckFailed && isWriterCurrent()) {
                  setState((current) => {
                    if (!isWriterCurrent() || current.kind !== 'native') return current;
                    const { recoveryHint: _recoveryHint, ...withoutHint } = current;
                    if (changed || current.notice !== revisionCheckNotice) return withoutHint;
                    const { notice: _notice, ...withoutNotice } = withoutHint;
                    return initialNotice === undefined
                      ? withoutNotice
                      : { ...withoutNotice, notice: initialNotice };
                  });
                }
                revisionCheckFailed = false;
                return changed;
              } catch {
                if (isWriterCurrent() && !revisionCheckFailed) {
                  // Keep queued work fenced until a retry observes the head.
                  revisionCheckFailed = true;
                  setState((current) =>
                    isWriterCurrent() && current.kind === 'native'
                      ? { ...current, notice: revisionCheckNotice }
                      : current,
                  );
                }
                return false;
              } finally {
                reconciling = false;
                activeRevisionCheck = undefined;
                if (queued && !stopped && !revisionCheckFailed) void startSave();
                finishRevisionCheck();
              }
            },
            () =>
              reportFailure(
                'A newer saved revision is available. Your local edits are kept. Open the project again to recover or load it.',
              ),
          );
          setState({
            kind: 'native',
            projectId: entry.id,
            confirmedRevision: initialRevision,
            confirmedAssets: nativeLifecycle.confirmedAssets?.(initialRevision),
            readConfirmedRevision: () => savedRevision,
            flushSave: async () => {
              for (let attempt = 0; attempt < 8; attempt += 1) {
                await activeRevisionCheck;
                if (!isWriterCurrent() || stopped || revisionCheckFailed || approvedWrite)
                  return undefined;
                if (attempt === 0) queued = true;
                await startSave();
                if (!isWriterCurrent() || stopped || revisionCheckFailed || approvedWrite)
                  return undefined;
                if (!saving && !queued && activeSave === undefined && !reconciling) {
                  return savedRevision;
                }
              }
              return undefined;
            },
            canReopen: () => isWriterCurrent() && pairedProjection?.session.canRedo !== true,
            matchesSavedDraft: async (revision, readDraft) => {
              for (let attempt = 0; attempt < 3; attempt += 1) {
                await activeRevisionCheck;
                if (
                  !isWriterCurrent() ||
                  stopped ||
                  saving ||
                  queued ||
                  reconciling ||
                  approvedWrite ||
                  revisionCheckFailed ||
                  revision !== savedRevision
                )
                  return false;
                const matches = await nativeLifecycle.matchesConfirmedDraft(
                  revision,
                  readDraft,
                  isWriterCurrent,
                );
                if (!matches) return false;
                if (
                  !isWriterCurrent() ||
                  stopped ||
                  saving ||
                  queued ||
                  approvedWrite ||
                  revisionCheckFailed ||
                  revision !== savedRevision
                )
                  return false;
                if (!reconciling && activeRevisionCheck === undefined) return true;
                // A read-only revision poll started mid-hash; await it on the next
                // iteration and re-verify the live draft so no TOCTOU edit slips through.
              }
              return false;
            },
            ...(draft === undefined ? {} : { draft }),
            ...(initialNotice === undefined ? {} : { notice: initialNotice }),
            requestSave: () => {
              queued = true;
              void startSave();
            },
            runPairedTitle: async (input, expectedRevision, readDraft, projection) => {
              const bridge = getPairedTitleBridge();
              if (bridge === undefined || !isWriterCurrent()) return 'unavailable';
              if (input.verb === 'track-color' && projection !== undefined) {
                pairedProjection = projection;
                if (projection.session.canRedo) return 'redo-blocked';
              }
              if (stopped || revisionCheckFailed || expectedRevision !== savedRevision)
                return 'check-revision';
              if (reconciling || approvedWrite) return 'busy';
              if (saving || queued) return 'draft';
              approvedWrite = true;
              try {
                // Capture the reviewed base before the asynchronous hash. The
                // session can change after that check resolves but before this
                // caller resumes; it must not become the command's new base.
                const reviewed = readDraft();
                const prepared =
                  input.verb === 'track-color' && projection !== undefined && reviewed !== undefined
                    ? preparePairedTrackColor(projection, input, reviewed)
                    : undefined;
                const clean = await nativeLifecycle.matchesConfirmedDraft(
                  expectedRevision,
                  readDraft,
                  isWriterCurrent,
                );
                if (!isWriterCurrent()) return 'unavailable';
                if (!clean) return 'draft';
                if (input.verb === 'track-color' && projection?.session.canRedo)
                  return 'redo-blocked';
                if (queued) return 'draft';
                const reply = await invokePairedTitle(bridge, entry.id, expectedRevision, input);
                if (!isWriterCurrent()) return reply.kind;
                switch (reply.kind) {
                  case 'prepared':
                    if (input.verb === 'prepare') {
                      setTitleStatus({
                        kind: 'prepared',
                        revision: expectedRevision,
                        title: input.title,
                      });
                    }
                    break;
                  case 'applied':
                  case 'undone':
                    setTitleStatus(
                      reply.kind === 'applied' && input.verb !== 'track-color' ? reply : undefined,
                    );
                    if (
                      reply.kind === 'applied' &&
                      input.verb === 'track-color' &&
                      prepared !== undefined
                    ) {
                      let accepted = false;
                      try {
                        const local = prepared.capture();
                        const current = () =>
                          isWriterCurrent() &&
                          !stopped &&
                          approvedWrite &&
                          local !== undefined &&
                          local.isCurrent();
                        if (
                          local !== undefined &&
                          current() &&
                          (await nativeLifecycle.verifyProjectedHead(
                            prepared.saved,
                            reply.revision,
                            current,
                          )) &&
                          current()
                        ) {
                          if (local.kind === 'conflict') {
                            reportFailure(
                              'Track color conflict. The saved color and your local edit are kept. Check saved revision to recover both.',
                            );
                            return 'conflict';
                          }
                          const projectedCurrent = local.apply();
                          if (projectedCurrent !== undefined) {
                            const confirmationCurrent = () =>
                              isWriterCurrent() && !stopped && approvedWrite && projectedCurrent();
                            if (
                              confirmationCurrent() &&
                              (await nativeLifecycle.confirmProjectedHead(
                                prepared.saved,
                                reply.revision,
                                confirmationCurrent,
                              )) &&
                              confirmationCurrent()
                            ) {
                              setConfirmedRevision(reply.revision);
                              if (local.hadLocalEdits) queued = true;
                              accepted = true;
                            }
                          }
                        }
                      } catch {
                        // Keep both the local draft and saved command available for recovery.
                      }
                      if (accepted) break;
                    }
                    reportFailure(
                      reply.kind === 'applied'
                        ? input.verb === 'track-color'
                          ? 'Track color saved. Check saved revision to load it or recover local edits.'
                          : 'Title applied to the saved project. Check saved revision to load it or recover local edits.'
                        : 'Title undone in the saved project. Check saved revision to load it or recover local edits.',
                    );
                    break;
                  case 'stale':
                  case 'unknown':
                    setTitleStatus(undefined);
                    reportFailure(
                      reply.kind === 'stale'
                        ? 'The saved revision changed. Check saved revision to load it or recover local edits.'
                        : input.verb === 'track-color'
                          ? 'The track color outcome could not be confirmed. Check saved revision before editing again. Your local edits are kept.'
                          : 'The title outcome could not be confirmed. Check saved revision before editing again. Your local edits are kept.',
                    );
                    break;
                  case 'rejected':
                    if (input.verb !== 'prepare') setTitleStatus(undefined);
                    break;
                }
                return reply.kind;
              } catch {
                return 'unavailable';
              } finally {
                approvedWrite = false;
                if (queued && !stopped) void startSave();
              }
            },
            runPreparedPlanImport: async (expectedRevision, readDraft, projection) => {
              const bridge = getPairedTitleBridge();
              if (bridge === undefined || !isWriterCurrent()) return { kind: 'unavailable' };
              pairedProjection = projection;
              if (projection.session.canRedo) return { kind: 'redo-blocked' };
              if (stopped || revisionCheckFailed || expectedRevision !== savedRevision)
                return { kind: 'check-revision' };
              if (reconciling || approvedWrite) return { kind: 'busy' };
              if (saving || queued) return { kind: 'draft' };
              approvedWrite = true;
              try {
                let registered = await registration;
                if (!isWriterCurrent() || stopped) return { kind: 'unavailable' };
                const reviewed = readDraft();
                const clean = await nativeLifecycle.matchesConfirmedDraft(
                  expectedRevision,
                  readDraft,
                  isWriterCurrent,
                );
                if (!isWriterCurrent()) return { kind: 'unavailable' };
                if (!clean || reviewed === undefined) return { kind: 'draft' };
                if (projection.session.canRedo) return { kind: 'redo-blocked' };
                if (queued) return { kind: 'draft' };
                let reply: PreparedPlanReply = registered
                  ? await invokePreparedPlanImport(bridge, entry.id, mountId, expectedRevision)
                  : { kind: 'remount-required' };
                if (reply.kind === 'remount-required' && isWriterCurrent() && !stopped) {
                  await revokePreparedPlanImport(bridge, entry.id, mountId).catch(() => undefined);
                  if (!isWriterCurrent() || stopped) return { kind: 'unavailable' };
                  mountId = crypto.randomUUID();
                  registration = registerPreparedPlanMount(
                    bridge,
                    entry.id,
                    mountId,
                    savedRevision,
                  );
                  registered = await registration;
                  if (!registered || !isWriterCurrent() || stopped) return { kind: 'unavailable' };
                  reply = await invokePreparedPlanImport(
                    bridge,
                    entry.id,
                    mountId,
                    expectedRevision,
                  );
                }
                if (reply.kind === 'remount-required') return { kind: 'unavailable' };
                if (!isWriterCurrent())
                  return reply.kind === 'applied' || reply.kind === 'applied-head-moved'
                    ? { kind: 'applied-recovery-required' }
                    : reply.kind === 'rejected'
                      ? reply
                      : { kind: reply.kind };
                if (reply.kind === 'applied-head-moved') {
                  revisionCheckFailed = true;
                  setState((current) =>
                    current.kind === 'native'
                      ? {
                          ...current,
                          recoveryHint: 'The saved project changed. Check saved revision.',
                        }
                      : current,
                  );
                  reportFailure(
                    'Edit plan saved, but the saved project changed. Check saved revision to recover your local edits.',
                  );
                  return { kind: 'applied-recovery-required' };
                }
                if (reply.kind === 'applied') {
                  let accepted = false;
                  try {
                    const prepared = preparePairedTrackColor(
                      projection,
                      {
                        verb: 'track-color',
                        compositionId: reply.plan.compositionId,
                        trackId: reply.plan.trackId,
                        color: reply.plan.color,
                      },
                      reviewed,
                    );
                    const local = prepared?.capture();
                    const current = () =>
                      isWriterCurrent() &&
                      !stopped &&
                      approvedWrite &&
                      local !== undefined &&
                      local.isCurrent();
                    if (
                      prepared !== undefined &&
                      local !== undefined &&
                      current() &&
                      (await nativeLifecycle.verifyProjectedHead(
                        prepared.saved,
                        reply.revision,
                        current,
                      )) &&
                      current()
                    ) {
                      if (local.kind === 'conflict') {
                        reportFailure(
                          'Track color conflict. The saved color and your local edit are kept. Check saved revision to recover both.',
                        );
                        return { kind: 'applied-recovery-required' };
                      }
                      const projectedCurrent = local.apply();
                      if (projectedCurrent !== undefined) {
                        const confirmationCurrent = () =>
                          isWriterCurrent() && !stopped && approvedWrite && projectedCurrent();
                        if (
                          confirmationCurrent() &&
                          (await nativeLifecycle.confirmProjectedHead(
                            prepared.saved,
                            reply.revision,
                            confirmationCurrent,
                          )) &&
                          confirmationCurrent()
                        ) {
                          setConfirmedRevision(reply.revision);
                          if (local.hadLocalEdits) queued = true;
                          accepted = true;
                        }
                      }
                    }
                  } catch {
                    // Keep both the local draft and saved command available for recovery.
                  }
                  if (!accepted) {
                    reportFailure(
                      'Track color saved. Check saved revision to load it or recover local edits.',
                    );
                    return { kind: 'applied-recovery-required' };
                  }
                  return { kind: 'applied' };
                } else if (reply.kind === 'already-applied' && reply.revision !== savedRevision) {
                  revisionCheckFailed = true;
                  setState((current) =>
                    current.kind === 'native'
                      ? {
                          ...current,
                          recoveryHint: 'The saved project changed. Check saved revision.',
                        }
                      : current,
                  );
                  return { kind: 'already-applied-head-moved' };
                } else if (reply.kind === 'receipt-unattributed') {
                  reportFailure(
                    'An edit plan receipt was found. Check saved revision to recover your local edits.',
                  );
                } else if (reply.kind === 'stale' || reply.kind === 'unknown') {
                  reportFailure(
                    reply.kind === 'stale'
                      ? 'The saved revision changed. Check saved revision to load it or recover local edits.'
                      : 'The track color outcome could not be confirmed. Check saved revision before editing again. Your local edits are kept.',
                  );
                }
                return reply.kind === 'rejected' ? reply : { kind: reply.kind };
              } catch {
                return { kind: 'unavailable' };
              } finally {
                approvedWrite = false;
                if (queued && !stopped) void startSave();
              }
            },
            beginApprovedWrite: () => {
              if (
                !isWriterCurrent() ||
                saving ||
                reconciling ||
                approvedWrite ||
                stopped ||
                revisionCheckFailed
              )
                return undefined;
              approvedWrite = true;
              let released = false;
              return () => {
                if (released) return;
                released = true;
                approvedWrite = false;
                if (queued) void startSave();
              };
            },
            acceptProjectedHead: async (bundle, revision, isProjectionCurrent) => {
              if (!isWriterCurrent() || stopped || reconciling || saving || !approvedWrite)
                return false;
              // Keep the browser projection fenced until the native witness is written.
              const isConfirmationCurrent = () => {
                if (!isWriterCurrent() || stopped || !approvedWrite) return false;
                try {
                  return isProjectionCurrent();
                } catch {
                  return false;
                }
              };
              reconciling = true;
              let accepted = false;
              try {
                const verified = await nativeLifecycle.confirmProjectedHead(
                  bundle,
                  revision,
                  isConfirmationCurrent,
                );
                if (!isWriterCurrent()) return false;
                if (verified && isConfirmationCurrent()) {
                  accepted = true;
                  setConfirmedRevision(revision);
                  return true;
                }
              } catch {
                // The exact native receipt remains available for recovery.
              } finally {
                reconciling = false;
                if (accepted && queued) void startSave();
              }
              reportFailure(
                'Could not confirm the new saved revision. Open the project again to recover it.',
              );
              return false;
            },
            registerInPlaceHeadSync: (sync) => {
              inPlaceHeadSync = sync;
            },
            refreshHeadInPlace: async (request) => {
              if (saving || reconciling || approvedWrite) return { kind: 'busy' };
              if (isBlockedByLocalWork(request?.canCommit)) return { kind: 'blocked-local-work' };
              if (!isWriterCurrent() || stopped || revisionCheckFailed) return { kind: 'failed' };
              reconciling = true;
              try {
                if (request?.readCurrentBundle !== undefined) {
                  const clean = await nativeLifecycle.matchesConfirmedDraft(
                    savedRevision,
                    request.readCurrentBundle,
                    isWriterCurrent,
                  );
                  if (!isWriterCurrent()) return { kind: 'failed' };
                  if (!clean || isBlockedByLocalWork(request.canCommit)) {
                    return { kind: 'blocked-local-work' };
                  }
                }
                const refreshed = await nativeLifecycle.refreshLatestHead(
                  isWriterCurrent,
                  () =>
                    !stopped && !revisionCheckFailed && !isBlockedByLocalWork(request?.canCommit),
                );
                if (!isWriterCurrent() || refreshed.kind === 'unavailable') {
                  return { kind: 'failed' };
                }
                if (refreshed.kind === 'blocked-local-work') {
                  return { kind: 'blocked-local-work' };
                }
                if (refreshed.kind === 'unchanged') {
                  return { kind: 'unchanged' };
                }
                if (stopped || revisionCheckFailed || isBlockedByLocalWork(request?.canCommit)) {
                  return { kind: 'blocked-local-work' };
                }
                setConfirmedRevision(refreshed.revision);
                rebindPairedMount(refreshed.revision);
                return {
                  kind: 'updated',
                  head: { revision: refreshed.revision, bundle: refreshed.bundle },
                };
              } catch {
                return { kind: 'failed' };
              } finally {
                reconciling = false;
                if (queued && !stopped && !revisionCheckFailed) void startSave();
              }
            },
          });
        }
      } catch {
        // Keep the Browser draft for recovery after a failed open.
      }
      if (isWriterCurrent()) setState({ kind: 'error' });
    };
    void open();
    return () => {
      active = false;
      revokeMount?.();
      stopWatching?.();
      lifecycle?.cancel();
    };
  }, [attempt, createLifecycle, entry, storage, writer]);

  const reopen = () => {
    let blockedDraft = false;
    try {
      blockedDraft = preventReopen?.() === true;
    } catch {
      blockedDraft = true;
    }
    if (blockedDraft || (state.kind === 'native' && !state.canReopen())) {
      setState((current) =>
        current.kind !== 'native'
          ? current
          : {
              ...current,
              notice: blockedDraft
                ? 'Finish your pending editor draft before checking the saved revision. Your local work is kept.'
                : 'Finish your pending Redo before checking the saved revision. Your local work is kept.',
            },
      );
      return;
    }
    setState({ kind: 'checking' });
    setAttempt((current) => current + 1);
  };
  if (state.kind === 'legacy') return children();
  if (state.kind === 'native') {
    return children(
      {
        requestSave: state.requestSave,
        flushSave: state.flushSave,
        readConfirmedRevision: state.readConfirmedRevision,
        confirmedRevision: state.confirmedRevision,
        confirmedAssets: state.confirmedAssets,
        matchesSavedDraft: state.matchesSavedDraft,
        beginApprovedWrite: state.beginApprovedWrite,
        acceptProjectedHead: state.acceptProjectedHead,
        refreshHeadInPlace: state.refreshHeadInPlace,
        registerInPlaceHeadSync: state.registerInPlaceHeadSync,
        ...(titleBridge === undefined
          ? {}
          : {
              pairedTitle: {
                status: titleStatus,
                run: state.runPairedTitle,
                importPlan: state.runPreparedPlanImport,
              },
            }),
        ...(state.notice === undefined ? {} : { notice: state.notice }),
        ...(state.recoveryHint === undefined ? {} : { recoveryHint: state.recoveryHint }),
        reopen,
      },
      state.draft,
    );
  }

  const downloadRecoveryPackage = async (
    bundle: ProjectDocumentBundle,
    suffix = 'recovery',
  ): Promise<void> => {
    setDownloading(true);
    setNotice(undefined);
    try {
      const { title, createdAt, updatedAt } = bundle.visual;
      const pkg = await createProjectPackageFromBundle(
        { ...entry, title, createdAt, updatedAt },
        bundle,
        assetBlobLoader === undefined ? {} : { assetBlobLoader },
      );
      const filename = title.replace(/[^a-z0-9._-]+/gi, '-').replace(/^-|-$/g, '') || 'joy-project';
      triggerBrowserDownload(
        new Blob([JSON.stringify(pkg, null, 2)], {
          type: 'application/vnd.joy-media.project+json',
        }),
        `${filename}-${suffix}.joyproject.json`,
      );
      const missing = pkg.media.filter((asset) => asset.status === 'missing').length;
      setNotice(
        missing === 0
          ? 'Recovery package downloaded.'
          : `Recovery package downloaded. ${missing} media files need relinking.`,
      );
    } catch {
      setNotice('Could not download the recovery package. Try again.');
    } finally {
      setDownloading(false);
    }
  };

  const title = state.kind === 'recovery' ? state.bundle.visual.title : entry.title;
  const localBundle = state.kind === 'recovery' ? state.localBundle : undefined;
  const tone =
    state.kind === 'checking'
      ? 'pending'
      : state.kind === 'error'
        ? 'error'
        : localBundle !== undefined
          ? 'conflict'
          : 'recovery';
  const eyebrow =
    state.kind === 'checking'
      ? 'Opening project'
      : state.kind === 'error'
        ? 'Verification error'
        : localBundle !== undefined
          ? 'Revision conflict'
          : 'Saved recovery';
  return (
    <main
      className="project-library desktop-project-open-page"
      data-tone={tone}
      aria-labelledby="desktop-project-open-title"
    >
      <section className="desktop-project-open" aria-busy={state.kind === 'checking'}>
        <div className="desktop-project-open-head">
          <div className={`desktop-project-open-badge is-${tone}`} aria-hidden="true">
            {state.kind === 'checking' ? (
              <span className="desktop-project-open-spinner" />
            ) : state.kind === 'error' ? (
              <WarningIcon />
            ) : localBundle !== undefined ? (
              <HistoryIcon />
            ) : (
              <DownloadIcon />
            )}
          </div>
          <div className="desktop-project-open-heading">
            <span className={`desktop-project-open-eyebrow is-${tone}`}>{eyebrow}</span>
            <h1 id="desktop-project-open-title">{title}</h1>
          </div>
        </div>
        <div className="desktop-project-open-body">
          {state.kind === 'checking' && <p role="status">Checking the saved revision…</p>}
          {state.kind === 'error' && (
            <p role="status">Could not verify the saved revision. Try opening the project again.</p>
          )}
          {state.kind === 'recovery' && (
            <p>
              {localBundle === undefined
                ? 'A saved revision is available for recovery. Download an editable copy to open or share it.'
                : 'The saved revision and your local draft differ. Download either copy as an editable project.'}
            </p>
          )}
        </div>
        <div className="desktop-project-open-actions">
          <button type="button" className="desktop-project-open-btn is-subtle" onClick={onBack}>
            <FolderIcon />
            <span>Projects Library</span>
          </button>
          {state.kind === 'error' && (
            <button type="button" className="desktop-project-open-btn is-accent" onClick={reopen}>
              <HistoryIcon />
              <span>Retry</span>
            </button>
          )}
          {state.kind === 'recovery' && (
            <>
              {state.openSaved !== undefined && (
                <button
                  type="button"
                  className="desktop-project-open-btn is-accent"
                  disabled={openingSaved || downloading}
                  onClick={() => void state.openSaved?.()}
                >
                  <CheckIcon />
                  <span>{openingSaved ? 'Opening saved revision…' : 'Open saved revision'}</span>
                </button>
              )}
              <button
                type="button"
                className={
                  state.openSaved === undefined
                    ? 'desktop-project-open-btn is-accent'
                    : 'desktop-project-open-btn is-subtle'
                }
                disabled={downloading || openingSaved}
                onClick={() => void downloadRecoveryPackage(state.bundle)}
              >
                <DownloadIcon />
                <span>
                  {downloading
                    ? 'Preparing recovery package…'
                    : 'Download editable recovery package'}
                </span>
              </button>
            </>
          )}
          {localBundle !== undefined && (
            <button
              type="button"
              className="desktop-project-open-btn is-subtle"
              disabled={downloading}
              onClick={() => void downloadRecoveryPackage(localBundle, 'local-draft')}
            >
              <DownloadIcon />
              <span>Download local draft</span>
            </button>
          )}
        </div>
        {notice !== undefined && (
          <p className="desktop-project-open-notice" role="status">
            <InfoIcon />
            <span>{notice}</span>
          </p>
        )}
      </section>
    </main>
  );
}
