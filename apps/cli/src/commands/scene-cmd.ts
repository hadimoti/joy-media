import { readSavedProjectHead } from '@joy-media/project-persistence/desktop';
import type { JoyProjectV1, JsonValue } from '@joy-media/project-schema';
import type { CliFlags } from '../cli.js';
import {
  CommandFailure,
  emitJson,
  getDefaultSqlitePath,
  reportFailure,
  usageFailure,
} from '../utils/project-loader.js';

const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/u;
const SAFE_IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/u;
const SCENE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const THREE_D_PLUGIN_KEY = 'joy.3d.v1';
const MAX_SCENES = 128;
const MAX_MATERIAL_COLORS = 64;
const MAX_RENDER_LAYERS = 64;
const HEX_COLOR = /^#[\da-f]{6}$/iu;

type Vec3 = readonly [number, number, number];

interface SavedSceneV1 {
  readonly version: 1;
  readonly sceneId: string;
  readonly sourceRefs: readonly string[];
  readonly camera: { readonly position: Vec3; readonly target: Vec3 };
  readonly model: { readonly position: Vec3; readonly rotation: Vec3; readonly scale: Vec3 };
  readonly light: { readonly intensity: number; readonly color: string };
  readonly material: { readonly colors: readonly string[] };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function safeIdentifier(value: string): string {
  return SAFE_IDENTIFIER.test(value) ? value : '[redacted]';
}

function tuple3(value: unknown): value is Vec3 {
  return (
    Array.isArray(value) &&
    value.length === 3 &&
    value.every((entry) => typeof entry === 'number' && Number.isFinite(entry))
  );
}

function savedScene(value: JsonValue, key: string): SavedSceneV1 | undefined {
  const candidate = record(value);
  if (candidate === undefined) return undefined;
  const camera = record(candidate.camera);
  const model = record(candidate.model);
  const light = record(candidate.light);
  const material = record(candidate.material);
  if (
    candidate.version !== 1 ||
    candidate.sceneId !== key ||
    !SCENE_ID.test(key) ||
    !Array.isArray(candidate.sourceRefs) ||
    candidate.sourceRefs.length > 256 ||
    !candidate.sourceRefs.every((ref) => typeof ref === 'string' && ref.length <= 4096) ||
    camera === undefined ||
    !tuple3(camera.position) ||
    !tuple3(camera.target) ||
    model === undefined ||
    !tuple3(model.position) ||
    !tuple3(model.rotation) ||
    !tuple3(model.scale) ||
    light === undefined ||
    typeof light.intensity !== 'number' ||
    !Number.isFinite(light.intensity) ||
    typeof light.color !== 'string' ||
    !HEX_COLOR.test(light.color) ||
    material === undefined ||
    !Array.isArray(material.colors) ||
    material.colors.length > 10_000 ||
    !material.colors.every((color) => typeof color === 'string' && HEX_COLOR.test(color))
  ) {
    return undefined;
  }
  return {
    version: 1,
    sceneId: key,
    sourceRefs: candidate.sourceRefs as string[],
    camera: {
      position: camera.position,
      target: camera.target,
    },
    model: {
      position: model.position,
      rotation: model.rotation,
      scale: model.scale,
    },
    light: {
      intensity: light.intensity,
      color: light.color,
    },
    material: {
      colors: material.colors as string[],
    },
  };
}

/** Validate an exact saved scene before editing it; unknown extension data remains in the stored object. */
export function isEditableSavedScene(value: JsonValue, sceneId: string): boolean {
  return savedScene(value, sceneId) !== undefined;
}

function pluginScenes(project: JoyProjectV1): readonly SavedSceneV1[] {
  const plugins = record(project.pluginData);
  const raw = plugins?.[THREE_D_PLUGIN_KEY];
  if (raw === undefined) return [];
  const entries = record(raw);
  if (entries === undefined || Object.keys(entries).length > MAX_SCENES)
    throw new CommandFailure(
      'SCENE_DATA_INVALID',
      'Saved 3D scene data is malformed or too large.',
    );
  const scenes: SavedSceneV1[] = [];
  for (const [key, value] of Object.entries(entries)) {
    const scene = savedScene(value as JsonValue, key);
    if (scene === undefined)
      throw new CommandFailure('SCENE_DATA_INVALID', 'Saved 3D scene data is malformed.');
    scenes.push(scene);
  }
  return scenes.sort((left, right) => left.sceneId.localeCompare(right.sceneId));
}

function summarizeScene(project: JoyProjectV1, scene: SavedSceneV1) {
  const root = project.compositions[project.rootCompositionId];
  if (root === undefined)
    throw new CommandFailure('SCENE_DATA_INVALID', 'The saved root composition is malformed.');
  const qualifyingLayers = Object.values(project.visualObjects)
    .filter((object) => object.kind === 'image' && object.id.startsWith('scene3d-'))
    .map(({ id }) => id)
    .sort();
  const displayedLayers = qualifyingLayers.slice(0, MAX_RENDER_LAYERS);
  const colors = scene.material.colors.slice(0, MAX_MATERIAL_COLORS);
  return {
    scene: {
      sceneId: scene.sceneId,
      stateVersion: scene.version,
      sourceReferenceCount: scene.sourceRefs.length,
      coordinateUnits: 'Unspecified Three.js scene units; no physical unit is saved.',
      camera: {
        position: scene.camera.position,
        target: scene.camera.target,
        fieldOfViewDegrees: 50,
        fieldOfViewSource:
          'Three.js preview default; the saved scene stores position and target only.',
      },
      model: {
        position: scene.model.position,
        rotationRadians: scene.model.rotation,
        scale: scene.model.scale,
      },
      light: {
        intensity: scene.light.intensity,
        color: scene.light.color,
      },
      materials: {
        colorCount: scene.material.colors.length,
        colors: colors.slice(0, MAX_MATERIAL_COLORS),
        truncated: scene.material.colors.length > colors.length,
      },
    },
    composition: {
      id: safeIdentifier(root.id),
      widthPixels: root.width,
      heightPixels: root.height,
      pixelAspectRatio: {
        num: root.pixelAspectRatio.num,
        den: root.pixelAspectRatio.den,
      },
      activeCameraId:
        root.activeCameraId === undefined ? null : safeIdentifier(root.activeCameraId),
    },
    layers: {
      scope:
        'project-wide image-backed 3D render layers; saved scene-to-layer association is not stored.',
      count: qualifyingLayers.length,
      displayedCount: displayedLayers.length,
      ids: displayedLayers.map(safeIdentifier),
      redactedIdCount: qualifyingLayers.filter((id) => !SAFE_IDENTIFIER.test(id)).length,
      truncatedCount: qualifyingLayers.length - displayedLayers.length,
      sourceNamesOmitted: true,
    },
    renderLimits: {
      previewBackend: 'Three.js WebGL',
      previewDprPolicy: 'min(window.devicePixelRatio, 2)',
      previewMaximumDevicePixelRatio: 2,
      previewUsesAntialiasing: true,
      previewUsesShadowMap: true,
      offscreenMp4EncodingSupported: false,
      offscreenMp4Limit: 'The offscreen MP4 renderer refuses projects containing 3D scene objects.',
      renderedDuringInspection: false,
    },
  };
}

export function inspectSavedScene(
  projectId: string,
  sceneId: string | undefined,
  sqlitePath: string | undefined,
  expectedRevision: string | undefined,
) {
  if (!PROJECT_ID.test(projectId)) throw usageFailure('Use a valid --project <catalog-id>.');
  if (sceneId !== undefined && !SCENE_ID.test(sceneId))
    throw usageFailure(
      'Use a valid scene ID containing 1–128 letters, digits, dots, underscores or hyphens.',
    );
  const path = sqlitePath ?? getDefaultSqlitePath({ provision: false });
  let head;
  try {
    head = readSavedProjectHead(path, projectId);
  } catch {
    throw new CommandFailure('PROJECT_HEAD_UNREADABLE', 'The saved project could not be read.');
  }
  if (head === undefined)
    throw new CommandFailure('PROJECT_HEAD_NOT_FOUND', 'The saved project was not found.');
  if (expectedRevision !== undefined && expectedRevision !== head.revision)
    throw new CommandFailure('PROJECT_HEAD_STALE', 'The saved project revision changed.');
  const scenes = pluginScenes(head.bundle.visual);
  const selected =
    sceneId === undefined
      ? scenes.length === 1
        ? scenes[0]
        : undefined
      : scenes.find((candidate) => candidate.sceneId === sceneId);
  if (selected === undefined) {
    if (sceneId !== undefined || scenes.length === 0)
      throw new CommandFailure('SCENE_NOT_FOUND', 'No saved 3D scene matches the requested ID.');
    throw new CommandFailure(
      'SCENE_AMBIGUOUS',
      'More than one saved 3D scene exists; specify one scene ID.',
    );
  }
  return {
    schemaVersion: 1,
    kind: 'scene-inspect' as const,
    projectId: safeIdentifier(projectId),
    baseRevision: safeIdentifier(head.revision),
    ...summarizeScene(head.bundle.visual, selected),
  };
}

export function sceneInspectionLines(
  result: ReturnType<typeof inspectSavedScene>,
): readonly string[] {
  const { scene, composition, layers, renderLimits } = result;
  return [
    `Scene ${scene.sceneId} · project ${result.projectId} · revision ${result.baseRevision}`,
    `Composition ${composition.id} · ${composition.widthPixels}×${composition.heightPixels} px · PAR ${composition.pixelAspectRatio.num}/${composition.pixelAspectRatio.den}`,
    `Camera position ${scene.camera.position.join(', ')} · target ${scene.camera.target.join(', ')} · ${scene.camera.fieldOfViewDegrees}° preview default`,
    `Coordinates use unspecified Three.js scene units; no physical unit is saved. Model rotation is in radians.`,
    `Model position ${scene.model.position.join(', ')} · rotation ${scene.model.rotationRadians.join(', ')} rad · scale ${scene.model.scale.join(', ')}`,
    `Sources ${scene.sourceReferenceCount} · materials ${scene.materials.colorCount} · project-wide 3D render layers ${layers.count}; showing ${layers.displayedCount}, redacted IDs ${layers.redactedIdCount}, omitted by cap ${layers.truncatedCount}`,
    `${renderLimits.previewBackend} · DPR ${renderLimits.previewDprPolicy} (max ${renderLimits.previewMaximumDevicePixelRatio}) · no render performed; offscreen MP4 3D unsupported`,
  ];
}

export function handleSceneCommand(args: readonly string[], flags: CliFlags): number {
  try {
    const [action, sceneId, ...extra] = args;
    if (action !== 'inspect' || extra.length > 0 || flags.project === undefined || flags.apply) {
      throw usageFailure('Use scene inspect --project <catalog-id> [scene-id].');
    }
    const result = inspectSavedScene(
      flags.project,
      sceneId,
      flags.sqlitePath,
      flags.expectedRevision,
    );
    if (flags.json) emitJson(result);
    else sceneInspectionLines(result).forEach((line) => console.log(line));
    return 0;
  } catch (error) {
    return reportFailure(error, flags.json, 'scene');
  }
}
