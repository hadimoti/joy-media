import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AssetRecordV1, JoyProjectV1, SpikeProject } from '@joy-media/project-schema';
import { emptyLookInstancesDocument } from '@joy-media/project-schema';
import { OpfsOriginalAssetCache } from './opfs-original-asset-cache.js';
import type { OpfsDirectoryHandle } from './opfs-asset-cache.js';
import { createBlankProjectDocuments, seedsForCatalogEntry } from './project-factory.js';
import type { ProjectCatalogEntry } from './project-catalog.js';
import { ProjectMediaResolver } from './project-media-resolver.js';
import { createProjectPackageFromBundle } from './project-package.js';
import {
  buildTimelineElementsShowcase,
  TIMELINE_ELEMENTS_SHOWCASE,
} from './timeline-elements-showcase.js';
import {
  clearTimelineMediaCaches,
  getCachedFilmstripFrames,
  getCachedWaveformPeaks,
  loadTimelineAssetBlob,
  TimelineMediaCacheScope,
} from './timeline-media-cache.js';

/**
 * The C1-C5 collision cases through the two exporter paths that read media bytes:
 * (b) the editable recovery-package download, whose loader reads the raw original cache
 *     (App.tsx DesktopProjectOpenGate assetBlobLoader -> desktop-project-open.tsx), and
 * (c) the normal package export, whose loader is App's loadProjectAssetBlob over the resolver.
 * Uses only APIs that exist before the change, so the same file runs on the clean HEAD.
 */

function memoryOpfs(): OpfsDirectoryHandle {
  const files = new Map<string, Blob>();
  const root: OpfsDirectoryHandle = {
    getDirectoryHandle: async () => root,
    getFileHandle: async (name, options) => {
      if (!files.has(name)) {
        if (options?.create !== true) throw new DOMException('missing', 'NotFoundError');
        files.set(name, new Blob());
      }
      return {
        getFile: async () => new File([files.get(name)!], name),
        createWritable: async () => {
          const parts: Blob[] = [];
          return {
            write: async (data: Blob) => void parts.push(data),
            close: async () => void files.set(name, new Blob(parts)),
            abort: async () => undefined,
          };
        },
      };
    },
    removeEntry: async (name) => void files.delete(name),
  };
  return root;
}

const sha = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
const SHIPPED_PRODUCT = new Uint8Array(
  readFileSync(new URL('../public/media/reference/asset-product.mp4', import.meta.url)),
);
const FOREIGN = new TextEncoder().encode("another project's clip under the same id");
const label = (hex: string | undefined) =>
  hex === undefined
    ? 'none'
    : hex === sha(SHIPPED_PRODUCT)
      ? 'shipped'
      : hex === sha(FOREIGN)
        ? 'foreign'
        : hex.slice(0, 8);

async function cacheHolding(assetId: string, bytes: Uint8Array | undefined) {
  const cache = new OpfsOriginalAssetCache(memoryOpfs(), null);
  if (bytes !== undefined)
    await cache.put(
      { assetId, sha256: sha(bytes), bytes: bytes.byteLength, mimeType: 'video/mp4' },
      new Blob([bytes as Uint8Array<ArrayBuffer>], { type: 'video/mp4' }),
    );
  return cache;
}

/** App.loadProjectAssetBlob, with the shipped route read from the app's public folder. */
function resolverLoader(visual: JoyProjectV1, cache: OpfsOriginalAssetCache) {
  const resolver = new ProjectMediaResolver({
    projectId: visual.id,
    controlPlaneReady: false,
    project: visual,
    client: { assets: async () => [] },
    originalCache: cache,
  });
  return async (assetId: string): Promise<Blob | undefined> => {
    try {
      const source = await resolver.resolve(assetId);
      if (source.source === 'reference')
        return new Blob([readFileSync(new URL(`../public${source.url}`, import.meta.url))], {
          type: source.mimeType,
        });
      return (await resolver.resolveObservationSource(assetId)).blob;
    } catch {
      return undefined;
    }
  };
}

async function exported(
  docs: { readonly timeline: SpikeProject; readonly visual: JoyProjectV1 },
  loader: (assetId: string) => Promise<Blob | undefined>,
  assetId: string,
): Promise<string> {
  const entry: ProjectCatalogEntry = {
    id: docs.visual.id,
    title: 't',
    createdAt: 'x',
    updatedAt: 'x',
    timelineProjectId: docs.timeline.id,
    visualProjectId: docs.visual.id,
  };
  const pkg = await createProjectPackageFromBundle(
    entry,
    { ...docs, lookInstances: emptyLookInstancesDocument(docs.visual.id) },
    { assetBlobLoader: loader },
  );
  const media = pkg.media.find((candidate) => candidate.asset.id === assetId)!;
  const embedded =
    media.dataBase64 === undefined
      ? undefined
      : sha(new Uint8Array(Buffer.from(media.dataBase64, 'base64')));
  return `${media.status}${media.missingReason === undefined ? '' : `(${media.missingReason})`} embedded=${label(embedded)} recordSha=${label(media.asset.sha256)}`;
}

/** The Showcase as saved before its records named their files (no checksums or sizes). */
const showcase = () => {
  const seeds = buildTimelineElementsShowcase('Showcase', 'x');
  const assets = Object.fromEntries(
    Object.entries(seeds.visual.assets).map(([id, record]) => {
      const { sha256: _sha256, bytes: _bytes, ...unhashed } = record;
      return [id, unhashed];
    }),
  ) as JoyProjectV1['assets'];
  return { ...seeds, visual: { ...seeds.visual, assets } };
};

function custom(assetId: string, extra: Partial<AssetRecordV1> = {}) {
  const blank = createBlankProjectDocuments('custom-c', 'Custom', '2026-11-25T00:00:00.000Z');
  const root = blank.timeline.compositions[blank.timeline.rootCompositionId]!;
  const timeline: SpikeProject = {
    ...blank.timeline,
    compositions: {
      ...blank.timeline.compositions,
      [root.id]: {
        ...root,
        tracks: root.tracks.map((track, index) =>
          index === 0
            ? {
                ...track,
                clips: [
                  {
                    id: 'my-clip-1',
                    kind: 'video' as const,
                    assetId,
                    startUs: 0,
                    durationUs: 1_000_000,
                    sourceInUs: 0,
                  },
                ],
              }
            : track,
        ),
      },
    },
  };
  const visual: JoyProjectV1 = {
    ...blank.visual,
    assets: {
      [assetId]: {
        id: assetId,
        kind: 'video',
        displayName: 'Mine',
        descriptor: { mimeType: 'video/mp4' },
        ...extra,
      },
    },
  };
  return { timeline, visual };
}

afterEach(() => vi.restoreAllMocks());

describe('timeline cache invalidation', () => {
  it('discards late synthetic frame, waveform and blob results without disturbing new requests', async () => {
    clearTimelineMediaCaches();
    const scope = new TimelineMediaCacheScope();
    let finishFrame!: (value: ReadonlyMap<number, string>) => void;
    let finishWave!: (value: readonly { min: number; max: number }[]) => void;
    let finishBlob!: (value: Blob) => void;
    const oldFrame = getCachedFilmstripFrames(
      scope,
      'synthetic',
      [0],
      () =>
        new Promise((r) => {
          finishFrame = r;
        }),
    );
    const oldWave = getCachedWaveformPeaks(
      scope,
      'synthetic',
      () =>
        new Promise((r) => {
          finishWave = r;
        }),
    );
    const oldBlob = loadTimelineAssetBlob(
      scope,
      'synthetic',
      () =>
        new Promise((r) => {
          finishBlob = r;
        }),
    );
    await Promise.resolve();
    clearTimelineMediaCaches();
    let finishNewFrame!: (value: ReadonlyMap<number, string>) => void;
    let finishNewWave!: (value: readonly { min: number; max: number }[]) => void;
    let finishNewBlob!: (value: Blob) => void;
    const newFrame = getCachedFilmstripFrames(
      scope,
      'synthetic',
      [0],
      () =>
        new Promise((r) => {
          finishNewFrame = r;
        }),
    );
    const newWave = getCachedWaveformPeaks(
      scope,
      'synthetic',
      () =>
        new Promise((r) => {
          finishNewWave = r;
        }),
    );
    const newBlob = loadTimelineAssetBlob(
      scope,
      'synthetic',
      () =>
        new Promise((r) => {
          finishNewBlob = r;
        }),
    );
    await Promise.resolve();
    finishFrame(new Map([[0, 'old']]));
    finishWave([{ min: -1, max: 1 }]);
    finishBlob(new Blob(['old']));
    expect((await oldFrame).size).toBe(0);
    expect(await oldWave).toBeUndefined();
    expect(await oldBlob).toBeUndefined();
    const frameLoader = vi.fn(async () => new Map([[0, 'wrong']]));
    const waveLoader = vi.fn(async () => [{ min: 0, max: 0 }]);
    const blobLoader = vi.fn(async () => new Blob(['wrong']));
    const joinedFrame = getCachedFilmstripFrames(scope, 'synthetic', [0], frameLoader);
    const joinedWave = getCachedWaveformPeaks(scope, 'synthetic', waveLoader);
    const joinedBlob = loadTimelineAssetBlob(scope, 'synthetic', blobLoader);
    finishNewFrame(new Map([[0, 'new']]));
    finishNewWave([{ min: -0.5, max: 0.5 }]);
    finishNewBlob(new Blob(['new']));
    expect((await newFrame).get(0)).toBe('new');
    expect((await joinedFrame).get(0)).toBe('new');
    expect(await newWave).toEqual([{ min: -0.5, max: 0.5 }]);
    expect(await joinedWave).toEqual(await newWave);
    expect(await (await newBlob)?.text()).toBe('new');
    expect(await (await joinedBlob)?.text()).toBe('new');
    expect(frameLoader).not.toHaveBeenCalled();
    expect(waveLoader).not.toHaveBeenCalled();
    expect(blobLoader).not.toHaveBeenCalled();
    clearTimelineMediaCaches();
  });
});

describe('export paths embed only bytes that the record names (C1-C5)', () => {
  const cases: readonly {
    readonly name: string;
    readonly docs: () => { readonly timeline: SpikeProject; readonly visual: JoyProjectV1 };
    readonly assetId: string;
    readonly cached: Uint8Array | undefined;
    readonly expected: { readonly b: string; readonly c: string };
  }[] = [
    {
      name: 'C1 legacy Showcase, unhashed asset-product, another project cached that id',
      docs: showcase,
      assetId: 'asset-product',
      cached: FOREIGN,
      expected: {
        b: 'missing(unavailable) embedded=none recordSha=none',
        c: 'missing(unavailable) embedded=none recordSha=none',
      },
    },
    {
      name: 'C2 legacy Showcase, unhashed asset-product, cold cache',
      docs: showcase,
      assetId: 'asset-product',
      cached: undefined,
      expected: {
        b: 'missing(unavailable) embedded=none recordSha=none',
        c: 'missing(unavailable) embedded=none recordSha=none',
      },
    },
    {
      name: 'C3 custom project, its own unhashed clip declared as asset-product, cold cache',
      docs: () => custom('asset-product'),
      assetId: 'asset-product',
      cached: undefined,
      expected: {
        b: 'missing(unavailable) embedded=none recordSha=none',
        c: 'missing(unavailable) embedded=none recordSha=none',
      },
    },
    {
      name: 'C4 custom project, unhashed my-clip, another project cached that id',
      docs: () => custom('my-clip'),
      assetId: 'my-clip',
      cached: FOREIGN,
      expected: {
        b: 'missing(unavailable) embedded=none recordSha=none',
        c: 'missing(unavailable) embedded=none recordSha=none',
      },
    },
    {
      name: 'C5 custom project, hashed my-clip, another project cached that id',
      docs: () =>
        custom('my-clip', { sha256: sha(SHIPPED_PRODUCT), bytes: SHIPPED_PRODUCT.byteLength }),
      assetId: 'my-clip',
      cached: FOREIGN,
      expected: {
        b: 'missing(integrity-mismatch) embedded=none recordSha=shipped',
        c: 'missing(unavailable) embedded=none recordSha=shipped',
      },
    },
  ];

  for (const testCase of cases)
    it(testCase.name, async () => {
      vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:x');
      const docs = testCase.docs();
      const cache = await cacheHolding(testCase.assetId, testCase.cached);
      const b = await exported(docs, (id) => cache.get(id), testCase.assetId);
      const c = await exported(docs, resolverLoader(docs.visual, cache), testCase.assetId);
      console.info(`[export-identity] ${testCase.name}\n  (b) ${b}\n  (c) ${c}`);
      expect({ b, c }).toEqual(testCase.expected);
    });

  it('embeds a record that names its bytes, with the record checksum, on both paths', async () => {
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:x');
    const docs = custom('my-clip', {
      sha256: sha(SHIPPED_PRODUCT),
      bytes: SHIPPED_PRODUCT.byteLength,
    });
    const cache = await cacheHolding('my-clip', SHIPPED_PRODUCT);
    const expected = 'embedded embedded=shipped recordSha=shipped';
    expect(await exported(docs, (id) => cache.get(id), 'my-clip')).toBe(expected);
    expect(await exported(docs, resolverLoader(docs.visual, cache), 'my-clip')).toBe(expected);
  });
});

describe('the checksum is the identity; a size is checked only when stated', () => {
  const both = async (
    docs: { readonly timeline: SpikeProject; readonly visual: JoyProjectV1 },
    assetId: string,
    cached: Uint8Array | undefined,
  ) => {
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:x');
    const cache = await cacheHolding(assetId, cached);
    return {
      b: await exported(docs, (id) => cache.get(id), assetId),
      c: await exported(docs, resolverLoader(docs.visual, cache), assetId),
    };
  };

  it('a SHA-only record (no size) embeds its own cached original on both paths', async () => {
    expect(
      await both(custom('my-clip', { sha256: sha(SHIPPED_PRODUCT) }), 'my-clip', SHIPPED_PRODUCT),
    ).toEqual({
      b: 'embedded embedded=shipped recordSha=shipped',
      c: 'embedded embedded=shipped recordSha=shipped',
    });
  });

  it('a SHA-only record naming the shipped file exports the shipped file through the resolver', async () => {
    expect(
      await both(
        custom('asset-product', { sha256: sha(SHIPPED_PRODUCT) }),
        'asset-product',
        undefined,
      ),
    ).toEqual({
      b: 'missing(unavailable) embedded=none recordSha=shipped',
      c: 'embedded embedded=shipped recordSha=shipped',
    });
  });

  it('a SHA-only record never embeds another file under its id', async () => {
    expect(
      await both(custom('my-clip', { sha256: sha(SHIPPED_PRODUCT) }), 'my-clip', FOREIGN),
    ).toEqual({
      b: 'missing(integrity-mismatch) embedded=none recordSha=shipped',
      c: 'missing(unavailable) embedded=none recordSha=shipped',
    });
  });

  it('a stated size that conflicts blocks, even with the right checksum', async () => {
    const docs = custom('my-clip', {
      sha256: sha(SHIPPED_PRODUCT),
      bytes: SHIPPED_PRODUCT.byteLength + 1,
    });
    expect(await both(docs, 'my-clip', SHIPPED_PRODUCT)).toEqual({
      b: 'missing(integrity-mismatch) embedded=none recordSha=shipped',
      c: 'missing(unavailable) embedded=none recordSha=shipped',
    });
  });

  // The importer rejects a package whose records the schema rejects, so such an export is refused
  // with the asset named (see project-package-asset-size.test.ts for the round trip).
  it('a malformed checksum is refused at export, naming the asset', async () => {
    const docs = custom('my-clip', { sha256: 'not-a-sha256', bytes: SHIPPED_PRODUCT.byteLength });
    await expect(both(docs, 'my-clip', SHIPPED_PRODUCT)).rejects.toThrow(
      '(my-clip) records a malformed checksum “not-a-sha256”',
    );
  });

  it('a malformed size, or a size of 0, is refused at export, naming the asset', async () => {
    for (const bytes of [1.5, 0])
      await expect(
        both(
          custom('my-clip', { sha256: sha(SHIPPED_PRODUCT), bytes }),
          'my-clip',
          SHIPPED_PRODUCT,
        ),
      ).rejects.toThrow(`(my-clip) records an invalid size of ${bytes} bytes`);
  });
});
