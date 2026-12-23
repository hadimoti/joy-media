/**
 * Read-only, bounded, path-free 3D scene fact projection and placement safety
 * checks for Joy Agent.
 *
 * Security / privacy boundary:
 * - Never exposes raw OS paths, URLs, portable relative model/texture paths, or
 *   raw mesh vertex/index/weight buffers.
 * - Bounds every per-scene list (`objects` <= 12, `materials` <= 12, etc.) and
 *   pages scenes deterministically by `cursor` and `pageSize`.
 */

import {
  computeSceneWorldBounds,
  type JoyProjectV1,
  type SceneClipPlaybackMode,
  type SceneClipV1,
  type SceneDocumentV1,
  type SceneNodeV1,
  type SceneVector3,
  type SpikeProject,
} from '@joy-media/project-schema';

export const SCENE_FACTS_MAX_OBJECTS = 12;
export const SCENE_FACTS_MAX_MATERIALS = 12;
export const SCENE_FACTS_MAX_CAMERAS = 16;
export const SCENE_FACTS_MAX_ANIMATIONS = 32;
export const SCENE_FACTS_MAX_USAGES = 32;
export const SCENE_FACTS_DEFAULT_PAGE_SIZE = 8;
export const SCENE_FACTS_MAX_PAGE_SIZE = 32;

const MAX_LABEL_CHARS = 120;
const UNSAFE_PATH_OR_SECRET_PATTERN =
  /(?:https?:\/\/|ftp:\/\/|file:\/\/|(?:[A-Za-z]:[\\/]|\\\\)[^\s]+|\/(?:Users|home|opt|tmp|var|etc|mnt|Volumes)\/|\.(?:glb|gltf|png|jpe?g|webp|ktx2|bin)\b|(?:api[_-]?key|authorization|bearer|secret|token)\s*[:=]|sk-[A-Za-z0-9_-]{20,})/i;

export type SceneNodeFactKind = 'mesh' | 'model' | 'camera' | 'light' | 'group';

export interface SceneObjectFact {
  readonly id: string;
  readonly name: string;
  readonly kind: SceneNodeFactKind;
  readonly parentId?: string;
}

export interface SceneCameraFact {
  readonly id: string;
  readonly name: string;
  readonly active: boolean;
  readonly fovDeg?: number;
}

export interface SceneAnimationFact {
  readonly id: string;
  readonly name: string;
  readonly durationUs: number;
  readonly trackCount: number;
}

export interface SceneBoundsFact {
  readonly min: SceneVector3;
  readonly max: SceneVector3;
  readonly size: SceneVector3;
  readonly height: number;
  readonly hasGeometry: boolean;
}

export interface SceneKeyPoseFact {
  readonly label: 'start' | 'mid' | 'end';
  readonly timeUs: number;
  readonly animationId: string;
}

export interface SceneUsageFact {
  readonly clipId: string;
  readonly trackId: string;
  readonly startUs: number;
  readonly durationUs: number;
  readonly activeCameraNodeId?: string;
  readonly animationId?: string;
  readonly playbackMode?: SceneClipPlaybackMode;
}

export type SceneFactWarningCode =
  | 'shared-scene-multiple-clips'
  | 'no-saved-cameras'
  | 'no-animation-takes'
  | 'non-clamp-playback-on-finite-take';

export interface Scene3DFact {
  readonly sceneId: string;
  readonly name: string;
  readonly objectCount: number;
  readonly objects: readonly SceneObjectFact[];
  readonly cameras: readonly SceneCameraFact[];
  readonly animations: readonly SceneAnimationFact[];
  readonly bounds?: SceneBoundsFact;
  readonly materials: readonly string[];
  readonly materialCount: number;
  readonly keyPoses: readonly SceneKeyPoseFact[];
  readonly usages: readonly SceneUsageFact[];
  readonly warnings: readonly SceneFactWarningCode[];
}

export interface BuildPagedSceneFactsInput {
  readonly visualProject: Pick<JoyProjectV1, 'sceneDocuments' | 'sceneClips'> & {
    readonly compositions?: JoyProjectV1['compositions'];
  };
  readonly timelineProject?:
    | (Pick<SpikeProject, 'compositions'> & {
        readonly rootCompositionId?: string;
      })
    | undefined;
  readonly query?: string | undefined;
  readonly cursor?: number | undefined;
  readonly pageSize?: number | undefined;
}

export interface BuildSceneFactByIdInput {
  readonly visualProject: BuildPagedSceneFactsInput['visualProject'];
  readonly timelineProject?: BuildPagedSceneFactsInput['timelineProject'];
}

export interface PagedSceneFacts {
  readonly scenes: readonly Scene3DFact[];
  readonly totalCount: number;
  readonly cursor: number;
  readonly pageSize: number;
  readonly nextCursor?: number;
  readonly hasMore: boolean;
  readonly truncated: boolean;
}

export interface ProposedScenePlacementOp {
  readonly sceneId: string;
  readonly clipId?: string;
  readonly activeCameraNodeId?: string;
  readonly take?: {
    readonly animationId: string;
    readonly loopDurationUs?: number;
  };
  readonly playbackMode?: SceneClipPlaybackMode;
  readonly modifiesSceneCamera?: boolean;
  readonly modifiesSceneLighting?: boolean;
  readonly modifiesSharedSceneDocument?: boolean;
}

export type ScenePlacementSafetyCode =
  | 'unknown-scene'
  | 'unknown-camera'
  | 'unknown-animation-take'
  | 'invalid-playback-mode'
  | 'shared-scene-mutation-risk'
  | 'shared-scene-multiple-clips'
  | 'no-saved-cameras'
  | 'no-animation-takes'
  | 'playback-mode-hold-freezes-start'
  | 'playback-mode-loop-repeats-take';

export interface ScenePlacementSafetyFinding {
  readonly code: ScenePlacementSafetyCode;
  readonly severity: 'error' | 'warning' | 'info';
  readonly message: string;
}

export type ScenePlaybackBehavior =
  'settle-and-hold-end-pose' | 'freeze-start-pose' | 'repeat-loop';

export interface ScenePlacementSafetyResult {
  readonly safe: boolean;
  readonly requiresSharedSceneConfirmation: boolean;
  readonly effectivePlaybackMode: SceneClipPlaybackMode;
  readonly playbackBehavior: ScenePlaybackBehavior;
  readonly errors: readonly ScenePlacementSafetyFinding[];
  readonly warnings: readonly ScenePlacementSafetyFinding[];
  readonly notes: readonly ScenePlacementSafetyFinding[];
  readonly affectedClipIds: readonly string[];
}

interface TimelineClipPlacement {
  readonly trackId: string;
  readonly startUs: number;
  readonly durationUs: number;
}

function sanitizeLabel(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim().replace(/[\r\n\t]+/gu, ' ');
  if (trimmed.length === 0) return fallback;
  if (UNSAFE_PATH_OR_SECRET_PATTERN.test(trimmed)) return fallback;
  if (trimmed.includes('\\') || /(?:^|\s)\/[^\s]+/u.test(trimmed)) return fallback;
  return trimmed.slice(0, MAX_LABEL_CHARS);
}

function sanitizeIdentifier(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_LABEL_CHARS) return fallback;
  if (
    UNSAFE_PATH_OR_SECRET_PATTERN.test(trimmed) ||
    trimmed.includes('\\') ||
    trimmed.includes('/')
  ) {
    return fallback;
  }
  return trimmed;
}

function roundCoord(value: number): number {
  const rounded = Math.round(value * 10_000) / 10_000;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function roundVec3(vec: SceneVector3): SceneVector3 {
  return [roundCoord(vec[0]), roundCoord(vec[1]), roundCoord(vec[2])];
}

function isFiniteVec3(value: unknown): value is SceneVector3 {
  return (
    Array.isArray(value) &&
    value.length === 3 &&
    typeof value[0] === 'number' &&
    Number.isFinite(value[0]) &&
    typeof value[1] === 'number' &&
    Number.isFinite(value[1]) &&
    typeof value[2] === 'number' &&
    Number.isFinite(value[2])
  );
}

function classifyNodeKind(node: SceneNodeV1): SceneNodeFactKind {
  if (node.camera !== undefined) return 'camera';
  if (node.light !== undefined) return 'light';
  if (node.meshId !== undefined) return 'mesh';
  if (node.model !== undefined) return 'model';
  return 'group';
}

function orderNodesTopDown(nodes: Readonly<Record<string, SceneNodeV1>>): readonly SceneNodeV1[] {
  const all = Object.values(nodes);
  if (all.length === 0) return [];
  const childrenByParent = new Map<string | null, SceneNodeV1[]>();
  for (const node of all) {
    const parentKey =
      node.parentId !== null && Object.hasOwn(nodes, node.parentId) ? node.parentId : null;
    const list = childrenByParent.get(parentKey);
    if (list === undefined) childrenByParent.set(parentKey, [node]);
    else list.push(node);
  }
  for (const list of childrenByParent.values()) {
    list.sort((left, right) => left.id.localeCompare(right.id));
  }
  const ordered: SceneNodeV1[] = [];
  const visited = new Set<string>();
  const queue: SceneNodeV1[] = [...(childrenByParent.get(null) ?? [])];
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (visited.has(current.id)) continue;
    visited.add(current.id);
    ordered.push(current);
    const children = childrenByParent.get(current.id);
    if (children !== undefined) queue.push(...children);
  }
  if (ordered.length < all.length) {
    const remaining = all
      .filter((node) => !visited.has(node.id))
      .sort((left, right) => left.id.localeCompare(right.id));
    ordered.push(...remaining);
  }
  return ordered;
}

function extractExplicitBounds(scene: SceneDocumentV1): SceneBoundsFact | undefined {
  const rawBounds = (scene as { readonly bounds?: unknown }).bounds;
  if (rawBounds === null || typeof rawBounds !== 'object' || Array.isArray(rawBounds)) {
    return undefined;
  }
  const record = rawBounds as Record<string, unknown>;
  if (!isFiniteVec3(record.min) || !isFiniteVec3(record.max)) return undefined;
  const min = roundVec3(record.min);
  const max = roundVec3(record.max);
  const size: SceneVector3 = [
    roundCoord(Math.max(0, max[0] - min[0])),
    roundCoord(Math.max(0, max[1] - min[1])),
    roundCoord(Math.max(0, max[2] - min[2])),
  ];
  return {
    min,
    max,
    size,
    height: size[1],
    hasGeometry: typeof record.hasGeometry === 'boolean' ? record.hasGeometry : true,
  };
}

function extractBounds(scene: SceneDocumentV1): SceneBoundsFact | undefined {
  const explicit = extractExplicitBounds(scene);
  if (explicit !== undefined) return explicit;
  try {
    const computed = computeSceneWorldBounds(scene);
    if (!computed.hasGeometry) return undefined;
    const min = roundVec3(computed.min);
    const max = roundVec3(computed.max);
    const size = roundVec3(computed.size);
    return {
      min,
      max,
      size,
      height: size[1],
      hasGeometry: true,
    };
  } catch {
    return undefined;
  }
}

function indexTimelineClips(
  timelineProject: BuildPagedSceneFactsInput['timelineProject'],
): ReadonlyMap<string, TimelineClipPlacement> {
  const map = new Map<string, TimelineClipPlacement>();
  if (timelineProject === undefined) return map;
  for (const composition of Object.values(timelineProject.compositions)) {
    for (const track of composition.tracks) {
      for (const clip of track.clips) {
        if (!map.has(clip.id)) {
          map.set(clip.id, {
            trackId: track.id,
            startUs: clip.startUs,
            durationUs: clip.durationUs,
          });
        }
      }
    }
  }
  return map;
}

function buildUsagesForScene(
  sceneId: string,
  sceneClips: Readonly<Record<string, SceneClipV1>> | undefined,
  timelineIndex: ReadonlyMap<string, TimelineClipPlacement>,
  unbounded = false,
): readonly SceneUsageFact[] {
  if (sceneClips === undefined) return [];
  const matching = Object.values(sceneClips)
    .filter((clip) => clip.sceneId === sceneId)
    .map((clip): SceneUsageFact => {
      const timelineMatch =
        (clip.linkedClipId !== undefined ? timelineIndex.get(clip.linkedClipId) : undefined) ??
        timelineIndex.get(clip.id);
      const clipId = sanitizeIdentifier(clip.id, 'clip');
      const trackId = sanitizeIdentifier(timelineMatch?.trackId ?? clip.trackId, 'track');
      const startUs = Math.max(0, Math.round(timelineMatch?.startUs ?? clip.startUs));
      const durationUs = Math.max(0, Math.round(timelineMatch?.durationUs ?? clip.durationUs));
      const activeCameraNodeId =
        clip.activeCameraNodeId === undefined
          ? undefined
          : sanitizeIdentifier(clip.activeCameraNodeId, '');
      const animationId =
        clip.take?.animationId === undefined
          ? undefined
          : sanitizeIdentifier(clip.take.animationId, '');
      return {
        clipId,
        trackId,
        startUs,
        durationUs,
        ...(activeCameraNodeId !== undefined && activeCameraNodeId.length > 0
          ? { activeCameraNodeId }
          : {}),
        ...(animationId !== undefined && animationId.length > 0 ? { animationId } : {}),
        ...(clip.playbackMode === undefined ? {} : { playbackMode: clip.playbackMode }),
      };
    })
    .sort((left, right) => left.startUs - right.startUs || left.clipId.localeCompare(right.clipId));
  return unbounded ? matching : matching.slice(0, SCENE_FACTS_MAX_USAGES);
}

function buildSceneFact(
  scene: SceneDocumentV1,
  allSceneClips: Readonly<Record<string, SceneClipV1>> | undefined,
  timelineIndex: ReadonlyMap<string, TimelineClipPlacement>,
  options?: { readonly unboundedValidationLists?: boolean },
): Scene3DFact {
  const unbounded = options?.unboundedValidationLists === true;
  const sceneId = sanitizeIdentifier(scene.id, 'scene');
  const explicitName = (scene as { readonly name?: unknown }).name;
  const name = sanitizeLabel(explicitName, sceneId);

  const orderedNodes = orderNodesTopDown(scene.nodes);
  const objects: SceneObjectFact[] = orderedNodes
    .slice(0, SCENE_FACTS_MAX_OBJECTS)
    .map((node, index) => {
      const id = sanitizeIdentifier(node.id, `node-${index}`);
      const parentId = node.parentId === null ? undefined : sanitizeIdentifier(node.parentId, '');
      return {
        id,
        name: sanitizeLabel(node.name, id),
        kind: classifyNodeKind(node),
        ...(parentId !== undefined && parentId.length > 0 ? { parentId } : {}),
      };
    });

  const cameraNodes = orderedNodes.filter((node) => node.camera !== undefined);
  const fallbackActiveCameraId =
    scene.activeCameraNodeId !== undefined
      ? scene.activeCameraNodeId
      : (cameraNodes[0]?.id ?? null);
  const cameras: SceneCameraFact[] = (
    unbounded ? cameraNodes : cameraNodes.slice(0, SCENE_FACTS_MAX_CAMERAS)
  ).map((node, index) => {
    const id = sanitizeIdentifier(node.id, `camera-${index}`);
    const fovDeg =
      node.camera !== undefined && Number.isFinite(node.camera.verticalFovDeg)
        ? roundCoord(node.camera.verticalFovDeg)
        : undefined;
    return {
      id,
      name: sanitizeLabel(node.name, id),
      active: fallbackActiveCameraId !== null && node.id === fallbackActiveCameraId,
      ...(fovDeg === undefined ? {} : { fovDeg }),
    };
  });

  const rawAnimations = scene.animations ?? [];
  const animations: SceneAnimationFact[] = (
    unbounded ? rawAnimations : rawAnimations.slice(0, SCENE_FACTS_MAX_ANIMATIONS)
  ).map((anim, index) => {
    const id = sanitizeIdentifier(anim.id, `animation-${index}`);
    const durationUs = Number.isFinite(anim.durationSec)
      ? Math.max(0, Math.round(anim.durationSec * 1_000_000))
      : 0;
    return {
      id,
      name: sanitizeLabel(anim.name, id),
      durationUs,
      trackCount: anim.tracks.length,
    };
  });

  const materialEntries = Object.entries(scene.materials ?? {}).sort(([left], [right]) =>
    left.localeCompare(right),
  );
  const materials: string[] = materialEntries
    .slice(0, SCENE_FACTS_MAX_MATERIALS)
    .map(([materialId, material], index) => {
      const safeId = sanitizeIdentifier(materialId, `material-${index}`);
      return sanitizeLabel(material.name, safeId);
    });

  const primaryAnim = animations[0];
  const keyPoses: SceneKeyPoseFact[] =
    primaryAnim === undefined
      ? []
      : primaryAnim.durationUs > 0
        ? [
            { label: 'start', timeUs: 0, animationId: primaryAnim.id },
            {
              label: 'mid',
              timeUs: Math.round(primaryAnim.durationUs / 2),
              animationId: primaryAnim.id,
            },
            { label: 'end', timeUs: primaryAnim.durationUs, animationId: primaryAnim.id },
          ]
        : [{ label: 'start', timeUs: 0, animationId: primaryAnim.id }];

  const allMatchingClipCount = Object.values(allSceneClips ?? {}).filter(
    (clip) => clip.sceneId === scene.id,
  ).length;
  const usages = buildUsagesForScene(scene.id, allSceneClips, timelineIndex, unbounded);

  const animationDurationById = new Map(animations.map((anim) => [anim.id, anim.durationUs]));
  const warnings: SceneFactWarningCode[] = [];
  if (allMatchingClipCount > 1) warnings.push('shared-scene-multiple-clips');
  if (cameras.length === 0) warnings.push('no-saved-cameras');
  if (animations.length === 0) warnings.push('no-animation-takes');

  const hasNonClampOnFiniteTake = usages.some((usage) => {
    if (usage.playbackMode === undefined || usage.playbackMode === 'clamp') return false;
    const takeDurationUs =
      usage.animationId !== undefined
        ? (animationDurationById.get(usage.animationId) ?? 0)
        : (primaryAnim?.durationUs ?? 0);
    return takeDurationUs > 0;
  });
  if (hasNonClampOnFiniteTake) warnings.push('non-clamp-playback-on-finite-take');

  const bounds = extractBounds(scene);

  return {
    sceneId,
    name,
    objectCount: orderedNodes.length,
    objects,
    cameras,
    animations,
    ...(bounds === undefined ? {} : { bounds }),
    materials,
    materialCount: materialEntries.length,
    keyPoses,
    usages,
    warnings,
  };
}

function matchesQuery(scene: Scene3DFact, normalizedQuery: string): boolean {
  if (normalizedQuery.length === 0) return true;
  if (
    scene.sceneId.toLowerCase().includes(normalizedQuery) ||
    scene.name.toLowerCase().includes(normalizedQuery)
  ) {
    return true;
  }
  if (
    scene.objects.some(
      (obj) =>
        obj.id.toLowerCase().includes(normalizedQuery) ||
        obj.name.toLowerCase().includes(normalizedQuery) ||
        obj.kind.toLowerCase().includes(normalizedQuery),
    )
  ) {
    return true;
  }
  if (
    scene.cameras.some(
      (cam) =>
        cam.id.toLowerCase().includes(normalizedQuery) ||
        cam.name.toLowerCase().includes(normalizedQuery),
    )
  ) {
    return true;
  }
  if (
    scene.animations.some(
      (anim) =>
        anim.id.toLowerCase().includes(normalizedQuery) ||
        anim.name.toLowerCase().includes(normalizedQuery),
    )
  ) {
    return true;
  }
  if (scene.materials.some((material) => material.toLowerCase().includes(normalizedQuery))) {
    return true;
  }
  if (scene.usages.some((usage) => usage.clipId.toLowerCase().includes(normalizedQuery))) {
    return true;
  }
  return false;
}

/**
 * Authoritatively resolve a single saved 3D scene fact directly from
 * `visualProject.sceneDocuments[sceneId]`, independent of display pagination
 * (`pageSize = 8`), query filtering, or camera/animation/usage display caps.
 */
export function buildSceneFactById(
  input: BuildSceneFactByIdInput,
  sceneId: string,
): Scene3DFact | undefined {
  const rawDocs = input.visualProject.sceneDocuments;
  if (rawDocs === undefined || !Object.hasOwn(rawDocs, sceneId)) {
    return undefined;
  }
  const scene = rawDocs[sceneId];
  if (scene === undefined) return undefined;
  const timelineIndex = indexTimelineClips(input.timelineProject);
  return buildSceneFact(scene, input.visualProject.sceneClips, timelineIndex, {
    unboundedValidationLists: true,
  });
}

/**
 * Build a read-only, bounded, path-free, paginated summary of all saved 3D
 * scenes in the project alongside their timeline clip usages and warnings.
 */
export function buildPagedSceneFacts(input: BuildPagedSceneFactsInput): PagedSceneFacts {
  const rawDocs = input.visualProject.sceneDocuments ?? {};
  const timelineIndex = indexTimelineClips(input.timelineProject);
  const normalizedQuery = (input.query ?? '').trim().toLowerCase();

  const rawCursor = input.cursor ?? 0;
  const cursor =
    typeof rawCursor === 'number' && Number.isFinite(rawCursor) && rawCursor > 0
      ? Math.floor(rawCursor)
      : 0;
  const rawPageSize = input.pageSize ?? SCENE_FACTS_DEFAULT_PAGE_SIZE;
  const pageSize =
    typeof rawPageSize === 'number' && Number.isFinite(rawPageSize) && rawPageSize >= 1
      ? Math.min(SCENE_FACTS_MAX_PAGE_SIZE, Math.floor(rawPageSize))
      : SCENE_FACTS_DEFAULT_PAGE_SIZE;

  const sortedScenes = Object.values(rawDocs)
    .slice()
    .sort((left, right) => left.id.localeCompare(right.id));

  const allFacts = sortedScenes
    .map((scene) => buildSceneFact(scene, input.visualProject.sceneClips, timelineIndex))
    .filter((fact) => matchesQuery(fact, normalizedQuery));

  const page = allFacts.slice(cursor, cursor + pageSize);
  const nextOffset = cursor + page.length;
  const hasMore = nextOffset < allFacts.length;
  const truncated =
    hasMore ||
    page.some(
      (scene) =>
        scene.objectCount > scene.objects.length || scene.materialCount > scene.materials.length,
    );

  return {
    scenes: page,
    totalCount: allFacts.length,
    cursor,
    pageSize,
    ...(hasMore ? { nextCursor: nextOffset } : {}),
    hasMore,
    truncated,
  };
}

function playbackBehaviorForMode(mode: SceneClipPlaybackMode): ScenePlaybackBehavior {
  if (mode === 'hold') return 'freeze-start-pose';
  if (mode === 'loop') return 'repeat-loop';
  return 'settle-and-hold-end-pose';
}

/**
 * Evaluate safety preconditions and shared-scene impact before placing or
 * modifying a 3D scene clip or shared scene camera/lighting.
 */
export function evaluateScenePlacementSafety(
  facts: PagedSceneFacts | readonly Scene3DFact[],
  proposedOp: ProposedScenePlacementOp,
): ScenePlacementSafetyResult {
  const sceneList: readonly Scene3DFact[] = Array.isArray(facts)
    ? facts
    : (facts as PagedSceneFacts).scenes;
  const errors: ScenePlacementSafetyFinding[] = [];
  const warnings: ScenePlacementSafetyFinding[] = [];
  const notes: ScenePlacementSafetyFinding[] = [];

  const isValidMode =
    proposedOp.playbackMode === undefined ||
    proposedOp.playbackMode === 'clamp' ||
    proposedOp.playbackMode === 'hold' ||
    proposedOp.playbackMode === 'loop';
  if (!isValidMode) {
    errors.push({
      code: 'invalid-playback-mode',
      severity: 'error',
      message: `Unsupported playbackMode "${String(proposedOp.playbackMode)}"; expected "clamp", "hold", or "loop".`,
    });
  }
  const effectivePlaybackMode: SceneClipPlaybackMode =
    proposedOp.playbackMode === 'hold' || proposedOp.playbackMode === 'loop'
      ? proposedOp.playbackMode
      : 'clamp';
  const playbackBehavior = playbackBehaviorForMode(effectivePlaybackMode);

  const scene = sceneList.find((candidate) => candidate.sceneId === proposedOp.sceneId);
  if (scene === undefined) {
    errors.push({
      code: 'unknown-scene',
      severity: 'error',
      message: `Target 3D scene "${proposedOp.sceneId}" does not exist in the project.`,
    });
    return {
      safe: false,
      requiresSharedSceneConfirmation: false,
      effectivePlaybackMode,
      playbackBehavior,
      errors,
      warnings,
      notes,
      affectedClipIds: [],
    };
  }

  if (proposedOp.activeCameraNodeId !== undefined) {
    const camExists = scene.cameras.some((cam) => cam.id === proposedOp.activeCameraNodeId);
    if (!camExists) {
      errors.push({
        code: 'unknown-camera',
        severity: 'error',
        message: `Camera node "${proposedOp.activeCameraNodeId}" does not exist in scene "${scene.sceneId}".`,
      });
    }
  } else if (scene.cameras.length === 0) {
    warnings.push({
      code: 'no-saved-cameras',
      severity: 'warning',
      message: `Scene "${scene.sceneId}" has no saved cameras; framing may fall back to a default view.`,
    });
  }

  let matchedTakeDurationUs = scene.animations[0]?.durationUs ?? 0;
  if (proposedOp.take?.animationId !== undefined) {
    const anim = scene.animations.find(
      (candidate) => candidate.id === proposedOp.take?.animationId,
    );
    if (anim === undefined) {
      errors.push({
        code: 'unknown-animation-take',
        severity: 'error',
        message: `Animation take "${proposedOp.take.animationId}" does not exist in scene "${scene.sceneId}".`,
      });
      matchedTakeDurationUs = 0;
    } else {
      matchedTakeDurationUs = anim.durationUs;
    }
  } else if (scene.animations.length === 0) {
    notes.push({
      code: 'no-animation-takes',
      severity: 'info',
      message: `Scene "${scene.sceneId}" has no animation takes; clip will render a static pose.`,
    });
  }

  if (effectivePlaybackMode === 'hold' && matchedTakeDurationUs > 0) {
    warnings.push({
      code: 'playback-mode-hold-freezes-start',
      severity: 'warning',
      message: `playbackMode "hold" freezes the start pose of scene "${scene.sceneId}" instead of playing the animation take; use "clamp" to settle and hold the end pose.`,
    });
  } else if (effectivePlaybackMode === 'loop' && matchedTakeDurationUs > 0) {
    warnings.push({
      code: 'playback-mode-loop-repeats-take',
      severity: 'warning',
      message: `playbackMode "loop" repeats the finite take on scene "${scene.sceneId}"; use "clamp" when the shot should settle and hold its end pose.`,
    });
  }

  const affectedClipIds = scene.usages.map((usage) => usage.clipId);
  const otherClipIds =
    proposedOp.clipId === undefined
      ? affectedClipIds
      : affectedClipIds.filter((id) => id !== proposedOp.clipId);
  const isSharedScene =
    affectedClipIds.length > 1 || (proposedOp.clipId !== undefined && otherClipIds.length > 0);
  const mutatesSharedScene =
    proposedOp.modifiesSceneCamera === true ||
    proposedOp.modifiesSceneLighting === true ||
    proposedOp.modifiesSharedSceneDocument === true;

  let requiresSharedSceneConfirmation = false;
  if (mutatesSharedScene && isSharedScene) {
    requiresSharedSceneConfirmation = true;
    const surfaces: string[] = [];
    if (proposedOp.modifiesSceneCamera) surfaces.push('camera');
    if (proposedOp.modifiesSceneLighting) surfaces.push('lighting');
    if (surfaces.length === 0) surfaces.push('scene document');
    warnings.push({
      code: 'shared-scene-mutation-risk',
      severity: 'warning',
      message: `Modifying ${surfaces.join('/')} on shared scene "${scene.sceneId}" affects ${affectedClipIds.length} timeline clip(s) (${affectedClipIds.join(', ')}). Prefer a per-clip activeCameraNodeId override or duplicate the scene before mutating shared camera/lighting.`,
    });
  } else if (affectedClipIds.length > 1) {
    notes.push({
      code: 'shared-scene-multiple-clips',
      severity: 'info',
      message: `Scene "${scene.sceneId}" is shared by ${affectedClipIds.length} timeline clips (${affectedClipIds.join(', ')}).`,
    });
  }

  return {
    safe: errors.length === 0,
    requiresSharedSceneConfirmation,
    effectivePlaybackMode,
    playbackBehavior,
    errors,
    warnings,
    notes,
    affectedClipIds,
  };
}
