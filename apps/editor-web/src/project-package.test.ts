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
import { createMissingMediaHost } from './missing-media-host.js';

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
  it('refuses to drop an owned LUT while preserving metadata-only legacy LUTs', async () => {
    const storage = memoryStorage();
    const entry = createEntry(storage);
    const bundle = readProjectBundle(storage, entry);
    const lut = {
      id: 'cube',
      kind: 'lut' as const,
      displayName: 'cube.cube',
      sha256: 'ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb',
      bytes: 1,
      descriptor: { mimeType: 'application/x-cube' },
    };
    const withLut = { ...bundle, visual: { ...bundle.visual, assets: { cube: lut } } };
    await expect(createProjectPackageFromBundle(entry, withLut)).rejects.toThrow(
      /could not be included/,
    );
    const embedded = await createProjectPackageFromBundle(entry, withLut, {
      assetBlobLoader: async () => new Blob(['a'], { type: 'application/x-cube' }),
    });
    expect(embedded.media[0]).toMatchObject({ status: 'embedded' });
    await expect(importProjectPackage(storage, { ...embedded, media: [] })).rejects.toThrow(
      /cannot be restored/,
    );
    const { bytes: _bytes, ...legacy } = lut;
    const metadataOnly = { ...bundle, visual: { ...bundle.visual, assets: { cube: legacy } } };
    await expect(createProjectPackageFromBundle(entry, metadataOnly)).resolves.toBeDefined();
  });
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

  it('binds verified embedded bytes to the imported visual record even when it omitted integrity fields', async () => {
    const storage = memoryStorage();
    const entry = createEntry(storage);
    const pkg = await createProjectPackage(entry, storage, {
      assetBlobLoader: async () => new Blob(['a']),
    });
    const {
      sha256: _hash,
      bytes: _size,
      ...withoutIntegrity
    } = pkg.documents.visual.assets['asset-original']!;
    const input = {
      ...pkg,
      documents: {
        ...pkg.documents,
        visual: { ...pkg.documents.visual, assets: { 'asset-original': withoutIntegrity } },
      },
    };
    const imported = await importProjectPackage(storage, input, {
      createId: () => 'bound-import',
      assetWriter: async () => undefined,
    });
    expect(
      readProjectBundle(storage, imported.entry).visual.assets[
        imported.assetIdMap['asset-original']!
      ],
    ).toMatchObject({
      sha256: 'ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb',
      bytes: 1,
    });
  });

  it.each(['sha256', 'bytes'] as const)(
    'rejects embedded bytes conflicting with the visual %s before writes',
    async (field) => {
      const storage = memoryStorage();
      const entry = createEntry(storage);
      const pkg = await createProjectPackage(entry, storage, {
        assetBlobLoader: async () => new Blob(['a']),
      });
      const changed = {
        ...pkg.documents.visual.assets['asset-original']!,
        [field]: field === 'bytes' ? 2 : 'b'.repeat(64),
      };
      const input = {
        ...pkg,
        documents: {
          ...pkg.documents,
          visual: { ...pkg.documents.visual, assets: { 'asset-original': changed } },
        },
      };
      let writes = 0;
      await expect(
        importProjectPackage(storage, input, {
          createId: () => 'mismatch',
          assetWriter: async () => {
            writes += 1;
          },
        }),
      ).rejects.toThrow();
      expect(writes).toBe(0);
      expect(getCatalogProject(storage, 'mismatch')).toBeUndefined();
    },
  );

  it('refuses embedded manifest media without a matching visual record before writing', async () => {
    const storage = memoryStorage();
    const entry = createEntry(storage);
    const pkg = await createProjectPackage(entry, storage, {
      assetBlobLoader: async () => new Blob(['a']),
    });
    const input = {
      ...pkg,
      documents: { ...pkg.documents, visual: { ...pkg.documents.visual, assets: {} } },
    };
    let writes = 0;
    await expect(
      importProjectPackage(storage, input, {
        createId: () => 'orphan',
        assetWriter: async () => {
          writes += 1;
        },
      }),
    ).rejects.toThrow('without a project asset record');
    expect(writes).toBe(0);
    expect(getCatalogProject(storage, 'orphan')).toBeUndefined();
  });

  it('rejects duplicate media IDs before any asset write', async () => {
    const storage = memoryStorage();
    const entry = createEntry(storage);
    const pkg = await createProjectPackage(entry, storage, {
      assetBlobLoader: async () => new Blob(['a']),
    });
    const duplicate = {
      ...pkg,
      media: [pkg.media[0]!, { asset: pkg.media[0]!.asset, status: 'missing' as const }],
    };
    let writes = 0;
    await expect(
      importProjectPackage(storage, duplicate, {
        createId: () => 'duplicate-id',
        assetWriter: async () => {
          writes += 1;
        },
      }),
    ).rejects.toThrow('duplicate');
    expect(writes).toBe(0);
    expect(getCatalogProject(storage, 'duplicate-id')).toBeUndefined();
  });

  it('does not treat inherited properties as project asset records', async () => {
    const storage = memoryStorage();
    const entry = createEntry(storage);
    const pkg = await createProjectPackage(entry, storage, {
      assetBlobLoader: async () => new Blob(['a']),
    });
    const orphan = {
      ...pkg,
      documents: { ...pkg.documents, visual: { ...pkg.documents.visual, assets: {} } },
      media: [{ ...pkg.media[0]!, asset: { ...pkg.media[0]!.asset, id: 'constructor' } }],
    };
    let writes = 0;
    await expect(
      importProjectPackage(storage, orphan, {
        createId: () => 'inherited-id',
        assetWriter: async () => {
          writes += 1;
        },
      }),
    ).rejects.toThrow('without a project asset record');
    expect(writes).toBe(0);
    expect(getCatalogProject(storage, 'inherited-id')).toBeUndefined();
  });

  it('rejects conflicting media kinds before any asset write', async () => {
    const storage = memoryStorage();
    const entry = createEntry(storage);
    const pkg = await createProjectPackage(entry, storage, {
      assetBlobLoader: async () => new Blob(['a']),
    });
    const conflict = {
      ...pkg,
      media: [{ ...pkg.media[0]!, asset: { ...pkg.media[0]!.asset, kind: 'video' as const } }],
    };
    let writes = 0;
    await expect(
      importProjectPackage(storage, conflict, {
        createId: () => 'kind-conflict',
        assetWriter: async () => {
          writes += 1;
        },
      }),
    ).rejects.toThrow('kind');
    expect(writes).toBe(0);
    expect(getCatalogProject(storage, 'kind-conflict')).toBeUndefined();
  });

  it('refuses a workflow asset input that cannot be safely remapped before writing', async () => {
    const storage = memoryStorage();
    const entry = createEntry(storage);
    const pkg = await createProjectPackage(entry, storage);
    const graph = {
      schemaVersion: 1,
      edges: [],
      nodes: [
        {
          id: 'node',
          type: 'input.asset',
          schemaVersion: 1,
          label: 'asset',
          inputs: [],
          outputs: [],
          config: { assetId: 'old-id' },
          executionPolicy: { requiredCapabilities: [], requiresApproval: false },
        },
      ],
    };
    const input = { ...pkg, documents: { ...pkg.documents, graph } };
    let writes = 0;
    await expect(
      importProjectPackage(storage, input, {
        createId: () => 'unsafe-graph',
        assetWriter: async () => {
          writes += 1;
        },
      }),
    ).rejects.toThrow('workflow asset reference');
    expect(writes).toBe(0);
    expect(getCatalogProject(storage, 'unsafe-graph')).toBeUndefined();
  });

  it('does not discard a marker carried only by the media manifest', async () => {
    const storage = memoryStorage();
    const entry = createEntry(storage);
    const pkg = await createProjectPackage(entry, storage);
    const marked = {
      ...pkg.media[0]!.asset,
      originalIdentity: { state: 'unresolved-import' as const },
    };
    const input = { ...pkg, media: [{ asset: marked, status: 'missing' as const }] };
    const imported = await importProjectPackage(storage, input, {
      createId: () => 'manifest-marked',
    });
    const id = imported.assetIdMap['asset-original']!;
    expect(id).toMatch(/^unresolved-import-/);
    expect(readProjectBundle(storage, imported.entry).visual.assets[id]).toMatchObject({
      originalIdentity: { state: 'unresolved-import' },
    });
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
    const mappedId = imported.assetIdMap['asset-original']!;
    expect(mappedId).toMatch(/^asset-/);
    expect(readProjectBundle(storage, imported.entry).visual.assets[mappedId]).not.toHaveProperty(
      'originalIdentity',
    );
  });

  it('retains an existing unresolved marker even if the record carries a checksum', async () => {
    const storage = memoryStorage();
    const entry = createEntry(storage);
    const pkg = await createProjectPackage(entry, storage);
    const markedId = 'unresolved-import-existing';
    const marked = {
      ...pkg.documents.visual.assets['asset-original']!,
      id: markedId,
      originalIdentity: { state: 'unresolved-import' as const },
    };
    const input = {
      ...pkg,
      documents: {
        ...pkg.documents,
        visual: { ...pkg.documents.visual, assets: { [markedId]: marked } },
      },
      media: [{ asset: marked, status: 'missing' as const }],
    };
    const imported = await importProjectPackage(storage, input, {
      createId: () => 'marked-import',
    });
    const mappedId = imported.assetIdMap[markedId]!;
    expect(mappedId).toMatch(/^unresolved-import-/);
    expect(readProjectBundle(storage, imported.entry).visual.assets[mappedId]).toMatchObject({
      originalIdentity: { state: 'unresolved-import' },
    });
  });

  it('does not embed or import untrusted bytes merely because a marked record carries a hash', async () => {
    const storage = memoryStorage();
    const entry = createEntry(storage);
    const source = readProjectBundle(storage, entry);
    const markedId = 'unresolved-import-existing';
    const marked = {
      ...source.visual.assets['asset-original']!,
      id: markedId,
      originalIdentity: { state: 'unresolved-import' as const },
    };
    let reads = 0;
    const pkg = await createProjectPackageFromBundle(
      entry,
      {
        ...source,
        visual: { ...source.visual, assets: { [markedId]: marked } },
      },
      {
        assetBlobLoader: async () => {
          reads += 1;
          return new Blob(['a']);
        },
      },
    );
    expect(reads).toBe(0);
    expect(pkg.media[0]).toMatchObject({ status: 'missing' });
    const forged = {
      ...pkg,
      media: [{ asset: marked, status: 'embedded' as const, dataBase64: 'YQ==' }],
    };
    let writes = 0;
    await expect(
      importProjectPackage(storage, forged, {
        createId: () => 'marked-embedded',
        assetWriter: async () => {
          writes += 1;
        },
      }),
    ).rejects.toThrow('original identity is unresolved');
    expect(writes).toBe(0);
    expect(getCatalogProject(storage, 'marked-embedded')).toBeUndefined();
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

  it.each(['omitted', 'declared'] as const)(
    'reserves %s missing file assets whose identity has no checksum',
    async (kind) => {
      const storage = memoryStorage();
      const entry = createEntry(storage);
      const pkg = await createProjectPackage(entry, storage);
      const { sha256: _hash, ...unhashed } = pkg.documents.visual.assets['asset-original']!;
      const missing = {
        ...pkg,
        documents: {
          ...pkg.documents,
          visual: { ...pkg.documents.visual, assets: { 'asset-original': unhashed } },
        },
        media: kind === 'omitted' ? [] : [{ asset: unhashed, status: 'missing' as const }],
      };
      const imported = await importProjectPackage(storage, missing, {
        createId: () => 'missing-import',
      });
      const mappedId = imported.assetIdMap['asset-original']!;
      expect(mappedId).toMatch(/^unresolved-import-/);
      expect(imported.missingAssetIds).toContain(mappedId);
      expect(readProjectBundle(storage, imported.entry).visual.assets[mappedId]).toMatchObject({
        originalIdentity: { state: 'unresolved-import' },
      });
    },
  );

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
    expect(mapped.every((id) => id?.startsWith('unresolved-import-'))).toBe(true);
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
    const reopenedSession = new EditorSession(storage, saved.timeline, saved.visual);
    const host = createMissingMediaHost(reopenedSession, async () => ({
      get: async () => undefined,
      put: async () => undefined,
    }));
    expect(await host.list()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ assetId: mapped[5], unsupportedUses: ['lut:project-grade'] }),
        expect.objectContaining({ assetId: mapped[6], unsupportedUses: ['lut:clip-grade:clip'] }),
      ]),
    );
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
