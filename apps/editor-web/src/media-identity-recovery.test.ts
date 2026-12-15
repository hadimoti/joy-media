import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AssetRecordV1, JoyProjectV1, SpikeProject } from '@joy-media/project-schema';
import { describeMedia } from './media-import.js';
import { EditorSession } from './editor-session.js';
import { INITIAL_EDITOR_PROJECT } from './editor-project.js';
import {
  CATALOG_LIST_WAIT_MS,
  LIST_ATTEMPTS,
  createMissingMediaHost,
  type MissingMediaHost,
  type MissingMediaSession,
} from './missing-media-host.js';
import { deriveMissingMedia, type MissingMediaEntry } from './missing-media.js';
import { RELINK_REFUSAL_MESSAGES, type RelinkCache } from './media-relink.js';
import { OpfsOriginalAssetCache } from './opfs-original-asset-cache.js';
import type { OpfsDirectoryHandle } from './opfs-asset-cache.js';
import { createBlankProjectDocuments, seedsForCatalogEntry } from './project-factory.js';
import {
  ensureSeedCatalog,
  getCatalogProject,
  listCatalogProjects,
  type ProjectCatalogEntry,
} from './project-catalog.js';
import { duplicateLocalProject, readProjectBundle } from './project-lifecycle.js';
import { integrityClaims, provenByClaims, shippedSampleFor } from './media-identity.js';
import { PROJECT_CATALOG_KEY } from './project-catalog.js';
import { ProjectMediaResolver } from './project-media-resolver.js';
import { registerSampleMedia } from './sample-media-cache.js';
import { SHIPPED_SAMPLES } from './shipped-samples.js';
import {
  buildTimelineElementsShowcase,
  TIMELINE_ELEMENTS_SHOWCASE,
} from './timeline-elements-showcase.js';
import { makeCompositionClip, REFERENCE_PROJECT } from '@joy-media/test-fixtures';
import { insertTextTemplate } from './text-template-transaction.js';
import { TEXT_TEMPLATES } from './text-template-catalog.js';
import { missingExportClips } from './export-missing-media.js';
import { hasPotentialTextPresentation } from './asset-uses.js';

// ---------------------------------------------------------------------------------------------
// The real original cache over an in-memory OPFS directory, with a lock that serialises by name
// like navigator.locks. Writes commit on close, like a FileSystemWritableFileStream.
// ---------------------------------------------------------------------------------------------

class SerialLocks {
  readonly #tails = new Map<string, Promise<void>>();
  async request<T>(name: string, callback: () => Promise<T>): Promise<T> {
    const previous = this.#tails.get(name) ?? Promise.resolve();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.#tails.set(
      name,
      previous.then(() => held),
    );
    await previous;
    try {
      return await callback();
    } finally {
      release();
    }
  }
}

function memoryOpfs(): { readonly root: OpfsDirectoryHandle; readonly files: Map<string, Blob> } {
  const files = new Map<string, Blob>();
  const root: OpfsDirectoryHandle = {
    getDirectoryHandle: async () => root,
    getFileHandle: async (name, options) => {
      if (!files.has(name)) {
        if (options?.create !== true) throw new DOMException('missing', 'NotFoundError');
        files.set(name, new Blob());
      }
      return {
        getFile: async () => new File([files.get(name)!], name, { lastModified: Date.now() }),
        createWritable: async () => {
          const parts: Blob[] = [];
          return {
            write: async (data: Blob) => {
              parts.push(data);
            },
            close: async () => {
              files.set(name, new Blob(parts));
            },
            abort: async () => undefined,
          };
        },
      };
    },
    removeEntry: async (name) => {
      if (!files.delete(name)) throw new DOMException('missing', 'NotFoundError');
    },
  };
  return { root, files };
}

function realCache() {
  const opfs = memoryOpfs();
  return { ...opfs, cache: new OpfsOriginalAssetCache(opfs.root, new SerialLocks()) };
}

// ---------------------------------------------------------------------------------------------
// Fixtures: the shipped sample files themselves, sessions over in-memory storage.
// ---------------------------------------------------------------------------------------------

vi.mock('./media-import.js', () => ({ describeMedia: vi.fn() }));

beforeEach(() => {
  vi.mocked(describeMedia).mockImplementation(async (_file, _kind, mimeType) => ({
    mimeType,
    durationUs: 120_000_000,
  }));
});

const replacementFile = (blob: Blob) => new File([blob], 'replacement', { type: blob.type });

const shippedBytes = (assetId: string): Blob => {
  const sample = SHIPPED_SAMPLES.get(assetId)!;
  const file = sample.url.replace('/media/reference/', '');
  return new Blob([readFileSync(new URL(`../public/media/reference/${file}`, import.meta.url))], {
    type: sample.mimeType,
  });
};
const fetchShipped = async (url: string): Promise<Blob> =>
  shippedBytes([...SHIPPED_SAMPLES].find(([, sample]) => sample.url === url)![0]);

const sha = (bytes: Uint8Array | Buffer): string =>
  createHash('sha256').update(bytes).digest('hex');
const shaOf = async (blob: Blob): Promise<string> => sha(new Uint8Array(await blob.arrayBuffer()));

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
    key: (index: number) => [...values.keys()][index] ?? null,
    get length() {
      return values.size;
    },
    clear: () => values.clear(),
  };
}

const NOW = '2026-11-25T00:00:00.000Z';
const LOCAL_EDITOR: ProjectCatalogEntry = {
  id: INITIAL_EDITOR_PROJECT.id,
  title: INITIAL_EDITOR_PROJECT.title,
  createdAt: NOW,
  updatedAt: NOW,
  timelineProjectId: REFERENCE_PROJECT.id,
  visualProjectId: INITIAL_EDITOR_PROJECT.id,
};
const SHOWCASE: ProjectCatalogEntry = {
  id: TIMELINE_ELEMENTS_SHOWCASE.id,
  title: TIMELINE_ELEMENTS_SHOWCASE.title,
  createdAt: NOW,
  updatedAt: NOW,
  timelineProjectId: TIMELINE_ELEMENTS_SHOWCASE.id,
  visualProjectId: TIMELINE_ELEMENTS_SHOWCASE.id,
};

/** A seed as documents saved before the seeds named their files: no checksums or sizes. */
function savedBeforeDeclarations(seeds: {
  readonly timeline: SpikeProject;
  readonly visual: JoyProjectV1;
}): { readonly timeline: SpikeProject; readonly visual: JoyProjectV1 } {
  const localOnlyClips = seeds.visual.id === INITIAL_EDITOR_PROJECT.id;
  const assets = Object.fromEntries(
    Object.entries(seeds.visual.assets)
      .filter(([id]) => !(localOnlyClips && id.startsWith('asset-')))
      .map(([id, record]) => {
        const { sha256: _sha256, bytes: _bytes, ...unhashed } = record;
        if (id !== 'product-still') return [id, unhashed];
        const { descriptor: _descriptor, ...still } = unhashed;
        return [id, still];
      }),
  ) as JoyProjectV1['assets'];
  return { ...seeds, visual: { ...seeds.visual, assets } };
}
const legacyLocalEditor = () => {
  const seed = savedBeforeDeclarations(seedsForCatalogEntry(LOCAL_EDITOR));
  // Older saved Local documents used the original ids, before the sharper seed existed.
  const oldIds: Readonly<Record<string, string>> = {
    'asset-intro-sharp': 'asset-intro',
    'asset-product-sharp': 'asset-product',
  };
  return {
    ...seed,
    timeline: {
      ...seed.timeline,
      compositions: Object.fromEntries(
        Object.entries(seed.timeline.compositions).map(([id, composition]) => [
          id,
          {
            ...composition,
            tracks: composition.tracks.map((track) => ({
              ...track,
              clips: track.clips.map((clip) =>
                clip.kind === 'video' && oldIds[clip.assetId] !== undefined
                  ? { ...clip, assetId: oldIds[clip.assetId]! }
                  : clip,
              ),
            })),
          },
        ]),
      ),
    },
  };
};
const legacyShowcase = () =>
  savedBeforeDeclarations(buildTimelineElementsShowcase(SHOWCASE.title, SHOWCASE.createdAt));

function sessionFor(seeds: { readonly timeline: SpikeProject; readonly visual: JoyProjectV1 }) {
  return new EditorSession(memoryStorage(), seeds.timeline, seeds.visual);
}

function hostFor(
  session: EditorSession,
  cache: OpfsOriginalAssetCache,
  copy?: Promise<unknown>,
  sampleCopyWaitMs?: number,
): MissingMediaHost {
  return createMissingMediaHost(session, async () => cache, copy, {
    fetchShippedSample: fetchShipped,
    ...(sampleCopyWaitMs === undefined ? {} : { sampleCopyWaitMs }),
  });
}

const states = (entries: readonly MissingMediaEntry[]) =>
  Object.fromEntries(entries.map((entry) => [entry.assetId, entry.state ?? 'missing']));

/** Every place the documents use an asset id as media, as `place:id` strings. */
function usesOf(session: EditorSession, assetId: string): string[] {
  const uses: string[] = [];
  for (const composition of Object.values(session.timelineProject.compositions))
    for (const track of composition.tracks)
      for (const clip of track.clips)
        if (clip.kind === 'video' && clip.assetId === assetId) uses.push(`timeline:${clip.id}`);
  const visual = session.visualProject;
  for (const object of Object.values(visual.visualObjects))
    if (object.assetId === assetId) uses.push(`object:${object.id}`);
  for (const composition of Object.values(visual.compositions))
    for (const track of composition.tracks)
      for (const clip of track.clips)
        if (clip.kind === 'video' && clip.assetId === assetId) uses.push(`visual-clip:${clip.id}`);
  for (const [clipId, config] of Object.entries(visual.audio?.clips ?? {}))
    if (config.sourceAssetId === assetId) uses.push(`audio-source:${clipId}`);
  for (const item of visual.universalTimeline?.items ?? [])
    if (item.source.kind === 'asset' && item.source.id === assetId)
      uses.push(`universal:${item.id}`);
  return uses.sort();
}

function resolverFor(visual: JoyProjectV1, cache: Pick<OpfsOriginalAssetCache, 'get'>) {
  return new ProjectMediaResolver({
    projectId: visual.id,
    controlPlaneReady: false,
    project: visual,
    client: { assets: async () => [] },
    originalCache: cache,
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

// ---------------------------------------------------------------------------------------------

describe('which media the missing-media list shows, and why', () => {
  it('does not classify a real text-template binding as a missing file, while retaining a same-id media use', async () => {
    const blank = createBlankProjectDocuments('text-project', 'Text', NOW);
    const session = sessionFor(blank);
    const inserted = insertTextTemplate(session, TEXT_TEMPLATES[0]!, 0);
    expect(inserted).toBeDefined();
    const titleClip = session.timelineProject.compositions
      .root!.tracks.flatMap((track) => track.clips)
      .find((clip) => clip.id === inserted!.clipId)!;
    if (titleClip.kind !== 'video') throw new Error('Expected a text presentation clip');
    const { cache } = realCache();
    const missing = await hostFor(session, cache).list();
    expect(missing.map((entry) => entry.assetId)).not.toContain(titleClip.assetId);
    expect(missingExportClips(session.timelineProject, missing)).toEqual([]);

    const root = session.timelineProject.compositions.root!;
    const collision: SpikeProject = {
      ...session.timelineProject,
      compositions: {
        ...session.timelineProject.compositions,
        root: {
          ...root,
          tracks: root.tracks.map((track, index) =>
            index === 0
              ? { ...track, clips: [...track.clips, { ...titleClip, id: 'real-media-use' }] }
              : track,
          ),
        },
      },
    };
    const collisionSession = sessionFor({ timeline: collision, visual: session.visualProject });
    const collisionMissing = await hostFor(collisionSession, cache).list();
    const row = collisionMissing.find((entry) => entry.assetId === titleClip.assetId);
    expect(row).toMatchObject({ state: 'undeclared' });
    expect(row?.uses).toContain('timeline-clip:real-media-use');
    expect(row?.uses).not.toContain(`timeline-clip:${inserted!.clipId}`);
    expect(
      missingExportClips(collision, collisionMissing, {}, collisionSession.visualProject).map(
        (clip) => clip.clipId,
      ),
    ).toEqual(['real-media-use']);
    const beforeRecovery = JSON.stringify({
      timeline: collisionSession.timelineProject,
      visual: collisionSession.visualProject,
    });
    await expect(
      hostFor(collisionSession, cache).useDifferentFile(
        row!,
        new Blob(['replacement'], { type: 'video/mp4' }),
      ),
    ).resolves.toMatchObject({ ok: false, reason: 'intrinsic-text-conflict' });
    expect(
      JSON.stringify({
        timeline: collisionSession.timelineProject,
        visual: collisionSession.visualProject,
      }),
    ).toBe(beforeRecovery);

    const explicitAudio = { [titleClip.id]: { sourceAssetId: titleClip.assetId } };
    const audioMissing = await hostFor(session, cache).list(explicitAudio);
    expect(audioMissing.find((entry) => entry.assetId === titleClip.assetId)?.uses).toContain(
      `audio-source:${titleClip.id}`,
    );
    expect(
      missingExportClips(
        session.timelineProject,
        audioMissing,
        explicitAudio,
        session.visualProject,
      ),
    ).toMatchObject([
      { clipId: titleClip.id, missingVisualSource: false, missingAudioSource: true },
    ]);

    const declaredVisual: JoyProjectV1 = {
      ...session.visualProject,
      assets: {
        ...session.visualProject.assets,
        [titleClip.assetId]: {
          id: titleClip.assetId,
          kind: 'video',
          displayName: 'user video',
        },
      },
    };
    const declaredSession = sessionFor({
      timeline: session.timelineProject,
      visual: declaredVisual,
    });
    const declaredHost = hostFor(declaredSession, cache);
    const declaredRows = await declaredHost.list();
    expect(states(declaredRows)[titleClip.assetId]).toBe('missing');
    await expect(
      declaredHost.useDifferentFile(
        declaredRows.find((entry) => entry.assetId === titleClip.assetId)!,
        new Blob(['replacement'], { type: 'video/mp4' }),
      ),
    ).resolves.toMatchObject({ ok: false, reason: 'intrinsic-text-conflict' });

    const inconsistentBinding: JoyProjectV1 = {
      ...session.visualProject,
      pluginData: {
        ...session.visualProject.pluginData,
        'joy.clipObjects': { [titleClip.id]: 'another-object' },
      },
    };
    const inconsistentSession = sessionFor({
      timeline: session.timelineProject,
      visual: inconsistentBinding,
    });
    expect(states(await hostFor(inconsistentSession, cache).list())[titleClip.assetId]).toBe(
      'undeclared',
    );

    const videoKind: JoyProjectV1 = {
      ...session.visualProject,
      pluginData: {
        ...session.visualProject.pluginData,
        'joy.timelineElementKinds': { [titleClip.id]: 'video' },
      },
    };
    const videoSession = sessionFor({ timeline: session.timelineProject, visual: videoKind });
    expect(states(await hostFor(videoSession, cache).list())[titleClip.assetId]).toBe('undeclared');
    const ordinaryMedia: SpikeProject = {
      ...session.timelineProject,
      compositions: {
        ...session.timelineProject.compositions,
        root: {
          ...root,
          tracks: root.tracks.map((track) => ({
            ...track,
            clips: track.clips.map((clip) =>
              clip.id === titleClip.id && clip.kind === 'video'
                ? { ...clip, assetId: 'voice.wav' }
                : clip,
            ),
          })),
        },
      },
    };
    expect(hasPotentialTextPresentation(ordinaryMedia, session.visualProject, 'voice.wav')).toBe(
      false,
    );

    const nested: SpikeProject = {
      ...session.timelineProject,
      compositions: {
        ...session.timelineProject.compositions,
        root: {
          ...root,
          tracks: root.tracks.map((track, index) =>
            index === 0
              ? {
                  ...track,
                  clips: [...track.clips, makeCompositionClip('nested', 0, 1_000_000, 'child')],
                }
              : track,
          ),
        },
        child: {
          ...root,
          id: 'child',
          tracks: [
            {
              ...root.tracks[0]!,
              id: 'child-track',
              clips: [{ ...titleClip, assetId: 'joy.text:camera' }],
            },
          ],
        },
      },
    };
    const nestedSession = sessionFor({ timeline: nested, visual: session.visualProject });
    const nestedMissing = states(await hostFor(nestedSession, cache).list());
    expect(nestedMissing['joy.text:camera']).toBe('undeclared');
    expect(nestedMissing[titleClip.assetId]).toBe('undeclared');
  });
  it('Local editor seed, cold cache: undeclared clip ids and the unhashed still are listed', async () => {
    const session = sessionFor(legacyLocalEditor());
    const { cache } = realCache();
    expect(states(await hostFor(session, cache).list())).toEqual({
      'product-still': 'missing',
      'asset-intro': 'undeclared',
      'asset-product': 'undeclared',
      'asset-outro': 'undeclared',
    });
  });

  it('Local editor seed after the sample copy: the copied still is unverified, the videos stay undeclared', async () => {
    const seeds = legacyLocalEditor();
    const session = sessionFor(seeds);
    const { cache, files } = realCache();
    const copied = await registerSampleMedia(
      ['product-still', 'asset-intro', 'asset-product', 'asset-outro'],
      { cache, fetchFile: fetchShipped },
    );
    expect(copied.length).toBe(4);
    expect(states(await hostFor(session, cache).list())).toEqual({
      'product-still': 'unverified',
      'asset-intro': 'undeclared',
      'asset-product': 'undeclared',
      'asset-outro': 'undeclared',
    });
    // Nothing is removed or rewritten by listing.
    expect(files.size).toBe(4);
    const resolver = resolverFor(seeds.visual, cache);
    for (const id of ['product-still', 'asset-intro', 'asset-product', 'asset-outro'])
      await expect(resolver.resolve(id)).rejects.toThrow('unavailable');
  });

  it('legacy Showcase (unhashed records): cold cache lists them missing; a warm cache lists them unverified', async () => {
    const seeds = legacyShowcase();
    const cold = realCache();
    expect(states(await hostFor(sessionFor(seeds), cold.cache).list())).toEqual({
      'asset-intro': 'missing',
      'asset-product': 'missing',
      'asset-outro': 'missing',
      'showcase-audio-asset': 'missing',
    });
    const warm = realCache();
    await registerSampleMedia(Object.keys(seeds.visual.assets), {
      cache: warm.cache,
      fetchFile: fetchShipped,
    });
    expect(states(await hostFor(sessionFor(seeds), warm.cache).list())).toEqual({
      'asset-intro': 'unverified',
      'asset-product': 'unverified',
      'asset-outro': 'unverified',
      'showcase-audio-asset': 'unverified',
    });
  });

  it('a hashed record with its own cached original is not listed; another file under its id is unverified and kept', async () => {
    const seeds = legacyShowcase();
    const product = shippedBytes('asset-product');
    const sample = SHIPPED_SAMPLES.get('asset-product')!;
    const hashed: JoyProjectV1 = {
      ...seeds.visual,
      assets: {
        ...seeds.visual.assets,
        'asset-product': {
          ...seeds.visual.assets['asset-product']!,
          sha256: sample.sha256,
          bytes: sample.bytes,
        },
      },
    };
    const proven = realCache();
    await proven.cache.put(
      {
        assetId: 'asset-product',
        sha256: sample.sha256,
        bytes: sample.bytes,
        mimeType: 'video/mp4',
      },
      product,
    );
    const listed = await hostFor(sessionFor({ ...seeds, visual: hashed }), proven.cache).list();
    expect(listed.map((entry) => entry.assetId)).not.toContain('asset-product');

    const other = realCache();
    const foreign = new Blob(['another project used this id'], { type: 'video/mp4' });
    await other.cache.put(
      {
        assetId: 'asset-product',
        sha256: await shaOf(foreign),
        bytes: foreign.size,
        mimeType: 'video/mp4',
      },
      foreign,
    );
    // The record names the shipped file, so that verified file plays and nothing is listed; the
    // other file stays stored, unused.
    const named = await hostFor(sessionFor({ ...seeds, visual: hashed }), other.cache).list();
    expect(named.map((entry) => entry.assetId)).not.toContain('asset-product');
    expect(await shaOf(other.files.get('asset-product.bin')!)).toBe(await shaOf(foreign));
    // A record naming bytes nobody ships, with another file under its id: unverified and kept.
    const mine = new TextEncoder().encode('my own take');
    const own: JoyProjectV1 = {
      ...hashed,
      assets: {
        ...hashed.assets,
        'asset-product': {
          ...hashed.assets['asset-product']!,
          sha256: sha(mine),
          bytes: mine.byteLength,
        },
      },
    };
    const conflicted = await hostFor(sessionFor({ ...seeds, visual: own }), other.cache).list();
    expect(states(conflicted)['asset-product']).toBe('unverified');
    expect(await shaOf(other.files.get('asset-product.bin')!)).toBe(await shaOf(foreign));
  });

  it('a custom project whose clip uses a reserved sample id it never declared lists it as undeclared', async () => {
    const blank = createBlankProjectDocuments('custom-1', 'Custom', NOW);
    const root = blank.timeline.compositions[blank.timeline.rootCompositionId]!;
    const track = root.tracks[0]!;
    const timeline: SpikeProject = {
      ...blank.timeline,
      compositions: {
        ...blank.timeline.compositions,
        [root.id]: {
          ...root,
          tracks: [
            {
              ...track,
              clips: [
                {
                  id: 'my-clip',
                  kind: 'video',
                  assetId: 'asset-product',
                  startUs: 0,
                  durationUs: 1_000_000,
                  sourceInUs: 0,
                },
              ],
            },
            ...root.tracks.slice(1),
          ],
        },
      },
    };
    const { cache } = realCache();
    await registerSampleMedia(['asset-product'], { cache, fetchFile: fetchShipped });
    const session = sessionFor({ timeline, visual: blank.visual });
    expect(states(await hostFor(session, cache).list())).toEqual({ 'asset-product': 'undeclared' });
    await expect(resolverFor(blank.visual, cache).resolve('asset-product')).rejects.toThrow(
      'unavailable',
    );
  });
});

describe('the resolver uses bytes only when a record names them', () => {
  const record = (extra: Partial<AssetRecordV1>): JoyProjectV1 =>
    ({
      id: 'p',
      assets: {
        'asset-product': {
          id: 'asset-product',
          kind: 'video',
          displayName: 'Product',
          descriptor: { mimeType: 'video/mp4' },
          ...extra,
        },
      },
    }) as unknown as JoyProjectV1;
  const sample = SHIPPED_SAMPLES.get('asset-product')!;

  it('refuses an unhashed same-id cache hit', async () => {
    const { cache } = realCache();
    const foreign = new Blob(['foreign'], { type: 'video/mp4' });
    await cache.put(
      {
        assetId: 'asset-product',
        sha256: await shaOf(foreign),
        bytes: foreign.size,
        mimeType: 'video/mp4',
      },
      foreign,
    );
    await expect(resolverFor(record({}), cache).resolve('asset-product')).rejects.toThrow(
      'unavailable',
    );
  });

  it('plays a cached original its record names, and the shipped file only for a record that names it', async () => {
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:proven');
    const { cache } = realCache();
    const named = record({ sha256: sample.sha256, bytes: sample.bytes });
    await expect(resolverFor(named, cache).resolve('asset-product')).resolves.toEqual({
      url: '/media/reference/asset-product.mp4',
      mimeType: 'video/mp4',
      source: 'reference',
    });
    await cache.put(
      {
        assetId: 'asset-product',
        sha256: sample.sha256,
        bytes: sample.bytes,
        mimeType: 'video/mp4',
      },
      shippedBytes('asset-product'),
    );
    await expect(resolverFor(named, cache).resolve('asset-product')).resolves.toMatchObject({
      source: 'opfs',
    });
  });

  it('does not use the shipped file for a record with another checksum or size, or a catalog that disagrees', async () => {
    const { cache } = realCache();
    await expect(
      resolverFor(record({ sha256: 'a'.repeat(64), bytes: sample.bytes }), cache).resolve(
        'asset-product',
      ),
    ).rejects.toThrow('unavailable');
    await expect(
      resolverFor(record({ sha256: sample.sha256, bytes: 1 }), cache).resolve('asset-product'),
    ).rejects.toThrow('unavailable');
    const disagreeing = new ProjectMediaResolver({
      projectId: 'p',
      controlPlaneReady: true,
      project: record({ sha256: sample.sha256, bytes: sample.bytes }),
      client: {
        assets: async () => [
          {
            id: 'asset-product',
            projectId: 'p',
            kind: 'video',
            displayName: 'Product',
            sha256: 'b'.repeat(64),
            bytes: sample.bytes,
            descriptor: { mimeType: 'video/mp4' },
            createdAt: 0,
            cloudBacked: false,
          },
        ],
      },
      originalCache: cache,
    });
    await expect(disagreeing.resolve('asset-product')).rejects.toThrow('unavailable');
  });
});

describe('recovery through the missing-media route', () => {
  it('recovers the Local editor still (a visual image object) with the shipped sample; Undo and Redo follow', async () => {
    const session = sessionFor(legacyLocalEditor());
    const { cache, files } = realCache();
    await registerSampleMedia(['product-still'], { cache, fetchFile: fetchShipped });
    const before = await shaOf(files.get('product-still.bin')!);
    const host = hostFor(session, cache);
    const entry = (await host.list()).find((candidate) => candidate.assetId === 'product-still')!;
    expect(entry.state).toBe('unverified');
    expect(usesOf(session, 'product-still')).toEqual(['object:product-image']);

    const outcome = await host.useShippedSample(entry);
    if (!outcome.ok) throw new Error('recovery failed');
    const sample = SHIPPED_SAMPLES.get('product-still')!;
    expect(session.visualProject.assets[outcome.replacementId]).toMatchObject({
      kind: 'image',
      sha256: sample.sha256,
      bytes: sample.bytes,
    });
    expect(usesOf(session, 'product-still')).toEqual([]);
    expect(usesOf(session, outcome.replacementId)).toEqual(['object:product-image']);
    // The original record and the stored file are unchanged.
    expect(session.visualProject.assets['product-still']).toEqual(
      legacyLocalEditor().visual.assets['product-still'],
    );
    expect(await shaOf(files.get('product-still.bin')!)).toBe(before);
    expect((await host.list()).map((candidate) => candidate.assetId)).not.toContain(
      'product-still',
    );
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:recovered');
    await expect(
      resolverFor(session.visualProject, cache).resolve(outcome.replacementId),
    ).resolves.toMatchObject({ source: 'opfs' });

    session.undo();
    expect(usesOf(session, 'product-still')).toEqual(['object:product-image']);
    expect(session.visualProject.assets[outcome.replacementId]).toBeUndefined();
    session.redo();
    expect(usesOf(session, outcome.replacementId)).toEqual(['object:product-image']);
  });

  it('recovers a legacy Showcase video on a cold cache: clips, controllers and audio-lane sources move together', async () => {
    const seeds = legacyShowcase();
    // An audio-lane source on another clip, so that reference kind is covered too.
    const visual: JoyProjectV1 = {
      ...seeds.visual,
      audio: {
        ...seeds.visual.audio!,
        clips: {
          ...seeds.visual.audio!.clips,
          'showcase-outro': {
            gain: 1,
            pan: 0,
            mute: false,
            solo: false,
            sourceAssetId: 'asset-product',
          },
        },
      },
    };
    const session = sessionFor({ ...seeds, visual });
    const { cache } = realCache();
    const host = hostFor(session, cache);
    const entry = (await host.list()).find((candidate) => candidate.assetId === 'asset-product')!;
    expect(entry.state).toBeUndefined();
    const usesBefore = usesOf(session, 'asset-product');
    expect(usesBefore).toEqual(
      expect.arrayContaining([
        'timeline:showcase-product',
        'timeline:showcase-b-roll-a',
        'object:showcase-product-controller',
        'object:showcase-b-roll-a-controller',
        'audio-source:showcase-outro',
      ]),
    );

    const outcome = await host.useShippedSample(entry);
    if (!outcome.ok) throw new Error('recovery failed');
    expect(usesOf(session, 'asset-product')).toEqual([]);
    expect(usesOf(session, outcome.replacementId)).toEqual(
      usesBefore.map((use) => use.replace('asset-product', outcome.replacementId)),
    );
    session.undo();
    expect(usesOf(session, 'asset-product')).toEqual(usesBefore);
    expect(usesOf(session, outcome.replacementId)).toEqual([]);
  });

  it('recovers an undeclared Local editor clip with the shipped sample', async () => {
    const session = sessionFor(legacyLocalEditor());
    const { cache } = realCache();
    const host = hostFor(session, cache);
    const entry = (await host.list()).find((candidate) => candidate.assetId === 'asset-intro')!;
    expect(entry.state).toBe('undeclared');
    const uses = usesOf(session, 'asset-intro');
    const outcome = await host.useShippedSample(entry);
    if (!outcome.ok) throw new Error('recovery failed');
    expect(usesOf(session, outcome.replacementId)).toEqual(uses);
    expect(session.visualProject.assets['asset-intro']).toBeUndefined();
    expect((await host.list()).map((candidate) => candidate.assetId)).not.toContain('asset-intro');
  });

  it('adopts the stored, unverified file only when the user chooses it, copying it to a new asset', async () => {
    const session = sessionFor(legacyShowcase());
    const { cache, files } = realCache();
    const foreign = new Blob(['bytes the user says are right'], { type: 'video/mp4' });
    await cache.put(
      {
        assetId: 'asset-outro',
        sha256: await shaOf(foreign),
        bytes: foreign.size,
        mimeType: 'video/mp4',
      },
      foreign,
    );
    const host = hostFor(session, cache);
    const entry = (await host.list()).find((candidate) => candidate.assetId === 'asset-outro')!;
    expect(entry.state).toBe('unverified');
    const outcome = await host.useCachedFile(entry);
    if (!outcome.ok) throw new Error('recovery failed');
    expect(session.visualProject.assets[outcome.replacementId]).toMatchObject({
      sha256: await shaOf(foreign),
      bytes: foreign.size,
    });
    expect(await shaOf(files.get('asset-outro.bin')!)).toBe(await shaOf(foreign));
    expect(await shaOf(files.get(`${outcome.replacementId}.bin`)!)).toBe(await shaOf(foreign));
  });

  it('refuses a shipped sample whose bytes are not the shipped file, writing nothing', async () => {
    const session = sessionFor(legacyShowcase());
    const { cache, files } = realCache();
    const host = createMissingMediaHost(session, async () => cache, undefined, {
      fetchShippedSample: async () => new Blob(['tampered'], { type: 'video/mp4' }),
    });
    const entry = (await host.list()).find((candidate) => candidate.assetId === 'asset-intro')!;
    const revision = session.projectRevisionId;
    await expect(host.useShippedSample(entry)).rejects.toThrow('not the file this app shipped');
    expect(files.size).toBe(0);
    expect(session.projectRevisionId).toBe(revision);
  });

  it('on an id conflict never replaces the stored file, and leaves the project unchanged', async () => {
    const session = sessionFor(legacyShowcase());
    const { cache, files } = realCache();
    vi.spyOn(crypto, 'getRandomValues').mockImplementation(
      <T extends ArrayBufferView>(array: T) => {
        new Uint8Array(array.buffer).fill(0xab);
        return array;
      },
    );
    const occupant = new Blob(['someone else wrote this first'], { type: 'video/mp4' });
    const occupiedId = `replacement-${'ab'.repeat(8)}`;
    await cache.put(
      {
        assetId: occupiedId,
        sha256: await shaOf(occupant),
        bytes: occupant.size,
        mimeType: 'video/mp4',
      },
      occupant,
    );
    const host = hostFor(session, cache);
    const entry = (await host.list()).find((candidate) => candidate.assetId === 'asset-intro')!;
    const revision = session.projectRevisionId;
    const history = session.historyEntries.length;
    await expect(host.useShippedSample(entry)).resolves.toEqual({
      ok: false,
      reason: 'cache-occupied',
    });
    expect(await shaOf(files.get(`${occupiedId}.bin`)!)).toBe(await shaOf(occupant));
    expect(session.projectRevisionId).toBe(revision);
    expect(session.historyEntries.length).toBe(history);
  });

  it('rolls back a failed adopt: the edit is not applied and the new file is removed', async () => {
    const session = sessionFor(legacyShowcase());
    const { cache, files } = realCache();
    const host = hostFor(session, cache);
    const entry = (await host.list()).find((candidate) => candidate.assetId === 'asset-intro')!;
    vi.spyOn(session, 'dispatchCompound').mockImplementation(() => {
      throw new Error('persistence failed');
    });
    const before = session.visualProject;
    await expect(host.useShippedSample(entry)).rejects.toThrow('persistence failed');
    expect(files.size).toBe(0);
    expect(session.visualProject).toBe(before);
    expect(usesOf(session, 'asset-intro').length).toBeGreaterThan(0);
  });
});

describe('concurrent writers on one id never replace a stored file', () => {
  const sample = SHIPPED_SAMPLES.get('asset-intro')!;
  const hashedShowcase = () => {
    const seeds = legacyShowcase();
    return {
      ...seeds,
      visual: {
        ...seeds.visual,
        assets: {
          ...seeds.visual.assets,
          'asset-intro': {
            ...seeds.visual.assets['asset-intro']!,
            sha256: sample.sha256,
            bytes: sample.bytes,
          },
        },
      },
    };
  };

  it('sample copy, relink and use-different-file at once: the id keeps the verified original, the override gets its own id', async () => {
    const session = sessionFor(hashedShowcase());
    const { cache, files } = realCache();
    const host = hostFor(session, cache);
    const entry: MissingMediaEntry = {
      assetId: 'asset-intro',
      record: session.visualProject.assets['asset-intro']!,
    };
    const other = new Blob(['a different take'], { type: 'video/mp4' });
    const [copied, relinked, overridden] = await Promise.all([
      registerSampleMedia(['asset-intro'], { cache, fetchFile: fetchShipped }),
      host.relink(entry, shippedBytes('asset-intro')),
      host.useDifferentFile(entry, replacementFile(other)),
    ]);
    expect(relinked).toEqual({ ok: true });
    expect(copied.length).toBeLessThanOrEqual(1);
    expect(await shaOf(files.get('asset-intro.bin')!)).toBe(sample.sha256);
    if (!overridden.ok) throw new Error('override failed');
    expect(await shaOf(files.get(`${overridden.replacementId}.bin`)!)).toBe(await shaOf(other));
  });

  it('a different file already under the id is kept: relink is refused as occupied and the copy skips it', async () => {
    const session = sessionFor(hashedShowcase());
    const { cache, files } = realCache();
    const old = new Blob(['ambiguous old bytes'], { type: 'video/mp4' });
    await cache.put(
      { assetId: 'asset-intro', sha256: await shaOf(old), bytes: old.size, mimeType: 'video/mp4' },
      old,
    );
    const host = hostFor(session, cache);
    const entry: MissingMediaEntry = {
      assetId: 'asset-intro',
      record: session.visualProject.assets['asset-intro']!,
    };
    const [copied, relinked] = await Promise.all([
      registerSampleMedia(['asset-intro'], { cache, fetchFile: fetchShipped }),
      host.relink(entry, shippedBytes('asset-intro')),
    ]);
    expect(copied).toEqual([]);
    expect(relinked).toEqual({ ok: false, reason: 'occupied' });
    expect(await shaOf(files.get('asset-intro.bin')!)).toBe(await shaOf(old));
  });
});

describe('the list waits for the sample copy only briefly', () => {
  it('a copy that never settles: the list still answers, marks sample entries as copying, and leaves no timer', async () => {
    vi.useFakeTimers();
    const session = sessionFor(legacyShowcase());
    const { cache } = realCache();
    const host = hostFor(session, cache, new Promise(() => undefined), 1_000);
    const listing = host.list();
    await vi.advanceTimersByTimeAsync(1_000);
    const entries = await listing;
    expect(states(entries)['asset-intro']).toBe('copying');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a copy that finishes late: the next list shows what it wrote, as unverified for an unhashed record', async () => {
    const seeds = legacyShowcase();
    const session = sessionFor(seeds);
    const { cache } = realCache();
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const copy = gate.then(() =>
      registerSampleMedia(Object.keys(seeds.visual.assets), { cache, fetchFile: fetchShipped }),
    );
    const host = hostFor(session, cache, copy, 10);
    expect(states(await host.list())['asset-intro']).toBe('copying');
    finish();
    await copy;
    expect(states(await host.list())['asset-intro']).toBe('unverified');
  });

  it('a copy that fails: the list answers at once with no copying state', async () => {
    const session = sessionFor(legacyShowcase());
    const { cache } = realCache();
    const failed = Promise.reject(new Error('copy failed'));
    failed.catch(() => undefined);
    const host = hostFor(session, cache, failed, 60_000);
    expect(states(await host.list())['asset-intro']).toBe('missing');
  });

  it('a project switch: the next project lists at once while the earlier copy is still stalled', async () => {
    const { cache } = realCache();
    const stalled = hostFor(
      sessionFor(legacyShowcase()),
      cache,
      new Promise(() => undefined),
      60_000,
    );
    void stalled.list();
    const next = hostFor(sessionFor(legacyLocalEditor()), cache);
    const started = Date.now();
    expect(states(await next.list())['asset-intro']).toBe('undeclared');
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});

describe('a fresh profile: the built-in samples play out of the box', () => {
  const SAMPLE_IDS = [...SHIPPED_SAMPLES.keys()];

  it('the seed records name each shipped file by the checksum and size of the file the app ships', async () => {
    const declared = new Map<string, AssetRecordV1>();
    for (const entry of [LOCAL_EDITOR, SHOWCASE])
      for (const record of Object.values(seedsForCatalogEntry(entry).visual.assets))
        if (SHIPPED_SAMPLES.has(record.id)) declared.set(record.id, record);
    expect([...declared.keys()].sort()).toEqual([...SAMPLE_IDS].sort());
    for (const [id, record] of declared) {
      const bytes = shippedBytes(id);
      expect({ sha256: record.sha256, bytes: record.bytes }).toEqual({
        sha256: await shaOf(bytes),
        bytes: bytes.size,
      });
    }
  });

  it('ensureSeedCatalog, then each seed opened as the app opens it: nothing listed, every use resolves to the shipped file', async () => {
    const storage = memoryStorage();
    ensureSeedCatalog(storage);
    const entries = listCatalogProjects(storage);
    const resolved = new Set<string>();
    for (const id of [INITIAL_EDITOR_PROJECT.id, TIMELINE_ELEMENTS_SHOWCASE.id]) {
      const entry = getCatalogProject(storage, id)!;
      expect(entries.map((candidate) => candidate.id)).toContain(id);
      const seeds = seedsForCatalogEntry(entry);
      const session = new EditorSession(storage, seeds.timeline, seeds.visual);
      const { cache } = realCache();
      expect(await hostFor(session, cache).list()).toEqual([]);
      const bundle = readProjectBundle(storage, entry);
      const resolver = resolverFor(bundle.visual, cache);
      for (const assetId of Object.keys(bundle.visual.assets).filter((key) =>
        SHIPPED_SAMPLES.has(key),
      )) {
        await expect(resolver.resolve(assetId)).resolves.toEqual({
          url: SHIPPED_SAMPLES.get(assetId)!.url,
          mimeType: SHIPPED_SAMPLES.get(assetId)!.mimeType,
          source: 'reference',
        });
        resolved.add(assetId);
      }
    }
    expect([...resolved].sort()).toEqual([...SAMPLE_IDS].sort());
  });

  it('after the first-open sample copy, the copied originals are proven and nothing is listed', async () => {
    for (const entry of [LOCAL_EDITOR, SHOWCASE]) {
      const seeds = seedsForCatalogEntry(entry);
      const { cache } = realCache();
      await registerSampleMedia(Object.keys(seeds.visual.assets), {
        cache,
        fetchFile: fetchShipped,
      });
      expect(await hostFor(sessionFor(seeds), cache).list()).toEqual([]);
      vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:copied');
      const resolver = resolverFor(seeds.visual, cache);
      for (const assetId of Object.keys(seeds.visual.assets).filter((key) =>
        SHIPPED_SAMPLES.has(key),
      ))
        await expect(resolver.resolve(assetId)).resolves.toMatchObject({ source: 'opfs' });
    }
  });

  it('the Showcase readCatalog path (an older catalog) re-adds the current Showcase, which plays', async () => {
    const storage = memoryStorage();
    storage.setItem(PROJECT_CATALOG_KEY, JSON.stringify({ version: 3, projects: {} }));
    const entry = listCatalogProjects(storage).find(
      (candidate) => candidate.id === TIMELINE_ELEMENTS_SHOWCASE.id,
    )!;
    expect(entry).toBeDefined();
    const seeds = seedsForCatalogEntry(entry);
    const { cache } = realCache();
    expect(await hostFor(sessionFor(seeds), cache).list()).toEqual([]);
  });

  it('a new project from each seed (Duplicate) keeps the named records and plays', async () => {
    const storage = memoryStorage();
    ensureSeedCatalog(storage);
    for (const id of [INITIAL_EDITOR_PROJECT.id, TIMELINE_ELEMENTS_SHOWCASE.id]) {
      const source = getCatalogProject(storage, id)!;
      const seeds = seedsForCatalogEntry(source);
      new EditorSession(storage, seeds.timeline, seeds.visual);
      const copy = duplicateLocalProject(storage, source, `Copy of ${source.title}`);
      const bundle = readProjectBundle(storage, copy);
      const { cache } = realCache();
      const session = new EditorSession(storage, bundle.timeline, bundle.visual);
      expect(await hostFor(session, cache).list()).toEqual([]);
      for (const assetId of Object.keys(bundle.visual.assets).filter((key) =>
        SHIPPED_SAMPLES.has(key),
      ))
        await expect(resolverFor(bundle.visual, cache).resolve(assetId)).resolves.toMatchObject({
          source: 'reference',
        });
    }
  });

  it('a document saved before the declarations stays as saved and is listed for recovery', async () => {
    const storage = memoryStorage();
    ensureSeedCatalog(storage);
    const entry = getCatalogProject(storage, INITIAL_EDITOR_PROJECT.id)!;
    const old = legacyLocalEditor();
    new EditorSession(storage, old.timeline, old.visual);
    const bundle = readProjectBundle(storage, entry);
    expect(bundle.visual.assets['asset-intro']).toBeUndefined();
    expect(bundle.visual.assets['product-still']?.sha256).toBeUndefined();
    const { cache } = realCache();
    const session = new EditorSession(storage, bundle.timeline, bundle.visual);
    expect(states(await hostFor(session, cache).list())).toEqual({
      'product-still': 'missing',
      'asset-intro': 'undeclared',
      'asset-product': 'undeclared',
      'asset-outro': 'undeclared',
    });
  });
});

describe('the list and the resolver agree', () => {
  const sample = SHIPPED_SAMPLES.get('asset-product')!;
  const foreign = new Blob(['foreign bytes'], { type: 'video/mp4' });
  type Catalog = { readonly sha256: string; readonly bytes: number } | undefined;
  const cases: readonly {
    readonly name: string;
    readonly record: Partial<AssetRecordV1>;
    readonly catalog: Catalog;
    readonly cached: 'none' | 'shipped' | 'foreign';
  }[] = [];
  const records = {
    unhashed: {},
    named: { sha256: sample.sha256, bytes: sample.bytes },
    other: { sha256: 'c'.repeat(64), bytes: sample.bytes },
  } as const;
  const catalogs: Record<string, Catalog> = {
    none: undefined,
    agrees: { sha256: sample.sha256, bytes: sample.bytes },
    conflicts: { sha256: 'd'.repeat(64), bytes: sample.bytes },
    'size-conflicts': { sha256: sample.sha256, bytes: 7 },
  };
  for (const [recordName, record] of Object.entries(records))
    for (const [catalogName, catalog] of Object.entries(catalogs))
      for (const cached of ['none', 'shipped', 'foreign'] as const)
        (
          cases as {
            name: string;
            record: Partial<AssetRecordV1>;
            catalog: Catalog;
            cached: typeof cached;
          }[]
        ).push({
          name: `record ${recordName}, catalog ${catalogName}, cache ${cached}`,
          record,
          catalog,
          cached,
        });

  it.each(cases)('$name', async ({ record, catalog, cached }) => {
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:x');
    const own: AssetRecordV1 = {
      id: 'asset-product',
      kind: 'video',
      displayName: 'Product',
      descriptor: { mimeType: 'video/mp4' },
      ...record,
    };
    const visual = { id: 'p', assets: { 'asset-product': own } } as unknown as JoyProjectV1;
    const { cache } = realCache();
    if (cached !== 'none') {
      const blob = cached === 'shipped' ? shippedBytes('asset-product') : foreign;
      await cache.put(
        {
          assetId: 'asset-product',
          sha256: await shaOf(blob),
          bytes: blob.size,
          mimeType: 'video/mp4',
        },
        blob,
      );
    }
    const resolver = new ProjectMediaResolver({
      projectId: 'p',
      controlPlaneReady: true,
      project: visual,
      client: {
        assets: async () =>
          catalog === undefined
            ? []
            : [
                {
                  id: 'asset-product',
                  projectId: 'p',
                  kind: 'video' as const,
                  displayName: 'Product',
                  ...catalog,
                  descriptor: { mimeType: 'video/mp4' },
                  createdAt: 0,
                  cloudBacked: false,
                },
              ],
      },
      originalCache: cache,
    });
    const served = await resolver.resolve('asset-product').then(
      () => true,
      () => false,
    );
    const timeline = seedsForCatalogEntry(SHOWCASE).timeline;
    const session = sessionFor({
      timeline,
      visual: { ...legacyShowcase().visual, assets: { 'asset-product': own } },
    });
    const host = createMissingMediaHost(session, async () => cache, undefined, {
      claimsFor: (assetId) => resolver.integrityClaimsFor(assetId),
    });
    const listed = (await host.list()).some((entry) => entry.assetId === 'asset-product');
    expect(listed).toBe(!served);
    // The shared predicates are the ones both sides call.
    const claims = integrityClaims(own, catalog);
    const blob = await cache.get('asset-product');
    expect(
      (blob !== undefined && (await provenByClaims(blob, claims))) ||
        shippedSampleFor(own, claims) !== undefined,
    ).toBe(served);
  });
});

describe('replacement copies are never deleted later (design-level regression)', () => {
  it('duplicate, replace in one copy, undo and branch: the duplicate still finds the shared bytes', async () => {
    const storage = memoryStorage();
    ensureSeedCatalog(storage);
    const entry = getCatalogProject(storage, TIMELINE_ELEMENTS_SHOWCASE.id)!;
    const old = legacyShowcase();
    const original = new EditorSession(storage, old.timeline, old.visual);
    const { cache, files } = realCache();
    const host = hostFor(original, cache);
    const missing = (await host.list()).find((candidate) => candidate.assetId === 'asset-product')!;
    const outcome = await host.useShippedSample(missing);
    if (!outcome.ok) throw new Error('recovery failed');
    // A duplicate made now keeps the replacement asset id and shares its cached original.
    const copy = duplicateLocalProject(storage, entry, 'Copy');
    const copyBundle = readProjectBundle(storage, copy);
    expect(copyBundle.visual.assets[outcome.replacementId]).toBeDefined();
    // The first project undoes the replacement and branches with an unrelated edit, which drops
    // the redo entry; then its list runs again.
    original.undo();
    original.replaceVisualProject({ ...original.visualProject, title: 'Branched' });
    await host.list();
    await host.list();
    expect(files.has(`${outcome.replacementId}.bin`)).toBe(true);
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:dup');
    await expect(
      resolverFor(copyBundle.visual, cache).resolve(outcome.replacementId),
    ).resolves.toMatchObject({ source: 'opfs' });
  });
});

describe('legacy audio sidecar sources', () => {
  it('lists a sidecar-only audio source, and refuses to recover it rather than re-point in part', async () => {
    const old = legacyShowcase();
    const { audio: _audio, ...withoutAudio } = old.visual;
    const visual = withoutAudio as JoyProjectV1;
    const session = sessionFor({ ...old, visual });
    const { cache, files } = realCache();
    const host = hostFor(session, cache);
    const sidecar = {
      'showcase-intro': {
        gain: 1,
        pan: 0,
        mute: false,
        solo: false,
        sourceAssetId: 'showcase-audio-asset',
      },
    };
    const entry = (await host.list(sidecar)).find(
      (candidate) => candidate.assetId === 'showcase-audio-asset',
    )!;
    expect(entry).toBeDefined();
    const revision = session.projectRevisionId;
    await expect(host.useShippedSample(entry)).resolves.toEqual({
      ok: false,
      reason: 'legacy-audio-source',
    });
    expect(files.size).toBe(0);
    expect(session.projectRevisionId).toBe(revision);
    expect(usesOf(session, 'showcase-audio-asset')).toEqual([
      'object:showcase-audio-controller',
      'timeline:showcase-audio',
    ]);
  });

  it('an embedded audio graph is re-pointed end to end, with the clip, and Undo restores both', async () => {
    const old = legacyShowcase();
    const visual: JoyProjectV1 = {
      ...old.visual,
      audio: {
        ...old.visual.audio!,
        clips: {
          ...old.visual.audio!.clips,
          'showcase-intro': {
            gain: 1,
            pan: 0,
            mute: false,
            solo: false,
            sourceAssetId: 'showcase-audio-asset',
          },
        },
      },
    };
    const session = sessionFor({ ...old, visual });
    const { cache } = realCache();
    const host = hostFor(session, cache);
    const entry = (await host.list()).find(
      (candidate) => candidate.assetId === 'showcase-audio-asset',
    )!;
    const before = usesOf(session, 'showcase-audio-asset');
    expect(before).toEqual([
      'audio-source:showcase-intro',
      'object:showcase-audio-controller',
      'timeline:showcase-audio',
    ]);
    const outcome = await host.useShippedSample(entry);
    if (!outcome.ok) throw new Error('recovery failed');
    expect(usesOf(session, 'showcase-audio-asset')).toEqual([]);
    expect(usesOf(session, outcome.replacementId).length).toBe(before.length);
    session.undo();
    expect(usesOf(session, 'showcase-audio-asset')).toEqual(before);
  });
});

// ---------------------------------------------------------------------------------------------
// v7: SHA-only records, digest identity, stale-change fences, catalog snapshot, every use, errors.
// ---------------------------------------------------------------------------------------------

const productRecord = (extra: Partial<AssetRecordV1>): JoyProjectV1 =>
  ({
    id: 'p',
    assets: {
      'asset-product': {
        id: 'asset-product',
        kind: 'video',
        displayName: 'Product',
        descriptor: { mimeType: 'video/mp4' },
        ...extra,
      },
    },
  }) as unknown as JoyProjectV1;
const PRODUCT = SHIPPED_SAMPLES.get('asset-product')!;

async function cacheWithProduct() {
  const real = realCache();
  await real.cache.put(
    {
      assetId: 'asset-product',
      sha256: PRODUCT.sha256,
      bytes: PRODUCT.bytes,
      mimeType: 'video/mp4',
    },
    shippedBytes('asset-product'),
  );
  return real;
}

describe('SHA-only records: the checksum proves; a size is checked only when stated', () => {
  it('serves a SHA-only record from its own cached original, and does not list it', async () => {
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:sha-only');
    const { cache } = await cacheWithProduct();
    const visual = productRecord({ sha256: PRODUCT.sha256 });
    await expect(resolverFor(visual, cache).resolve('asset-product')).resolves.toMatchObject({
      source: 'opfs',
    });
    expect(await deriveMissingMedia(visual.assets, cache)).toEqual([]);
  });

  it('serves the shipped file for a SHA-only record that names it, and does not list it', async () => {
    const { cache } = realCache();
    const visual = productRecord({ sha256: PRODUCT.sha256.toUpperCase() });
    await expect(resolverFor(visual, cache).resolve('asset-product')).resolves.toMatchObject({
      source: 'reference',
    });
    expect(await deriveMissingMedia(visual.assets, cache)).toEqual([]);
  });

  it('a conflicting stated size blocks the cached original and the shipped file', async () => {
    const { cache } = await cacheWithProduct();
    const visual = productRecord({ sha256: PRODUCT.sha256, bytes: PRODUCT.bytes + 1 });
    await expect(resolverFor(visual, cache).resolve('asset-product')).rejects.toThrow(
      'unavailable',
    );
    expect(states(await deriveMissingMedia(visual.assets, cache))).toEqual({
      'asset-product': 'unverified',
    });
    const cold = realCache().cache;
    await expect(resolverFor(visual, cold).resolve('asset-product')).rejects.toThrow('unavailable');
    expect(states(await deriveMissingMedia(visual.assets, cold))).toEqual({
      'asset-product': 'missing',
    });
  });

  it('a malformed checksum or size blocks, in the record or in the catalog', async () => {
    const { cache } = await cacheWithProduct();
    for (const extra of [
      { sha256: 'not-a-sha256', bytes: PRODUCT.bytes },
      { sha256: `${PRODUCT.sha256}0` },
      { sha256: PRODUCT.sha256, bytes: -1 },
      { sha256: PRODUCT.sha256, bytes: 1.5 },
      // The project schema rejects a size of 0, so a local record stating it proves nothing.
      { sha256: PRODUCT.sha256, bytes: 0 },
    ]) {
      const visual = productRecord(extra);
      await expect(resolverFor(visual, cache).resolve('asset-product')).rejects.toThrow(
        'unavailable',
      );
      expect(states(await deriveMissingMedia(visual.assets, cache))).toEqual({
        'asset-product': 'unverified',
      });
    }
    const named = productRecord({ sha256: PRODUCT.sha256, bytes: PRODUCT.bytes });
    const catalogResolver = new ProjectMediaResolver({
      projectId: 'p',
      controlPlaneReady: true,
      project: named,
      client: {
        assets: async () => [
          {
            id: 'asset-product',
            projectId: 'p',
            kind: 'video',
            displayName: 'Product',
            sha256: 'zz-not-hex',
            bytes: PRODUCT.bytes,
            descriptor: { mimeType: 'video/mp4' },
            createdAt: 0,
            cloudBacked: false,
          },
        ],
      },
      originalCache: cache,
    });
    await expect(catalogResolver.resolve('asset-product')).rejects.toThrow('unavailable');
    const catalog = await catalogResolver.catalogClaims();
    expect(
      states(
        await deriveMissingMedia(named.assets, cache, async (assetId, record) =>
          integrityClaims(record, catalog?.get(assetId)),
        ),
      ),
    ).toEqual({ 'asset-product': 'unverified' });
  });
});

describe('a catalog size of 0 is its "not stated" sentinel, never a local record', () => {
  it('a SHA-only record with a catalog entry stating bytes 0 and the same checksum is served and not listed', async () => {
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:sentinel');
    const { cache } = await cacheWithProduct();
    const visual = productRecord({ sha256: PRODUCT.sha256 });
    const resolver = new ProjectMediaResolver({
      projectId: 'p',
      controlPlaneReady: true,
      project: visual,
      client: {
        assets: async () => [
          {
            id: 'asset-product',
            projectId: 'p',
            kind: 'video',
            displayName: 'Product',
            sha256: PRODUCT.sha256,
            bytes: 0,
            descriptor: { mimeType: 'video/mp4' },
            createdAt: 0,
            cloudBacked: false,
          },
        ],
      },
      originalCache: cache,
    });
    await expect(resolver.resolve('asset-product')).resolves.toMatchObject({ source: 'opfs' });
    const catalog = await resolver.catalogClaims();
    expect(catalog?.get('asset-product')).toEqual({ sha256: PRODUCT.sha256 });
    expect(
      await deriveMissingMedia(visual.assets, cache, async (assetId, record) =>
        integrityClaims(record, catalog?.get(assetId)),
      ),
    ).toEqual([]);
  });
});

describe('a cached file is hashed per Blob, never reused by id, size and modification time', () => {
  it('a replacement with the same size and modification time but other bytes is hashed again', async () => {
    const original = new Uint8Array([1, 2, 3, 4]);
    const other = new Uint8Array([4, 3, 2, 1]);
    const record: AssetRecordV1 = {
      id: 'same-stat',
      kind: 'video',
      displayName: 'Same stat',
      sha256: sha(original),
      bytes: original.byteLength,
    };
    let current = new File([original], 'same-stat.bin', { lastModified: 1_000 });
    const cache: RelinkCache = { get: async () => current, put: async () => undefined };
    expect(await deriveMissingMedia({ 'same-stat': record }, cache)).toEqual([]);
    current = new File([other], 'same-stat.bin', { lastModified: 1_000 });
    expect(current.size).toBe(original.byteLength);
    expect(states(await deriveMissingMedia({ 'same-stat': record }, cache))).toEqual({
      'same-stat': 'unverified',
    });
  });
});

/** A Blob whose hashing waits for `release`, and says when it started. */
function gatedBlob(blob: Blob) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => (markStarted = resolve));
  const file = new Proxy(blob, {
    get(target, property) {
      if (property === 'slice')
        return (...args: Parameters<Blob['slice']>) => {
          const part = target.slice(...args);
          return {
            arrayBuffer: async () => {
              markStarted();
              await gate;
              return part.arrayBuffer();
            },
          };
        };
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === 'function' ? (value as () => unknown).bind(target) : value;
    },
  });
  return { file, started, release };
}

/** The real cache behind a wrapper that counts writes and can hold each write open after it lands. */
function watchedCache(cache: OpfsOriginalAssetCache, holdWrites = false) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let markWritten!: () => void;
  const written = new Promise<void>((resolve) => (markWritten = resolve));
  const writes: string[] = [];
  const wrapped: RelinkCache = {
    get: (assetId) => cache.get(assetId),
    put: (descriptor, file) => cache.put(descriptor, file),
    remove: (assetId) => cache.remove(assetId),
    hasSharedLock: () => cache.hasSharedLock(),
    supportsGuardedWrite: () => cache.supportsGuardedWrite(),
    putIfAbsent: async (descriptor, file, options) => {
      writes.push(descriptor.assetId);
      const stored = await cache.putIfAbsent(descriptor, file, options);
      markWritten();
      if (holdWrites) await gate;
      return stored;
    },
  };
  return { wrapped, writes, written, release };
}

const replacementFiles = (files: ReadonlyMap<string, Blob>) =>
  [...files.keys()].filter((name) => name.startsWith('replacement-'));
const replacementRecords = (session: EditorSession) =>
  Object.keys(session.visualProject.assets).filter((id) => id.startsWith('replacement-'));

describe('recovery re-checks the session, project and entry after hashing and after writing', () => {
  for (const phase of ['hash', 'write'] as const) {
    it(`refuses replacement if text bindings appear during ${phase}`, async () => {
      const session = sessionFor(createBlankProjectDocuments('late-text', 'Text', NOW));
      const inserted = insertTextTemplate(session, TEXT_TEMPLATES[0]!, 0)!;
      const titleVisual = session.visualProject;
      const titleClip = session.timelineProject.compositions
        .root!.tracks.flatMap((track) => track.clips)
        .find((clip) => clip.id === inserted.clipId)!;
      if (titleClip.kind !== 'video') throw new Error('Expected text presentation clip');
      session.replaceVisualProject({
        ...titleVisual,
        pluginData: {
          ...titleVisual.pluginData,
          'joy.clipObjects': {},
          'joy.timelineElementKinds': {},
        },
        universalTimeline: {
          ...titleVisual.universalTimeline!,
          items: titleVisual.universalTimeline!.items.filter((item) => item.id !== titleClip.id),
        },
      });
      const { cache, files } = realCache();
      const watched = watchedCache(cache, phase === 'write');
      const host = createMissingMediaHost(session, async () => watched.wrapped);
      const row = (await host.list()).find((entry) => entry.assetId === titleClip.assetId)!;
      const gated = gatedBlob(new Blob(['synthetic video'], { type: 'video/mp4' }));
      const pending = host.useDifferentFile(
        row,
        phase === 'hash' ? gated.file : replacementFile(new Blob(['video'])),
      );
      if (phase === 'hash') await gated.started;
      else await watched.written;
      session.replaceVisualProject(titleVisual);
      const history = session.historyEntries.length;
      if (phase === 'hash') gated.release();
      else watched.release();
      await expect(pending).resolves.toEqual({ ok: false, reason: 'stale' });
      expect(replacementFiles(files)).toEqual([]);
      expect(replacementRecords(session)).toEqual([]);
      expect(session.historyEntries.length).toBe(history);
    });
  }
  const changes = {
    'a project switch': (session: EditorSession) =>
      session.replaceVisualProject({ ...session.visualProject, id: 'another-project' }),
    'an entry change': (session: EditorSession) =>
      session.replaceVisualProject({
        ...session.visualProject,
        assets: {
          ...session.visualProject.assets,
          'asset-intro': {
            ...session.visualProject.assets['asset-intro']!,
            displayName: 'Renamed',
          },
        },
      }),
  } as const;

  for (const [name, change] of Object.entries(changes)) {
    it(`${name} while the file is hashed: nothing is written or dispatched`, async () => {
      const session = sessionFor(legacyShowcase());
      const { cache, files } = realCache();
      const watched = watchedCache(cache);
      const host = createMissingMediaHost(session, async () => watched.wrapped);
      const entry = (await host.list()).find((candidate) => candidate.assetId === 'asset-intro')!;
      const uses = usesOf(session, 'asset-intro');
      const gated = gatedBlob(shippedBytes('asset-intro'));
      const pending = host.useDifferentFile(entry, gated.file);
      await gated.started;
      change(session);
      const history = session.historyEntries.length;
      gated.release();
      await expect(pending).resolves.toEqual({ ok: false, reason: 'stale' });
      expect(watched.writes).toEqual([]);
      expect(replacementFiles(files)).toEqual([]);
      expect(replacementRecords(session)).toEqual([]);
      expect(session.historyEntries.length).toBe(history);
      expect(usesOf(session, 'asset-intro')).toEqual(uses);
    });

    it(`${name} while the file is stored: nothing is dispatched and the new file is removed`, async () => {
      const session = sessionFor(legacyShowcase());
      const { cache, files } = realCache();
      const watched = watchedCache(cache, true);
      const host = createMissingMediaHost(session, async () => watched.wrapped, undefined, {
        fetchShippedSample: fetchShipped,
      });
      const entry = (await host.list()).find((candidate) => candidate.assetId === 'asset-intro')!;
      const uses = usesOf(session, 'asset-intro');
      const pending = host.useShippedSample(entry);
      await watched.written;
      expect(replacementFiles(files)).toHaveLength(1);
      change(session);
      const history = session.historyEntries.length;
      watched.release();
      await expect(pending).resolves.toEqual({ ok: false, reason: 'stale' });
      expect(watched.writes).toHaveLength(1);
      expect(replacementFiles(files)).toEqual([]);
      expect(replacementRecords(session)).toEqual([]);
      expect(session.historyEntries.length).toBe(history);
      expect(usesOf(session, 'asset-intro')).toEqual(uses);
    });
  }

  it('a retired host (its session closed) aborts a recovery in flight', async () => {
    const session = sessionFor(legacyShowcase());
    const { cache, files } = realCache();
    const host = hostFor(session, cache);
    const entry = (await host.list()).find((candidate) => candidate.assetId === 'asset-intro')!;
    const gated = gatedBlob(replacementFile(shippedBytes('asset-intro')));
    const pending = host.useDifferentFile(entry, gated.file);
    await gated.started;
    host.retire();
    gated.release();
    await expect(pending).resolves.toEqual({ ok: false, reason: 'stale' });
    expect(replacementFiles(files)).toEqual([]);
    expect(replacementRecords(session)).toEqual([]);
    // A new generation works as before.
    await expect(host.useShippedSample(entry)).resolves.toMatchObject({ ok: true });
  });

  it('an unrelated edit while hashing does not abort, and is kept', async () => {
    const session = sessionFor(legacyShowcase());
    const { cache } = realCache();
    const host = hostFor(session, cache);
    const entry = (await host.list()).find((candidate) => candidate.assetId === 'asset-intro')!;
    const gated = gatedBlob(replacementFile(shippedBytes('asset-intro')));
    const pending = host.useDifferentFile(entry, gated.file);
    await gated.started;
    session.replaceVisualProject({ ...session.visualProject, title: 'Retitled' });
    gated.release();
    await expect(pending).resolves.toMatchObject({ ok: true });
    expect(session.visualProject.title).toBe('Retitled');
  });
});

describe('the list reads the catalog once, within a deadline', () => {
  const freshShowcase = () => seedsForCatalogEntry(SHOWCASE);
  const catalogResolver = (visual: JoyProjectV1, assets: () => Promise<never[]>) =>
    new ProjectMediaResolver({
      projectId: visual.id,
      controlPlaneReady: true,
      project: visual,
      client: { assets },
      originalCache: { get: async () => undefined },
    });

  it('one catalog read per list, however many assets it checks', async () => {
    const seeds = freshShowcase();
    const session = sessionFor(seeds);
    let reads = 0;
    const resolver = catalogResolver(seeds.visual, async () => {
      reads += 1;
      return [];
    });
    const host = createMissingMediaHost(session, async () => realCache().cache, undefined, {
      catalogSnapshot: () => resolver.catalogClaims(),
    });
    expect(await host.list()).toEqual([]);
    expect(reads).toBe(1);
    await host.list();
    expect(reads).toBe(2);
  });

  it('a stalled catalog: the list answers within the bound, lists served media as unverified, and leaves no timer', async () => {
    vi.useFakeTimers();
    const seeds = freshShowcase();
    const session = sessionFor(seeds);
    const host = createMissingMediaHost(session, async () => realCache().cache, undefined, {
      catalogSnapshot: () => new Promise(() => undefined),
    });
    const pending = host.list();
    await vi.advanceTimersByTimeAsync(CATALOG_LIST_WAIT_MS);
    const entries = await pending;
    expect(entries.map((entry) => [entry.assetId, entry.state, entry.reason]).sort()).toEqual(
      ['asset-intro-sharp', 'asset-outro', 'asset-product-sharp', 'showcase-audio-asset']
        .map((id) => [id, 'unverified', 'catalog-unchecked'])
        .sort(),
    );
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a catalog read that fails is the record-only check, as in the resolver', async () => {
    const seeds = freshShowcase();
    const host = createMissingMediaHost(
      sessionFor(seeds),
      async () => realCache().cache,
      undefined,
      {
        catalogSnapshot: async () => {
          throw new Error('offline');
        },
      },
    );
    expect(await host.list()).toEqual([]);
  });
});

/** The legacy Showcase with an extra video track in its visual root composition and universal items. */
function showcaseWithExtraUses(extra: {
  readonly compositionClips?: readonly { readonly id: string; readonly assetId: string }[];
  readonly universalItems?: readonly {
    readonly id: string;
    readonly assetId: string;
    readonly elementKind: 'video' | 'audio' | 'image';
  }[];
  readonly imageObjects?: readonly { readonly id: string; readonly assetId: string }[];
  readonly records?: readonly AssetRecordV1[];
}) {
  const seeds = legacyShowcase();
  const visual = seeds.visual;
  const root = visual.compositions[visual.rootCompositionId]!;
  const someObject = Object.values(visual.visualObjects)[0]!;
  return {
    timeline: seeds.timeline,
    visual: {
      ...visual,
      assets: {
        ...visual.assets,
        ...Object.fromEntries((extra.records ?? []).map((record) => [record.id, record])),
      },
      compositions: {
        ...visual.compositions,
        [root.id]: {
          ...root,
          tracks: [
            ...root.tracks,
            {
              id: 'extra-video-track',
              kind: 'video' as const,
              name: 'Extra',
              order: root.tracks.length,
              enabled: true,
              locked: false,
              clips: (extra.compositionClips ?? []).map((clip) => ({
                id: clip.id,
                kind: 'video' as const,
                assetId: clip.assetId,
                startUs: 0,
                durationUs: 1_000_000,
                sourceInUs: 0,
              })),
            },
          ],
        },
      },
      visualObjects: {
        ...visual.visualObjects,
        ...Object.fromEntries(
          (extra.imageObjects ?? []).map((object) => [
            object.id,
            { ...someObject, id: object.id, kind: 'image' as const, assetId: object.assetId },
          ]),
        ),
      },
      universalTimeline: {
        schemaVersion: 1 as const,
        items: (extra.universalItems ?? []).map((item, index) => ({
          id: item.id,
          compositionId: root.id,
          trackId: 'extra-video-track',
          elementKind: item.elementKind,
          startUs: 0,
          durationUs: 1_000_000,
          source: { kind: 'asset' as const, id: item.assetId },
          withinTrackOrder: index,
        })),
      },
    } as JoyProjectV1,
  };
}

describe('the list finds every use recovery re-points, and checks the kind against each', () => {
  const record = (id: string, kind: AssetRecordV1['kind']): AssetRecordV1 => ({
    id,
    kind,
    displayName: id,
  });

  it('an asset used only by a visual composition clip is listed, recovered and undone', async () => {
    const session = sessionFor(
      showcaseWithExtraUses({
        compositionClips: [{ id: 'v-only-clip', assetId: 'v-only' }],
        records: [record('v-only', 'video')],
      }),
    );
    const { cache } = realCache();
    const host = hostFor(session, cache);
    const entry = (await host.list()).find((candidate) => candidate.assetId === 'v-only')!;
    expect(entry.uses).toEqual(['visual-composition-clip:v-only-clip']);
    const outcome = await host.useDifferentFile(
      entry,
      replacementFile(new Blob(['v'], { type: 'video/mp4' })),
    );
    if (!outcome.ok) throw new Error(outcome.reason);
    expect(outcome.repointed).toEqual(['visual-composition-clip:v-only-clip']);
    expect(usesOf(session, outcome.replacementId)).toEqual(['visual-clip:v-only-clip']);
    session.undo();
    expect(usesOf(session, 'v-only')).toEqual(['visual-clip:v-only-clip']);
  });

  it('an asset used only by a universal-timeline item is listed, recovered and undone', async () => {
    const session = sessionFor(
      showcaseWithExtraUses({
        universalItems: [{ id: 'u-only-item', assetId: 'u-only', elementKind: 'video' }],
        records: [record('u-only', 'video')],
      }),
    );
    const { cache } = realCache();
    const host = hostFor(session, cache);
    const entry = (await host.list()).find((candidate) => candidate.assetId === 'u-only')!;
    expect(entry.uses).toEqual(['universal-item:u-only-item']);
    const outcome = await host.useDifferentFile(
      entry,
      replacementFile(new Blob(['u'], { type: 'video/mp4' })),
    );
    if (!outcome.ok) throw new Error(outcome.reason);
    expect(outcome.repointed).toEqual(['universal-item:u-only-item']);
    expect(usesOf(session, outcome.replacementId)).toEqual(['universal:u-only-item']);
    session.undo();
    expect(usesOf(session, 'u-only')).toEqual(['universal:u-only-item']);
  });

  it('one id used as a video clip and as an image: every use is kept, and a video record is refused', async () => {
    const session = sessionFor(
      showcaseWithExtraUses({
        compositionClips: [{ id: 'dual-clip', assetId: 'dual' }],
        imageObjects: [{ id: 'dual-image', assetId: 'dual' }],
        records: [record('dual', 'video')],
      }),
    );
    const { cache, files } = realCache();
    const host = hostFor(session, cache);
    const entry = (await host.list()).find((candidate) => candidate.assetId === 'dual')!;
    expect([...entry.uses!].sort()).toEqual([
      'visual-composition-clip:dual-clip',
      'visual-object:dual-image',
    ]);
    expect(entry.kindConflicts).toEqual(['visual-object:dual-image']);
    const history = session.historyEntries.length;
    await expect(
      host.useDifferentFile(entry, new Blob(['d'], { type: 'video/mp4' })),
    ).resolves.toEqual({ ok: false, reason: 'kind-conflict', uses: ['visual-object:dual-image'] });
    expect(replacementFiles(files)).toEqual([]);
    expect(session.historyEntries.length).toBe(history);
    // With no record, the narrowest use leads: the image object asks for an image, which a clip can show.
    const undeclared = sessionFor(
      showcaseWithExtraUses({
        compositionClips: [{ id: 'dual-clip', assetId: 'dual' }],
        imageObjects: [{ id: 'dual-image', assetId: 'dual' }],
      }),
    );
    const listed = (await hostFor(undeclared, cache).list()).find(
      (candidate) => candidate.assetId === 'dual',
    )!;
    expect(listed).toMatchObject({ state: 'undeclared', record: { kind: 'image' } });
    expect(listed.kindConflicts).toBeUndefined();
  });
});

describe('uses recovery does not re-point are reported, in the list and in the result', () => {
  it("LUT, artifact and graph uses (and the record's provenance) keep naming the original, and say so", async () => {
    const base = legacyShowcase();
    const visual = {
      ...base.visual,
      assets: {
        ...base.visual.assets,
        'asset-intro': {
          ...base.visual.assets['asset-intro']!,
          generationProvenance: {
            providerId: 'local-worker',
            modelId: 'flux-dev',
            modelVersion: '2026-07',
            prompt: 'The intro',
            seed: 42,
            inputAssetHashes: [],
            parameters: {},
            generatedAssetId: 'asset-intro',
            createdAt: '2026-07-26T00:00:00.000Z',
          },
        },
      },
      clipColorGrades: {
        'clip-x': {
          version: 2,
          enabled: true,
          lut: { assetId: 'asset-intro', sha256: 'a'.repeat(64), intensity: 1 },
        },
      },
    } as unknown as JoyProjectV1;
    const editor = sessionFor({ timeline: base.timeline, visual });
    const artifacts = {
      artifacts: { 'art-1': { contentRef: { type: 'asset', assetId: 'asset-intro' } } },
      versions: { 'art-1': [{ contentRef: { type: 'asset', assetId: 'asset-intro' } }] },
    };
    const graph = { nodes: [{ id: 'node-1', config: { input: { assetId: 'asset-intro' } } }] };
    const session = new Proxy(editor, {
      get(target, property) {
        if (property === 'artifacts') return artifacts;
        if (property === 'workflowGraph') return graph;
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === 'function' ? (value as () => unknown).bind(target) : value;
      },
    }) as unknown as MissingMediaSession;
    const { cache } = realCache();
    const host = createMissingMediaHost(session, async () => cache, undefined, {
      fetchShippedSample: fetchShipped,
    });
    const unsupported = [
      'lut:clip-grade:clip-x',
      'artifact:art-1',
      'artifact-version:art-1',
      'graph:node-1',
    ];
    const entry = (await host.list()).find((candidate) => candidate.assetId === 'asset-intro')!;
    expect(entry.unsupportedUses).toEqual(unsupported);
    const before = usesOf(editor, 'asset-intro');
    const outcome = await host.useShippedSample(entry);
    if (!outcome.ok) throw new Error(outcome.reason);
    expect(outcome.leftUnchanged).toEqual([
      'asset-record:asset-intro',
      'provenance:asset-intro',
      ...unsupported,
    ]);
    expect(
      outcome.repointed
        .map((label) =>
          label
            .replace('timeline-clip:', 'timeline:')
            .replace('visual-object:', 'object:')
            .replace('visual-composition-clip:', 'visual-clip:')
            .replace('universal-item:', 'universal:'),
        )
        .sort(),
    ).toEqual(before);
    expect(usesOf(editor, 'asset-intro')).toEqual([]);
    const after = editor.visualProject as unknown as {
      assets: Record<string, { generationProvenance?: { generatedAssetId: string } }>;
      clipColorGrades: Record<string, { lut: { assetId: string } }>;
    };
    expect(after.assets['asset-intro']!.generationProvenance!.generatedAssetId).toBe('asset-intro');
    expect(after.clipColorGrades['clip-x']!.lut.assetId).toBe('asset-intro');
  });
});

/** The legacy Showcase whose asset-intro record names the shipped file by its checksum alone. */
function namedIntroSession(): EditorSession {
  const seeds = legacyShowcase();
  return sessionFor({
    ...seeds,
    visual: {
      ...seeds.visual,
      assets: {
        ...seeds.visual.assets,
        'asset-intro': {
          ...seeds.visual.assets['asset-intro']!,
          sha256: SHIPPED_SAMPLES.get('asset-intro')!.sha256,
        },
      },
    },
  });
}

describe('recovery errors say which failure it was', () => {
  const entryOf = async (host: MissingMediaHost) =>
    (await host.list()).find((candidate) => candidate.assetId === 'asset-intro')!;

  it('no lock shared across windows: nothing is attempted', async () => {
    const session = sessionFor(legacyShowcase());
    const opfs = memoryOpfs();
    const cache = new OpfsOriginalAssetCache(opfs.root, null);
    const host = hostFor(session, cache);
    await expect(host.useShippedSample(await entryOf(host))).resolves.toEqual({
      ok: false,
      reason: 'no-shared-lock',
    });
    expect(replacementFiles(opfs.files)).toEqual([]);
    // A relink row must match the open project, so the project's own record names the file.
    const namedSession = namedIntroSession();
    await expect(
      createMissingMediaHost(namedSession, async () => cache).relink(
        { assetId: 'asset-intro', record: namedSession.visualProject.assets['asset-intro']! },
        shippedBytes('asset-intro'),
      ),
    ).resolves.toEqual({
      ok: false,
      reason: 'no-shared-lock',
    });
  });

  it('an occupied id is reported as occupied for relink (and use-different-file, above)', async () => {
    const session = sessionFor(legacyShowcase());
    const { cache } = realCache();
    const foreign = new Blob(['foreign'], { type: 'video/mp4' });
    await cache.put(
      {
        assetId: 'asset-intro',
        sha256: await shaOf(foreign),
        bytes: foreign.size,
        mimeType: 'video/mp4',
      },
      foreign,
    );
    const host = hostFor(session, cache);
    // A relink row must match the open project, so the project's own record names the file.
    const namedSession = namedIntroSession();
    await expect(
      createMissingMediaHost(namedSession, async () => cache).relink(
        { assetId: 'asset-intro', record: namedSession.visualProject.assets['asset-intro']! },
        shippedBytes('asset-intro'),
      ),
    ).resolves.toEqual({
      ok: false,
      reason: 'occupied',
    });
  });

  it('read failures: an unreadable chosen file, stored file or shipped file', async () => {
    const session = sessionFor(legacyShowcase());
    const { cache, files } = realCache();
    const unreadable = new Proxy(new Blob(['x'], { type: 'video/mp4' }), {
      get(target, property) {
        if (property === 'slice')
          return () => ({
            arrayBuffer: async () => {
              throw new DOMException('gone', 'NotReadableError');
            },
          });
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === 'function' ? (value as () => unknown).bind(target) : value;
      },
    });
    const host = createMissingMediaHost(session, async () => cache, undefined, {
      fetchShippedSample: async () => {
        throw new TypeError('network');
      },
    });
    const entry = await entryOf(host);
    await expect(host.useDifferentFile(entry, unreadable)).resolves.toEqual({
      ok: false,
      reason: 'read-failed',
    });
    await expect(host.useShippedSample(entry)).resolves.toEqual({
      ok: false,
      reason: 'read-failed',
    });
    const failingStore: RelinkCache = {
      get: async () => {
        throw new DOMException('gone', 'NotReadableError');
      },
      put: async () => undefined,
    };
    const storeHost = createMissingMediaHost(session, async () => failingStore);
    await expect(storeHost.useCachedFile(entry)).resolves.toEqual({
      ok: false,
      reason: 'read-failed',
    });
    expect(replacementFiles(files)).toEqual([]);
  });

  it('a write failure: nothing is dispatched', async () => {
    const session = sessionFor(legacyShowcase());
    const { cache, files } = realCache();
    const failing: RelinkCache = {
      get: (assetId) => cache.get(assetId),
      put: (descriptor, file) => cache.put(descriptor, file),
      hasSharedLock: () => true,
      supportsGuardedWrite: () => true,
      putIfAbsent: async () => {
        throw new DOMException('full', 'QuotaExceededError');
      },
    };
    const host = createMissingMediaHost(session, async () => failing, undefined, {
      fetchShippedSample: fetchShipped,
    });
    const history = session.historyEntries.length;
    await expect(host.useShippedSample(await entryOf(host))).resolves.toEqual({
      ok: false,
      reason: 'write-failed',
    });
    expect(session.historyEntries.length).toBe(history);
    expect(replacementFiles(files)).toEqual([]);
    // A relink row must match the open project, so the project's own record names the file.
    const namedSession = namedIntroSession();
    await expect(
      createMissingMediaHost(namedSession, async () => failing).relink(
        { assetId: 'asset-intro', record: namedSession.visualProject.assets['asset-intro']! },
        shippedBytes('asset-intro'),
      ),
    ).resolves.toEqual({
      ok: false,
      reason: 'write-failed',
    });
  });

  it('each relink failure has its own message', () => {
    const messages = ['occupied', 'no-shared-lock', 'read-failed', 'write-failed'].map(
      (reason) => RELINK_REFUSAL_MESSAGES[reason as keyof typeof RELINK_REFUSAL_MESSAGES],
    );
    expect(new Set(messages).size).toBe(4);
  });
});

describe('the shipped sample is used only where its kind fits', () => {
  it('an image record with the id asset-product is refused before anything is fetched, written or changed', async () => {
    const session = sessionFor(
      showcaseWithExtraUses({
        imageObjects: [{ id: 'still-object', assetId: 'asset-product' }],
        records: [
          { id: 'asset-product', kind: 'image', displayName: 'A still named asset-product' },
        ],
      }),
    );
    const { cache } = realCache();
    const watched = watchedCache(cache);
    let fetched = 0;
    const host = createMissingMediaHost(session, async () => watched.wrapped, undefined, {
      fetchShippedSample: async (url) => {
        fetched += 1;
        return fetchShipped(url);
      },
    });
    const entry = (await host.list()).find((candidate) => candidate.assetId === 'asset-product')!;
    expect(entry.record.kind).toBe('image');
    const uses = usesOf(session, 'asset-product');
    const history = session.historyEntries.length;
    await expect(host.useShippedSample(entry)).resolves.toEqual({
      ok: false,
      reason: 'kind-conflict',
      uses: ['asset-record:asset-product'],
    });
    expect(fetched).toBe(0);
    expect(watched.writes).toEqual([]);
    expect(session.historyEntries.length).toBe(history);
    expect(usesOf(session, 'asset-product')).toEqual(uses);
    expect(session.visualProject.assets['asset-product']!.kind).toBe('image');
  });

  it('a video record with an image use is refused for the MP4 sample too', async () => {
    const session = sessionFor(
      showcaseWithExtraUses({ imageObjects: [{ id: 'still-object', assetId: 'asset-product' }] }),
    );
    const { cache } = realCache();
    const watched = watchedCache(cache);
    let fetched = 0;
    const host = createMissingMediaHost(session, async () => watched.wrapped, undefined, {
      fetchShippedSample: async (url) => {
        fetched += 1;
        return fetchShipped(url);
      },
    });
    const entry = (await host.list()).find((candidate) => candidate.assetId === 'asset-product')!;
    await expect(host.useShippedSample(entry)).resolves.toMatchObject({
      ok: false,
      reason: 'kind-conflict',
    });
    expect(fetched).toBe(0);
    expect(watched.writes).toEqual([]);
  });
});

describe('a row is used only while it matches what it was listed with', () => {
  const listed = async (session: EditorSession, host: MissingMediaHost, assetId: string) =>
    (await host.list()).find((candidate) => candidate.assetId === assetId)!;

  it('(a) the record changed between listing and the click: refused, nothing hashed, written or dispatched', async () => {
    const session = sessionFor(legacyShowcase());
    const { cache, files } = realCache();
    const watched = watchedCache(cache);
    const host = createMissingMediaHost(session, async () => watched.wrapped, undefined, {
      fetchShippedSample: fetchShipped,
    });
    const entry = await listed(session, host, 'asset-intro');
    session.replaceVisualProject({
      ...session.visualProject,
      assets: {
        ...session.visualProject.assets,
        'asset-intro': { ...session.visualProject.assets['asset-intro']!, displayName: 'Renamed' },
      },
    });
    const history = session.historyEntries.length;
    expect(host.isEntryCurrent(entry)).toBe(false);
    const hashing = gatedBlob(shippedBytes('asset-intro'));
    let hashed = false;
    void hashing.started.then(() => (hashed = true));
    hashing.release();
    for (const run of [
      () => host.useDifferentFile(entry, hashing.file),
      () => host.useShippedSample(entry),
      () => host.useCachedFile(entry),
    ])
      await expect(run()).resolves.toEqual({ ok: false, reason: 'stale-entry' });
    await Promise.resolve();
    expect(hashed).toBe(false);
    expect(watched.writes).toEqual([]);
    expect(replacementFiles(files)).toEqual([]);
    expect(session.historyEntries.length).toBe(history);
    // Listed again, the row works.
    await expect(
      host.useShippedSample(await listed(session, host, 'asset-intro')),
    ).resolves.toMatchObject({ ok: true });
  });

  it('(b) the uses changed while the file picker was open: refused when the file arrives', async () => {
    const session = sessionFor(legacyShowcase());
    const { cache } = realCache();
    const watched = watchedCache(cache);
    const host = createMissingMediaHost(session, async () => watched.wrapped);
    const entry = await listed(session, host, 'asset-intro');
    expect(host.isEntryCurrent(entry)).toBe(true); // the picker opens
    // While it is open, another recovery moves every use of the id to new media.
    const other = await host.useDifferentFile(
      await listed(session, host, 'asset-intro'),
      replacementFile(new Blob(['picked elsewhere'], { type: 'video/mp4' })),
    );
    expect(other.ok).toBe(true);
    const writes = watched.writes.length;
    const history = session.historyEntries.length;
    await expect(
      host.useDifferentFile(
        entry,
        replacementFile(new Blob(['picked here'], { type: 'video/mp4' })),
      ),
    ).resolves.toEqual({ ok: false, reason: 'stale-entry' });
    expect(watched.writes.length).toBe(writes);
    expect(session.historyEntries.length).toBe(history);
  });

  it('(c) an undeclared row whose id became declared is refused', async () => {
    const session = sessionFor(legacyLocalEditor());
    const { cache } = realCache();
    const watched = watchedCache(cache);
    const host = createMissingMediaHost(session, async () => watched.wrapped, undefined, {
      fetchShippedSample: fetchShipped,
    });
    const entry = await listed(session, host, 'asset-intro');
    expect(entry.state).toBe('undeclared');
    session.replaceVisualProject({
      ...session.visualProject,
      assets: {
        ...session.visualProject.assets,
        'asset-intro': { id: 'asset-intro', kind: 'video', displayName: 'Declared later' },
      },
    });
    const history = session.historyEntries.length;
    expect(host.isEntryCurrent(entry)).toBe(false);
    await expect(host.useShippedSample(entry)).resolves.toEqual({
      ok: false,
      reason: 'stale-entry',
    });
    await expect(
      host.useDifferentFile(entry, new Blob(['x'], { type: 'video/mp4' })),
    ).resolves.toEqual({ ok: false, reason: 'stale-entry' });
    expect(watched.writes).toEqual([]);
    expect(session.historyEntries.length).toBe(history);
  });
});

// ---------------------------------------------------------------------------------------------
// v8: rows bound to the documents they were listed from, relink fences, one catalog read in flight.
// ---------------------------------------------------------------------------------------------

/** The visual document with one more visual-composition clip using `assetId`. */
function withExtraClip(visual: JoyProjectV1, assetId: string, clipId: string): JoyProjectV1 {
  const root = visual.compositions[visual.rootCompositionId]!;
  return {
    ...visual,
    compositions: {
      ...visual.compositions,
      [root.id]: {
        ...root,
        tracks: [
          ...root.tracks,
          {
            id: `${clipId}-track`,
            kind: 'video' as const,
            name: 'Extra',
            order: root.tracks.length,
            enabled: true,
            locked: false,
            clips: [
              {
                id: clipId,
                kind: 'video' as const,
                assetId,
                startUs: 0,
                durationUs: 1_000_000,
                sourceInUs: 0,
              },
            ],
          },
        ],
      },
    },
  } as JoyProjectV1;
}

describe('a listing pairs each row with the documents it was listed from', () => {
  let edits = 0;
  const changes = {
    'a record change': (session: EditorSession) => {
      edits += 1;
      session.replaceVisualProject({
        ...session.visualProject,
        assets: {
          ...session.visualProject.assets,
          'asset-intro': {
            ...session.visualProject.assets['asset-intro']!,
            displayName: `Renamed ${edits}`,
          },
        },
      });
    },
    'a change of uses': (session: EditorSession) => {
      edits += 1;
      session.replaceVisualProject(
        withExtraClip(session.visualProject, 'asset-intro', `extra-intro-${edits}`),
      );
    },
    'a project switch': (session: EditorSession) => {
      edits += 1;
      session.replaceVisualProject({ ...session.visualProject, id: `another-project-${edits}` });
    },
  } as const;
  const intro = (entries: readonly MissingMediaEntry[]) =>
    entries.find((candidate) => candidate.assetId === 'asset-intro')!;
  /** A row that the host accepts carries the live record and uses, never older ones. */
  const expectFresh = (
    session: EditorSession,
    host: MissingMediaHost,
    entry: MissingMediaEntry,
  ) => {
    expect(host.isEntryCurrent(entry)).toBe(true);
    expect(entry.record).toEqual(session.visualProject.assets['asset-intro']);
    expect(entry.signature).toContain(JSON.stringify(session.visualProject.id));
  };

  for (const [name, change] of Object.entries(changes)) {
    it(`${name} while the catalog read is pending: the list runs again on the new documents`, async () => {
      const session = sessionFor(legacyShowcase());
      const { cache } = realCache();
      let reads = 0;
      const host = createMissingMediaHost(session, async () => cache, undefined, {
        catalogSnapshot: async () => {
          reads += 1;
          if (reads === 1) change(session);
          return undefined;
        },
      });
      const entry = intro(await host.list());
      expect(reads).toBe(2);
      expectFresh(session, host, entry);
    });

    it(`${name} while the cache is opened: the list runs again on the new documents`, async () => {
      const session = sessionFor(legacyShowcase());
      const { cache } = realCache();
      let opened = 0;
      const host = createMissingMediaHost(session, async () => {
        opened += 1;
        if (opened === 1) change(session);
        return cache;
      });
      expectFresh(session, host, intro(await host.list()));
    });

    it(`${name} while the sample copy is awaited: the rows come from the new documents`, async () => {
      const session = sessionFor(legacyShowcase());
      const { cache } = realCache();
      let finish!: () => void;
      const copy = new Promise<void>((resolve) => (finish = resolve));
      const host = createMissingMediaHost(session, async () => cache, copy, {
        sampleCopyWaitMs: 60_000,
      });
      const pending = host.list();
      await Promise.resolve();
      change(session);
      finish();
      expectFresh(session, host, intro(await pending));
    });

    it(`${name} on every attempt: the rows name the documents they came from, and recovery refuses them`, async () => {
      const session = sessionFor(legacyShowcase());
      const { cache, files } = realCache();
      const watched = watchedCache(cache);
      let reads = 0;
      const host = createMissingMediaHost(session, async () => watched.wrapped, undefined, {
        fetchShippedSample: fetchShipped,
        catalogSnapshot: async () => {
          reads += 1;
          change(session);
          return undefined;
        },
      });
      const entry = intro(await host.list());
      expect(reads).toBe(LIST_ATTEMPTS);
      // Old metadata never travels with a signature of the newer documents.
      expect(host.isEntryCurrent(entry)).toBe(false);
      const history = session.historyEntries.length;
      await expect(
        host.useDifferentFile(entry, new Blob(['x'], { type: 'video/mp4' })),
      ).resolves.toEqual({ ok: false, reason: 'stale-entry' });
      await expect(host.useShippedSample(entry)).resolves.toEqual({
        ok: false,
        reason: 'stale-entry',
      });
      await expect(host.relink(entry, shippedBytes('asset-intro'))).resolves.toEqual({
        ok: false,
        reason: 'stale-entry',
      });
      expect(watched.writes).toEqual([]);
      expect(replacementFiles(files)).toEqual([]);
      expect(session.historyEntries.length).toBe(history);
    });
  }
});

describe('relink writes the id only while the row still matches the project', () => {
  const TAKE_A = new Blob(['take A: the file the row was listed for'], { type: 'video/mp4' });
  const TAKE_B = new Blob(['take B: the file the project names now'], { type: 'video/mp4' });

  /** The legacy Showcase whose asset-intro record names `take`, with no file cached. */
  async function sessionNaming(take: Blob): Promise<EditorSession> {
    const seeds = legacyShowcase();
    return sessionFor({
      ...seeds,
      visual: {
        ...seeds.visual,
        assets: {
          ...seeds.visual.assets,
          'asset-intro': {
            ...seeds.visual.assets['asset-intro']!,
            sha256: await shaOf(take),
            bytes: take.size,
          },
        },
      },
    });
  }
  const renameTo = async (session: EditorSession, take: Blob) =>
    session.replaceVisualProject({
      ...session.visualProject,
      assets: {
        ...session.visualProject.assets,
        'asset-intro': {
          ...session.visualProject.assets['asset-intro']!,
          sha256: await shaOf(take),
          bytes: take.size,
        },
      },
    });
  /** The real cache, with every OPFS entry made or written for asset-intro logged. */
  function loggedCache() {
    const opfs = memoryOpfs();
    const opfsWrites: string[] = [];
    const set = opfs.files.set.bind(opfs.files);
    opfs.files.set = (name: string, blob: Blob) => {
      // Every entry made for the id is logged, even an empty one: a stale write creates none.
      if (name.includes('asset-intro'))
        opfsWrites.push(blob.size > 0 ? name : `${name} (created empty)`);
      return set(name, blob);
    };
    const cache = new OpfsOriginalAssetCache(opfs.root, new SerialLocks());
    return { cache, files: opfs.files, opfsWrites };
  }
  const rowFrom = {
    direct: async (host: MissingMediaHost) =>
      (await host.list()).find((candidate) => candidate.assetId === 'asset-intro')!,
    batch: async (host: MissingMediaHost) => {
      const matched = await host.matchFiles([{ file: TAKE_A, fileName: 'take-a.mp4' }]);
      expect(matched.matches).toHaveLength(1);
      return matched.matches[0]!.entry;
    },
  } as const;
  const storedSha = async (files: ReadonlyMap<string, Blob>) => {
    const stored = files.get('asset-intro.bin');
    return stored === undefined ? undefined : shaOf(stored);
  };

  for (const [source, rowOf] of Object.entries(rowFrom)) {
    it(`${source}: a row listed before the record changed is refused as stale-entry; the correct relink succeeds`, async () => {
      const session = await sessionNaming(TAKE_A);
      const { cache, files, opfsWrites } = loggedCache();
      const host = createMissingMediaHost(session, async () => cache);
      const stale = await rowOf(host);
      await renameTo(session, TAKE_B);
      await expect(host.relink(stale, TAKE_A)).resolves.toEqual({
        ok: false,
        reason: 'stale-entry',
      });
      expect(opfsWrites).toEqual([]);
      const fresh = (await host.list()).find((candidate) => candidate.assetId === 'asset-intro')!;
      await expect(host.relink(fresh, TAKE_B)).resolves.toEqual({ ok: true });
      expect(await storedSha(files)).toBe(await shaOf(TAKE_B));
    });

    it(`${source}: the record changes while the stale file is hashed; the correct relink wins and the stale one writes nothing`, async () => {
      const session = await sessionNaming(TAKE_A);
      const { cache, files } = loggedCache();
      // A cache that takes no options, so only the host's own check after hashing can stop it.
      const attempts: string[] = [];
      const plain: RelinkCache = {
        get: (assetId) => cache.get(assetId),
        put: (descriptor, file) => cache.put(descriptor, file),
        remove: (assetId) => cache.remove(assetId),
        hasSharedLock: () => true,
        // Claims the capability but ignores the fence, so only the host's check after hashing helps.
        supportsGuardedWrite: () => true,
        putIfAbsent: (descriptor, file) => {
          attempts.push(descriptor.sha256);
          return cache.putIfAbsent(descriptor, file);
        },
      };
      const host = createMissingMediaHost(session, async () => plain);
      const stale = await rowOf(host);
      const hashing = gatedBlob(TAKE_A);
      const staleRelink = host.relink(stale, hashing.file);
      await hashing.started;
      await renameTo(session, TAKE_B);
      const fresh = (await host.list()).find((candidate) => candidate.assetId === 'asset-intro')!;
      await expect(host.relink(fresh, TAKE_B)).resolves.toEqual({ ok: true });
      hashing.release();
      await expect(staleRelink).resolves.toEqual({ ok: false, reason: 'stale' });
      expect(attempts).toEqual([await shaOf(TAKE_B)]);
      expect(await storedSha(files)).toBe(await shaOf(TAKE_B));
    });
  }

  it('the record changes while the stale relink waits for the cache lock: it writes nothing, so the id stays free', async () => {
    const session = await sessionNaming(TAKE_A);
    const { cache, files, opfsWrites } = loggedCache();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let markArrived!: () => void;
    const arrived = new Promise<void>((resolve) => (markArrived = resolve));
    let holdNext = true;
    const lockWait: RelinkCache = {
      get: (assetId) => cache.get(assetId),
      put: (descriptor, file) => cache.put(descriptor, file),
      remove: (assetId) => cache.remove(assetId),
      hasSharedLock: () => true,
      supportsGuardedWrite: () => true,
      putIfAbsent: async (descriptor, file, options) => {
        if (holdNext) {
          holdNext = false;
          markArrived();
          await gate;
        }
        return cache.putIfAbsent(descriptor, file, options);
      },
    };
    const host = createMissingMediaHost(session, async () => lockWait);
    const stale = (await host.list()).find((candidate) => candidate.assetId === 'asset-intro')!;
    const staleRelink = host.relink(stale, TAKE_A);
    await arrived;
    await renameTo(session, TAKE_B);
    release();
    await expect(staleRelink).resolves.toEqual({ ok: false, reason: 'stale' });
    expect(opfsWrites).toEqual([]);
    const fresh = (await host.list()).find((candidate) => candidate.assetId === 'asset-intro')!;
    await expect(host.relink(fresh, TAKE_B)).resolves.toEqual({ ok: true });
    expect(await storedSha(files)).toBe(await shaOf(TAKE_B));
  });

  it('the record changes only after the write was committed and its lock released: the file is kept and said so, never removed outside the lock', async () => {
    const session = await sessionNaming(TAKE_A);
    const { cache, files } = loggedCache();
    // Holds the call open after the cache committed the write and released its lock.
    const watched = watchedCache(cache, true);
    const host = createMissingMediaHost(session, async () => watched.wrapped);
    const stale = (await host.list()).find((candidate) => candidate.assetId === 'asset-intro')!;
    const staleRelink = host.relink(stale, TAKE_A);
    await watched.written;
    await renameTo(session, TAKE_B);
    watched.release();
    await expect(staleRelink).resolves.toEqual({ ok: false, reason: 'stale-kept' });
    expect(await storedSha(files)).toBe(await shaOf(TAKE_A));
  });

  it('uses that move while the file is checked do not stop a relink of the same record', async () => {
    const session = await sessionNaming(TAKE_A);
    const { cache, files } = loggedCache();
    const host = createMissingMediaHost(session, async () => cache);
    const row = (await host.list()).find((candidate) => candidate.assetId === 'asset-intro')!;
    const hashing = gatedBlob(TAKE_A);
    const relinked = host.relink(row, hashing.file);
    await hashing.started;
    session.replaceVisualProject(withExtraClip(session.visualProject, 'asset-intro', 'moved-use'));
    hashing.release();
    await expect(relinked).resolves.toEqual({ ok: true });
    // (The gated test Blob is a proxy, so the bytes the in-memory OPFS keeps are not compared.)
    expect(files.has('asset-intro.bin')).toBe(true);
  });
});

describe('refreshes during a stalled catalog read share it', () => {
  it('N rapid lists while the read is stalled start one read; the next read starts once it settles', async () => {
    vi.useFakeTimers();
    const seeds = seedsForCatalogEntry(SHOWCASE);
    const session = sessionFor(seeds);
    const { cache } = realCache();
    let reads = 0;
    let answer!: (value: undefined) => void;
    const host = createMissingMediaHost(session, async () => cache, undefined, {
      catalogSnapshot: () => {
        reads += 1;
        // The first read stalls until answered; later reads answer at once.
        return reads === 1
          ? new Promise((resolve) => (answer = resolve))
          : Promise.resolve(undefined);
      },
    });
    const lists = Array.from({ length: 5 }, () => host.list());
    await vi.advanceTimersByTimeAsync(CATALOG_LIST_WAIT_MS);
    const results = await Promise.all(lists);
    expect(reads).toBe(1);
    for (const entries of results)
      expect(entries.every((entry) => entry.reason === 'catalog-unchecked')).toBe(true);
    // Still stalled: one more refresh joins the same read.
    const again = host.list();
    await vi.advanceTimersByTimeAsync(CATALOG_LIST_WAIT_MS);
    await again;
    expect(reads).toBe(1);
    answer(undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(await host.list()).toEqual([]);
    expect(reads).toBe(2);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('a stale relink fences its commit and cleans up only under the id lock', () => {
  const TAKE_A = new Blob(['take A: listed, then the project moved on'], { type: 'video/mp4' });
  const TAKE_B = new Blob(['take B: what the project names now'], { type: 'video/mp4' });
  const USER = new Blob(['the user put these bytes here'], { type: 'video/mp4' });

  async function sessionNaming(take: Blob): Promise<EditorSession> {
    const seeds = legacyShowcase();
    return sessionFor({
      ...seeds,
      visual: {
        ...seeds.visual,
        assets: {
          ...seeds.visual.assets,
          'asset-intro': {
            ...seeds.visual.assets['asset-intro']!,
            sha256: await shaOf(take),
            bytes: take.size,
          },
        },
      },
    });
  }
  const renameTo = async (session: EditorSession, take: Blob) =>
    session.replaceVisualProject({
      ...session.visualProject,
      assets: {
        ...session.visualProject.assets,
        'asset-intro': {
          ...session.visualProject.assets['asset-intro']!,
          sha256: await shaOf(take),
          bytes: take.size,
        },
      },
    });

  /**
   * The in-memory OPFS (writes commit on close; abort discards) behind the real cache and lock
   * queue, with the first write of the relink held at `step` until released, and every commit of an
   * asset-intro file logged with its checksum.
   */
  function heldCache(step: 'write' | 'close') {
    const opfs = memoryOpfs();
    const commits: string[] = [];
    const set = opfs.files.set.bind(opfs.files);
    opfs.files.set = (name: string, blob: Blob) => {
      if (name.includes('asset-intro') && blob.size > 0)
        void shaOf(blob).then((digest) => commits.push(digest));
      return set(name, blob);
    };
    let armed = true;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let markHeld!: () => void;
    const held = new Promise<void>((resolve) => (markHeld = resolve));
    const root: OpfsDirectoryHandle = {
      getDirectoryHandle: async () => root,
      removeEntry: (name) => opfs.root.removeEntry(name),
      getFileHandle: async (name, options) => {
        const handle = await opfs.root.getFileHandle(name, options);
        return {
          ...handle,
          createWritable: async () => {
            const writable = await handle.createWritable();
            if (!armed || !name.includes('asset-intro')) return writable;
            armed = false;
            const hold = async () => {
              markHeld();
              await gate;
            };
            return step === 'write'
              ? {
                  ...writable,
                  write: async (data: Blob) => {
                    await hold();
                    return writable.write(data);
                  },
                }
              : {
                  ...writable,
                  close: async () => {
                    await hold();
                    return writable.close();
                  },
                };
          },
        };
      },
    };
    const locks = new SerialLocks();
    const requested: string[] = [];
    const cache = new OpfsOriginalAssetCache(root, {
      request: (lockName, callback) => {
        requested.push(lockName);
        return locks.request(lockName, callback);
      },
    });
    return { cache, files: opfs.files, commits, held, release, requested };
  }
  const storedSha = async (files: ReadonlyMap<string, Blob>) => {
    const stored = files.get('asset-intro.bin');
    return stored === undefined ? undefined : shaOf(stored);
  };
  const flush = async () => {
    for (let index = 0; index < 20; index += 1) await Promise.resolve();
  };

  it("a user's put queued behind a stale relink keeps its bytes: the relink commits nothing and removes only what it made, under the lock", async () => {
    const session = await sessionNaming(TAKE_A);
    const held = heldCache('write');
    const host = createMissingMediaHost(session, async () => held.cache);
    const row = (await host.list()).find((candidate) => candidate.assetId === 'asset-intro')!;
    const staleRelink = host.relink(row, TAKE_A);
    await held.held; // inside the id lock, writing
    const userPut = held.cache.put(
      {
        assetId: 'asset-intro',
        sha256: await shaOf(USER),
        bytes: USER.size,
        mimeType: 'video/mp4',
      },
      USER,
    );
    await vi.waitFor(() => expect(held.requested.length).toBe(2)); // the user's put is queued
    await renameTo(session, TAKE_B);
    held.release();
    await expect(staleRelink).resolves.toEqual({ ok: false, reason: 'stale' });
    await userPut;
    await flush();
    expect(await storedSha(held.files)).toBe(await shaOf(USER));
    // The stale bytes were never committed, not even for a moment.
    expect(held.commits).toEqual([await shaOf(USER)]);
  });

  it('the project changes while the stale write is being committed: nothing stays, and the id is as it was', async () => {
    const session = await sessionNaming(TAKE_A);
    const held = heldCache('close');
    const host = createMissingMediaHost(session, async () => held.cache);
    const row = (await host.list()).find((candidate) => candidate.assetId === 'asset-intro')!;
    const staleRelink = host.relink(row, TAKE_A);
    await held.held; // close() has started
    await renameTo(session, TAKE_B);
    held.release();
    await expect(staleRelink).resolves.toEqual({ ok: false, reason: 'stale' });
    expect(held.files.has('asset-intro.bin')).toBe(false);
    // The correct relink then finds the id free.
    const fresh = (await host.list()).find((candidate) => candidate.assetId === 'asset-intro')!;
    await expect(host.relink(fresh, TAKE_B)).resolves.toEqual({ ok: true });
    expect(await storedSha(held.files)).toBe(await shaOf(TAKE_B));
  });

  it('a cache that cannot write conditionally and atomically is refused, and nothing is stored', async () => {
    const session = await sessionNaming(TAKE_A);
    const row = async (host: MissingMediaHost) =>
      (await host.list()).find((candidate) => candidate.assetId === 'asset-intro')!;
    const stored = new Map<string, Blob>();
    const plainOnly: RelinkCache = {
      get: async (assetId) => stored.get(assetId),
      put: async (descriptor, file) => void stored.set(descriptor.assetId, file),
    };
    const noFence: RelinkCache = {
      ...plainOnly,
      hasSharedLock: () => true,
      putIfAbsent: async (descriptor, file) => {
        stored.set(descriptor.assetId, file);
        return true;
      },
    };
    for (const cache of [plainOnly, noFence]) {
      const host = createMissingMediaHost(session, async () => cache);
      await expect(host.relink(await row(host), TAKE_A)).resolves.toEqual({
        ok: false,
        reason: 'no-atomic-write',
      });
    }
    expect(stored.size).toBe(0);
    // Without a lock shared across windows the real cache says so.
    const unlocked = new OpfsOriginalAssetCache(memoryOpfs().root, null);
    expect(unlocked.supportsGuardedWrite()).toBe(false);
    const host = createMissingMediaHost(session, async () => unlocked);
    await expect(host.relink(await row(host), TAKE_A)).resolves.toEqual({
      ok: false,
      reason: 'no-shared-lock',
    });
  });
});
