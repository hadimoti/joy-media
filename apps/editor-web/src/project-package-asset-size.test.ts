import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { AssetRecordV1 } from '@joy-media/project-schema';
import { EditorSession } from './editor-session.js';
import { createBlankProjectDocuments } from './project-factory.js';
import { upsertCatalogProject, type ProjectCatalogEntry } from './project-catalog.js';
import { readProjectBundle } from './project-lifecycle.js';
import {
  catalogIntegrityClaim,
  integrityClaims,
  provenByClaims,
  recordIntegrityClaim,
} from './media-identity.js';
import { ProjectMediaResolver } from './project-media-resolver.js';
import { verifyReplacementMedia } from './media-relink.js';
import {
  createProjectPackageFromBundle,
  importProjectPackage,
  parseProjectPackage,
  serializeProjectPackage,
  type EmittedProjectPackageV1,
} from './project-package.js';

const NOW = '2026-11-26T00:00:00.000Z';
const BYTES = new TextEncoder().encode('poster bytes');
const SHA = createHash('sha256').update(BYTES).digest('hex');
const poster = () => new Blob([BYTES], { type: 'image/png' });

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  };
}

const record = (extra: Partial<AssetRecordV1>): AssetRecordV1 => ({
  id: 'asset-original',
  kind: 'image',
  displayName: 'Poster.png',
  descriptor: { mimeType: 'image/png', width: 1, height: 1 },
  ...extra,
});

/**
 * Exports a saved project whose in-memory visual document holds `asset`, through the real
 * exporter. The saved project itself is valid; the record is set on the bundle, as an edit
 * held in memory would be.
 */
async function exportWith(
  asset: AssetRecordV1,
  blob: Blob | undefined,
): Promise<EmittedProjectPackageV1> {
  const storage = memoryStorage();
  const seeds = createBlankProjectDocuments('source-project', 'Source project', NOW);
  new EditorSession(storage, seeds.timeline, seeds.visual);
  const entry: ProjectCatalogEntry = {
    id: 'source-project',
    title: 'Source project',
    createdAt: NOW,
    updatedAt: NOW,
    timelineProjectId: 'source-project',
    visualProjectId: 'source-project',
  };
  upsertCatalogProject(storage, entry);
  const bundle = readProjectBundle(storage, entry);
  return createProjectPackageFromBundle(
    entry,
    { ...bundle, visual: { ...bundle.visual, assets: { [asset.id]: asset } } },
    { assetBlobLoader: async () => blob, now: () => NOW },
  );
}

/** The package written to text, read back by the real parser, and imported by the real importer. */
async function roundTrip(pkg: EmittedProjectPackageV1) {
  const parsed = parseProjectPackage(JSON.parse(serializeProjectPackage(pkg)));
  const written: string[] = [];
  const imported = await importProjectPackage(memoryStorage(), parsed, {
    createId: () => 'imported-project',
    assetWriter: async ({ blob }) => void written.push(await blob.text()),
    now: () => NOW,
  });
  return { imported, written };
}

describe('a package is never written with asset metadata its importer rejects', () => {
  const refusal = 'media “Poster.png” (asset-original) records an invalid size of 0 bytes';

  it('a local record with bytes 0 and a matching checksum, its file present: the export is refused, naming the asset and the size', async () => {
    await expect(exportWith(record({ sha256: SHA, bytes: 0 }), poster())).rejects.toThrow(refusal);
  });

  it('a local record with bytes 0 whose file is missing: refused the same way, not written as missing', async () => {
    await expect(exportWith(record({ sha256: SHA, bytes: 0 }), undefined)).rejects.toThrow(refusal);
    await expect(exportWith(record({ bytes: 0 }), undefined)).rejects.toThrow(refusal);
  });

  it('every invalid size or checksum is named in the one refusal', async () => {
    await expect(exportWith(record({ sha256: SHA, bytes: -1 }), poster())).rejects.toThrow(
      'records an invalid size of -1 bytes',
    );
    await expect(exportWith(record({ sha256: SHA.toUpperCase() }), poster())).rejects.toThrow(
      `records a malformed checksum “${SHA.toUpperCase()}”`,
    );
  });

  it('control: a SHA-only record embeds, and the package imports through the real parser and importer', async () => {
    const pkg = await exportWith(record({ sha256: SHA }), poster());
    expect(pkg.media[0]).toMatchObject({ status: 'embedded' });
    const { imported, written } = await roundTrip(pkg);
    expect(imported.missingAssetIds).toEqual([]);
    expect(written).toEqual(['poster bytes']);
  });

  it('control: a SHA-only record whose file is missing exports as missing and still imports', async () => {
    const pkg = await exportWith(record({ sha256: SHA }), undefined);
    expect(pkg.media[0]).toMatchObject({ status: 'missing', missingReason: 'unavailable' });
    const { imported, written } = await roundTrip(pkg);
    expect(imported.missingAssetIds).toHaveLength(1);
    expect(written).toEqual([]);
  });

  it('control: a record with a valid size embeds and imports', async () => {
    const pkg = await exportWith(record({ sha256: SHA, bytes: BYTES.byteLength }), poster());
    expect(pkg.media[0]).toMatchObject({ status: 'embedded' });
    expect((await roundTrip(pkg)).written).toEqual(['poster bytes']);
  });
});

describe('bytes 0 means "not stated" only in a catalog descriptor', () => {
  it('relink refuses to verify against a local record with bytes 0 or another invalid size', async () => {
    for (const bytes of [0, 1.5, -1])
      expect(await verifyReplacementMedia(record({ sha256: SHA, bytes }), poster())).toEqual({
        ok: false,
        reason: 'missing-integrity',
      });
    expect(await verifyReplacementMedia(record({ sha256: SHA }), poster())).toEqual({ ok: true });
  });

  it('a local record with bytes 0 proves nothing, even with the right checksum', async () => {
    expect(recordIntegrityClaim(SHA, 0)).toEqual({ sha256: SHA, malformed: true });
    expect(
      await provenByClaims(poster(), integrityClaims({ sha256: SHA, bytes: 0 }, undefined)),
    ).toBe(false);
  });

  it('control: a catalog sentinel of bytes 0 with a valid checksum still proves the file', async () => {
    expect(catalogIntegrityClaim(SHA, 0)).toEqual({ sha256: SHA });
    expect(
      await provenByClaims(
        poster(),
        integrityClaims({ sha256: SHA }, catalogIntegrityClaim(SHA, 0)),
      ),
    ).toBe(true);
    const resolver = new ProjectMediaResolver({
      projectId: 'p',
      controlPlaneReady: true,
      project: { id: 'p', assets: { 'asset-original': record({ sha256: SHA }) } } as never,
      client: {
        assets: async () => [
          {
            id: 'asset-original',
            projectId: 'p',
            kind: 'image' as const,
            displayName: 'Poster.png',
            sha256: SHA,
            bytes: 0,
            descriptor: { mimeType: 'image/png' },
            createdAt: 0,
            cloudBacked: false,
          },
        ],
      },
      originalCache: { get: async () => poster() },
    });
    expect((await resolver.catalogClaims())?.get('asset-original')).toEqual({ sha256: SHA });
    expect(
      await provenByClaims(poster(), await resolver.integrityClaimsFor('asset-original')),
    ).toBe(true);
  });
});
