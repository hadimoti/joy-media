import { createHash } from 'node:crypto';
import {
  constants as fsConstants,
  existsSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
  closeSync,
} from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import {
  ScenePlacementError,
  type ScenePlacementCameraSpec,
  type ScenePlacementLightingSpec,
} from '@joy-media/commands';
import {
  PREPARED_EDIT_POLICY,
  readSavedProjectHead,
  SqliteProjectHeadStore,
  StaleProjectHeadError,
  withProjectFolderOperation,
} from '@joy-media/project-persistence/desktop';
import {
  classifySceneResourceUriRejection,
  convertLegacyThreeDSceneStateToSceneDocument,
  exportSceneDocumentToGlb,
  importGlbToSceneDocument,
  isBuiltinMitScenePresetId,
  parseGlbBinary,
  resolveSceneResources,
  SCENE_TEXTURE_SLOTS,
  validateAgentHtmlScenes,
  validateSceneDocumentV1,
  type AgentHtmlSceneRecordV1,
  type JoyProjectV1,
  type JsonValue,
  type SceneDocumentV1,
  type SceneInvalidResourceRef,
  type SceneResourceResolutionReport,
  type VisualObjectV1,
} from '@joy-media/project-schema';
import type { CliFlags } from '../cli.js';
import { MAX_SCULTA_SOURCE_BYTES } from '../scene-sidecar/local-runner.js';
import { generatePropWithScultaOrFallback } from '../scene-sidecar/sculta.js';
import { openSelectedFolder } from '../utils/project-folder-route.js';
import {
  CommandFailure,
  emitJson,
  getDefaultSqlitePath,
  reportFailure,
  usageFailure,
} from '../utils/project-loader.js';
import {
  ensureSceneReceiptTables,
  executeScenePlacementWithIntakeStore,
  precheckScenePlacementReplayOrRevision,
  readConfinedTextFile,
  resolveScenePlacementIntakeOutsideTx,
  SceneIdempotencyConflictFailure,
  SceneRevisionConflictFailure,
  type ScenePlacementOperationSpec,
} from './scene-intake-store.js';
import { resolveSkillsSourceDir } from './skills-cmd.js';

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

function editableSceneDocuments(project: JoyProjectV1): readonly SceneDocumentV1[] {
  const raw = project.sceneDocuments;
  if (raw === undefined) return [];
  const entries = record(raw);
  if (entries === undefined || Object.keys(entries).length > MAX_SCENES) {
    throw new CommandFailure(
      'SCENE_DATA_INVALID',
      'Saved editable 3D scenes are malformed or too large.',
    );
  }
  const list: SceneDocumentV1[] = [];
  for (const [key, value] of Object.entries(entries)) {
    if (
      !SCENE_ID.test(key) ||
      !validateSceneDocumentV1(value) ||
      !isSceneDocMatchingKey(value, key)
    ) {
      throw new CommandFailure(
        'SCENE_DATA_INVALID',
        'Saved editable 3D scene document is malformed.',
      );
    }
    list.push(value);
  }
  return list.sort((a, b) => a.id.localeCompare(b.id));
}

function isSceneDocMatchingKey(value: unknown, key: string): value is SceneDocumentV1 {
  const rec = record(value);
  return rec !== undefined && rec.id === key;
}

function rgbUnitToHex(rgb: readonly [number, number, number]): string {
  const byte = (v: number) =>
    Math.max(0, Math.min(255, Math.round(v * 255)))
      .toString(16)
      .padStart(2, '0');
  return `#${byte(rgb[0])}${byte(rgb[1])}${byte(rgb[2])}`;
}

function summarizeEditableSceneDocument(project: JoyProjectV1, doc: SceneDocumentV1) {
  const nodes = Object.values(doc.nodes);
  const camNode =
    (doc.activeCameraNodeId !== undefined && doc.activeCameraNodeId !== null
      ? doc.nodes[doc.activeCameraNodeId]
      : undefined) ?? nodes.find((n) => n.camera !== undefined);
  const lightNode = nodes.find((n) => n.light !== undefined);
  const modelNode = nodes.find((n) => n.meshId !== undefined || n.model !== undefined) ?? nodes[0];
  const materialColors = Object.values(doc.materials)
    .map((m) => rgbUnitToHex(m.color))
    .slice(0, MAX_MATERIAL_COLORS);
  const linkedSceneClips = Object.values(project.sceneClips ?? {})
    .filter((clip) => clip.sceneId === doc.id)
    .map((clip) => ({
      clipId: safeIdentifier(clip.id),
      startUs: clip.startUs,
      durationUs: clip.durationUs,
      sourceInUs: clip.sourceInUs,
      playbackMode: clip.playbackMode ?? 'clamp',
    }));

  return {
    legacySummary: summarizeScene(project, {
      version: 1,
      sceneId: doc.id,
      sourceRefs: nodes.map((n) => n.model).filter((m): m is string => m !== undefined),
      camera: {
        position: camNode?.translation ?? [0, 0, 5],
        target: [0, 0, 0],
      },
      model: {
        position: modelNode?.translation ?? [0, 0, 0],
        rotation: modelNode?.rotation ?? [0, 0, 0],
        scale: modelNode?.scale ?? [1, 1, 1],
      },
      light: {
        intensity: lightNode?.light?.intensity ?? 1,
        color: lightNode?.light !== undefined ? rgbUnitToHex(lightNode.light.color) : '#ffffff',
      },
      material: { colors: materialColors },
    }),
    editableMetadata: {
      sceneId: doc.id,
      nodeCount: nodes.length,
      materialCount: Object.keys(doc.materials).length,
      meshCount: Object.keys(doc.meshes ?? {}).length,
      rigCount: (doc.rigs ?? []).length,
      skeletonCount: (doc.skeletons ?? []).length,
      animationCount: (doc.animations ?? []).length,
      linkedSceneClips,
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
  const dbPath = sqlitePath ?? getDefaultSqlitePath({ provision: false });
  let head;
  try {
    head = readSavedProjectHead(dbPath, projectId);
  } catch {
    throw new CommandFailure('PROJECT_HEAD_UNREADABLE', 'The saved project could not be read.');
  }
  if (head === undefined)
    throw new CommandFailure('PROJECT_HEAD_NOT_FOUND', 'The saved project was not found.');
  if (expectedRevision !== undefined && expectedRevision !== head.revision)
    throw new CommandFailure('PROJECT_HEAD_STALE', 'The saved project revision changed.');
  const scenes = pluginScenes(head.bundle.visual);
  const editableDocs = editableSceneDocuments(head.bundle.visual);
  const selectedLegacy =
    sceneId === undefined
      ? scenes.length === 1
        ? scenes[0]
        : undefined
      : scenes.find((candidate) => candidate.sceneId === sceneId);
  const selectedEditable =
    sceneId === undefined
      ? editableDocs.length === 1
        ? editableDocs[0]
        : undefined
      : editableDocs.find((candidate) => candidate.id === sceneId);

  if (selectedLegacy === undefined && selectedEditable === undefined) {
    if (sceneId !== undefined || (scenes.length === 0 && editableDocs.length === 0))
      throw new CommandFailure('SCENE_NOT_FOUND', 'No saved 3D scene matches the requested ID.');
    throw new CommandFailure(
      'SCENE_AMBIGUOUS',
      'More than one saved 3D scene exists; specify one scene ID.',
    );
  }

  if (selectedLegacy !== undefined) {
    const editableMatch = editableDocs.find((doc) => doc.id === selectedLegacy.sceneId);
    return {
      schemaVersion: 1,
      kind: 'scene-inspect' as const,
      projectId: safeIdentifier(projectId),
      baseRevision: safeIdentifier(head.revision),
      ...summarizeScene(head.bundle.visual, selectedLegacy),
      ...(editableMatch === undefined
        ? {}
        : {
            editableSceneDocument: summarizeEditableSceneDocument(head.bundle.visual, editableMatch)
              .editableMetadata,
          }),
    };
  }

  const editableSummary = summarizeEditableSceneDocument(head.bundle.visual, selectedEditable!);
  return {
    schemaVersion: 1,
    kind: 'scene-inspect' as const,
    projectId: safeIdentifier(projectId),
    baseRevision: safeIdentifier(head.revision),
    ...editableSummary.legacySummary,
    editableSceneDocument: editableSummary.editableMetadata,
  };
}

/**
 * Resolve portable project-relative 3D scene resources inside an isolated project folder,
 * refusing any symlinks, junctions, or canonical-path escapes outside `projectRoot`.
 */
export function resolveProjectFolderSceneResources(
  projectRoot: string,
  scene: SceneDocumentV1,
): SceneResourceResolutionReport {
  const canonicalRoot = realpathSync(projectRoot);
  const available = new Map<
    string,
    { readonly bytes: number; readonly resolvedLocation: string }
  >();
  const symlinkEscapes: SceneInvalidResourceRef[] = [];

  const probeRelative = (
    relPath: string,
    ownerKind: 'material' | 'node',
    ownerId: string,
    slot?: (typeof SCENE_TEXTURE_SLOTS)[number],
  ): void => {
    if (classifySceneResourceUriRejection(relPath) !== null) return;
    const segments = relPath.split('/');
    let current = canonicalRoot;
    for (const seg of segments) {
      current = path.join(current, seg);
      let stat;
      try {
        stat = lstatSync(current);
      } catch {
        return;
      }
      if (stat.isSymbolicLink()) {
        symlinkEscapes.push({
          ownerKind,
          ownerId,
          ...(slot === undefined ? {} : { slot }),
          reference: relPath,
          reason: 'symlink-escape',
        });
        return;
      }
    }
    try {
      const resolved = realpathSync(current);
      if (resolved !== canonicalRoot && !resolved.startsWith(canonicalRoot + path.sep)) {
        symlinkEscapes.push({
          ownerKind,
          ownerId,
          ...(slot === undefined ? {} : { slot }),
          reference: relPath,
          reason: 'symlink-escape',
        });
        return;
      }
      const stat = lstatSync(resolved);
      if (stat.isFile()) {
        available.set(relPath, { bytes: stat.size, resolvedLocation: relPath });
      }
    } catch {
      // Unresolvable file treated as missing.
    }
  };

  for (const node of Object.values(scene.nodes)) {
    if (node.model !== undefined) probeRelative(node.model, 'node', node.id);
  }
  for (const [matId, mat] of Object.entries(scene.materials)) {
    const rec = mat as unknown as Record<string, unknown>;
    for (const slot of SCENE_TEXTURE_SLOTS) {
      const ref = rec[slot];
      if (typeof ref === 'string') probeRelative(ref, 'material', matId, slot);
    }
  }

  const base = resolveSceneResources(scene, available);
  const invalidReferences = [...base.invalidReferences, ...symlinkEscapes];
  return {
    ...base,
    invalidReferences,
    ok: base.missingTextures.length === 0 && invalidReferences.length === 0,
  };
}

export function exportSavedSceneToGlbFile({
  projectId,
  sceneId,
  outputPath,
  sqlitePath,
  expectedRevision,
}: {
  readonly projectId: string;
  readonly sceneId?: string;
  readonly outputPath: string;
  readonly sqlitePath?: string;
  readonly expectedRevision?: string;
}) {
  if (!PROJECT_ID.test(projectId)) throw usageFailure('Use a valid --project <catalog-id>.');
  if (sceneId !== undefined && !SCENE_ID.test(sceneId)) {
    throw usageFailure('Use a valid scene ID.');
  }
  const dbPath = sqlitePath ?? getDefaultSqlitePath({ provision: false });
  const head = readSavedProjectHead(dbPath, projectId);
  if (head === undefined) {
    throw new CommandFailure('PROJECT_HEAD_NOT_FOUND', 'The saved project was not found.');
  }
  if (expectedRevision !== undefined && expectedRevision !== head.revision) {
    throw new CommandFailure('PROJECT_HEAD_STALE', 'The saved project revision changed.');
  }

  const editableDocs = editableSceneDocuments(head.bundle.visual);
  const legacyScenes = pluginScenes(head.bundle.visual);
  let targetDoc: SceneDocumentV1 | undefined =
    sceneId === undefined
      ? editableDocs.length === 1
        ? editableDocs[0]
        : undefined
      : editableDocs.find((d) => d.id === sceneId);

  if (targetDoc === undefined) {
    const legacy =
      sceneId === undefined
        ? legacyScenes.length === 1
          ? legacyScenes[0]
          : undefined
        : legacyScenes.find((s) => s.sceneId === sceneId);
    if (legacy !== undefined) {
      targetDoc = convertLegacyThreeDSceneStateToSceneDocument(legacy);
    }
  }
  if (targetDoc === undefined) {
    if (sceneId === undefined && (editableDocs.length > 1 || legacyScenes.length > 1)) {
      throw new CommandFailure(
        'SCENE_AMBIGUOUS',
        'More than one saved 3D scene exists; specify one scene ID.',
      );
    }
    throw new CommandFailure('SCENE_NOT_FOUND', 'No saved 3D scene matches the requested ID.');
  }

  const glbBytes = exportSceneDocumentToGlb(targetDoc);
  const parsed = parseGlbBinary(glbBytes);
  if (parsed.validationIssues.length > 0) {
    throw new CommandFailure('SCENE_GLB_INVALID', parsed.validationIssues.join('; '));
  }

  const fd = openSync(
    outputPath,
    fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY,
    0o644,
  );
  try {
    writeFileSync(fd, glbBytes);
  } finally {
    closeSync(fd);
  }
  const sha256 = createHash('sha256').update(glbBytes).digest('hex');
  return {
    schemaVersion: 1,
    kind: 'scene-export-glb' as const,
    projectId: safeIdentifier(projectId),
    sceneId: targetDoc.id,
    byteLength: glbBytes.byteLength,
    sha256,
  };
}

export function inspectGlbFile(glbPath: string, options: { readonly projectFolder?: string } = {}) {
  const stat = lstatSync(glbPath);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new CommandFailure('SCENE_GLB_INVALID', 'GLB input must be a regular non-symlink file.');
  }
  const bytes = new Uint8Array(readFileSync(glbPath));
  const imported = importGlbToSceneDocument(bytes);
  const resourceReport =
    options.projectFolder !== undefined
      ? resolveProjectFolderSceneResources(options.projectFolder, imported.scene)
      : imported.resourceReport;
  return {
    schemaVersion: 1,
    kind: 'scene-inspect-glb' as const,
    sceneId: imported.scene.id,
    glbHeader: imported.parsedGlb.header,
    accessorCount: imported.parsedGlb.accessorsSummary.length,
    nodeCount: Object.keys(imported.scene.nodes).length,
    materialCount: Object.keys(imported.scene.materials).length,
    meshCount: Object.keys(imported.scene.meshes ?? {}).length,
    rigCount: (imported.scene.rigs ?? []).length,
    skeletonCount: (imported.scene.skeletons ?? []).length,
    animationCount: (imported.scene.animations ?? []).length,
    resourceReport,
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

function parseStrictIntegerFlag(raw: string | undefined, name: string, minValue: number): number {
  if (raw === undefined || !/^-?\d+$/u.test(raw.trim())) {
    throw usageFailure(`Specify a valid integer for --${name}.`);
  }
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value) || value < minValue) {
    throw new CommandFailure(
      'SCENE_TIMING_INVALID',
      `--${name} (${raw}) must be an integer >= ${minValue}.`,
      2,
    );
  }
  return value;
}

function parseCameraFlag(raw: string | undefined): ScenePlacementCameraSpec | undefined {
  if (raw === undefined) return undefined;
  if (
    raw === 'fit' ||
    raw === 'imported' ||
    raw === 'full-body-three-quarter' ||
    raw === 'medium-reaction'
  ) {
    return raw;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      !Array.isArray(parsed) &&
      Array.isArray((parsed as Record<string, unknown>).position) &&
      Array.isArray((parsed as Record<string, unknown>).target)
    ) {
      return parsed as ScenePlacementCameraSpec;
    }
  } catch {
    // fall through
  }
  throw new CommandFailure(
    'SCENE_CAMERA_INVALID',
    `Unsupported --camera "${raw}". Expected "fit", "imported", "full-body-three-quarter", "medium-reaction", or JSON {position,target,fovDeg?}.`,
    2,
  );
}

function parseLightingFlag(raw: string | undefined): ScenePlacementLightingSpec | undefined {
  if (raw === undefined) return undefined;
  if (raw === 'three-point' || raw === 'imported' || raw === 'none') return raw;
  throw new CommandFailure(
    'SCENE_LIGHTING_INVALID',
    `Unsupported --lighting "${raw}". Expected "three-point", "imported", or "none".`,
    2,
  );
}

function resolveSceneWriteDbPath(flags: CliFlags): string {
  if (flags.sqlitePath !== undefined) return flags.sqlitePath;
  const defPath = getDefaultSqlitePath({ provision: false });
  if (existsSync(defPath)) return defPath;
  if (flags.projectsRoot !== undefined) {
    const rootDb = path.join(path.resolve(flags.projectsRoot), 'joy-media.sqlite3');
    if (existsSync(rootDb)) return rootDb;
  }
  return defPath;
}

async function runSceneGeneratePropCli(flags: CliFlags) {
  const hasSource = flags.source !== undefined;
  const hasInlineSource = flags.inlineSource !== undefined;
  const hasPresetFallback = flags.presetFallback !== undefined;
  if (hasSource && hasInlineSource) {
    throw usageFailure('Specify either --source <file> or --inline-source <text>, not both.');
  }
  if (!hasSource && !hasInlineSource && !hasPresetFallback) {
    throw usageFailure(
      'Use scene generate-prop (--source <file> | --inline-source <text>) [--out <file.glb>] [--preset-fallback <presetId>] [--sculta-bin <absPath>].',
    );
  }
  if (flags.presetFallback !== undefined && !isBuiltinMitScenePresetId(flags.presetFallback)) {
    throw new CommandFailure(
      'SCENE_PRESET_INVALID',
      `Unknown built-in MIT preset fallback "${flags.presetFallback}".`,
      2,
    );
  }

  const budgetMs = flags.budgetMs;
  if (budgetMs !== undefined && budgetMs < 100) {
    throw new CommandFailure(
      'SCENE_TIMING_INVALID',
      `--budget-ms (${budgetMs}) must be an integer >= 100.`,
      2,
    );
  }
  const outPath = flags.out ?? flags.output;
  if (outPath !== undefined) {
    const outSegments = outPath.split(/[\\/]+/u);
    if (outPath.trim().length === 0 || outSegments.includes('..')) {
      throw new CommandFailure(
        'SCENE_PATH_UNSAFE',
        'Invalid --out path for scene generate-prop.',
        2,
      );
    }
  }

  const allowedSourceRoots =
    flags.projectsRoot !== undefined ? [path.resolve(flags.projectsRoot)] : undefined;
  const sourceText = hasInlineSource
    ? flags.inlineSource!
    : hasSource
      ? readConfinedTextFile(flags.source!, {
          ...(allowedSourceRoots === undefined ? {} : { allowedRoots: allowedSourceRoots }),
          maxBytes: MAX_SCULTA_SOURCE_BYTES,
        }).text
      : undefined;

  const projectRoots = [flags.projectsRoot, flags.projectFolder].filter(
    (entry): entry is string => typeof entry === 'string' && entry.length > 0,
  );

  const result = await generatePropWithScultaOrFallback({
    ...(sourceText === undefined ? {} : { sourceText }),
    ...(outPath === undefined ? {} : { outPath }),
    ...(flags.presetFallback === undefined ? {} : { presetFallback: flags.presetFallback }),
    ...(flags.scultaBin === undefined ? {} : { explicitBin: flags.scultaBin }),
    ...(flags.sceneId === undefined ? {} : { sceneId: flags.sceneId }),
    ...(budgetMs === undefined ? {} : { remainingBudgetMs: budgetMs }),
    ...(projectRoots.length === 0 ? {} : { projectRoots }),
  });

  if (!result.ok) {
    throw new CommandFailure(result.errorCode, result.error, 2);
  }

  return {
    ok: true,
    mode: result.mode,
    outputPath: result.outputPath,
    sha256: result.sha256,
    bytes: result.bytes,
    nodeCount: result.nodeCount,
    meshCount: result.meshCount,
    materialCount: result.materialCount,
    substitutedPreset: result.substitutedPreset,
    fallbackReason: result.fallbackReason,
    fallbackReasonCode: result.fallbackReasonCode,
    probesAttempted: result.probesAttempted,
    probeCached: result.probeCached,
    capabilityTier: result.capabilityTier,
    networkIsolation: result.networkIsolation,
    sidecarVersion: result.sidecarVersion,
    sidecarBinarySha256: result.sidecarBinarySha256,
    diagnostics: result.diagnostics,
  };
}

async function runScenePlacementCli(
  action: 'import-glb' | 'place-preset',
  targetArg: string | undefined,
  flags: CliFlags,
) {
  const hasSculta = flags.scultaSource !== undefined || flags.inlineSource !== undefined;
  const hasFallback = flags.presetFallback !== undefined;
  if (action === 'place-preset' && targetArg === undefined) {
    throw usageFailure(
      'Use scene place-preset <default-cube|studio-pedestal|product-stage|wayfinder-beacon|miniature-stage-set|proportioned-human|stylized-character> --project <id> --track <trackId|new-visual-track> --start-us <n> --duration-us <n> --expected-revision <rev> --idempotency-key <key>.',
    );
  }
  if (action === 'import-glb' && targetArg === undefined && !hasSculta && !hasFallback) {
    throw usageFailure(
      'Use scene import-glb [<glb-path>] [--sculta-source <file> | --inline-source <text>] [--preset-fallback <presetId>] --project <id> --track <trackId|new-visual-track> --start-us <n> --duration-us <n> --expected-revision <rev> --idempotency-key <key>.',
    );
  }
  if (action === 'import-glb' && targetArg !== undefined && hasSculta) {
    throw usageFailure('Specify either <glb-path> or --sculta-source/--inline-source, not both.');
  }
  if (flags.scultaSource !== undefined && flags.inlineSource !== undefined) {
    throw usageFailure('Specify either --sculta-source or --inline-source, not both.');
  }
  const projectId = flags.project;
  if (projectId === undefined || !PROJECT_ID.test(projectId)) {
    throw usageFailure('Specify a valid --project <catalog-id>.');
  }
  if (flags.track === undefined || flags.track.trim().length === 0) {
    throw usageFailure('Specify --track <trackId|new-visual-track>.');
  }
  if (flags.expectedRevision === undefined || flags.expectedRevision.trim().length === 0) {
    throw usageFailure('Specify --expected-revision <rev>.');
  }
  if (flags.idempotencyKey === undefined || flags.idempotencyKey.trim().length === 0) {
    throw usageFailure('Specify --idempotency-key <key>.');
  }

  const startUs = parseStrictIntegerFlag(flags.startUs, 'start-us', 0);
  const durationUs = parseStrictIntegerFlag(flags.durationUs, 'duration-us', 1);
  const loopDurationUs =
    flags.loopDurationUs === undefined
      ? undefined
      : parseStrictIntegerFlag(flags.loopDurationUs, 'loop-duration-us', 1);
  const budgetMs = flags.budgetMs;
  if (budgetMs !== undefined && budgetMs < 100) {
    throw new CommandFailure(
      'SCENE_TIMING_INVALID',
      `--budget-ms (${budgetMs}) must be an integer >= 100.`,
      2,
    );
  }
  const camera = parseCameraFlag(flags.camera);
  const lighting = parseLightingFlag(flags.lighting);
  const take =
    flags.take !== undefined
      ? {
          animationId: flags.take,
          ...(loopDurationUs === undefined ? {} : { loopDurationUs }),
        }
      : undefined;

  const operation: ScenePlacementOperationSpec =
    action === 'import-glb'
      ? {
          kind: 'scene.importAndPlace',
          ...(targetArg === undefined ? {} : { glbPath: targetArg }),
          ...(flags.scultaSource === undefined ? {} : { scultaSource: flags.scultaSource }),
          ...(flags.inlineSource === undefined ? {} : { scultaInlineSource: flags.inlineSource }),
          ...(flags.presetFallback === undefined ? {} : { presetFallback: flags.presetFallback }),
          ...(flags.sha256 === undefined ? {} : { expectedSha256: flags.sha256 }),
          ...(flags.sceneId === undefined ? {} : { sceneId: flags.sceneId }),
          targetTrack: flags.track,
          startUs,
          durationUs,
          ...(camera === undefined ? {} : { camera }),
          ...(lighting === undefined ? {} : { lighting }),
          ...(take === undefined ? {} : { take }),
          ...(take === undefined && loopDurationUs !== undefined ? { loopDurationUs } : {}),
        }
      : {
          kind: 'scene.placePreset',
          presetId: targetArg!,
          ...(flags.sceneId === undefined ? {} : { sceneId: flags.sceneId }),
          targetTrack: flags.track,
          startUs,
          durationUs,
          ...(camera === undefined ? {} : { camera }),
          ...(lighting === undefined ? {} : { lighting }),
          ...(take === undefined ? {} : { take }),
          ...(take === undefined && loopDurationUs !== undefined ? { loopDurationUs } : {}),
        };

  const dbPath = resolveSceneWriteDbPath(flags);
  const allowedGlbRoots =
    flags.projectsRoot !== undefined ? [path.resolve(flags.projectsRoot)] : undefined;
  const toolName = `cli_scene_${action}`;
  const needsOutsideTxResolution =
    operation.kind === 'scene.importAndPlace' && (hasSculta || hasFallback);

  let resolvedIntake: Awaited<ReturnType<typeof resolveScenePlacementIntakeOutsideTx>> | undefined;
  let folderRootHint: string | undefined;

  if (needsOutsideTxResolution) {
    const readFolder = await openSelectedFolder(
      dbPath,
      projectId,
      flags.projectFolder,
      'read-only',
    );
    if (readFolder !== undefined) {
      folderRootHint = readFolder.root;
      try {
        const roResult = await withProjectFolderOperation(
          readFolder,
          projectId,
          false,
          (folderDb) => {
            const store = new SqliteProjectHeadStore({ database: folderDb });
            return precheckScenePlacementReplayOrRevision({
              projectId,
              headDb: folderDb,
              store,
              toolName,
              idempotencyKey: flags.idempotencyKey!,
              expectedRevision: flags.expectedRevision!,
              operation,
            });
          },
        );
        if (!roResult.ok) {
          throw new CommandFailure(
            `PROJECT_FOLDER_${roResult.code.toUpperCase().replaceAll('-', '_')}`,
            roResult.message,
          );
        }
        if (roResult.value.kind === 'replay') {
          return roResult.value.receipt;
        }
      } finally {
        await readFolder.close();
      }
    } else {
      if (!existsSync(dbPath)) {
        throw new CommandFailure('PROJECT_HEAD_NOT_FOUND', `Database not found: ${dbPath}`);
      }
      const roDb = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const store = new SqliteProjectHeadStore({ database: roDb });
        const check = precheckScenePlacementReplayOrRevision({
          projectId,
          headDb: roDb,
          store,
          toolName,
          idempotencyKey: flags.idempotencyKey!,
          expectedRevision: flags.expectedRevision!,
          operation,
        });
        if (check.kind === 'replay') {
          return check.receipt;
        }
      } finally {
        roDb.close();
      }
    }

    const projectRoots = [flags.projectsRoot, flags.projectFolder, folderRootHint].filter(
      (entry): entry is string => typeof entry === 'string' && entry.length > 0,
    );
    resolvedIntake = await resolveScenePlacementIntakeOutsideTx({
      operation,
      ...(allowedGlbRoots === undefined ? {} : { allowedGlbRoots }),
      ...(projectRoots.length === 0 ? {} : { projectRoots }),
      ...(flags.scultaBin === undefined ? {} : { explicitScultaBin: flags.scultaBin }),
      ...(budgetMs === undefined ? {} : { remainingBudgetMs: budgetMs }),
    });
  }

  const folder = await openSelectedFolder(dbPath, projectId, flags.projectFolder, 'write');
  if (folder !== undefined) {
    try {
      const result = await withProjectFolderOperation(folder, projectId, true, (folderDb) => {
        const store = new SqliteProjectHeadStore({ database: folderDb });
        return executeScenePlacementWithIntakeStore({
          projectId,
          store,
          headDb: folderDb,
          storageRoot: folder.root,
          projectFolderRoot: folder.root,
          ...(allowedGlbRoots === undefined ? {} : { allowedGlbRoots }),
          toolName,
          idempotencyKey: flags.idempotencyKey!,
          expectedRevision: flags.expectedRevision!,
          operation,
          ...(resolvedIntake?.preloadedGlb === undefined
            ? {}
            : { preloadedGlb: resolvedIntake.preloadedGlb }),
          ...(resolvedIntake?.sidecarMetadata === undefined
            ? {}
            : { sidecarMetadata: resolvedIntake.sidecarMetadata }),
        });
      });
      if (!result.ok) {
        throw new CommandFailure(
          `PROJECT_FOLDER_${result.code.toUpperCase().replaceAll('-', '_')}`,
          result.message,
        );
      }
      return result.value;
    } finally {
      await folder.close();
    }
  }

  if (!existsSync(dbPath)) {
    throw new CommandFailure('PROJECT_HEAD_NOT_FOUND', `Database not found: ${dbPath}`);
  }
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA journal_mode = WAL;');
  try {
    const store = new SqliteProjectHeadStore({ database: db });
    return executeScenePlacementWithIntakeStore({
      projectId,
      store,
      headDb: db,
      storageRoot: path.dirname(path.resolve(dbPath)),
      ...(allowedGlbRoots === undefined ? {} : { allowedGlbRoots }),
      toolName,
      idempotencyKey: flags.idempotencyKey,
      expectedRevision: flags.expectedRevision,
      operation,
      ...(resolvedIntake?.preloadedGlb === undefined
        ? {}
        : { preloadedGlb: resolvedIntake.preloadedGlb }),
      ...(resolvedIntake?.sidecarMetadata === undefined
        ? {}
        : { sidecarMetadata: resolvedIntake.sidecarMetadata }),
    });
  } finally {
    db.close();
  }
}

const MAX_HTML_SCENE_FILES = 64;
const MAX_HTML_SCENE_FILE_BYTES = 2 * 1024 * 1024;
const MAX_HTML_SCENE_TOTAL_BYTES = 8 * 1024 * 1024;
const JOY_MCP_MAX_UNDO_DEPTH = 32;
const URI_SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]{1,}:/u;

type ValidateSceneTargetResult = {
  readonly exitCode: 0 | 1 | 2;
  readonly payload: Record<string, unknown>;
};

type ValidateSceneTargetFn = (targetPath: string) => ValidateSceneTargetResult;

async function loadValidateSceneTarget(): Promise<ValidateSceneTargetFn> {
  const skillsSourceDir = resolveSkillsSourceDir();
  const validatorPath = path.join(
    skillsSourceDir,
    'joy-media-desktop',
    'scripts',
    'validate-scene.mjs',
  );
  if (!existsSync(validatorPath)) {
    throw new CommandFailure(
      'SCENE_VALIDATOR_NOT_FOUND',
      `Shipped scene validator script not found at "${validatorPath}".`,
      1,
    );
  }
  const validatorUrl = pathToFileURL(validatorPath).href;
  const mod = (await import(validatorUrl)) as { validateSceneTarget?: ValidateSceneTargetFn };
  if (typeof mod.validateSceneTarget !== 'function') {
    throw new CommandFailure(
      'SCENE_VALIDATOR_INVALID',
      'Shipped validate-scene.mjs does not export validateSceneTarget.',
      1,
    );
  }
  return mod.validateSceneTarget;
}

function stableJsonForDigest(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableJsonForDigest(item)).join(',')}]`;
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec)
    .filter((k) => rec[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJsonForDigest(rec[k])}`).join(',')}}`;
}

function isInsideCanonicalRoot(candidatePath: string, canonicalRoot: string): boolean {
  const normRoot = process.platform === 'win32' ? canonicalRoot.toLowerCase() : canonicalRoot;
  const normCand = process.platform === 'win32' ? candidatePath.toLowerCase() : candidatePath;
  if (normCand === normRoot) return true;
  const prefix = normRoot.endsWith(path.sep) ? normRoot : `${normRoot}${path.sep}`;
  return normCand.startsWith(prefix);
}

function assertLexicallySafeHtmlSourcePath(rawPath: string): void {
  if (rawPath.trim().length === 0 || rawPath.length > 4096) {
    throw new CommandFailure(
      'SCENE_PATH_UNSAFE',
      'Scene source path must be a non-empty path <= 4096 characters.',
      2,
    );
  }
  if (rawPath.includes('\0') || /[\r\n]/u.test(rawPath)) {
    throw new CommandFailure(
      'SCENE_PATH_UNSAFE',
      'Scene source path contains forbidden control characters.',
      2,
    );
  }
  if (
    rawPath.startsWith('\\\\') ||
    rawPath.startsWith('//') ||
    /^\\\\[?.][\\/]/u.test(rawPath) ||
    /^\/\/[?.]\//u.test(rawPath)
  ) {
    throw new CommandFailure('SCENE_PATH_UNSAFE', 'UNC and device paths are not permitted.', 2);
  }
  if (/^[A-Za-z]:(?![\\/])/u.test(rawPath)) {
    throw new CommandFailure('SCENE_PATH_UNSAFE', 'Drive-relative paths are not permitted.', 2);
  }
  if (URI_SCHEME_RE.test(rawPath) && !/^[A-Za-z]:[\\/]/u.test(rawPath)) {
    throw new CommandFailure(
      'SCENE_PATH_UNSAFE',
      'Remote URLs and URI schemes are not permitted for scene write-html.',
      2,
    );
  }
  if (rawPath.split(/[\\/]+/u).some((segment) => segment === '..')) {
    throw new CommandFailure(
      'SCENE_PATH_UNSAFE',
      'Path traversal ("..") is not permitted in scene source paths.',
      2,
    );
  }
}

function assertNoSymlinksAlongPathStrict(resolvedTarget: string): string {
  const root = path.parse(resolvedTarget).root;
  const rel = path.relative(root, resolvedTarget);
  const parts = rel.split(/[\\/]+/u).filter(Boolean);
  let cursor = root;
  for (const part of parts) {
    cursor = path.join(cursor, part);
    let st;
    try {
      st = lstatSync(cursor);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      throw new CommandFailure(
        code === 'ENOENT' ? 'INPUT_UNREADABLE' : 'SCENE_PATH_UNSAFE',
        `Scene source path could not be accessed (${code ?? 'IO'}).`,
        2,
      );
    }
    if (st.isSymbolicLink()) {
      throw new CommandFailure(
        'SCENE_PATH_UNSAFE',
        `Symlinks and junctions are not permitted along scene source path "${cursor}".`,
        2,
      );
    }
  }
  return realpathSync.native(resolvedTarget);
}

interface LoadedHtmlSceneSource {
  readonly entryPath: string;
  readonly inlineFiles: Readonly<Record<string, string>>;
  readonly metadata: {
    readonly id?: string | undefined;
    readonly title?: string | undefined;
    readonly width?: number | undefined;
    readonly height?: number | undefined;
    readonly fps?: number | undefined;
    readonly durationUs?: number | undefined;
    readonly transparentBackground?: boolean | undefined;
  };
}

function loadConfinedHtmlSceneSource(
  rawSourcePath: string,
  allowedRoot?: string,
): { readonly canonicalPath: string; readonly loaded: LoadedHtmlSceneSource } {
  assertLexicallySafeHtmlSourcePath(rawSourcePath);
  const resolvedSource = path.resolve(rawSourcePath);
  const canonicalPath = assertNoSymlinksAlongPathStrict(resolvedSource);

  if (allowedRoot !== undefined) {
    const canonicalRoot = realpathSync.native(path.resolve(allowedRoot));
    if (!isInsideCanonicalRoot(canonicalPath, canonicalRoot)) {
      throw new CommandFailure(
        'SCENE_PATH_CONFINEMENT_VIOLATION',
        'Scene source path escapes allowed --projects-root confinement.',
        2,
      );
    }
  }

  const st = lstatSync(canonicalPath);
  if (st.isFile()) {
    if (st.size > MAX_HTML_SCENE_FILE_BYTES) {
      throw new CommandFailure(
        'SCENE_HTML_INVALID',
        `Scene entry HTML exceeds maximum size (${MAX_HTML_SCENE_FILE_BYTES} bytes).`,
        2,
      );
    }
    const html = readFileSync(canonicalPath, 'utf8');
    return {
      canonicalPath,
      loaded: {
        entryPath: 'index.html',
        inlineFiles: { 'index.html': html },
        metadata: {},
      },
    };
  }

  if (!st.isDirectory()) {
    throw new CommandFailure(
      'INPUT_UNREADABLE',
      'Scene source must be a regular HTML file or scene directory.',
      2,
    );
  }

  let entryPath = 'index.html';
  let metadata: LoadedHtmlSceneSource['metadata'] = {};
  const manifestPath = path.join(canonicalPath, 'scene.json');
  if (existsSync(manifestPath)) {
    const manifestStat = lstatSync(manifestPath);
    if (manifestStat.isSymbolicLink() || !manifestStat.isFile()) {
      throw new CommandFailure(
        'SCENE_PATH_UNSAFE',
        'scene.json must be a regular non-symlink file.',
        2,
      );
    }
    if (manifestStat.size > MAX_HTML_SCENE_FILE_BYTES) {
      throw new CommandFailure('SCENE_HTML_INVALID', 'scene.json exceeds maximum file size.', 2);
    }
    const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
    const rawEntry =
      typeof parsed.entryPath === 'string'
        ? parsed.entryPath
        : typeof parsed.entry === 'string'
          ? parsed.entry
          : undefined;
    if (rawEntry !== undefined && rawEntry.trim().length > 0) {
      entryPath = rawEntry.replace(/^\.\//u, '');
    }
    const viewport = record(parsed.viewport);
    metadata = {
      ...(typeof parsed.id === 'string' ? { id: parsed.id } : {}),
      ...(typeof parsed.title === 'string' ? { title: parsed.title } : {}),
      ...(typeof parsed.width === 'number'
        ? { width: parsed.width }
        : typeof viewport?.width === 'number'
          ? { width: viewport.width }
          : {}),
      ...(typeof parsed.height === 'number'
        ? { height: parsed.height }
        : typeof viewport?.height === 'number'
          ? { height: viewport.height }
          : {}),
      ...(typeof parsed.fps === 'number' ? { fps: parsed.fps } : {}),
      ...(typeof parsed.durationUs === 'number' ? { durationUs: parsed.durationUs } : {}),
      ...(typeof parsed.transparentBackground === 'boolean'
        ? { transparentBackground: parsed.transparentBackground }
        : typeof parsed.transparent === 'boolean'
          ? { transparentBackground: parsed.transparent }
          : {}),
    };
  }

  const inlineFiles: Record<string, string> = {};
  let totalBytes = 0;
  let fileCount = 0;

  const walkDir = (dirPath: string, relPrefix: string): void => {
    const entries = readdirSync(dirPath, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      const fullPath = path.join(dirPath, entry.name);
      const entryStat = lstatSync(fullPath);
      if (entryStat.isSymbolicLink()) {
        throw new CommandFailure(
          'SCENE_PATH_UNSAFE',
          `Symlink or junction refused inside scene directory: "${entry.name}".`,
          2,
        );
      }
      const realFull = realpathSync.native(fullPath);
      if (!isInsideCanonicalRoot(realFull, canonicalPath)) {
        throw new CommandFailure(
          'SCENE_PATH_CONFINEMENT_VIOLATION',
          `Scene sidecar "${entry.name}" resolves outside scene root.`,
          2,
        );
      }
      const relPosix = relPrefix.length === 0 ? entry.name : `${relPrefix}/${entry.name}`;
      if (entryStat.isDirectory()) {
        walkDir(fullPath, relPosix);
        continue;
      }
      if (!entryStat.isFile()) {
        throw new CommandFailure(
          'SCENE_PATH_UNSAFE',
          `Unsupported non-regular entry "${relPosix}" in scene directory.`,
          2,
        );
      }
      if (relPosix === 'scene.json') continue;
      fileCount += 1;
      if (fileCount > MAX_HTML_SCENE_FILES) {
        throw new CommandFailure(
          'SCENE_HTML_INVALID',
          `Scene directory exceeds maximum of ${MAX_HTML_SCENE_FILES} inline files.`,
          2,
        );
      }
      if (entryStat.size > MAX_HTML_SCENE_FILE_BYTES) {
        throw new CommandFailure(
          'SCENE_HTML_INVALID',
          `Scene file "${relPosix}" exceeds maximum size (${MAX_HTML_SCENE_FILE_BYTES} bytes).`,
          2,
        );
      }
      const text = readFileSync(fullPath, 'utf8');
      const byteLen = Buffer.byteLength(text, 'utf8');
      totalBytes += byteLen;
      if (totalBytes > MAX_HTML_SCENE_TOTAL_BYTES) {
        throw new CommandFailure(
          'SCENE_HTML_INVALID',
          `Total HTML scene sidecar size exceeds maximum (${MAX_HTML_SCENE_TOTAL_BYTES} bytes).`,
          2,
        );
      }
      inlineFiles[relPosix] = text;
    }
  };

  walkDir(canonicalPath, '');
  const entryContent = inlineFiles[entryPath];
  if (entryContent === undefined || entryContent.trim().length === 0) {
    throw new CommandFailure(
      'SCENE_HTML_INVALID',
      `Entry HTML "${entryPath}" was not found or is empty in scene directory.`,
      2,
    );
  }

  return {
    canonicalPath,
    loaded: {
      entryPath,
      inlineFiles,
      metadata,
    },
  };
}

interface HtmlSceneWriteReceipt {
  readonly schemaVersion: 1;
  readonly kind: 'scene-write-html';
  readonly operationKind: 'scene.writeHtml';
  readonly projectId: string;
  readonly previousRevision: string;
  readonly revision: string;
  readonly receiptId: string;
  readonly sceneId: string;
  readonly title: string;
  readonly entryPath: string;
  readonly fileCount: number;
  readonly contentRevision: number;
  readonly placed: boolean;
  readonly trackId?: string;
  readonly clipId?: string;
  readonly objectId?: string;
  readonly startUs?: number;
  readonly durationUs: number;
  readonly replayed: boolean;
}

function executeHtmlSceneWriteWithStore(input: {
  readonly projectId: string;
  readonly store: SqliteProjectHeadStore;
  readonly headDb: DatabaseSync;
  readonly idempotencyKey: string;
  readonly expectedRevision: string;
  readonly loaded: LoadedHtmlSceneSource;
  readonly sceneId?: string;
  readonly title?: string;
  readonly track?: string;
  readonly startUs: number;
  readonly durationUsOverride?: number;
  readonly widthOverride?: number;
  readonly heightOverride?: number;
  readonly fpsOverride?: number;
  readonly placeOnTimeline: boolean;
}): HtmlSceneWriteReceipt {
  ensureSceneReceiptTables(input.headDb);
  const toolName = 'cli_scene_write-html';

  const idPrefix =
    input.idempotencyKey.replace(/[^A-Za-z0-9_-]/gu, '').slice(-8) ||
    createHash('sha256').update(input.idempotencyKey).digest('hex').slice(0, 8);
  const resolvedSceneId = input.sceneId ?? input.loaded.metadata.id ?? `scene-${idPrefix}`;
  if (!SCENE_ID.test(resolvedSceneId)) {
    throw usageFailure(
      'Use a valid --scene-id containing 1–128 letters, digits, dots, underscores or hyphens.',
    );
  }
  const resolvedTitle = (input.title ?? input.loaded.metadata.title ?? resolvedSceneId).trim();
  if (resolvedTitle.length === 0 || resolvedTitle.length > 200) {
    throw usageFailure('--name must be 1–200 characters.');
  }

  const inlineFilesDigest = createHash('sha256')
    .update(stableJsonForDigest(input.loaded.inlineFiles), 'utf8')
    .digest('hex');

  const requestDigest = createHash('sha256')
    .update(
      stableJsonForDigest({
        expectedRevision: input.expectedRevision,
        sceneId: resolvedSceneId,
        title: resolvedTitle,
        entryPath: input.loaded.entryPath,
        inlineFilesDigest,
        track: input.track,
        startUs: input.startUs,
        durationUsOverride: input.durationUsOverride,
        widthOverride: input.widthOverride,
        heightOverride: input.heightOverride,
        fpsOverride: input.fpsOverride,
        placeOnTimeline: input.placeOnTimeline,
      }),
      'utf8',
    )
    .digest('hex');

  const existingRow = input.headDb
    .prepare(
      `SELECT request_digest, receipt_json FROM mcp_operation_receipts
       WHERE project_id = ? AND tool_name = ? AND idempotency_key = ?`,
    )
    .get(input.projectId, toolName, input.idempotencyKey) as
    { readonly request_digest: string; readonly receipt_json: string } | undefined;

  if (existingRow !== undefined) {
    if (existingRow.request_digest !== requestDigest) {
      throw new SceneIdempotencyConflictFailure(
        `idempotencyKey "${input.idempotencyKey}" was already used with different scene write-html arguments.`,
      );
    }
    const prior = JSON.parse(existingRow.receipt_json) as HtmlSceneWriteReceipt;
    return { ...prior, replayed: true };
  }

  const head = input.store.readHead(input.projectId);
  if (head === undefined) {
    throw new CommandFailure(
      'PROJECT_HEAD_NOT_FOUND',
      `Project "${input.projectId}" was not found.`,
    );
  }
  if (head.revision !== input.expectedRevision) {
    throw new SceneRevisionConflictFailure(
      input.expectedRevision,
      head.revision,
      `Expected revision "${input.expectedRevision}", but current saved revision is "${head.revision}".`,
    );
  }

  const baseBundleJson = JSON.stringify(head.bundle);
  const nextBundle = structuredClone(head.bundle);
  const visual = nextBundle.visual as unknown as Record<string, unknown>;
  const timeline = nextBundle.timeline as unknown as Record<string, unknown>;
  const rootCompId = nextBundle.visual.rootCompositionId;
  const visComp = nextBundle.visual.compositions[rootCompId];

  const existingAgentScenes = ((
    nextBundle.visual as JoyProjectV1 & {
      readonly agentHtmlScenes?: Record<string, AgentHtmlSceneRecordV1>;
    }
  ).agentHtmlScenes ?? {}) as Record<string, AgentHtmlSceneRecordV1>;
  const priorScene = existingAgentScenes[resolvedSceneId];

  const compFps =
    visComp !== undefined && visComp.frameRate.den > 0
      ? visComp.frameRate.num / visComp.frameRate.den
      : 30;
  const width =
    input.widthOverride ??
    input.loaded.metadata.width ??
    priorScene?.width ??
    visComp?.width ??
    1920;
  const height =
    input.heightOverride ??
    input.loaded.metadata.height ??
    priorScene?.height ??
    visComp?.height ??
    1080;
  const fps = input.fpsOverride ?? input.loaded.metadata.fps ?? priorScene?.fps ?? compFps;
  const durationUs =
    input.durationUsOverride ??
    input.loaded.metadata.durationUs ??
    priorScene?.durationUs ??
    visComp?.durationUs ??
    5_000_000;
  const transparentBackground =
    input.loaded.metadata.transparentBackground ?? priorScene?.transparentBackground ?? false;
  const contentRevision =
    priorScene !== undefined && Number.isSafeInteger(priorScene.contentRevision)
      ? priorScene.contentRevision + 1
      : 1;
  const nowIso = new Date().toISOString();

  const sceneRecord: AgentHtmlSceneRecordV1 = {
    id: resolvedSceneId,
    title: resolvedTitle,
    runtime: 'openfilm-0.1',
    entryPath: input.loaded.entryPath,
    inlineFiles: { ...input.loaded.inlineFiles },
    width,
    height,
    fps,
    durationUs,
    transparentBackground,
    contentRevision,
    updatedAtIso: nowIso,
  };

  const schemaDiagnostics = validateAgentHtmlScenes({ [resolvedSceneId]: sceneRecord });
  if (schemaDiagnostics.length > 0) {
    throw new CommandFailure(
      'SCENE_HTML_INVALID',
      schemaDiagnostics.map((d) => `${d.path}: ${d.message}`).join('; '),
      2,
    );
  }

  visual.agentHtmlScenes = {
    ...existingAgentScenes,
    [resolvedSceneId]: sceneRecord,
  };

  let placedTrackId: string | undefined;
  let placedClipId: string | undefined;
  let placedObjectId: string | undefined;

  if (input.placeOnTimeline) {
    const tlCompositions = (timeline.compositions ?? {}) as Record<string, Record<string, unknown>>;
    const visCompositions = (visual.compositions ?? {}) as Record<string, Record<string, unknown>>;
    const tlCompRec = tlCompositions[nextBundle.timeline.rootCompositionId];
    const visCompRec = visCompositions[rootCompId];
    const tlTracks = Array.isArray(tlCompRec?.tracks)
      ? (tlCompRec.tracks as Array<Record<string, unknown>>)
      : [];
    const visTracks = Array.isArray(visCompRec?.tracks)
      ? (visCompRec.tracks as Array<Record<string, unknown>>)
      : [];
    const isAudioTrack = (track: Record<string, unknown>) =>
      track.family === 'audio' || track.kind === 'audio';

    const requestedTrack =
      input.track !== undefined && input.track.trim().length > 0 ? input.track.trim() : undefined;
    let targetTlTrack: Record<string, unknown> | undefined;
    if (requestedTrack === 'new-visual-track') {
      targetTlTrack = undefined;
    } else if (requestedTrack !== undefined) {
      targetTlTrack = tlTracks.find((t) => t.id === requestedTrack);
      if (targetTlTrack !== undefined && isAudioTrack(targetTlTrack)) {
        throw new CommandFailure(
          'SCENE_TRACK_INVALID',
          `Target track "${requestedTrack}" is an audio track; HTML scenes require a visual track.`,
          2,
        );
      }
    } else {
      targetTlTrack = tlTracks.find((t) => !isAudioTrack(t));
    }

    if (targetTlTrack === undefined) {
      const visualCount = tlTracks.filter((t) => !isAudioTrack(t)).length;
      const maxVisualOrder = tlTracks.reduce((max, t) => {
        if (isAudioTrack(t)) return max;
        const ord = typeof t.order === 'number' && Number.isSafeInteger(t.order) ? t.order : -1;
        return Math.max(max, ord);
      }, -1);
      const createdTrackId =
        requestedTrack !== undefined && requestedTrack !== 'new-visual-track'
          ? requestedTrack
          : `track-scene-${idPrefix}`;
      const newTrack: Record<string, unknown> = {
        id: createdTrackId,
        kind: 'video',
        family: 'visual',
        name: `V${visualCount + 1}`,
        order: maxVisualOrder + 1,
        enabled: true,
        locked: false,
        clips: [],
      };
      tlTracks.push(newTrack);
      if (tlCompRec !== undefined) tlCompRec.tracks = tlTracks;
      if (visCompRec !== undefined) {
        visTracks.push({ ...newTrack, clips: [] });
        visCompRec.tracks = visTracks;
      }
      const deck = record(visual.timelineTrackDeck);
      if (deck !== undefined && Array.isArray(deck.rows)) {
        (deck.rows as Array<Record<string, unknown>>).push({
          compositionId: rootCompId,
          trackId: createdTrackId,
          family: 'visual',
          name: `V${visualCount + 1}`,
          order: maxVisualOrder + 1,
          enabled: true,
          locked: false,
        });
      }
      targetTlTrack = newTrack;
    }

    const targetTrackId = String(targetTlTrack.id);
    const targetVisTrack = visTracks.find((t) => t.id === targetTrackId);
    const clipId = `clip-scene-${idPrefix}`;
    const objectId = `obj-scene-${idPrefix}`;
    const assetId = `scene-asset-${resolvedSceneId.replace(/[^A-Za-z0-9._-]/gu, '-')}`;
    const entryHtml = input.loaded.inlineFiles[input.loaded.entryPath] ?? '';

    const assets = (visual.assets ?? {}) as Record<string, unknown>;
    if (!Object.hasOwn(assets, assetId)) {
      assets[assetId] = {
        id: assetId,
        kind: 'other',
        displayName: resolvedTitle,
        mimeType: 'text/html',
        bytes: Buffer.byteLength(entryHtml, 'utf8'),
        sha256: createHash('sha256').update(entryHtml, 'utf8').digest('hex'),
      };
      visual.assets = assets;
    }

    const visualObjects = (visual.visualObjects ?? {}) as Record<string, VisualObjectV1>;
    visualObjects[objectId] = {
      id: objectId,
      kind: 'html-scene',
      transform: {
        x: 0,
        y: 0,
        scaleX: 1,
        scaleY: 1,
        rotationDeg: 0,
        opacity: 1,
        crop: { left: 0, top: 0, right: 0, bottom: 0 },
      },
      agentSceneId: resolvedSceneId,
    };
    visual.visualObjects = visualObjects;

    const tlClip = {
      id: clipId,
      kind: 'video',
      assetId,
      startUs: input.startUs,
      durationUs,
      sourceInUs: 0,
    };
    if (!Array.isArray(targetTlTrack.clips)) targetTlTrack.clips = [];
    (targetTlTrack.clips as unknown[]).push(tlClip);
    if (targetVisTrack !== undefined) {
      if (!Array.isArray(targetVisTrack.clips)) targetVisTrack.clips = [];
      (targetVisTrack.clips as unknown[]).push({ ...tlClip });
    }

    const pluginData = (visual.pluginData ?? {}) as Record<string, unknown>;
    const clipObjects = (record(pluginData['joy.clipObjects']) ?? {}) as Record<string, unknown>;
    clipObjects[clipId] = objectId;
    pluginData['joy.clipObjects'] = clipObjects;

    const elementKinds = (record(pluginData['joy.timelineElementKinds']) ?? {}) as Record<
      string,
      unknown
    >;
    elementKinds[clipId] = 'html-scene';
    pluginData['joy.timelineElementKinds'] = elementKinds;
    visual.pluginData = pluginData;

    const universal = record(visual.universalTimeline);
    if (universal !== undefined && Array.isArray(universal.items)) {
      const items = universal.items as Array<Record<string, unknown>>;
      items.push({
        id: clipId,
        compositionId: rootCompId,
        trackId: targetTrackId,
        elementKind: 'html-scene',
        startUs: input.startUs,
        durationUs,
        source: { kind: 'object', id: objectId },
        withinTrackOrder: items.filter((item) => item.trackId === targetTrackId).length,
      });
    }

    const endUs = input.startUs + durationUs;
    if (
      tlCompRec !== undefined &&
      (typeof tlCompRec.durationUs !== 'number' || tlCompRec.durationUs < endUs)
    ) {
      tlCompRec.durationUs = endUs;
    }
    if (
      visCompRec !== undefined &&
      (typeof visCompRec.durationUs !== 'number' || visCompRec.durationUs < endUs)
    ) {
      visCompRec.durationUs = endUs;
    }

    placedTrackId = targetTrackId;
    placedClipId = clipId;
    placedObjectId = objectId;
  }

  visual.updatedAt = nowIso;

  let receiptOut: HtmlSceneWriteReceipt | undefined;
  try {
    const committed = input.store.commitWithUndo(
      {
        projectId: input.projectId,
        requestKey: `${toolName}:${input.idempotencyKey}`,
        expectedRevision: input.expectedRevision,
        bundle: nextBundle,
        policyDigest: PREPARED_EDIT_POLICY,
        operationDigest: requestDigest,
      },
      undefined,
      undefined,
      (txDb) => {
        const row = txDb
          .prepare('SELECT revision FROM project_heads WHERE project_id = ?')
          .get(input.projectId) as { readonly revision: string } | undefined;
        const resultingRevision = row?.revision ?? '';
        const receipt: HtmlSceneWriteReceipt = {
          schemaVersion: 1,
          kind: 'scene-write-html',
          operationKind: 'scene.writeHtml',
          projectId: input.projectId,
          previousRevision: input.expectedRevision,
          revision: resultingRevision,
          receiptId: `rcpt-${resultingRevision}`,
          sceneId: resolvedSceneId,
          title: resolvedTitle,
          entryPath: input.loaded.entryPath,
          fileCount: Object.keys(input.loaded.inlineFiles).length,
          contentRevision,
          placed: input.placeOnTimeline,
          ...(placedTrackId === undefined ? {} : { trackId: placedTrackId }),
          ...(placedClipId === undefined ? {} : { clipId: placedClipId }),
          ...(placedObjectId === undefined ? {} : { objectId: placedObjectId }),
          ...(input.placeOnTimeline ? { startUs: input.startUs } : {}),
          durationUs,
          replayed: false,
        };
        receiptOut = receipt;
        txDb
          .prepare(
            `INSERT INTO mcp_undo_stack
             (project_id, applied_revision, base_revision, base_bundle_json, undone)
             VALUES (?, ?, ?, ?, 0)`,
          )
          .run(input.projectId, resultingRevision, head.revision, baseBundleJson);
        txDb
          .prepare(
            `DELETE FROM mcp_undo_stack
             WHERE project_id = ? AND undone = 0 AND seq NOT IN (
               SELECT seq FROM mcp_undo_stack
               WHERE project_id = ? AND undone = 0
               ORDER BY seq DESC
               LIMIT ?
             )`,
          )
          .run(input.projectId, input.projectId, JOY_MCP_MAX_UNDO_DEPTH);
        txDb
          .prepare(
            `INSERT INTO mcp_operation_receipts
             (project_id, tool_name, idempotency_key, request_digest, receipt_json, created_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(
            input.projectId,
            toolName,
            input.idempotencyKey,
            requestDigest,
            JSON.stringify(receipt),
            Date.now(),
          );
      },
    );

    return (
      receiptOut ?? {
        schemaVersion: 1,
        kind: 'scene-write-html',
        operationKind: 'scene.writeHtml',
        projectId: input.projectId,
        previousRevision: committed.baseRevision ?? input.expectedRevision,
        revision: committed.resultingRevision,
        receiptId: `rcpt-${committed.resultingRevision}`,
        sceneId: resolvedSceneId,
        title: resolvedTitle,
        entryPath: input.loaded.entryPath,
        fileCount: Object.keys(input.loaded.inlineFiles).length,
        contentRevision,
        placed: input.placeOnTimeline,
        ...(placedTrackId === undefined ? {} : { trackId: placedTrackId }),
        ...(placedClipId === undefined ? {} : { clipId: placedClipId }),
        ...(placedObjectId === undefined ? {} : { objectId: placedObjectId }),
        ...(input.placeOnTimeline ? { startUs: input.startUs } : {}),
        durationUs,
        replayed: false,
      }
    );
  } catch (error) {
    if (error instanceof StaleProjectHeadError) {
      const actualRevision = input.store.readHead(input.projectId)?.revision ?? null;
      throw new SceneRevisionConflictFailure(
        input.expectedRevision,
        actualRevision,
        `Concurrent edit conflict: expected "${input.expectedRevision}", actual is "${actualRevision}".`,
      );
    }
    throw error;
  }
}

async function runSceneValidateCli(targetArg: string, flags: CliFlags): Promise<number> {
  const validateSceneTarget = await loadValidateSceneTarget();
  const validation = validateSceneTarget(targetArg);
  if (validation.exitCode === 0) {
    if (flags.json) emitJson(validation.payload);
    else {
      console.log(
        `Valid ${String(validation.payload.kind ?? 'openfilm-html')} scene (${targetArg})`,
      );
    }
    return 0;
  }
  if (validation.exitCode === 1) {
    const issues = Array.isArray(validation.payload.issues)
      ? (validation.payload.issues as ReadonlyArray<{
          readonly code?: string;
          readonly message?: string;
          readonly path?: string;
        }>)
      : [];
    if (flags.json) {
      if (flags.machine !== undefined) {
        emitJson({
          ...validation.payload,
          type: 'error',
          code: 'SCENE_VALIDATION_FAILED',
          message:
            issues
              .slice(0, 3)
              .map((issue) => `${issue.code ?? 'INVALID'}: ${issue.message ?? ''}`.trim())
              .join('; ') || 'Scene validation failed.',
        });
      } else {
        emitJson(validation.payload);
      }
    } else {
      console.error(
        `Invalid ${String(validation.payload.kind ?? 'openfilm-html')} scene (${issues.length} issue(s)):`,
      );
      for (const issue of issues) {
        const suffix = issue.path ? ` (${issue.path})` : '';
        console.error(`  - [${issue.code ?? 'INVALID'}] ${issue.message ?? ''}${suffix}`);
      }
    }
    return 1;
  }

  if (flags.json) {
    emitJson(validation.payload);
  } else {
    console.error(String(validation.payload.error ?? 'Unreadable scene input.'));
  }
  return 2;
}

async function runSceneWriteHtmlCli(
  targetArg: string | undefined,
  flags: CliFlags,
): Promise<HtmlSceneWriteReceipt> {
  const sourcePath = flags.source ?? targetArg;
  if (flags.source !== undefined && targetArg !== undefined) {
    throw usageFailure(
      'Specify either --source <index.html|scene-dir> or a positional path, not both.',
    );
  }
  if (sourcePath === undefined || sourcePath.trim().length === 0) {
    throw usageFailure(
      'Use scene write-html --project <id> --source <index.html|scene-dir> [--scene-id <id>] [--name <title>] [--track <trackId>] [--start-us <n>] [--duration-us <n>] [--no-place] --expected-revision <rev> --idempotency-key <key>.',
    );
  }
  const projectId = flags.project;
  if (projectId === undefined || !PROJECT_ID.test(projectId)) {
    throw usageFailure('Specify a valid --project <catalog-id>.');
  }
  if (flags.expectedRevision === undefined || flags.expectedRevision.trim().length === 0) {
    throw usageFailure('Specify --expected-revision <rev>.');
  }
  if (flags.idempotencyKey === undefined || flags.idempotencyKey.trim().length === 0) {
    throw usageFailure('Specify --idempotency-key <key>.');
  }
  if (flags.sceneId !== undefined && !SCENE_ID.test(flags.sceneId)) {
    throw usageFailure(
      'Use a valid --scene-id containing 1–128 letters, digits, dots, underscores or hyphens.',
    );
  }

  const startUs =
    flags.startUs === undefined ? 0 : parseStrictIntegerFlag(flags.startUs, 'start-us', 0);
  const durationUsOverride =
    flags.durationUs === undefined
      ? undefined
      : parseStrictIntegerFlag(flags.durationUs, 'duration-us', 1);

  const { canonicalPath, loaded } = loadConfinedHtmlSceneSource(sourcePath, flags.projectsRoot);
  const validateSceneTarget = await loadValidateSceneTarget();
  const validation = validateSceneTarget(canonicalPath);
  if (validation.exitCode === 2) {
    throw new CommandFailure(
      'INPUT_UNREADABLE',
      String(validation.payload.error ?? 'Scene source is unreadable.'),
      2,
    );
  }
  if (validation.exitCode === 1) {
    const issues = Array.isArray(validation.payload.issues)
      ? (validation.payload.issues as ReadonlyArray<{
          readonly code?: string;
          readonly message?: string;
        }>)
      : [];
    const summary = issues
      .slice(0, 5)
      .map((issue) => `${issue.code ?? 'INVALID'}: ${issue.message ?? ''}`.trim())
      .join('; ');
    throw new CommandFailure(
      'SCENE_VALIDATION_FAILED',
      summary.length > 0
        ? `HTML scene validation failed: ${summary}`
        : 'HTML scene validation failed.',
      1,
    );
  }

  const dbPath = resolveSceneWriteDbPath(flags);
  const writeInput = {
    projectId,
    idempotencyKey: flags.idempotencyKey,
    expectedRevision: flags.expectedRevision,
    loaded,
    ...(flags.sceneId === undefined ? {} : { sceneId: flags.sceneId }),
    ...(flags.name === undefined ? {} : { title: flags.name }),
    ...(flags.track === undefined ? {} : { track: flags.track }),
    startUs,
    ...(durationUsOverride === undefined ? {} : { durationUsOverride }),
    ...(flags.width === undefined ? {} : { widthOverride: flags.width }),
    ...(flags.height === undefined ? {} : { heightOverride: flags.height }),
    ...(flags.fps === undefined ? {} : { fpsOverride: flags.fps }),
    placeOnTimeline: flags.noPlace !== true,
  };

  const folder = await openSelectedFolder(dbPath, projectId, flags.projectFolder, 'write');
  if (folder !== undefined) {
    try {
      const result = await withProjectFolderOperation(folder, projectId, true, (folderDb) => {
        const store = new SqliteProjectHeadStore({ database: folderDb });
        return executeHtmlSceneWriteWithStore({
          ...writeInput,
          store,
          headDb: folderDb,
        });
      });
      if (!result.ok) {
        throw new CommandFailure(
          `PROJECT_FOLDER_${result.code.toUpperCase().replaceAll('-', '_')}`,
          result.message,
        );
      }
      return result.value;
    } finally {
      await folder.close();
    }
  }

  if (!existsSync(dbPath)) {
    throw new CommandFailure('PROJECT_HEAD_NOT_FOUND', `Database not found: ${dbPath}`);
  }
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA journal_mode = WAL;');
  try {
    const store = new SqliteProjectHeadStore({ database: db });
    return executeHtmlSceneWriteWithStore({
      ...writeInput,
      store,
      headDb: db,
    });
  } finally {
    db.close();
  }
}

export async function handleSceneCommand(
  args: readonly string[],
  flags: CliFlags,
): Promise<number> {
  try {
    const [action, targetArg, ...extra] = args;
    if (action === 'validate') {
      if (targetArg === undefined || extra.length > 0 || flags.apply) {
        throw usageFailure('Use scene validate <file-or-dir-or-payload.json> [--json].');
      }
      return await runSceneValidateCli(targetArg, flags);
    }
    if (action === 'write-html') {
      if (extra.length > 0 || flags.apply) {
        throw usageFailure(
          'Use scene write-html --project <id> --source <index.html|scene-dir> [--scene-id <id>] [--name <title>] [--track <trackId>] [--start-us <n>] [--duration-us <n>] [--no-place] --expected-revision <rev> --idempotency-key <key>.',
        );
      }
      const receipt = await runSceneWriteHtmlCli(targetArg, flags);
      if (flags.json) emitJson(receipt);
      else if (receipt.placed && receipt.clipId !== undefined && receipt.trackId !== undefined) {
        console.log(
          `Wrote HTML scene ${receipt.sceneId} (rev ${receipt.contentRevision}) as ${receipt.clipId} on ${receipt.trackId} (project rev ${receipt.revision})`,
        );
      } else {
        console.log(
          `Registered HTML scene ${receipt.sceneId} (rev ${receipt.contentRevision}, ${receipt.fileCount} file(s), project rev ${receipt.revision})`,
        );
      }
      return 0;
    }
    if (action === 'generate-prop') {
      if (targetArg !== undefined || extra.length > 0 || flags.apply) {
        throw usageFailure(
          'Use scene generate-prop (--source <file> | --inline-source <text>) [--out <file.glb>] [--preset-fallback <presetId>] [--sculta-bin <absPath>].',
        );
      }
      const generated = await runSceneGeneratePropCli(flags);
      if (flags.json) emitJson(generated);
      else {
        console.log(
          generated.mode === 'generated'
            ? `Generated GLB (${generated.bytes} bytes, sha256 ${generated.sha256}, tier ${generated.capabilityTier})`
            : `Preset fallback "${generated.substitutedPreset}" (${generated.bytes} bytes, sha256 ${generated.sha256}, reason: ${generated.fallbackReason})`,
        );
      }
      return 0;
    }
    if (action === 'import-glb' || action === 'place-preset') {
      if (extra.length > 0 || flags.apply) {
        throw usageFailure(
          action === 'import-glb'
            ? 'Use scene import-glb [<glb-path>] [--sculta-source <file>] [--preset-fallback <presetId>] --project <id> --track <id|new-visual-track> --start-us <n> --duration-us <n> --expected-revision <rev> --idempotency-key <key>.'
            : 'Use scene place-preset <preset-id> --project <id> --track <id|new-visual-track> --start-us <n> --duration-us <n> --expected-revision <rev> --idempotency-key <key>.',
        );
      }
      const receipt = await runScenePlacementCli(action, targetArg, flags);
      if (flags.json) emitJson(receipt);
      else
        console.log(
          `Placed scene ${receipt.sceneId} as ${receipt.clipId} on ${receipt.trackId} (rev ${receipt.revision})`,
        );
      return 0;
    }
    if (action === 'export-glb') {
      const outPath = flags.out ?? flags.output;
      if (extra.length > 0 || flags.project === undefined || outPath === undefined || flags.apply) {
        throw usageFailure(
          'Use scene export-glb --project <catalog-id> --out <file.glb> [scene-id].',
        );
      }
      const result = exportSavedSceneToGlbFile({
        projectId: flags.project,
        ...(targetArg === undefined ? {} : { sceneId: targetArg }),
        outputPath: outPath,
        ...(flags.sqlitePath === undefined ? {} : { sqlitePath: flags.sqlitePath }),
        ...(flags.expectedRevision === undefined
          ? {}
          : { expectedRevision: flags.expectedRevision }),
      });
      if (flags.json) emitJson(result);
      else
        console.log(
          `Exported scene ${result.sceneId} (${result.byteLength} bytes, sha256 ${result.sha256})`,
        );
      return 0;
    }
    if (action === 'inspect-glb') {
      if (targetArg === undefined || extra.length > 0 || flags.apply) {
        throw usageFailure('Use scene inspect-glb <file.glb> [--project-folder <dir>].');
      }
      const result = inspectGlbFile(targetArg, {
        ...(flags.projectFolder === undefined ? {} : { projectFolder: flags.projectFolder }),
      });
      if (flags.json) emitJson(result);
      else
        console.log(
          `GLB scene ${result.sceneId} · nodes ${result.nodeCount} · missingTextures ${result.resourceReport.missingTextures.length}`,
        );
      return 0;
    }
    if (action === 'check-resources') {
      if (
        extra.length > 0 ||
        flags.project === undefined ||
        flags.projectFolder === undefined ||
        flags.apply
      ) {
        throw usageFailure(
          'Use scene check-resources --project <catalog-id> --project-folder <dir> [scene-id].',
        );
      }
      const dbPath = flags.sqlitePath ?? getDefaultSqlitePath({ provision: false });
      const head = readSavedProjectHead(dbPath, flags.project);
      if (head === undefined)
        throw new CommandFailure('PROJECT_HEAD_NOT_FOUND', 'The saved project was not found.');
      const docs = editableSceneDocuments(head.bundle.visual);
      const doc =
        targetArg === undefined
          ? docs.length === 1
            ? docs[0]
            : undefined
          : docs.find((d) => d.id === targetArg);
      if (doc === undefined)
        throw new CommandFailure(
          'SCENE_NOT_FOUND',
          'No saved editable 3D scene matches the requested ID.',
        );
      const report = resolveProjectFolderSceneResources(flags.projectFolder, doc);
      if (flags.json) emitJson(report);
      else
        console.log(
          `Scene ${report.sceneId}: ok=${report.ok} missing=${report.missingTextures.length} invalid=${report.invalidReferences.length}`,
        );
      return 0;
    }
    if (action !== 'inspect' || extra.length > 0 || flags.project === undefined || flags.apply) {
      throw usageFailure('Use scene inspect --project <catalog-id> [scene-id].');
    }
    const result = inspectSavedScene(
      flags.project,
      targetArg,
      flags.sqlitePath,
      flags.expectedRevision,
    );
    if (flags.json) emitJson(result);
    else sceneInspectionLines(result).forEach((line) => console.log(line));
    return 0;
  } catch (error) {
    if (error instanceof SceneRevisionConflictFailure) {
      if (flags.json) {
        emitJson({
          type: 'error',
          code: error.code,
          message: error.message,
          expectedRevision: error.expectedRevision,
          actualRevision: error.actualRevision,
        });
        return 1;
      }
      throw new CommandFailure(error.code, error.message, 1);
    }
    if (error instanceof SceneIdempotencyConflictFailure) {
      return reportFailure(new CommandFailure(error.code, error.message, 1), flags.json, 'scene');
    }
    if (error instanceof ScenePlacementError) {
      return reportFailure(new CommandFailure(error.code, error.message, 2), flags.json, 'scene');
    }
    return reportFailure(error, flags.json, 'scene');
  }
}
