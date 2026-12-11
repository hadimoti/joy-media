import { describe, expect, it, vi } from 'vitest';
import type { AssetRecordV1 } from '@joy-media/project-schema';
import { emptySpikeProject, makeVideoClip, SECOND_US, withClips } from '@joy-media/test-fixtures';
import {
  createMissingClipLookup,
  deriveMissingMedia,
  isClipMissing,
  matchReplacementFiles,
  missingAssetIdSet,
  missingPreviewClips,
} from './missing-media.js';
import type { RelinkCache } from './media-relink.js';
import { sha256OfBlob } from './blob-sha256.js';
import type * as BlobSha256 from './blob-sha256.js';
import type { OriginalAssetDescriptor } from './opfs-original-asset-cache.js';
import { flattenRootTimelineVideoClips } from './timeline-nested-playback.js';
import type * as NestedPlayback from './timeline-nested-playback.js';

// The flatten is wrapped, not replaced, so the test can count how often a playhead tick reflattens.
vi.mock('./timeline-nested-playback.js', async (importOriginal) => {
  const actual = await importOriginal<typeof NestedPlayback>();
  return { ...actual, flattenRootTimelineVideoClips: vi.fn(actual.flattenRootTimelineVideoClips) };
});

// The chunked hash is wrapped, not replaced, so the test can count how many files are hashed.
vi.mock('./blob-sha256.js', async (importOriginal) => {
  const actual = await importOriginal<typeof BlobSha256>();
  return { ...actual, sha256OfBlob: vi.fn(actual.sha256OfBlob) };
});

async function sha256(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', await new Blob([bytes]).arrayBuffer());
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function recordOf(
  id: string,
  bytes: Uint8Array<ArrayBuffer>,
  kind: AssetRecordV1['kind'] = 'video',
): Promise<AssetRecordV1> {
  return sha256(bytes).then((hash) => ({
    id,
    kind,
    displayName: `${id}.mp4`,
    sha256: hash,
    bytes: bytes.byteLength,
    descriptor: { mimeType: 'video/mp4' },
  }));
}

/** A cache holding the given ids; an id in `contents` holds those bytes, any other `cached`. */
function cacheWith(
  cachedIds: readonly string[],
  contents: Readonly<Record<string, Uint8Array<ArrayBuffer>>> = {},
): RelinkCache & { writes: OriginalAssetDescriptor[] } {
  const stored = new Set(cachedIds);
  const writes: OriginalAssetDescriptor[] = [];
  return {
    writes,
    async get(assetId) {
      return stored.has(assetId) ? new Blob([contents[assetId] ?? 'cached']) : undefined;
    },
    async put(descriptor) {
      writes.push(descriptor);
      stored.add(descriptor.assetId);
    },
  };
}

const encode = (text: string): Uint8Array<ArrayBuffer> =>
  new Uint8Array(new TextEncoder().encode(text));

describe('deriveMissingMedia', () => {
  it('lists project assets with no cached original, and skips assets that have one', async () => {
    const assets = {
      'asset-a': await recordOf('asset-a', encode('a')),
      'asset-b': await recordOf('asset-b', encode('b')),
    };
    const missing = await deriveMissingMedia(
      assets,
      cacheWith(['asset-a'], { 'asset-a': encode('a') }),
    );
    expect(missing.map((entry) => entry.assetId)).toEqual(['asset-b']);
  });

  it('does not consult the control-plane catalog: a project asset is listed from its record alone', async () => {
    const assets = { 'imported-1': await recordOf('imported-1', encode('x')) };
    expect(await deriveMissingMedia(assets, cacheWith([]))).toHaveLength(1);
  });

  it('ignores LUT assets, which are not media originals', async () => {
    const assets = { 'lut-1': await recordOf('lut-1', encode('l'), 'lut') };
    expect(await deriveMissingMedia(assets, cacheWith([]))).toEqual([]);
  });

  it('never flags a virtual asset (text, caption, motion, effect, filter, adjustment, overlay, HTML scene)', async () => {
    // A virtual asset is recorded as kind `other` with no file behind it, so with an empty cache it
    // must still not be missing media (T-R01).
    const virtual = {
      'showcase-text-asset': { id: 'showcase-text-asset', kind: 'other', displayName: 'Text' },
      'showcase-caption-asset': { id: 'showcase-caption-asset', kind: 'other', displayName: 'CC' },
      'joy-adjustment-layer': { id: 'joy-adjustment-layer', kind: 'other', displayName: 'Adjust' },
      'html-scene:joy.firstparty.holo-badge': {
        id: 'html-scene:joy.firstparty.holo-badge',
        kind: 'other',
        displayName: 'Holo badge',
      },
    } as const;
    expect(await deriveMissingMedia(virtual, cacheWith([]))).toEqual([]);
  });

  it('reads the cache for every asset at once, and keeps the order of the project assets', async () => {
    const ids = ['asset-a', 'asset-b', 'asset-c', 'asset-d'];
    const assets = Object.fromEntries(
      await Promise.all(ids.map(async (id) => [id, await recordOf(id, encode(id))] as const)),
    );
    let inFlight = 0;
    let peak = 0;
    const cache: RelinkCache = {
      async get(assetId) {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        // The first asset answers last, so a result built in answer order would be reordered.
        await new Promise((resolve) => setTimeout(resolve, assetId === 'asset-a' ? 20 : 1));
        inFlight -= 1;
        return undefined;
      },
      async put() {},
    };
    const missing = await deriveMissingMedia(assets, cache);
    expect(peak).toBe(ids.length);
    expect(missing.map((entry) => entry.assetId)).toEqual(ids);
  });

  it('lists nothing when the cache cannot be read, instead of every asset (OPFS unavailable)', async () => {
    const assets = {
      'asset-a': await recordOf('asset-a', encode('a')),
      'asset-b': await recordOf('asset-b', encode('b')),
    };
    const unreadable: RelinkCache = {
      isAvailable: () => false,
      async get() {
        return undefined;
      },
      async put() {},
    };
    expect(await deriveMissingMedia(assets, unreadable)).toEqual([]);
    // A cache that is readable and empty still lists the assets.
    const readable: RelinkCache = { ...unreadable, isAvailable: () => true };
    expect(await deriveMissingMedia(assets, readable)).toHaveLength(2);
  });

  it('still flags a real file that is not cached, next to the virtual ones', async () => {
    const assets = {
      'asset-intro': await recordOf('asset-intro', encode('intro'), 'video'),
      'showcase-text-asset': { id: 'showcase-text-asset', kind: 'other', displayName: 'Text' },
    } as const;
    const missing = await deriveMissingMedia(assets, cacheWith([]));
    expect(missing.map((entry) => entry.assetId)).toEqual(['asset-intro']);
  });
});

describe('matchReplacementFiles', () => {
  it('matches each file to the missing asset with the same hash and size', async () => {
    const one = await recordOf('asset-1', encode('first clip'));
    const two = await recordOf('asset-2', encode('second'));
    const result = await matchReplacementFiles(
      [
        { assetId: 'asset-1', record: one },
        { assetId: 'asset-2', record: two },
      ],
      [
        { file: new Blob([encode('second')]), fileName: 'b.mp4' },
        { file: new Blob([encode('first clip')]), fileName: 'a.mp4' },
      ],
    );
    expect(result.matches.map((match) => [match.assetId, match.fileName])).toEqual([
      ['asset-2', 'b.mp4'],
      ['asset-1', 'a.mp4'],
    ]);
    expect(result.unmatchedFileNames).toEqual([]);
    expect(result.unresolvedAssetIds).toEqual([]);
  });

  it('reports files that match nothing and assets that no file satisfies', async () => {
    const one = await recordOf('asset-1', encode('first clip'));
    const result = await matchReplacementFiles(
      [{ assetId: 'asset-1', record: one }],
      [{ file: new Blob([encode('wrong contents')]), fileName: 'wrong.mp4' }],
    );
    expect(result.matches).toEqual([]);
    expect(result.unmatchedFileNames).toEqual(['wrong.mp4']);
    expect(result.unresolvedAssetIds).toEqual(['asset-1']);
  });

  it('keeps unreadable candidates unmatched and continues matching later files', async () => {
    const record = await recordOf('asset-1', encode('first clip'));
    const unreadable = new Blob([encode('first clip')]);
    const readable = new Blob([encode('first clip')]);
    vi.mocked(sha256OfBlob).mockClear();
    vi.mocked(sha256OfBlob).mockRejectedValueOnce(
      new DOMException('The file cannot be read', 'NotReadableError'),
    );

    const result = await matchReplacementFiles(
      [{ assetId: 'asset-1', record }],
      [
        { file: unreadable, fileName: 'locked.mp4' },
        { file: readable, fileName: 'readable.mp4' },
      ],
    );

    expect(result.unmatchedFileNames).toEqual(['locked.mp4']);
    expect(result.matches.map((match) => match.fileName)).toEqual(['readable.mp4']);
    expect(result.unresolvedAssetIds).toEqual([]);
  });

  it('returns the matched missing entry with the file match', async () => {
    const record = await recordOf('asset-1', encode('first clip'));
    const entry = { assetId: 'asset-1', record };
    const result = await matchReplacementFiles(
      [entry],
      [{ file: new Blob([encode('first clip')]), fileName: 'first.mp4' }],
    );

    expect(result.matches[0]?.entry).toBe(entry);
  });

  it('hashes each chosen file once, whatever the number of missing assets, and never as one whole buffer', async () => {
    // Same-length contents, so every pair passes the size check and used to be hashed again.
    const wanted = ['aaaa', 'bbbb', 'cccc', 'dddd'];
    const missing = await Promise.all(
      wanted.map(async (text, index) => ({
        assetId: `asset-${index}`,
        record: await recordOf(`asset-${index}`, encode(text)),
      })),
    );
    const chosen = ['dddd', 'x111', 'aaaa', 'x222', 'x333', 'x444'].map((text, index) => ({
      file: new Blob([encode(text)]),
      fileName: `file-${index}.mp4`,
    }));
    vi.mocked(sha256OfBlob).mockClear();
    const wholeBuffer = vi.spyOn(crypto.subtle, 'digest');
    try {
      const result = await matchReplacementFiles(missing, chosen);
      expect(sha256OfBlob).toHaveBeenCalledTimes(chosen.length);
      expect(wholeBuffer).not.toHaveBeenCalled();
      expect(result.matches.map((match) => [match.assetId, match.fileName])).toEqual([
        ['asset-3', 'file-0.mp4'],
        ['asset-0', 'file-2.mp4'],
      ]);
      expect(result.unmatchedFileNames).toEqual([
        'file-1.mp4',
        'file-3.mp4',
        'file-4.mp4',
        'file-5.mp4',
      ]);
      expect(result.unresolvedAssetIds).toEqual(['asset-1', 'asset-2']);
    } finally {
      wholeBuffer.mockRestore();
    }
  });

  it('does not hash a file whose size matches no missing asset', async () => {
    const one = await recordOf('asset-1', encode('first clip'));
    vi.mocked(sha256OfBlob).mockClear();
    const result = await matchReplacementFiles(
      [{ assetId: 'asset-1', record: one }],
      [{ file: new Blob([encode('a much longer file than the record')]), fileName: 'long.mp4' }],
    );
    expect(sha256OfBlob).not.toHaveBeenCalled();
    expect(result.unmatchedFileNames).toEqual(['long.mp4']);
  });

  it('matches a record whose recorded hash is written in uppercase hex', async () => {
    const bytes = encode('first clip');
    const lower = await recordOf('asset-1', bytes);
    const record = { ...lower, sha256: lower.sha256!.toUpperCase() };
    const result = await matchReplacementFiles(
      [{ assetId: 'asset-1', record }],
      [{ file: new Blob([bytes]), fileName: 'a.mp4' }],
    );
    expect(result.matches.map((match) => match.assetId)).toEqual(['asset-1']);
  });

  it('never matches a record without a recorded checksum', async () => {
    const bytes = encode('first clip');
    const record: AssetRecordV1 = { id: 'asset-1', kind: 'video', displayName: 'a.mp4' };
    const result = await matchReplacementFiles(
      [{ assetId: 'asset-1', record }],
      [{ file: new Blob([bytes]), fileName: 'a.mp4' }],
    );
    expect(result.matches).toEqual([]);
    expect(result.unresolvedAssetIds).toEqual(['asset-1']);
  });

  it('assigns a file to at most one asset, even when two assets share a hash', async () => {
    const shared = encode('same bytes');
    const first = await recordOf('asset-1', shared);
    const second = await recordOf('asset-2', shared);
    const result = await matchReplacementFiles(
      [
        { assetId: 'asset-1', record: first },
        { assetId: 'asset-2', record: second },
      ],
      [{ file: new Blob([shared]), fileName: 'only.mp4' }],
    );
    expect(result.matches.map((match) => match.assetId)).toEqual(['asset-1']);
    expect(result.unresolvedAssetIds).toEqual(['asset-2']);
  });
});

describe('missing clips on the timeline (T-R03)', () => {
  const entryFor = (assetId: string, displayName: string) => ({
    assetId,
    record: {
      id: assetId,
      kind: 'video' as const,
      displayName,
      sha256: 'a'.repeat(64),
      bytes: 4,
      descriptor: { mimeType: 'video/mp4' },
    },
  });

  it('marks exactly the clip whose file is missing, using the document and the cache list', async () => {
    const project = withClips(emptySpikeProject({ trackCount: 1 }), 'track-0', [
      makeVideoClip('clip-present', 0, SECOND_US, { assetId: 'asset-present' }),
      makeVideoClip('clip-missing', SECOND_US, SECOND_US, { assetId: 'asset-missing' }),
    ]);
    const assets = {
      'asset-present': await recordOf('asset-present', encode('present')),
      'asset-missing': await recordOf('asset-missing', encode('missing')),
    };
    const missingIds = missingAssetIdSet(
      await deriveMissingMedia(
        assets,
        cacheWith(['asset-present'], { 'asset-present': encode('present') }),
      ),
    );
    const marked = Object.values(project.compositions)
      .flatMap((composition) => composition.tracks.flatMap((track) => track.clips))
      .filter((clip) => isClipMissing(clip, missingIds))
      .map((clip) => clip.id);
    expect(marked).toEqual(['clip-missing']);
  });

  it('finds the missing video clip the monitor cannot draw at the playhead, and nothing otherwise', () => {
    const project = withClips(emptySpikeProject({ trackCount: 1 }), 'track-0', [
      makeVideoClip('clip-present', 0, SECOND_US, { assetId: 'asset-present' }),
      makeVideoClip('clip-missing', SECOND_US, SECOND_US, { assetId: 'asset-missing' }),
    ]);
    const lookup = createMissingClipLookup(
      project,
      missingAssetIdSet([entryFor('asset-missing', 'take-2.mov')]),
    );

    expect(lookup(SECOND_US + 10)).toBe('asset-missing');
    expect(lookup(10)).toBeUndefined();
    expect(lookup(2 * SECOND_US)).toBeUndefined();
    expect(createMissingClipLookup(project, new Set())(SECOND_US + 10)).toBeUndefined();
  });

  it('identifies offline cached clips by their current playback source and timing', () => {
    const project = withClips(emptySpikeProject({ trackCount: 1 }), 'track-0', [
      makeVideoClip('clip-relinked', 0, SECOND_US, { assetId: 'asset-missing' }),
      makeVideoClip('clip-moved', 2 * SECOND_US, SECOND_US, { assetId: 'asset-original' }),
    ]);
    expect(
      missingPreviewClips(project, new Set(['asset-missing']), {
        'clip-relinked': 'asset-replacement',
        'clip-moved': 'asset-missing',
      }),
    ).toEqual([
      { id: 'clip-moved', assetId: 'asset-missing', startUs: 2 * SECOND_US, durationUs: SECOND_US },
    ]);
  });

  it('flattens the root timeline once per project, so a playhead tick only scans the missing clips', () => {
    const project = withClips(emptySpikeProject({ trackCount: 1 }), 'track-0', [
      makeVideoClip('clip-present', 0, SECOND_US, { assetId: 'asset-present' }),
      makeVideoClip('clip-missing', SECOND_US, SECOND_US, { assetId: 'asset-missing' }),
    ]);
    const missingIds = missingAssetIdSet([entryFor('asset-missing', 'take-2.mov')]);
    vi.mocked(flattenRootTimelineVideoClips).mockClear();

    const lookup = createMissingClipLookup(project, missingIds);
    const found = [0, 10, SECOND_US, SECOND_US + 10, SECOND_US + 999, 2 * SECOND_US].map((timeUs) =>
      lookup(timeUs),
    );

    expect(found).toEqual([
      undefined,
      undefined,
      'asset-missing',
      'asset-missing',
      'asset-missing',
      undefined,
    ]);
    expect(flattenRootTimelineVideoClips).toHaveBeenCalledTimes(1);
  });
});

it('refuses batch matching after its explicit cancellation signal', async () => {
  const cancellation = new AbortController();
  cancellation.abort();
  await expect(
    matchReplacementFiles(
      [],
      [{ file: new Blob(['source']), fileName: 'source.wav' }],
      cancellation.signal,
    ),
  ).rejects.toMatchObject({ name: 'AbortError' });
});
