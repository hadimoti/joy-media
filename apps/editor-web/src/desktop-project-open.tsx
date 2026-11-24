import { useEffect, useState, type ReactNode } from 'react';
import { triggerBrowserDownload } from '@joy-media/renderer-pixi/browser-export';
import type { ProjectDocumentBundle } from '@joy-media/project-persistence';
import {
  getCatalogProject,
  upsertCatalogProject,
  type ProjectCatalogEntry,
} from './project-catalog.js';
import type { ProjectWriterHandle, ProjectWriterStorage } from './project-writer.js';
import type { ProjectHeadLifecycle } from './project-head-lifecycle.js';
import type { AdoptedNativeDraftSession } from './native-editor-draft-adoption.js';
import {
  hydrateLegacyEditorSessionDraft,
  hydrateNativeEditorSessionDraft,
  readCompleteEditorSessionBundle,
} from './editor-session-hydration.js';
import {
  createProjectPackageFromBundle,
  type CreateProjectPackageOptions,
} from './project-package.js';

type OpenState =
  | { readonly kind: 'checking' }
  | { readonly kind: 'legacy' }
  | {
      readonly kind: 'native';
      readonly requestSave: () => void;
      readonly confirmedRevision: string;
      readonly beginApprovedWrite: () => (() => void) | undefined;
      readonly acceptProjectedHead: (
        bundle: ProjectDocumentBundle,
        revision: string,
      ) => Promise<boolean>;
      readonly notice?: string;
      readonly draft?: AdoptedNativeDraftSession;
    }
  | {
      readonly kind: 'recovery';
      readonly bundle: ProjectDocumentBundle;
      readonly localBundle?: ProjectDocumentBundle;
    }
  | { readonly kind: 'error' };

export interface DesktopProjectSaveStatus {
  readonly requestSave: () => void;
  readonly confirmedRevision: string;
  readonly beginApprovedWrite: () => (() => void) | undefined;
  readonly acceptProjectedHead: (
    bundle: ProjectDocumentBundle,
    revision: string,
  ) => Promise<boolean>;
  readonly notice?: string;
  readonly reopen: () => void;
}

interface DesktopProjectOpenGateProps {
  readonly entry: ProjectCatalogEntry;
  readonly createLifecycle: (projectId: string) => Promise<ProjectHeadLifecycle | undefined>;
  readonly storage: ProjectWriterStorage;
  readonly writer: ProjectWriterHandle;
  readonly assetBlobLoader?: CreateProjectPackageOptions['assetBlobLoader'];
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
  onBack,
  children,
}: DesktopProjectOpenGateProps) {
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<OpenState>({ kind: 'checking' });
  const [downloading, setDownloading] = useState(false);
  const [notice, setNotice] = useState<string>();

  useEffect(() => {
    let active = true;
    let lifecycle: ProjectHeadLifecycle | undefined;
    let adoptedDraft: AdoptedNativeDraftSession | undefined;
    let adoptedDraftUnavailable = false;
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
          if (
            hydrateNativeEditorSessionDraft(storage, entry, bundle, writer).bundle === undefined
          ) {
            setState({ kind: 'error' });
          } else {
            setState({
              kind: 'recovery',
              bundle,
              ...(localBundle === undefined ? {} : { localBundle }),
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
          let queued = false;
          let saving = false;
          let reconciling = false;
          let approvedWrite = false;
          let stopped = false;
          const reportFailure = (message: string) => {
            if (!isWriterCurrent()) return;
            stopped = true;
            setState((current) =>
              current.kind === 'native' ? { ...current, notice: message } : current,
            );
          };
          const setConfirmedRevision = (confirmedRevision: string) => {
            setState((current) =>
              current.kind === 'native' && current.confirmedRevision !== confirmedRevision
                ? { ...current, confirmedRevision }
                : current,
            );
          };
          const drain = async () => {
            if (saving || reconciling || approvedWrite || stopped) return;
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
          setState({
            kind: 'native',
            confirmedRevision: initialRevision,
            ...(draft === undefined ? {} : { draft }),
            ...(initialNotice === undefined ? {} : { notice: initialNotice }),
            requestSave: () => {
              queued = true;
              void drain();
            },
            beginApprovedWrite: () => {
              if (!isWriterCurrent() || saving || reconciling || approvedWrite || stopped)
                return undefined;
              approvedWrite = true;
              let released = false;
              return () => {
                if (released) return;
                released = true;
                approvedWrite = false;
                if (queued) void drain();
              };
            },
            acceptProjectedHead: async (bundle, revision) => {
              if (!isWriterCurrent() || stopped || reconciling || saving || !approvedWrite)
                return false;
              reconciling = true;
              let accepted = false;
              try {
                const verified = await nativeLifecycle.confirmProjectedHead(
                  bundle,
                  revision,
                  isWriterCurrent,
                );
                if (!isWriterCurrent()) return false;
                if (verified) {
                  accepted = true;
                  setConfirmedRevision(revision);
                  return true;
                }
              } catch {
                // The exact native receipt remains available for recovery.
              } finally {
                reconciling = false;
                if (accepted && queued) void drain();
              }
              reportFailure(
                'Could not confirm the new saved revision. Open the project again to recover it.',
              );
              return false;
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
      lifecycle?.cancel();
    };
  }, [attempt, createLifecycle, entry, storage, writer]);

  const reopen = () => {
    setState({ kind: 'checking' });
    setAttempt((current) => current + 1);
  };
  if (state.kind === 'legacy') return children();
  if (state.kind === 'native') {
    return children(
      {
        requestSave: state.requestSave,
        confirmedRevision: state.confirmedRevision,
        beginApprovedWrite: state.beginApprovedWrite,
        acceptProjectedHead: state.acceptProjectedHead,
        ...(state.notice === undefined ? {} : { notice: state.notice }),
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
  return (
    <main className="project-library" aria-labelledby="desktop-project-open-title">
      <section className="desktop-project-open" aria-busy={state.kind === 'checking'}>
        <h1 id="desktop-project-open-title">{title}</h1>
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
        <div className="desktop-project-open-actions">
          <button type="button" className="ghost-button" onClick={onBack}>
            Projects Library
          </button>
          {state.kind === 'error' && (
            <button type="button" className="primary-button" onClick={reopen}>
              Retry
            </button>
          )}
          {state.kind === 'recovery' && (
            <button
              type="button"
              className="primary-button"
              disabled={downloading}
              onClick={() => void downloadRecoveryPackage(state.bundle)}
            >
              {downloading ? 'Preparing recovery package…' : 'Download editable recovery package'}
            </button>
          )}
          {localBundle !== undefined && (
            <button
              type="button"
              className="ghost-button"
              disabled={downloading}
              onClick={() => void downloadRecoveryPackage(localBundle, 'local-draft')}
            >
              Download local draft
            </button>
          )}
        </div>
        {notice !== undefined && <p role="status">{notice}</p>}
      </section>
    </main>
  );
}
