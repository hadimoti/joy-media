import { describe, expect, it } from 'vitest';
import {
  EditorSession,
  TIMELINE_PROJECT_LOG_KEY,
  VISUAL_OBJECT_PROJECT_LOG_KEY,
} from './editor-session.js';
import { createJoyAgentRunController } from './joy-agent/run-controller.js';
import { createBlankProjectDocuments } from './project-factory.js';
import {
  getCatalogProject,
  PROJECT_CATALOG_KEY,
  upsertCatalogProject,
  type ProjectCatalogEntry,
} from './project-catalog.js';
import {
  createProjectPackage,
  createProjectPackageFromBundle,
  importProjectPackage,
  parseProjectPackage,
  serializeProjectPackage,
} from './project-package.js';
import { readProjectBundle } from './project-lifecycle.js';

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  };
}

function createEntry(storage: ReturnType<typeof memoryStorage>, id = 'source-project') {
  const now = '2026-09-05T00:00:00.000Z';
  const seeds = createBlankProjectDocuments(id, 'Source project', now);
  const session = new EditorSession(storage, seeds.timeline, seeds.visual);
  session.replaceVisualProject({
    ...session.visualProject,
    assets: {
      'asset-original': {
        id: 'asset-original',
        kind: 'image',
        displayName: 'Poster.png',
        sha256: 'ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb',
        bytes: 1,
        descriptor: { mimeType: 'image/png', width: 1, height: 1 },
      },
    },
  });
  const entry: ProjectCatalogEntry = {
    id,
    title: 'Source project',
    createdAt: now,
    updatedAt: now,
    timelineProjectId: id,
    visualProjectId: id,
  };
  upsertCatalogProject(storage, entry);
  return entry;
}

describe('portable project packages', () => {
  it.each([false, true])(
    'does not embed bytes that disagree with the declared size (hash present: %s)',
    async (hasHash) => {
      const storage = memoryStorage();
      const entry = createEntry(storage);
      const bundle = readProjectBundle(storage, entry);
      const original = bundle.visual.assets['asset-original']!;
      const { sha256, ...withoutHash } = original;
      const asset = { ...withoutHash, bytes: 2, ...(hasHash ? { sha256 } : {}) };
      const pkg = await createProjectPackageFromBundle(
        entry,
        {
          ...bundle,
          visual: { ...bundle.visual, assets: { 'asset-original': asset } },
        },
        { assetBlobLoader: async () => new Blob(['a'], { type: 'image/png' }) },
      );
      // Without a checksum the record cannot name its bytes, so they are not read at all.
      expect(pkg.media[0]).toMatchObject({
        status: 'missing',
        missingReason: hasHash ? 'integrity-mismatch' : 'unavailable',
      });
      expect(pkg.media[0]).not.toHaveProperty('dataBase64');
    },
  );

  it('embeds verified originals and round-trips the editable documents', async () => {
    const storage = memoryStorage();
    const entry = createEntry(storage);
    const pkg = await createProjectPackage(entry, storage, {
      assetBlobLoader: async () => new Blob(['a'], { type: 'image/png' }),
      now: () => '2026-09-05T01:00:00.000Z',
    });
    expect(pkg.media[0]).toMatchObject({ status: 'embedded', dataBase64: 'YQ==' });
    expect(parseProjectPackage(JSON.parse(serializeProjectPackage(pkg))).source.id).toBe(
      'source-project',
    );

    const imported = await importProjectPackage(storage, pkg, {
      createId: () => 'imported-project',
      assetWriter: async ({ assetId, blob }) => {
        expect(assetId).toMatch(/^asset-/);
        expect(await blob.text()).toBe('a');
      },
      now: () => '2026-09-05T02:00:00.000Z',
    });
    expect(imported.entry.id).toBe('imported-project');
    expect(imported.missingAssetIds).toEqual([]);
    expect(imported.assetIdMap['asset-original']).not.toBe('asset-original');
  });

  it('reports unavailable media instead of pretending the package is portable', async () => {
    const storage = memoryStorage();
    const entry = createEntry(storage);
    const pkg = await createProjectPackage(entry, storage);
    expect(pkg.media[0]).toMatchObject({ status: 'missing', missingReason: 'unavailable' });
    const imported = await importProjectPackage(storage, pkg, {
      createId: () => 'metadata-only-project',
      now: () => '2026-09-05T03:00:00.000Z',
    });
    expect(imported.missingAssetIds).toHaveLength(1);
  });

  it('reports and remaps a document asset omitted from the package media manifest', async () => {
    const storage = memoryStorage();
    const entry = createEntry(storage);
    const pkg = await createProjectPackage(entry, storage);
    const incomplete = { ...pkg, media: [] };
    const imported = await importProjectPackage(storage, incomplete, {
      createId: () => 'incomplete-manifest-project',
    });
    const mappedId = imported.assetIdMap['asset-original'];
    expect(mappedId).toBeDefined();
    expect(mappedId).not.toBe('asset-original');
    expect(imported.missingAssetIds).toContain(mappedId);
    const reopened = readProjectBundle(storage, imported.entry);
    expect(reopened.visual.assets[mappedId!]?.id).toBe(mappedId);
    expect(reopened.visual.assets['asset-original']).toBeUndefined();
  });

  it('reports malformed visual assets before reading the media manifest or writing', async () => {
    const storage = memoryStorage();
    const entry = createEntry(storage);
    const pkg = await createProjectPackage(entry, storage);
    const malformed = parseProjectPackage({
      ...pkg,
      documents: { ...pkg.documents, visual: { ...pkg.documents.visual, assets: undefined } },
    });
    let writes = 0;
    await expect(
      importProjectPackage(storage, malformed, {
        createId: () => 'malformed-assets-project',
        assetWriter: async () => {
          writes += 1;
        },
      }),
    ).rejects.toThrow('visual.');
    expect(writes).toBe(0);
    expect(getCatalogProject(storage, 'malformed-assets-project')).toBeUndefined();
  });

  it('remaps and reports typed references whose asset records are absent', async () => {
    const source = memoryStorage();
    const entry = createEntry(source);
    const original = readProjectBundle(source, entry);
    const root = original.visual.rootCompositionId;
    const makeTrack = (id: string, assetId: string) => ({
      id: 'review-track',
      kind: 'video',
      name: 'Review',
      order: 0,
      enabled: true,
      locked: false,
      clips: [{ id, kind: 'video', assetId, startUs: 0, durationUs: 1000, sourceInUs: 0 }],
    });
    const lut = (assetId: string) => ({
      version: 2,
      enabled: true,
      lut: { assetId, sha256: 'a'.repeat(64), intensity: 1 },
    });
    const docs = {
      ...original,
      timeline: {
        ...original.timeline,
        compositions: {
          [root]: {
            ...original.timeline.compositions[root],
            durationUs: 1000,
            tracks: [makeTrack('timeline-clip', 'absent-timeline')],
          },
        },
      },
      visual: {
        ...original.visual,
        assets: {},
        compositions: {
          [root]: {
            ...original.visual.compositions[root],
            durationUs: 1000,
            tracks: [makeTrack('visual-clip', 'absent-visual-clip')],
          },
        },
        visualObjects: {
          object: {
            id: 'object',
            kind: 'image',
            assetId: 'absent-visual-object',
            transform: { x: 0, y: 0, scaleX: 1, scaleY: 1, rotationDeg: 0, opacity: 1 },
          },
          shared: {
            id: 'shared',
            kind: 'image',
            assetId: 'absent-timeline',
            transform: { x: 0, y: 0, scaleX: 1, scaleY: 1, rotationDeg: 0, opacity: 1 },
          },
        },
        audio: {
          clips: {
            clip: { sourceAssetId: 'absent-audio', gain: 1, pan: 0, mute: false, solo: false },
          },
          buses: [],
          effects: [],
        },
        universalTimeline: {
          schemaVersion: 1,
          items: [
            {
              id: 'u',
              compositionId: root,
              trackId: 'review-track',
              elementKind: 'image',
              startUs: 0,
              durationUs: 1000,
              withinTrackOrder: 0,
              source: { kind: 'asset', id: 'absent-universal' },
            },
          ],
        },
        colorGrade: lut('absent-project-lut'),
        clipColorGrades: { clip: lut('absent-clip-lut') },
      },
    } as unknown as typeof original;
    const pkg = await createProjectPackageFromBundle(entry, docs);
    const storage = memoryStorage();
    const imported = await importProjectPackage(
      storage,
      parseProjectPackage(JSON.parse(serializeProjectPackage(pkg))),
    );
    const saved = readProjectBundle(storage, imported.entry);
    const ids = [
      'absent-timeline',
      'absent-visual-clip',
      'absent-visual-object',
      'absent-audio',
      'absent-universal',
      'absent-project-lut',
      'absent-clip-lut',
    ];
    const mapped = ids.map((id) => imported.assetIdMap[id]);
    expect(mapped.every((id, i) => id !== undefined && id !== ids[i])).toBe(true);
    expect(new Set(imported.missingAssetIds)).toEqual(new Set(mapped));
    expect(saved.timeline.compositions[root]!.tracks[0]!.clips[0]).toMatchObject({
      assetId: mapped[0],
    });
    expect(saved.visual.compositions[root]!.tracks[0]!.clips[0]).toMatchObject({
      assetId: mapped[1],
    });
    expect(saved.visual.visualObjects.object).toMatchObject({ assetId: mapped[2] });
    expect(saved.visual.visualObjects.shared).toMatchObject({ assetId: mapped[0] });
    expect(saved.visual.audio?.clips.clip).toMatchObject({ sourceAssetId: mapped[3] });
    expect(saved.visual.universalTimeline?.items[0]?.source).toMatchObject({ id: mapped[4] });
    expect(saved.visual.colorGrade).toMatchObject({ lut: { assetId: mapped[5] } });
    expect(saved.visual.clipColorGrades?.clip).toMatchObject({ lut: { assetId: mapped[6] } });
  });

  it('handles collisions explicitly and rejects malformed packages', async () => {
    const storage = memoryStorage();
    const entry = createEntry(storage);
    const pkg = await createProjectPackage(entry, storage);
    await expect(importProjectPackage(storage, pkg, { collision: 'reject' })).rejects.toThrow(
      'already exists',
    );
    expect(() => parseProjectPackage({ format: 'joy-media-project', schemaVersion: 99 })).toThrow(
      'Unsupported',
    );
  });

  it('does not leave a project behind when an embedded-media write fails', async () => {
    const storage = memoryStorage();
    const entry = createEntry(storage);
    const pkg = await createProjectPackage(entry, storage, {
      assetBlobLoader: async () => new Blob(['a'], { type: 'image/png' }),
    });

    await expect(
      importProjectPackage(storage, pkg, {
        createId: () => 'failed-import',
        assetWriter: async () => {
          throw new Error('private cache quota exceeded');
        },
      }),
    ).rejects.toThrow('private cache quota exceeded');
    expect(getCatalogProject(storage, 'failed-import')).toBeUndefined();
  });

  it.each(['seeded', 'fresh'])(
    'rolls back a failed private native batch in %s storage',
    async (target) => {
      const source = memoryStorage();
      const entry = createEntry(source);
      const storage = target === 'seeded' ? source : memoryStorage();
      const pkg = await createProjectPackage(entry, source, {
        assetBlobLoader: async () => new Blob(['a'], { type: 'image/png' }),
      });
      const before = [
        TIMELINE_PROJECT_LOG_KEY,
        VISUAL_OBJECT_PROJECT_LOG_KEY,
        PROJECT_CATALOG_KEY,
      ].map((key) => [key, storage.getItem(key)] as const);
      await expect(
        importProjectPackage(storage, pkg, {
          createId: () => 'native-commit-failure',
          assetWriter: async () => undefined,
          afterCommit: async () => {
            throw new Error('native commit refused');
          },
        }),
      ).rejects.toThrow('native commit refused');
      expect(getCatalogProject(storage, 'native-commit-failure')).toBeUndefined();
      for (const [key, value] of before) expect(storage.getItem(key)).toBe(value);
    },
  );

  it.each(['seeded', 'fresh'])(
    'preserves a concurrent import during native finalization in %s storage',
    async (target) => {
      const source = memoryStorage();
      const entry = createEntry(source);
      const storage = target === 'seeded' ? source : memoryStorage();
      const pkg = await createProjectPackage(entry, source, {
        assetBlobLoader: async () => new Blob(['a'], { type: 'image/png' }),
      });
      let markReached!: () => void;
      let releaseFailure!: () => void;
      const reached = new Promise<void>((resolve) => (markReached = resolve));
      const hold = new Promise<void>((resolve) => (releaseFailure = resolve));
      const failed = importProjectPackage(storage, pkg, {
        createId: () => 'overlap-failed',
        assetWriter: async () => undefined,
        afterCommit: async () => {
          markReached();
          await hold;
          throw new Error('native finalize failed');
        },
      });
      await reached;
      const successful = await importProjectPackage(storage, pkg, {
        createId: () => 'overlap-successful',
        assetWriter: async () => undefined,
        afterCommit: async () => undefined,
      });
      const beforeRollback = await createProjectPackage(successful.entry, storage);
      releaseFailure();
      await expect(failed).rejects.toThrow('native finalize failed');

      expect(getCatalogProject(storage, 'overlap-failed')).toBeUndefined();
      const saved = getCatalogProject(storage, 'overlap-successful');
      expect(saved).toMatchObject({
        id: 'overlap-successful',
      });
      expect((await createProjectPackage(saved!, storage)).documents).toEqual(
        beforeRollback.documents,
      );
      for (const key of [TIMELINE_PROJECT_LOG_KEY, VISUAL_OBJECT_PROJECT_LOG_KEY]) {
        const value = storage.getItem(key);
        expect(value).not.toContain('overlap-failed');
        expect(value).toContain('overlap-successful');
      }
    },
  );

  it('validates replacement metadata before removing the existing project', async () => {
    const storage = memoryStorage();
    const entry = createEntry(storage);
    const pkg = await createProjectPackage(entry, storage);
    const malformed = {
      ...pkg,
      source: { ...pkg.source, title: '' },
    };

    await expect(
      importProjectPackage(storage, malformed, { collision: 'replace' }),
    ).rejects.toThrow('Project name cannot be empty');
    expect(getCatalogProject(storage, entry.id)).toMatchObject({ title: 'Source project' });
  });

  it('validates replacement documents before removing the existing project', async () => {
    const storage = memoryStorage();
    const entry = createEntry(storage);
    const pkg = await createProjectPackage(entry, storage);
    const malformed = parseProjectPackage({
      ...pkg,
      documents: {
        ...pkg.documents,
        visual: { ...pkg.documents.visual, schemaVersion: 99 },
      },
    });

    await expect(
      importProjectPackage(storage, malformed, {
        createId: () => 'malformed-import',
      }),
    ).rejects.toThrow('visual.schemaVersion: schemaVersion must be 1');
    expect(getCatalogProject(storage, entry.id)).toMatchObject({ title: 'Source project' });
  });

  it('rejects destructive replacement until storage rollback is transactional', async () => {
    const storage = memoryStorage();
    const entry = createEntry(storage);
    const pkg = await createProjectPackage(entry, storage);

    await expect(importProjectPackage(storage, pkg, { collision: 'replace' })).rejects.toThrow(
      'Replacing an existing project is not supported yet',
    );
    expect(getCatalogProject(storage, entry.id)).toMatchObject({ title: 'Source project' });
  });

  it('writes JOY Media and still reads packages written under the old name', async () => {
    const storage = memoryStorage();
    const entry = createEntry(storage);
    const pkg = await createProjectPackage(entry, storage);
    expect(pkg.app).toBe('JOY Media');

    const legacy = { ...JSON.parse(serializeProjectPackage(pkg)), app: 'JOY Studio' };
    expect(parseProjectPackage(legacy).app).toBe('JOY Studio');
    expect(parseProjectPackage(JSON.parse(serializeProjectPackage(pkg))).app).toBe('JOY Media');
  });

  it('gives an old package an openable catalog ID when its source ID contains spaces', async () => {
    const source = memoryStorage();
    const original = await createProjectPackage(createEntry(source), source);
    const oldId = 'old studio project';
    const target = memoryStorage();
    const imported = await importProjectPackage(target, {
      ...original,
      app: 'JOY Studio',
      source: { ...original.source, id: oldId },
    });

    expect(getCatalogProject(target, oldId)).toBeUndefined();
    expect(() =>
      createJoyAgentRunController({
        projectId: imported.entry.id,
        conversationId: imported.entry.id,
      }),
    ).not.toThrow();
    const reopened = await createProjectPackage(imported.entry, target);
    expect(reopened.documents.timeline.id).toBe(imported.entry.id);
    expect(reopened.documents.visual.id).toBe(imported.entry.id);
    expect(reopened.documents.lookInstances.id).toBe(imported.entry.id);
  });

  it('rejects a package written by some other app', async () => {
    const storage = memoryStorage();
    const entry = createEntry(storage);
    const pkg = await createProjectPackage(entry, storage);
    const foreign = { ...JSON.parse(serializeProjectPackage(pkg)), app: 'Some Other Editor' };
    expect(() => parseProjectPackage(foreign)).toThrow('metadata is invalid');
  });
});
