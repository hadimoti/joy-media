import type { JoyProjectV1, JsonValue, VisualObjectV1 } from '@joy-media/project-schema';
import { defaultVariablesForScene } from '@joy-media/html-scene-runtime/browser';
import { MATERIALIZED_SEED_SCENES_KEY } from './sticker-bindings.js';

/** Versioned per-object overrides for the two explicitly materialized sample scenes. */
export const SEED_SCENE_TEXT_KEY = 'joy.seedSceneText.v1';
const SCENES = {
  'scene-title': {
    marker: 'intro',
    packageId: 'joy.firstparty.title',
    fields: ['title', 'subtitle'],
  },
  'scene-lower-third': {
    marker: 'product',
    packageId: 'joy.firstparty.lower-third',
    fields: ['name', 'role'],
  },
} as const;
type SceneId = keyof typeof SCENES;
const record = (x: unknown): x is Record<string, unknown> =>
  x !== null && typeof x === 'object' && !Array.isArray(x);

export function editableSeedScene(
  project: JoyProjectV1,
  object: VisualObjectV1 | undefined,
): SceneId | undefined {
  if (
    project.id !== 'local-editor-project' ||
    object?.kind !== 'html-scene' ||
    !(object.id in SCENES)
  )
    return undefined;
  const id = object.id as SceneId;
  const config = SCENES[id];
  const marker = project.pluginData[MATERIALIZED_SEED_SCENES_KEY];
  return object.scenePackageId === config.packageId &&
    record(marker) &&
    marker[config.marker] === true
    ? id
    : undefined;
}
export function seedSceneText(
  project: JoyProjectV1,
  id: SceneId,
): Readonly<Record<string, string>> {
  const config = SCENES[id];
  const defaults = defaultVariablesForScene(config.packageId);
  const raw = project.pluginData[SEED_SCENE_TEXT_KEY];
  const item = record(raw) && record(raw[id]) ? raw[id] : {};
  return Object.fromEntries(
    config.fields.map((field) => [
      field,
      typeof item[field] === 'string' ? item[field] : String(defaults[field] ?? ''),
    ]),
  );
}
export function updateSeedSceneText(
  project: JoyProjectV1,
  id: SceneId,
  field: string,
  value: string,
): JoyProjectV1 {
  if (
    editableSeedScene(project, project.visualObjects[id]) !== id ||
    !(SCENES[id].fields as readonly string[]).includes(field)
  )
    return project;
  const raw = project.pluginData[SEED_SCENE_TEXT_KEY];
  if (raw !== undefined && !record(raw)) return project;
  const map = (raw ?? {}) as Record<string, JsonValue>;
  if (map[id] !== undefined && !record(map[id])) return project;
  const item = (map[id] ?? {}) as Record<string, JsonValue>;
  return {
    ...project,
    pluginData: {
      ...project.pluginData,
      [SEED_SCENE_TEXT_KEY]: { ...map, [id]: { ...item, [field]: value } },
    },
  };
}
export function seedSceneVariables(
  project: JoyProjectV1,
): Readonly<Record<string, Readonly<Record<string, string>>>> {
  const result: Record<string, Readonly<Record<string, string>>> = {};
  for (const id of Object.keys(SCENES) as SceneId[])
    if (editableSeedScene(project, project.visualObjects[id]) !== undefined)
      result[id] = seedSceneText(project, id);
  return result;
}
