import { describe, expect, it } from 'vitest';
import { BrowserProjectStore } from './browser-store.js';
import { LocalProjectPersistence } from './persistence.js';
import { captureLegacyBrowserFixture } from './legacy-browser-capture.js';

const logKeys = [
  'joy-media.timeline-project-log.v1',
  'joy-media.visual-object-project-log.v1',
  'joy-media.workflow-graph-log.v1',
  'joy-media.creative-artifact-log.v1',
  'joy-media.look-instances-log.v1',
  'joy-media.motion-scene-project-log.v1',
];
const originalHash = '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824';

function fixtureLog(projectId: string, extra: Record<string, unknown> = {}): string {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
  };
  const persistence = new LocalProjectPersistence(
    new BrowserProjectStore<{ id: string; schemaVersion: number }, { assetId: string }>(
      storage,
      'fixture',
    ),
    {
      projectId: (project) => project.id,
      schemaVersion: (project) => project.schemaVersion,
      validate: () => [],
      apply: (project) => project,
    },
  );
  persistence.initialize({ id: projectId, schemaVersion: 1, ...extra });
  persistence.saveTransaction({ id: projectId, schemaVersion: 1 }, { assetId: 'from-log' }, true);
  return values.get('fixture')!;
}

function fixture(localStorage: readonly { key: string; value: string }[]) {
  return {
    fixtureId: 'disposable-1',
    origin: 'joy-media-app://renderer',
    localStorage,
    opfs: {
      state: 'available' as const,
      files: [
        { path: 'joy-media-assets/asset-a.bin', bytes: new TextEncoder().encode('hello') },
        { path: 'joy-media-assets/joycode-3d/scene-a/0.bin', bytes: new Uint8Array([1, 2]) },
        { path: 'unknown/future.bin', bytes: new Uint8Array([3]) },
      ],
    },
  };
}

describe('legacy browser fixture capture', () => {
  it('retains every supplied value and file, including orphan logs, sidecars, unknown fields and scene publications', () => {
    const values = logKeys.map((key, index) => ({
      key,
      value: fixtureLog(index === 1 ? 'visual-a' : `project-${index}`, {
        unknownField: { preserved: true },
      }),
    }));
    values.push(
      { key: 'joy-media.audio-graph.v1.orphan', value: '{"clips":{},"future":42}' },
      { key: 'unknown-future-key', value: 'not-json\ud800' },
      {
        key: 'joy-media.motion-scene-published.v1',
        value: '{"version":1,"scenes":{"scene-a":{"id":"scene-a","assetId":"poster"}}}',
      },
    );
    const input = fixture(values);
    const result = captureLegacyBrowserFixture(input);

    expect(result.provenance).toMatchObject({
      fixtureId: 'disposable-1',
      origin: 'joy-media-app://renderer',
      formatReferenceCommit: '2f8a793f6fc8e5b49c1b0a71c34aa61b4361665f',
      kind: 'fixture-only',
    });
    expect(result.migrationEligible).toBe(false);
    expect(result.localStorage.map(({ key, value }) => ({ key, value }))).toEqual(values);
    expect(result.opfs.state).toBe('available');
    if (result.opfs.state !== 'available') throw new Error('expected fixture files');
    expect(result.opfs.files.map(({ path, bytes }) => ({ path, bytes }))).toEqual(input.opfs.files);
    expect(result.opfs.files[0]?.sha256).toBe(originalHash);
    expect(result.issues).toEqual([]);
    expect(result.references).toContainEqual(
      expect.objectContaining({
        key: 'joy-media.motion-scene-published.v1',
        pointer: '/scenes/scene-a/assetId',
        value: 'poster',
      }),
    );
    input.opfs.files[0]!.bytes[0] = 0;
    expect(result.opfs.files[0]!.bytes[0]).toBe(104);
  });

  it('records asset, source-audio and 3D references with provenance and verifies matching original bytes', () => {
    const key = 'joy-media.visual-object-project-log.v1';
    const value = fixtureLog('visual-a', {
      assets: { 'asset-a': { id: 'asset-a', sha256: originalHash, bytes: 5 } },
      audio: { clips: { x: { sourceAssetId: 'audio-a' } } },
      pluginData: { scene: { sourceRefs: ['scene-a/0-model.glb', 'not-a-stored-ref'] } },
    });
    const result = captureLegacyBrowserFixture(fixture([{ key, value }]));
    expect(result.references).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          key,
          pointer: '/projects/visual-a/snapshots/0/payload/assets/asset-a',
          value: 'asset-a',
          opfsPath: 'joy-media-assets/asset-a.bin',
          status: 'verified',
        }),
        expect.objectContaining({
          key,
          pointer: '/projects/visual-a/snapshots/0/payload/audio/clips/x/sourceAssetId',
          value: 'audio-a',
          status: 'not-in-fixture',
        }),
        expect.objectContaining({
          key,
          value: 'scene-a/0-model.glb',
          opfsPath: 'joy-media-assets/joycode-3d/scene-a/0.bin',
          status: 'present-unverified',
        }),
        expect.objectContaining({ key, value: 'not-a-stored-ref', status: 'no-opfs-candidate' }),
        expect.objectContaining({
          key,
          pointer: '/projects/visual-a/transactions/0/payload/assetId',
          value: 'from-log',
        }),
      ]),
    );
  });

  it('reports corrupt snapshots, transactions and catalog identities while retaining their original strings', () => {
    const logKey = 'joy-media.timeline-project-log.v1';
    const corrupted = JSON.parse(fixtureLog('p'));
    corrupted.projects.p.snapshots[0].payload.id = 'different';
    corrupted.projects.p.transactions[0].checksum = '00000000';
    const log = JSON.stringify(corrupted);
    const catalog = '{"version":4,"projects":{"p":{"id":"other"}}}';
    const values = [
      { key: logKey, value: log },
      { key: 'joy-media.project-catalog.v1', value: catalog },
      { key: 'joy-media.motion-scene-project-log.v1', value: '{bad' },
    ];
    const result = captureLegacyBrowserFixture(fixture(values));
    expect(result.localStorage.map(({ key, value }) => ({ key, value }))).toEqual(values);
    expect(result.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: logKey, code: 'snapshot-id-mismatch' }),
        expect.objectContaining({
          key: logKey,
          code: 'checksum-mismatch',
          pointer: '/projects/p/snapshots/0',
        }),
        expect.objectContaining({
          key: logKey,
          code: 'checksum-mismatch',
          pointer: '/projects/p/transactions/0',
        }),
        expect.objectContaining({
          key: 'joy-media.project-catalog.v1',
          code: 'catalog-id-mismatch',
        }),
        expect.objectContaining({
          key: 'joy-media.motion-scene-project-log.v1',
          code: 'invalid-json',
        }),
      ]),
    );
  });

  it('reports a log row with no recoverable starting snapshot', () => {
    const key = 'joy-media.timeline-project-log.v1';
    const value = '{"projects":{"orphan":{"snapshots":[],"transactions":[]}}}';
    const result = captureLegacyBrowserFixture(fixture([{ key, value }]));
    expect(result.localStorage[0]?.value).toBe(value);
    expect(result.issues).toContainEqual({
      key,
      pointer: '/projects/orphan',
      code: 'snapshot-absent',
    });
  });

  it('distinguishes unavailable storage, absent files, mismatched bytes and missing integrity metadata', () => {
    const key = 'joy-media.visual-object-project-log.v1';
    const value = fixtureLog('p', {
      assets: {
        'asset-a': { id: 'asset-a', sha256: '0'.repeat(64), bytes: 5 },
        missing: { id: 'missing', sha256: originalHash, bytes: 5 },
        nohash: { id: 'nohash' },
      },
    });
    const input = fixture([{ key, value }]);
    const result = captureLegacyBrowserFixture(input);
    expect(result.references).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ value: 'asset-a', status: 'integrity-mismatch' }),
        expect.objectContaining({ value: 'missing', status: 'not-in-fixture' }),
        expect.objectContaining({ value: 'nohash', status: 'not-in-fixture' }),
      ]),
    );
    const unavailable = captureLegacyBrowserFixture({ ...input, opfs: { state: 'unavailable' } });
    expect(unavailable.references).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ value: 'missing', status: 'opfs-unavailable' }),
      ]),
    );
  });

  it('preserves and flags a compound-write journal instead of recovering or deleting it', () => {
    const key = 'joy-media.editor-compound-write.v1:p';
    const value = JSON.stringify({
      version: 1,
      state: 'prepared',
      previous: [
        {
          storageKey: 'joy-media.visual-object-project-log.v1',
          projectId: 'p',
          serialized: '{"snapshots":[{"payload":{"assetId":"rollback-asset"}}],"transactions":[]}',
        },
      ],
    });
    const result = captureLegacyBrowserFixture(fixture([{ key, value }]));
    expect(result.localStorage[0]?.value).toBe(value);
    expect(result.issues).toContainEqual(expect.objectContaining({ key, code: 'journal-present' }));
    expect(result.references).toContainEqual(
      expect.objectContaining({
        key,
        pointer: '/previous/0/serialized#/snapshots/0/payload/assetId',
        value: 'rollback-asset',
      }),
    );
  });

  it('does not verify an asset record whose map key and declared identity disagree', () => {
    const key = 'joy-media.visual-object-project-log.v1';
    const value = fixtureLog('p', {
      assets: { wrong: { id: 'asset-a', sha256: originalHash, bytes: 5 } },
    });
    const result = captureLegacyBrowserFixture(fixture([{ key, value }]));
    expect(result.references).toContainEqual(
      expect.objectContaining({
        value: 'asset-a',
        status: 'identity-mismatch',
      }),
    );
    expect(result.issues).toContainEqual(
      expect.objectContaining({ key, code: 'asset-id-mismatch' }),
    );
  });

  it('refuses ambiguous duplicate keys and invalid or duplicate fixture paths', () => {
    const input = fixture([
      { key: 'same', value: 'a' },
      { key: 'same', value: 'b' },
    ]);
    expect(() => captureLegacyBrowserFixture(input)).toThrow(/duplicate localStorage key/);
    const clean = fixture([]);
    expect(() =>
      captureLegacyBrowserFixture({
        ...clean,
        opfs: { state: 'available', files: [{ path: '../outside', bytes: new Uint8Array() }] },
      }),
    ).toThrow(/invalid OPFS path/);
    expect(() =>
      captureLegacyBrowserFixture({
        ...clean,
        opfs: {
          state: 'available',
          files: [
            { path: 'same', bytes: new Uint8Array() },
            { path: 'same', bytes: new Uint8Array() },
          ],
        },
      }),
    ).toThrow(/duplicate OPFS path/);
  });
});
