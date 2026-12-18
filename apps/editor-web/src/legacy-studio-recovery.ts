import { validateMotionSceneDocument } from '@joy-media/motion-core';
import type { MotionSceneDocument } from '@joy-media/motion-core';
import type { PersistenceAdapter } from '@joy-media/project-persistence';
import type { EffectInstanceV1 } from '@joy-media/visual-effects';
import { applySceneCommand, type SceneCommand } from './motion-scene-commands.js';
import { recoverLegacyLogRow } from './legacy-browser-fixture-recovery.js';

export const MOTION_SCENE_CATALOG_KEY = 'joy-media.motion-scene-catalog.v1';
export const MOTION_SCENE_LOG_KEY = 'joy-media.motion-scene-project-log.v1';
export const MOTION_SCENE_PUBLISHED_KEY = 'joy-media.motion-scene-published.v1';
export const EFFECT_RECIPE_CATALOG_KEY = 'joy-media.effect-recipe-catalog.v1';
export const EFFECT_RECIPE_PUBLISHED_KEY = 'joy-media.effect-recipe-published.v1';

export interface EffectRecipeDocument {
  readonly schemaVersion: 1;
  readonly id: string;
  readonly name: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly durationMs: number;
  readonly effects: readonly EffectInstanceV1[];
  readonly previewSource: {
    readonly kind: 'studio-gradient' | 'selected-object';
    readonly objectId?: string;
  };
}

export const motionSceneAdapter: PersistenceAdapter<MotionSceneDocument, SceneCommand> = {
  projectId: (document) => document.id,
  schemaVersion: (document) => document.schemaVersion,
  validate: (document) =>
    validateMotionSceneDocument(document).map((error) => ({
      code: error.path || 'document',
      message: error.message,
    })),
  apply: (document, command) => applySceneCommand(document, command).document,
};

function isEffectInstance(value: unknown): value is EffectInstanceV1 {
  return (
    record(value) &&
    typeof value.id === 'string' &&
    typeof value.effectId === 'string' &&
    typeof value.enabled === 'boolean' &&
    record(value.params)
  );
}

export function isEffectRecipeDocument(value: unknown): value is EffectRecipeDocument {
  if (!record(value) || value.schemaVersion !== 1) return false;
  if (
    typeof value.id !== 'string' ||
    typeof value.name !== 'string' ||
    typeof value.createdAt !== 'string' ||
    typeof value.updatedAt !== 'string' ||
    typeof value.durationMs !== 'number' ||
    !Array.isArray(value.effects) ||
    !record(value.previewSource)
  ) {
    return false;
  }
  if (
    value.previewSource.kind !== 'studio-gradient' &&
    value.previewSource.kind !== 'selected-object'
  ) {
    return false;
  }
  return value.effects.every(isEffectInstance);
}

export const LEGACY_STUDIO_KEYS = [
  MOTION_SCENE_CATALOG_KEY,
  MOTION_SCENE_LOG_KEY,
  MOTION_SCENE_PUBLISHED_KEY,
  EFFECT_RECIPE_CATALOG_KEY,
  EFFECT_RECIPE_PUBLISHED_KEY,
] as const;
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const strictMotionAdapter: PersistenceAdapter<MotionSceneDocument, SceneCommand> = {
  ...motionSceneAdapter,
  apply(document, command) {
    const layerId = 'layerId' in command.payload ? command.payload.layerId : undefined;
    if (layerId !== undefined && !document.layers.some((layer) => layer.id === layerId))
      throw new Error('Motion command references a missing layer');
    if (
      command.type === 'scene.addLayer' &&
      document.layers.some((layer) => layer.id === command.payload.layer.id)
    )
      throw new Error('Motion command duplicates a layer');
    return motionSceneAdapter.apply(document, command);
  },
};

/** Snapshot only; callers retain the original UTF-16 strings for lossless export. Never writes storage. */
export async function readLegacyStudioArchive(storage: Pick<Storage, 'getItem'>) {
  const archive: { key: string; value: string; sha256: string }[] = [];
  const documents: { key: string; id: string; value: unknown }[] = [];
  const issues: { key: string; id?: string; reason: string }[] = [];
  const captured: { key: string; value: string }[] = [];
  for (const key of LEGACY_STUDIO_KEYS) {
    let value: string | null;
    try {
      value = storage.getItem(key);
    } catch {
      issues.push({ key, reason: 'storage-read-failed' });
      continue;
    }
    if (value !== null) captured.push({ key, value });
  }
  for (const { key, value } of captured) {
    const sha256 = await hashStudioString(value);
    archive.push({ key, value, sha256 });
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      issues.push({ key, reason: 'invalid-json' });
      continue;
    }
    const field =
      key === MOTION_SCENE_LOG_KEY
        ? 'projects'
        : key === EFFECT_RECIPE_CATALOG_KEY || key === EFFECT_RECIPE_PUBLISHED_KEY
          ? 'recipes'
          : 'scenes';
    if (
      !record(parsed) ||
      (field !== 'projects' && parsed.version !== 1) ||
      !record(parsed[field])
    ) {
      issues.push({ key, reason: 'invalid-container' });
      continue;
    }
    for (const [id, row] of Object.entries(parsed[field])) {
      try {
        if (field === 'projects') {
          const result = recoverLegacyLogRow(key, id, row, strictMotionAdapter);
          if (result.status !== 'recovered') issues.push({ key, id, reason: result.reason });
          else if (result.unreplayedEarlierTransactions > 0)
            issues.push({ key, id, reason: 'history-before-first-snapshot-not-replayed' });
          else documents.push({ key, id, value: result.project });
        } else if (field === 'recipes') {
          if (!isEffectRecipeDocument(row) || row.id !== id)
            issues.push({ key, id, reason: 'invalid-effect-recipe' });
          else documents.push({ key, id, value: row });
        } else if (key === MOTION_SCENE_PUBLISHED_KEY) {
          if (
            !record(row) ||
            row.id !== id ||
            validateMotionSceneDocument(row as unknown as MotionSceneDocument).length
          )
            issues.push({ key, id, reason: 'invalid-motion-document' });
          else documents.push({ key, id, value: row });
        } else {
          if (
            !record(row) ||
            row.id !== id ||
            typeof row.title !== 'string' ||
            typeof row.createdAt !== 'string' ||
            typeof row.updatedAt !== 'string' ||
            typeof row.width !== 'number' ||
            typeof row.height !== 'number' ||
            typeof row.durationMs !== 'number'
          )
            issues.push({ key, id, reason: 'invalid-motion-catalog-row' });
          else documents.push({ key, id, value: row });
        }
      } catch {
        issues.push({ key, id, reason: 'invalid-row' });
      }
    }
  }
  return { archive, documents, issues };
}

/** Hash UTF-16LE code units, including unpaired surrogates, without changing source text. */
async function hashStudioString(value: string): Promise<string> {
  const bytes = new Uint8Array(value.length * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < value.length; i++) view.setUint16(i * 2, value.charCodeAt(i), true);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

export type StudioArchiveEntry = {
  readonly key: string;
  readonly value: string;
  readonly sha256: string;
};
/** The export is a standalone JSON artifact; it never alters browser storage. */
export function serializeLegacyStudioArchive(archive: readonly StudioArchiveEntry[]): string {
  return JSON.stringify({
    format: 'joy-studio-archive',
    version: 1,
    encoding: 'utf16le-code-units',
    archive,
  });
}
/** Validate archive hashes before exposing original strings; importing does not write storage. */
export async function parseLegacyStudioArchive(
  serialized: string,
): Promise<readonly StudioArchiveEntry[]> {
  const parsed: unknown = JSON.parse(serialized);
  if (
    !record(parsed) ||
    parsed.format !== 'joy-studio-archive' ||
    parsed.version !== 1 ||
    parsed.encoding !== 'utf16le-code-units' ||
    !Array.isArray(parsed.archive)
  )
    throw new Error('Invalid Studio archive');
  const seen = new Set<string>();
  const result: StudioArchiveEntry[] = [];
  for (const entry of parsed.archive) {
    if (
      !record(entry) ||
      typeof entry.key !== 'string' ||
      !LEGACY_STUDIO_KEYS.some((key) => key === entry.key) ||
      seen.has(entry.key) ||
      typeof entry.value !== 'string' ||
      typeof entry.sha256 !== 'string' ||
      !/^[0-9a-f]{64}$/.test(entry.sha256) ||
      (await hashStudioString(entry.value)) !== entry.sha256
    )
      throw new Error('Invalid Studio archive entry');
    seen.add(entry.key);
    result.push({ key: entry.key, value: entry.value, sha256: entry.sha256 });
  }
  return result;
}
