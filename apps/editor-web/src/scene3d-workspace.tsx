import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useAgentPreviewSnapshot } from './agent-preview-store.js';
import { EditorPanelContext } from './editor-panel-context.js';
import {
  resolveThreeDSceneForSelection,
  THREE_D_CLIP_SCENES_PLUGIN_KEY,
} from './three-d-render-layer.js';
import type { JoyProjectV1 } from '@joy-media/project-schema';

export type SceneEditTarget =
  | {
      readonly kind: 'new' | 'draft';
      readonly projectId: string;
      readonly sceneId: string;
      readonly label: string;
    }
  | {
      readonly kind: 'clip';
      readonly projectId: string;
      readonly clipId: string;
      readonly sceneId: string;
      readonly label: string;
    };

export function resolveSceneEditTarget(
  project: JoyProjectV1,
  selectedIds: readonly string[],
): SceneEditTarget | undefined {
  const clipId = selectedIds.length === 1 ? selectedIds[0] : undefined;
  if (clipId === undefined) return undefined;
  const sceneId = project.sceneClips?.[clipId]?.sceneId;
  const document = sceneId === undefined ? undefined : project.sceneDocuments?.[sceneId];
  const saved =
    document === undefined ? resolveThreeDSceneForSelection(project, selectedIds) : undefined;
  const boundSceneId = document?.id ?? saved?.sceneId;
  if (boundSceneId === undefined) return undefined;
  return {
    kind: 'clip',
    projectId: project.id,
    clipId,
    sceneId: boundSceneId,
    label: `3D Scene: ${boundSceneId}`,
  };
}

export function unplacedSceneDocuments(project: JoyProjectV1): readonly string[] {
  const occupied = new Set(Object.values(project.sceneClips ?? {}).map((clip) => clip.sceneId));
  const legacyBindings = project.pluginData[THREE_D_CLIP_SCENES_PLUGIN_KEY];
  if (
    legacyBindings !== null &&
    typeof legacyBindings === 'object' &&
    !Array.isArray(legacyBindings)
  ) {
    for (const id of Object.values(legacyBindings)) {
      if (typeof id === 'string') occupied.add(id);
    }
  }
  return Object.keys(project.sceneDocuments ?? {})
    .filter((sceneId) => !occupied.has(sceneId))
    .sort();
}

function isUnplacedScene(project: JoyProjectV1, sceneId: string): boolean {
  return unplacedSceneDocuments(project).includes(sceneId);
}

function targetKey(target: SceneEditTarget | undefined): string | undefined {
  if (target === undefined) return undefined;
  return JSON.stringify(
    target.kind === 'clip'
      ? [target.projectId, target.clipId, target.sceneId]
      : [target.projectId, target.sceneId],
  );
}

export type Scene3DRegistrationToken = object | symbol | string;

interface Scene3DWorkspaceValue {
  readonly draft: SceneEditTarget | undefined;
  readonly draftKey: string | undefined;
  readonly selected: SceneEditTarget | undefined;
  readonly active: boolean;
  readonly canEdit: boolean;
  readonly viewportHost: HTMLDivElement | null;
  readonly registerMonitor: (available: boolean, token?: Scene3DRegistrationToken) => void;
  readonly registerInspector: (available: boolean, token?: Scene3DRegistrationToken) => void;
  readonly setViewportHost: (
    host: HTMLDivElement | null,
    previous?: HTMLDivElement | null,
  ) => void;
  readonly edit: (target: SceneEditTarget) => void;
  readonly newScene: () => void;
  readonly returnToProgram: () => void;
}

function useAvailabilityRegistry() {
  const tokensRef = useRef<Set<Scene3DRegistrationToken>>(new Set());
  const anonymousCountRef = useRef(0);
  const [available, setAvailable] = useState(false);

  const register = useCallback((mounted: boolean, token?: Scene3DRegistrationToken) => {
    if (token !== undefined) {
      if (mounted) tokensRef.current.add(token);
      else tokensRef.current.delete(token);
    } else if (mounted) {
      anonymousCountRef.current += 1;
    } else {
      anonymousCountRef.current = Math.max(0, anonymousCountRef.current - 1);
    }
    setAvailable(tokensRef.current.size + anonymousCountRef.current > 0);
  }, []);

  return [available, register] as const;
}

const Scene3DWorkspaceContext = createContext<Scene3DWorkspaceValue | undefined>(undefined);

export function useScene3DWorkspace(): Scene3DWorkspaceValue | undefined {
  return useContext(Scene3DWorkspaceContext);
}

export function Scene3DWorkspaceProvider({ children }: { readonly children: ReactNode }) {
  const editor = useContext(EditorPanelContext);
  const preview = useAgentPreviewSnapshot();
  const [monitorAvailable, registerMonitor] = useAvailabilityRegistry();
  const [inspectorAvailable, registerInspector] = useAvailabilityRegistry();
  const [viewportHost, setViewportHostState] = useState<HTMLDivElement | null>(null);
  const setViewportHost = useCallback(
    (host: HTMLDivElement | null, previous?: HTMLDivElement | null) => {
      setViewportHostState((current) => {
        if (host === null && previous !== undefined && current !== previous) return current;
        return host;
      });
    },
    [],
  );
  const [editRequested, setEditRequested] = useState(false);
  const [lastTarget, setLastTarget] = useState<SceneEditTarget>();
  const returnToProgram = useCallback(() => setEditRequested(false), []);

  const project = editor?.visualProject;
  const selectedIds = editor?.state.selectedIds;
  const selected = useMemo(
    () =>
      project === undefined || selectedIds === undefined
        ? undefined
        : resolveSceneEditTarget(project, selectedIds),
    [project, selectedIds],
  );
  const staged = preview.document !== undefined || preview.timeline !== undefined;
  const draft = lastTarget?.projectId === project?.id ? lastTarget : undefined;
  const draftKey = targetKey(draft);
  const selectionMatches =
    draft?.kind === 'clip'
      ? draftKey === targetKey(selected)
      : selectedIds?.length === 0 &&
        (draft?.kind === 'new' ||
          (draft?.kind === 'draft' &&
            project !== undefined &&
            isUnplacedScene(project, draft.sceneId)));
  const canEdit = monitorAvailable && inspectorAvailable && !staged;
  const active = editRequested && canEdit && selectionMatches && editor?.state.playing !== true;

  useLayoutEffect(() => {
    if (!active && editRequested) returnToProgram();
  }, [active, editRequested, returnToProgram]);

  const edit = (target: SceneEditTarget) => {
    if (!canEdit) return;
    if (editor?.state.playing === true) editor.togglePlayback();
    if (target.kind !== 'clip') editor?.clearSelection();
    setLastTarget(target);
    setEditRequested(true);
  };

  return (
    <Scene3DWorkspaceContext.Provider
      value={{
        draft,
        draftKey,
        selected,
        active,
        canEdit,
        viewportHost,
        registerMonitor,
        registerInspector,
        setViewportHost,
        edit,
        newScene: () => {
          if (project === undefined) return;
          edit({
            kind: 'new',
            projectId: project.id,
            sceneId: `scene-${crypto.randomUUID()}`,
            label: 'New 3D scene',
          });
        },
        returnToProgram,
      }}
    >
      {children}
    </Scene3DWorkspaceContext.Provider>
  );
}
