import type { JoyProjectV1, SceneDocumentV1 } from '@joy-media/project-schema';
import { Component, lazy, Suspense, useCallback } from 'react';
import type { ErrorInfo, ReactNode } from 'react';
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
        <p className="empty-hint" role="status">
          3D preview unavailable.
        </p>
      );
    }
    return this.props.children;
  }
}

function resolveEditableSceneForSelection(
  project: Pick<JoyProjectV1, 'sceneDocuments' | 'sceneClips'>,
  selectedClipIds: readonly string[],
): SceneDocumentV1 | undefined {
  const docs = project.sceneDocuments;
  if (docs === undefined) return undefined;
  if (selectedClipIds.length === 1) {
    const clip = project.sceneClips?.[selectedClipIds[0]!];
    return clip !== undefined ? docs[clip.sceneId] : undefined;
  }
  if (selectedClipIds.length !== 0) return undefined;
  const ids = Object.keys(docs).sort();
  return ids.length > 0 ? docs[ids[0]!] : undefined;
}

/** A first-class editor workspace for local 3D scene authoring, preview, and glTF/GLB export. */
export function Scene3DPanel({
  session,
  onAdd3DRender,
  onExportScene,
  selectedClipIds = [],
}: {
  readonly session: EditorSession;
  readonly onAdd3DRender: (asset: JoyCode3DRenderAsset) => Promise<void>;
  readonly onExportScene?: (artifact: JoyCode3DExportArtifact) => void;
  readonly selectedClipIds?: readonly string[];
}) {
  const savedScene = resolveThreeDSceneForSelection(session.visualProject, selectedClipIds);
  const editableScene =
    savedScene === undefined
      ? resolveEditableSceneForSelection(session.visualProject, selectedClipIds)
      : undefined;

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
    },
    [session],
  );

  const viewerKey = JSON.stringify([
    session.visualProject.id,
    savedScene?.sceneId ?? null,
    savedScene === undefined ? selectedClipIds : null,
  ]);
  return (
    // Match the accessible-shell contract every other panel follows: a named
    // `article` root that exists even while the lazy viewer chunk is loading.
    <article className="joy-panel-root scene3d-panel" dir="ltr" aria-label="3D Scene">
      <Suspense fallback={null}>
        <Scene3DViewerBoundary key={viewerKey}>
          <JoyCode3DViewer
            {...(savedScene === undefined ? {} : { savedScene })}
            {...(editableScene === undefined ? {} : { editableScene })}
            onCommitSceneDocument={commitSceneDocument}
            {...(onExportScene === undefined ? {} : { onExportScene })}
            onAddToTimeline={onAdd3DRender}
          />
        </Scene3DViewerBoundary>
      </Suspense>
    </article>
  );
}
