import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash, webcrypto } from 'node:crypto';
import { createBlankScene, type MotionSceneDocument } from '@joy-media/motion-core';
import { BrowserProjectStore, LocalProjectPersistence } from '@joy-media/project-persistence';
import { applySceneCommand, type SceneCommand } from './motion-scene-commands.js';
import { effectRegistry, registerBuiltins } from '@joy-media/visual-effects';
import { buildTimelineElementsShowcase } from './timeline-elements-showcase.js';
import { effectsByObjectIdAt } from './adjustment-render.js';
import {
  LEGACY_STUDIO_KEYS,
  MOTION_SCENE_LOG_KEY,
  motionSceneAdapter,
  readLegacyStudioArchive,
  serializeLegacyStudioArchive,
  parseLegacyStudioArchive,
  type EffectRecipeDocument,
} from './legacy-studio-recovery.js';

function createLegacyRecipeFixture(
  name: string,
  effects: EffectRecipeDocument['effects'],
): EffectRecipeDocument {
  const now = new Date().toISOString();
  return {
    schemaVersion: 1,
    id: crypto.randomUUID(),
    name,
    createdAt: now,
    updatedAt: now,
    durationMs: 5_000,
    effects,
    previewSource: { kind: 'studio-gradient' },
  };
}
beforeEach(() => vi.stubGlobal('crypto', webcrypto));
afterEach(() => vi.unstubAllGlobals());
describe('read-only Studio archive', () => {
  it('retains five originals, isolates invalid siblings and replays real motion deterministically', async () => {
    const values = new Map<string, string>();
    const storage = {
      getItem: (k: string) => values.get(k) ?? null,
      setItem: (k: string, v: string) => void values.set(k, v),
    };
    const motion = { ...createBlankScene('Motion'), id: 'motion-valid' };
    const writer = new LocalProjectPersistence(
      new BrowserProjectStore<MotionSceneDocument, SceneCommand>(storage, MOTION_SCENE_LOG_KEY),
      motionSceneAdapter,
    );
    writer.initialize(motion);
    writer.saveTransaction(
      motion,
      { type: 'scene.setDocumentDimensions', payload: { width: 800, height: 600 } },
      false,
    );
    const log = JSON.parse(values.get(MOTION_SCENE_LOG_KEY)!);
    log.projects.bad = { snapshots: [], transactions: [] };
    values.set(MOTION_SCENE_LOG_KEY, JSON.stringify(log));
    values.set(
      LEGACY_STUDIO_KEYS[0],
      JSON.stringify({
        version: 1,
        scenes: {
          bad: { id: 'bad' },
          good: {
            id: 'good',
            title: 'Good',
            createdAt: 'x',
            updatedAt: 'x',
            width: 1,
            height: 1,
            durationMs: 1,
          },
        },
      }),
    );
    values.set(
      LEGACY_STUDIO_KEYS[2],
      JSON.stringify({ version: 1, scenes: { [motion.id]: motion, bad: { id: 'bad' } } }),
    );
    const recipe = {
      ...createLegacyRecipeFixture('test', [
        { id: 'effect', effectId: 'bloom', enabled: true, params: { amount: 0.6 } },
      ]),
      id: 'recipe',
    };
    values.set(
      LEGACY_STUDIO_KEYS[3],
      JSON.stringify({ version: 1, recipes: { recipe, bad: { id: 'bad' } } }),
    );
    values.set(LEGACY_STUDIO_KEYS[4], JSON.stringify({ version: 1, recipes: { recipe } }));
    const before = new Map(values);
    const first = await readLegacyStudioArchive(storage);
    const second = await readLegacyStudioArchive(storage);
    expect(second).toEqual(first);
    expect(values).toEqual(before);
    expect(first.archive).toHaveLength(5);
    for (const entry of first.archive)
      expect(entry.sha256).toBe(
        createHash('sha256').update(Buffer.from(entry.value, 'utf16le')).digest('hex'),
      );
    expect(
      first.documents.find((d) => d.key === MOTION_SCENE_LOG_KEY && d.id === motion.id)?.value,
    ).toEqual(
      applySceneCommand(motion, {
        type: 'scene.setDocumentDimensions',
        payload: { width: 800, height: 600 },
      }).document,
    );
    expect(
      first.documents.find((d) => d.key === LEGACY_STUDIO_KEYS[4] && d.id === 'recipe')?.value,
    ).toEqual(recipe);
    // Recovery output is sufficient for the normal project effect routing; no catalog read occurs here.
    const recovered = first.documents.find(
      (d) => d.key === LEGACY_STUDIO_KEYS[4] && d.id === 'recipe',
    )!.value as EffectRecipeDocument;
    const { timeline, visual } = buildTimelineElementsShowcase();
    const object = visual.visualObjects['showcase-overlay-object']!;
    const project = {
      ...visual,
      visualObjects: {
        ...visual.visualObjects,
        'showcase-overlay-object': { ...object, effects: recovered.effects },
      },
    };
    registerBuiltins();
    const routed = effectsByObjectIdAt(project, timeline, 4_000_000)['showcase-overlay-object'];
    expect(routed).toEqual(recipe.effects);
    expect(effectRegistry.getEffect(routed![0]!.effectId)?.id).toBe('bloom');
    expect(first.issues.filter((i) => i.id === 'bad')).toHaveLength(4);
  });
  it('preserves malformed originals without invoking writes', async () => {
    const value = '{broken';
    const result = await readLegacyStudioArchive({
      getItem: (key) => (key === LEGACY_STUDIO_KEYS[0] ? value : null),
    });
    expect(result.archive[0]!.value).toBe(value);
    expect(result.issues).toContainEqual({ key: LEGACY_STUDIO_KEYS[0], reason: 'invalid-json' });
  });
  it('round trips malformed text, astral characters and lone surrogates and refuses tampering', async () => {
    const original = '{invalid \ud83d\ude80 \ud800';
    const read = await readLegacyStudioArchive({
      getItem: (key) => (key === LEGACY_STUDIO_KEYS[1] ? original : null),
    });
    const encoded = serializeLegacyStudioArchive(read.archive);
    expect(await parseLegacyStudioArchive(encoded)).toEqual(read.archive);
    const changed = JSON.parse(encoded);
    changed.archive[0].value += 'x';
    await expect(parseLegacyStudioArchive(JSON.stringify(changed))).rejects.toThrow(/Invalid/);
  });
  it('reports read failures without overwriting subsequent fresh data', async () => {
    const values = new Map<string, string>();
    let failed = true;
    const key = LEGACY_STUDIO_KEYS[3];
    const storage = {
      getItem(k: string) {
        if (k === key && failed) throw new Error('unavailable');
        return values.get(k) ?? null;
      },
    };
    const first = await readLegacyStudioArchive(storage);
    expect(first.archive).toEqual([]);
    expect(first.issues).toContainEqual({ key, reason: 'storage-read-failed' });
    const value = JSON.stringify({ version: 1, recipes: {} });
    values.set(key, value);
    failed = false;
    const second = await readLegacyStudioArchive(storage);
    expect(values.get(key)).toBe(value);
    expect(
      (await parseLegacyStudioArchive(serializeLegacyStudioArchive(second.archive)))[0]!.value,
    ).toBe(value);
  });
});
