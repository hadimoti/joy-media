import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createIpcHandlers, type IpcHandlerDeps } from './ipc-handlers.js';
import { LocalDatabase } from '../store/local-database.js';
import {
  createAssetLibraryCatalogWitnesses,
  lookupCatalogImageAssetSync,
  readAssetLibrary3dIndexCount,
} from '../store/asset-library.js';
import { createFileRegistry } from './file-registry.js';
import { createWorkerSupervisor, type SupervisedChild } from './worker-supervisor.js';

const tempDirs: string[] = [];

function makeTempLibrary(): string {
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'joy-lib-ipc-query-'));
  tempDirs.push(dir);
  return dir;
}

function makeDeps(libraryDir: string) {
  const localDatabase = new LocalDatabase({
    filePath: ':memory:',
    idFactory: () => 'job-1',
    now: () => 'T0',
  });
  localDatabase.setAssetLibraryDirectory(libraryDir);
  const witnesses = createAssetLibraryCatalogWitnesses(() =>
    localDatabase.getAssetLibraryDirectories(),
  );
  const handlers = createIpcHandlers({
    fileRegistry: createFileRegistry(() => 'ref-1'),
    workerSupervisor: createWorkerSupervisor({
      spawn: (): SupervisedChild => ({ once: () => {}, kill: () => true }),
      command: 'node',
      workerId: () => 'w-1',
    }),
    localDatabase,
    assetLibraryWitnesses: witnesses,
  } as unknown as IpcHandlerDeps);
  return { localDatabase, witnesses, handlers };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore cleanup errors */
    }
  }
});

describe('asset-library single-entry & query IPC + caches (H-D2, H-D3, H-D4)', () => {
  const imgSha = 'a'.repeat(64);
  const imgId = `joylib-${imgSha}`;
  const wavSha = 'b'.repeat(64);
  const wavId = `joylib-${wavSha}`;
  const dupSha = 'c'.repeat(64);
  const dupId = `joylib-${dupSha}`;
  const hiddenSha = 'd'.repeat(64);
  const hiddenId = `joylib-${hiddenSha}`;
  const stageSha = 'e'.repeat(64);
  const stageId = `joylib-${stageSha}`;
  const persianSha = 'f'.repeat(64);
  const persianId = `joylib-${persianSha}`;

  function sampleCatalog(): {
    version: number;
    counts: { total: number; audio: number; image: number; video: number };
    assets: Array<Record<string, unknown>>;
  } {
    return {
      version: 1,
      counts: { total: 7, audio: 4, image: 3, video: 0 },
      assets: [
        {
          id: imgId,
          kind: 'image',
          displayName: 'Hero Poster.png',
          sha256: imgSha,
          bytes: 4096,
          createdAt: 100,
          relativePath: `images/${imgId}`,
          tags: ['category-background', 'hero', 'https://bad.example/x', 'C:\\secret\\path.png'],
          descriptor: { mimeType: 'image/png', width: 1920, height: 1080 },
        },
        {
          id: wavId,
          kind: 'audio',
          displayName: 'Cyberpunk Whoosh Hit.wav',
          sha256: wavSha,
          bytes: 8192,
          createdAt: 200,
          relativePath: `audio/${wavId}`,
          tags: ['category-sfx', 'whoosh', 'sfx'],
          descriptor: { mimeType: 'audio/wav', durationUs: 1_200_000 },
        },
        // Duplicate IDs must be rejected by speech-ref mode just like listSpeechLibraryReferences.
        {
          id: dupId,
          kind: 'audio',
          displayName: 'Duplicate Voice.wav',
          sha256: dupSha,
          bytes: 2048,
          createdAt: 210,
          relativePath: `audio/${dupId}`,
          descriptor: { mimeType: 'audio/wav' },
        },
        {
          id: dupId,
          kind: 'audio',
          displayName: 'Duplicate Voice Copy.wav',
          sha256: dupSha,
          bytes: 2048,
          createdAt: 211,
          relativePath: `audio/${dupId}`,
          descriptor: { mimeType: 'audio/wav' },
        },
        {
          id: hiddenId,
          kind: 'image',
          displayName: 'Internal Frame.png',
          sha256: hiddenSha,
          bytes: 1024,
          createdAt: 300,
          relativePath: `images/${hiddenId}`,
          internal: true,
          descriptor: { mimeType: 'image/png' },
        },
        {
          id: stageId,
          kind: 'image',
          displayName: 'upload.png.stage',
          sha256: stageSha,
          bytes: 1024,
          createdAt: 310,
          relativePath: `images/${stageId}`,
          descriptor: { mimeType: 'image/png' },
        },
        {
          id: persianId,
          kind: 'audio',
          displayName: 'صدا\u06CC فارسی ووش.mp3'.normalize('NFC'),
          sha256: persianSha,
          bytes: 16384,
          createdAt: 400,
          relativePath: `audio/${persianId}`,
          tags: ['category-sfx', 'whoosh'],
          descriptor: { mimeType: 'audio/mpeg', durationUs: 2_000_000 },
        },
        // Non-placeable image (missing sha256 match) must be excluded from image-ref even with query.
        {
          id: `joylib-${'9'.repeat(64)}`,
          kind: 'image',
          displayName: 'Hero Broken Image.png',
          sha256: 'mismatch',
          bytes: 2048,
          createdAt: 410,
          relativePath: `images/joylib-${'9'.repeat(64)}`,
          descriptor: { mimeType: 'image/png' },
        },
      ],
    };
  }

  it('desktop.asset-library.get-entry returns one visible entry + witness and invalidates on file change', async () => {
    const library = makeTempLibrary();
    const catalogPath = path.join(library, 'catalog.json');
    fs.writeFileSync(catalogPath, JSON.stringify(sampleCatalog()));
    const { localDatabase, handlers } = makeDeps(library);

    try {
      const hit = await handlers['desktop.asset-library.get-entry']({ assetId: imgId });
      expect(hit.ok).toBe(true);
      if (!hit.ok) return;
      const data = hit.data as Record<string, unknown>;
      expect(data['libraryRoot']).toBe(library);
      expect(typeof data['libraryWitness']).toBe('string');
      expect((data['entry'] as Record<string, unknown>)['id']).toBe(imgId);
      expect((data['entry'] as Record<string, unknown>)['displayName']).toBe('Hero Poster.png');

      // Internal and temporary .stage rows are hidden.
      const hidden = await handlers['desktop.asset-library.get-entry']({ assetId: hiddenId });
      expect(hidden.ok).toBe(true);
      if (hidden.ok) expect((hidden.data as Record<string, unknown>)['entry']).toBeNull();

      const staged = await handlers['desktop.asset-library.get-entry']({ assetId: stageId });
      expect(staged.ok).toBe(true);
      if (staged.ok) expect((staged.data as Record<string, unknown>)['entry']).toBeNull();

      // Rejects unconfigured root and invalid payloads.
      const unconfigured = await handlers['desktop.asset-library.get-entry']({
        assetId: imgId,
        directory: path.join(library, 'not-configured'),
      });
      expect(unconfigured).toEqual({ ok: false, error: 'Library root is not configured.' });
      expect(await handlers['desktop.asset-library.get-entry']({ assetId: '' })).toEqual({
        ok: false,
        error: 'Invalid library entry request.',
      });
      expect(
        await handlers['desktop.asset-library.get-entry']({ assetId: imgId, extra: true }),
      ).toEqual({
        ok: false,
        error: 'Invalid library entry request.',
      });

      // Mutate catalog.json on disk -> stat change invalidates cached index immediately.
      const updated = sampleCatalog();
      updated.assets[0]!.displayName = 'Hero Poster v2 Updated.png';
      fs.writeFileSync(catalogPath, JSON.stringify(updated));
      const refreshed = await handlers['desktop.asset-library.get-entry']({ assetId: imgId });
      expect(refreshed.ok).toBe(true);
      if (refreshed.ok) {
        expect(
          ((refreshed.data as Record<string, unknown>)['entry'] as Record<string, unknown>)[
            'displayName'
          ],
        ).toBe('Hero Poster v2 Updated.png');
      }
    } finally {
      localDatabase.close();
    }
  });

  it('desktop.asset-library.query supports agent scoring, NFC Persian search, image-ref, speech-ref, and invalidates on disk change', async () => {
    const library = makeTempLibrary();
    const catalogPath = path.join(library, 'catalog.json');
    fs.writeFileSync(catalogPath, JSON.stringify(sampleCatalog()));
    const { localDatabase, handlers } = makeDeps(library);

    try {
      // Agent mode: sanitized tags, no relativePath/sha256 leaks, strict AND scoring.
      const agentRes = await handlers['desktop.asset-library.query']({
        query: 'whoosh sfx',
        cursor: 0,
        pageSize: 8,
        mode: 'agent',
      });
      expect(agentRes.ok).toBe(true);
      if (!agentRes.ok) return;
      const agentData = agentRes.data as {
        items: Array<Record<string, unknown>>;
        total: number;
        libraryWitness?: string;
      };
      expect(typeof agentData.libraryWitness).toBe('string');
      expect(agentData.items.map((item) => item['id'])).toEqual([wavId, persianId]);
      expect(JSON.stringify(agentData.items)).not.toContain('relativePath');
      expect(JSON.stringify(agentData.items)).not.toContain('sha256');
      expect(JSON.stringify(agentData.items)).not.toContain('https://');
      expect(JSON.stringify(agentData.items)).not.toContain('secret');

      // Persian Unicode NFC/NFD parity.
      const persianRes = await handlers['desktop.asset-library.query']({
        query: 'فارسی ووش'.normalize('NFD'),
        cursor: 0,
        pageSize: 8,
        mode: 'agent',
      });
      expect(persianRes.ok).toBe(true);
      if (persianRes.ok) {
        const items = (persianRes.data as { items: Array<Record<string, unknown>> }).items;
        expect(items.map((item) => item['id'])).toEqual([persianId]);
      }

      // Speech-ref mode: returns only unique-ID WAV <= 32 MiB (excludes dupId and mp3),
      // both with and without non-empty query.
      const speechRes = await handlers['desktop.asset-library.query']({
        kind: 'audio',
        mode: 'speech-ref',
      });
      expect(speechRes.ok).toBe(true);
      if (speechRes.ok) {
        const items = (speechRes.data as { items: Array<Record<string, unknown>> }).items;
        expect(items.map((item) => item['id'])).toEqual([wavId]);
      }

      const speechQueried = await handlers['desktop.asset-library.query']({
        kind: 'audio',
        mode: 'speech-ref',
        query: 'whoosh',
      });
      expect(speechQueried.ok).toBe(true);
      if (speechQueried.ok) {
        const items = (speechQueried.data as { items: Array<Record<string, unknown>> }).items;
        // Must exclude persianId (mp3) and project validated speech-ref shape (no tags/createdAt).
        expect(items).toEqual([
          {
            id: wavId,
            kind: 'audio',
            displayName: 'Cyberpunk Whoosh Hit.wav',
            sha256: wavSha,
            bytes: 8192,
            relativePath: `audio/${wavId}`,
            descriptor: { mimeType: 'audio/wav' },
          },
        ]);
      }

      const speechDupQueried = await handlers['desktop.asset-library.query']({
        kind: 'audio',
        mode: 'speech-ref',
        query: 'duplicate',
      });
      expect(speechDupQueried.ok).toBe(true);
      if (speechDupQueried.ok) {
        expect((speechDupQueried.data as { items: unknown[] }).items).toEqual([]);
      }

      // Image-ref mode: returns only placeable visible images with { id, displayName },
      // both with and without non-empty query (rejecting broken sha256 image).
      const imageRes = await handlers['desktop.asset-library.query']({
        kind: 'image',
        mode: 'image-ref',
      });
      expect(imageRes.ok).toBe(true);
      if (imageRes.ok) {
        const items = (imageRes.data as { items: Array<Record<string, unknown>> }).items;
        expect(items).toEqual([{ id: imgId, displayName: 'Hero Poster.png' }]);
      }

      const imageQueried = await handlers['desktop.asset-library.query']({
        kind: 'image',
        mode: 'image-ref',
        query: 'hero',
      });
      expect(imageQueried.ok).toBe(true);
      if (imageQueried.ok) {
        const items = (imageQueried.data as { items: Array<Record<string, unknown>> }).items;
        expect(items).toEqual([{ id: imgId, displayName: 'Hero Poster.png' }]);
      }

      // Invalid payload rejection.
      expect(await handlers['desktop.asset-library.query']({ mode: 'invalid-mode' })).toEqual({
        ok: false,
        error: 'Invalid library query mode.',
      });
      expect(await handlers['desktop.asset-library.query']({ pageSize: 0 })).toEqual({
        ok: false,
        error: 'Invalid library query pageSize.',
      });

      // Stat change invalidates search index.
      const nextCatalog = sampleCatalog();
      nextCatalog.assets.push({
        id: `joylib-${'1'.repeat(64)}`,
        kind: 'audio',
        displayName: 'Laser Zap Unique.wav',
        sha256: '1'.repeat(64),
        bytes: 4096,
        createdAt: 500,
        relativePath: `audio/joylib-${'1'.repeat(64)}`,
        tags: ['category-sfx', 'laser'],
        descriptor: { mimeType: 'audio/wav' },
      });
      fs.writeFileSync(catalogPath, JSON.stringify(nextCatalog));
      const laserRes = await handlers['desktop.asset-library.query']({
        query: 'laser',
        mode: 'agent',
      });
      expect(laserRes.ok).toBe(true);
      if (laserRes.ok) {
        const items = (laserRes.data as { items: Array<Record<string, unknown>> }).items;
        expect(items.map((item) => item['id'])).toEqual([`joylib-${'1'.repeat(64)}`]);
      }
    } finally {
      localDatabase.close();
    }
  });

  it('lookupCatalogImageAssetSync caches per stat, skips internal entries, and invalidates when catalog.json changes', () => {
    const library = makeTempLibrary();
    const catalogPath = path.join(library, 'catalog.json');
    fs.writeFileSync(catalogPath, JSON.stringify(sampleCatalog()));

    expect(lookupCatalogImageAssetSync(library, imgId.toUpperCase())).toEqual({
      relativePath: `images/${imgId}`,
      displayName: 'Hero Poster.png',
    });
    // Internal entry must never resolve.
    expect(lookupCatalogImageAssetSync(library, hiddenId)).toBeUndefined();
    // Non-image entry must never resolve.
    expect(lookupCatalogImageAssetSync(library, wavId)).toBeUndefined();

    // Update catalog.json -> stat change invalidates sync cache.
    const updated = sampleCatalog();
    updated.assets[0]!.displayName = 'Renamed Hero Poster.png';
    fs.writeFileSync(catalogPath, JSON.stringify(updated));
    expect(lookupCatalogImageAssetSync(library, imgId)).toEqual({
      relativePath: `images/${imgId}`,
      displayName: 'Renamed Hero Poster.png',
    });
  });

  it('readAssetLibrary3dIndexCount caches count per stat and invalidates when 3d-index.json updates or disappears', async () => {
    const library = makeTempLibrary();
    const indexPath = path.join(library, '3d-index.json');
    expect(await readAssetLibrary3dIndexCount(library)).toBe(0);

    fs.writeFileSync(
      indexPath,
      JSON.stringify({ version: 2, total: 2, models: [{ id: 'm1' }, { id: 'm2' }] }),
    );
    expect(await readAssetLibrary3dIndexCount(library)).toBe(2);
    // Warm hit returns exact count.
    expect(await readAssetLibrary3dIndexCount(library)).toBe(2);

    // Update file on disk -> stat change invalidates count cache.
    fs.writeFileSync(
      indexPath,
      JSON.stringify({
        version: 2,
        total: 3,
        models: [{ id: 'm1' }, { id: 'm2' }, { id: 'm3' }],
      }),
    );
    expect(await readAssetLibrary3dIndexCount(library)).toBe(3);

    // Remove file -> count returns to 0.
    fs.unlinkSync(indexPath);
    expect(await readAssetLibrary3dIndexCount(library)).toBe(0);
  });
});
