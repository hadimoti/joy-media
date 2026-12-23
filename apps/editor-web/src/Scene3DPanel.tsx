import type { JoyProjectV1, SceneDocumentV1 } from '@joy-media/project-schema';
import {
  Component,
  lazy,
  Suspense,
  useCallback,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { EditorPanelContext } from './editor-panel-context.js';
import { unplacedSceneDocuments, useScene3DWorkspace } from './scene3d-workspace.js';
import type { ErrorInfo, KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react';
import type { JoyCode3DExportArtifact, JoyCode3DRenderAsset } from './JoyCode3DViewer.js';
import type { EditorSession } from './editor-session.js';
import { resolveThreeDSceneForSelection } from './three-d-render-layer.js';

const JoyCode3DViewer = lazy(() =>
  import('./JoyCode3DViewer.js').then((module) => ({ default: module.JoyCode3DViewer })),
);

class Scene3DViewerBoundary extends Component<
  { readonly children: ReactNode },
  { readonly failed: boolean }
> {
  override state = { failed: false };

  static getDerivedStateFromError(): { readonly failed: boolean } {
    return { failed: true };
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo): void {}

  override render(): ReactNode {
    if (this.state.failed) {
      return (
        <div className="scene3d-viewer-fallback" data-scene3d-error-fallback="true">
          <p className="empty-hint" role="status">
            3D preview unavailable.
          </p>
          <button
            type="button"
            className="joy-code-3d-btn"
            onClick={() => this.setState({ failed: false })}
          >
            Retry
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

function resolveEditableSceneForSelection(
  project: Pick<JoyProjectV1, 'sceneDocuments' | 'sceneClips'>,
  selectedClipIds: readonly string[],
): SceneDocumentV1 | undefined {
  const clipId = selectedClipIds.length === 1 ? selectedClipIds[0] : undefined;
  const clip = clipId === undefined ? undefined : project.sceneClips?.[clipId];
  return clip === undefined ? undefined : project.sceneDocuments?.[clip.sceneId];
}

/** A first-class editor workspace for local 3D scene authoring, preview, and glTF/GLB export. */
export function Scene3DPanel({
  session,
  onAdd3DRender,
  onExportScene,
  onSceneCommit,
  selectedClipIds = [],
  ownerVisible = true,
}: {
  readonly session: EditorSession;
  readonly onAdd3DRender: (asset: JoyCode3DRenderAsset) => Promise<void>;
  readonly onExportScene?: (artifact: JoyCode3DExportArtifact) => void;
  readonly onSceneCommit?: () => void;
  readonly selectedClipIds?: readonly string[];
  readonly ownerVisible?: boolean;
}) {
  const workspace = useScene3DWorkspace();
  const inspectorTokenRef = useRef<symbol | null>(null);
  if (inspectorTokenRef.current === null) inspectorTokenRef.current = Symbol('inspector');
  const registerInspector = workspace?.registerInspector;
  useLayoutEffect(() => {
    const token = inspectorTokenRef.current!;
    if (!ownerVisible) {
      registerInspector?.(false, token);
      return undefined;
    }
    registerInspector?.(true, token);
    return () => registerInspector?.(false, token);
  }, [ownerVisible, registerInspector]);

  const [portalRoot] = useState(() => {
    const element = document.createElement('div');
    element.className = 'monitor-scene-edit-frame';
    return element;
  });
  const host = workspace?.viewportHost;
  useLayoutEffect(() => {
    if (host === null || host === undefined) return;
    host.appendChild(portalRoot);
    return () => portalRoot.remove();
  }, [host, portalRoot]);

  const panelContext = useContext(EditorPanelContext);
  const project = panelContext?.visualProject ?? session.visualProject;
  const rootComposition =
    project.compositions !== undefined && project.rootCompositionId !== undefined
      ? project.compositions[project.rootCompositionId]
      : undefined;
  const outputSize =
    rootComposition !== undefined &&
    Number.isFinite(rootComposition.width) &&
    Number.isFinite(rootComposition.height) &&
    rootComposition.width > 0 &&
    rootComposition.height > 0
      ? { width: rootComposition.width, height: rootComposition.height }
      : undefined;
  const draft = workspace?.draft;
  const editingIds =
    workspace === undefined ? selectedClipIds : draft?.kind === 'clip' ? [draft.clipId] : [];
  const clipId = editingIds.length === 1 ? editingIds[0] : undefined;
  const legacyScene =
    clipId !== undefined && project.sceneClips?.[clipId] === undefined
      ? resolveThreeDSceneForSelection(project, editingIds)
      : undefined;
  const [lastCommittedSceneId, setLastCommittedSceneId] = useState<string | undefined>(undefined);
  const editableScene =
    draft === undefined
      ? (resolveEditableSceneForSelection(project, editingIds) ??
        (legacyScene === undefined ? undefined : project.sceneDocuments?.[legacyScene.sceneId]) ??
        (lastCommittedSceneId === undefined
          ? undefined
          : project.sceneDocuments?.[lastCommittedSceneId]))
      : project.sceneDocuments?.[draft.sceneId];
  const savedScene = editableScene === undefined ? legacyScene : undefined;
  const sourceClipId =
    legacyScene !== undefined && editableScene?.id === legacyScene.sceneId ? clipId : undefined;

  const commitSceneDocument = useCallback(
    (nextScene: SceneDocumentV1, label: string) => {
      if (typeof session.dispatchCompound !== 'function') return;
      const expectedVisualProject = session.visualProject;
      const nextProject: JoyProjectV1 = {
        ...expectedVisualProject,
        updatedAt: new Date().toISOString(),
        sceneDocuments: {
          ...(expectedVisualProject.sceneDocuments ?? {}),
          [nextScene.id]: structuredClone(nextScene),
        },
      };
      session.dispatchCompound(label, {
        expectedVisualProject,
        document: nextProject,
      });
      setLastCommittedSceneId(nextScene.id);
      onSceneCommit?.();
    },
    [onSceneCommit, session],
  );

  const undoSceneDocument = useCallback(() => {
    if (panelContext?.undo !== undefined) {
      panelContext.undo();
      return;
    }
    if (typeof session.undo !== 'function' || !session.canUndo) return;
    session.undo();
    onSceneCommit?.();
  }, [onSceneCommit, panelContext, session]);

  const redoSceneDocument = useCallback(() => {
    if (panelContext?.redo !== undefined) {
      panelContext.redo();
      return;
    }
    if (typeof session.redo !== 'function' || !session.canRedo) return;
    session.redo();
    onSceneCommit?.();
  }, [onSceneCommit, panelContext, session]);

  const handlePanelKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLElement>) => {
      if (event.defaultPrevented || event.nativeEvent.isComposing) return;
      const mod = event.ctrlKey || event.metaKey;
      if (!mod || event.altKey) return;
      const target = event.target as HTMLElement | null;
      const tag = target?.tagName?.toUpperCase();
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable) {
        return;
      }
      const lower = event.key.toLowerCase();
      if (lower === 'z' && !event.shiftKey) {
        event.preventDefault();
        event.stopPropagation();
        undoSceneDocument();
      } else if ((lower === 'z' && event.shiftKey) || lower === 'y') {
        event.preventDefault();
        event.stopPropagation();
        redoSceneDocument();
      }
    },
    [redoSceneDocument, undoSceneDocument],
  );

  const viewerKey = workspace?.draftKey ?? JSON.stringify([project.id, editingIds]);
  const active = workspace?.active ?? true;
  const captureOwner = useRef<
    { readonly session: EditorSession; readonly active: boolean } | undefined
  >(undefined);
  useLayoutEffect(() => {
    captureOwner.current = { session, active };
    return () => {
      captureOwner.current = undefined;
    };
  }, [session, active, viewerKey]);
  const prepareCaptureGuard = useCallback(() => {
    const owner = captureOwner.current;
    const revision = owner?.session.projectRevisionId;
    return () =>
      owner !== undefined &&
      owner.active &&
      captureOwner.current === owner &&
      owner.session.projectRevisionId === revision;
  }, []);
  const [unplacedSceneId, setUnplacedSceneId] = useState('');
  const unplacedIds = workspace === undefined || active ? [] : unplacedSceneDocuments(project);
  const draftChoice = unplacedIds.includes(unplacedSceneId) ? unplacedSceneId : '';
  const resumeTarget =
    draft === undefined || draft.kind === 'clip'
      ? undefined
      : editableScene === undefined || unplacedIds.includes(draft.sceneId)
        ? draft
        : undefined;

  return (
    <article
      className="joy-panel-root scene3d-panel"
      dir="ltr"
      aria-label="3D Scene"
      onKeyDown={handlePanelKeyDown}
    >
      {workspace !== undefined && !active && (
        <div className="joy-code-3d-toolbar">
          {workspace.selected !== undefined && (
            <button
              type="button"
              className="joy-code-3d-btn"
              disabled={!workspace.canEdit}
              onClick={() => workspace.selected !== undefined && workspace.edit(workspace.selected)}
            >
              Edit 3D
            </button>
          )}
          <button
            type="button"
            className="joy-code-3d-btn"
            disabled={!workspace.canEdit}
            onClick={workspace.newScene}
          >
            New Scene
          </button>
          {resumeTarget !== undefined && (
            <button
              type="button"
              className="joy-code-3d-btn"
              disabled={!workspace.canEdit}
              onClick={() => workspace.edit(resumeTarget)}
            >
              Resume Draft
            </button>
          )}
          {unplacedIds.length > 0 && (
            <div className="joy-code-3d-draft-picker">
              <select
                aria-label="Saved 3D drafts"
                value={draftChoice}
                onChange={(event) => setUnplacedSceneId(event.currentTarget.value)}
              >
                <option value="">Saved drafts</option>
                {unplacedIds.map((sceneId) => (
                  <option key={sceneId} value={sceneId}>
                    {sceneId}
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="joy-code-3d-btn"
                disabled={!workspace.canEdit || draftChoice === ''}
                onClick={() =>
                  workspace.edit({
                    kind: 'draft',
                    projectId: project.id,
                    sceneId: draftChoice,
                    label: `3D Draft: ${draftChoice}`,
                  })
                }
              >
                Open Draft
              </button>
            </div>
          )}
          {!workspace.canEdit && (
            <span className="joy-code-3d-status">
              3D editing requires an available Program Monitor.
            </span>
          )}
        </div>
      )}
      {workspace !== undefined &&
        !active &&
        workspace.selected === undefined &&
        draft === undefined && (
          <div className="scene3d-empty-state" role="status">
            <p className="scene3d-empty-title">No 3D scene open</p>
            <p className="scene3d-empty-copy">
              {unplacedIds.length > 0
                ? 'Select a 3D clip on the timeline, open a saved draft above, or choose New Scene to build a scene and export .glb or rendered clips.'
                : 'Select a 3D clip on the timeline or choose New Scene above to build a scene, place .glb/.gltf models, and render to the timeline.'}
            </p>
          </div>
        )}
      {(workspace === undefined || draft !== undefined) && (
        <div className="scene3d-controls" hidden={!active}>
          <Suspense fallback={active ? <p role="status">Loading 3D scene…</p> : null}>
            <Scene3DViewerBoundary key={viewerKey}>
              <JoyCode3DViewer
                {...(savedScene === undefined ? {} : { savedScene })}
                {...(editableScene === undefined ? {} : { editableScene })}
                {...(draft === undefined ? {} : { initialDocumentId: draft.sceneId })}
                {...(workspace === undefined
                  ? {}
                  : { viewportPortal: portalRoot, viewportVisible: active && host != null })}
                {...(sourceClipId === undefined
                  ? {
                      onCommitSceneDocument: commitSceneDocument,
                      onUndoScene: undoSceneDocument,
                      onRedoScene: redoSceneDocument,
                    }
                  : { sourceClipId })}
                prepareCaptureGuard={prepareCaptureGuard}
                {...(outputSize === undefined ? {} : { outputSize })}
                {...(onExportScene === undefined ? {} : { onExportScene })}
                onAddToTimeline={onAdd3DRender}
              />
            </Scene3DViewerBoundary>
          </Suspense>
        </div>
      )}
    </article>
  );
}
