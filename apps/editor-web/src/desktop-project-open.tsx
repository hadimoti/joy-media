import { useEffect, useState, type ReactNode } from 'react';
import { triggerBrowserDownload } from '@joy-media/renderer-pixi/browser-export';
import type { ProjectDocumentBundle } from '@joy-media/project-persistence';
import type { ProjectCatalogEntry } from './project-catalog.js';
import type { ProjectWriterHandle, ProjectWriterStorage } from './project-writer.js';
import type { ProjectHeadReadResult } from './project-head-client.js';
import { hydrateNativeEditorSessionDraft } from './editor-session-hydration.js';
import {
  createProjectPackageFromBundle,
  type CreateProjectPackageOptions,
} from './project-package.js';

type OpenState =
  | { readonly kind: 'checking' }
  | { readonly kind: 'legacy' }
  | { readonly kind: 'recovery'; readonly bundle: ProjectDocumentBundle }
  | { readonly kind: 'error' };

interface DesktopProjectOpenGateProps {
  readonly entry: ProjectCatalogEntry;
  readonly readHead: (projectId: string) => Promise<ProjectHeadReadResult>;
  readonly storage: ProjectWriterStorage;
  readonly writer: ProjectWriterHandle;
  readonly assetBlobLoader?: CreateProjectPackageOptions['assetBlobLoader'];
  readonly onBack: () => void;
  readonly children: ReactNode;
}

/**
 * Resolve the persisted authority before constructing the legacy workspace.
 * Native heads can be recovered here while native saves are integrated separately.
 */
export function DesktopProjectOpenGate({
  entry,
  readHead,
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
    void readHead(entry.id).then(
      (result) => {
        if (!active) return;
        if (result.kind === 'missing' && result.projectId === entry.id) {
          setState({ kind: 'legacy' });
        } else {
          try {
            if (
              result.kind === 'found' &&
              result.projectId === entry.id &&
              hydrateNativeEditorSessionDraft(storage, entry, result.bundle, writer).bundle !==
                undefined
            ) {
              setState({ kind: 'recovery', bundle: result.bundle });
              return;
            }
          } catch {
            // Keep the browser's project history available for a later recovery.
          }
          setState({ kind: 'error' });
        }
      },
      () => {
        if (active) setState({ kind: 'error' });
      },
    );
    return () => {
      active = false;
    };
  }, [attempt, entry, readHead, storage, writer]);

  if (state.kind === 'legacy') return children;

  const downloadRecoveryPackage = async (bundle: ProjectDocumentBundle): Promise<void> => {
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
        `${filename}-recovery.joyproject.json`,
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
            A saved revision is available for recovery. Download an editable copy to open or share
            it.
          </p>
        )}
        <div className="desktop-project-open-actions">
          <button type="button" className="ghost-button" onClick={onBack}>
            Projects Library
          </button>
          {state.kind === 'error' && (
            <button
              type="button"
              className="primary-button"
              onClick={() => {
                setState({ kind: 'checking' });
                setAttempt((current) => current + 1);
              }}
            >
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
        </div>
        {notice !== undefined && <p role="status">{notice}</p>}
      </section>
    </main>
  );
}
