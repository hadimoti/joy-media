import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProjectMediaResolver } from './project-media-resolver.js';
import {
  createEmptyEditorProject,
  createSpeedCurvePlacement,
  resolveSpeedCurveEdit,
  type AssetRecordV1,
  type JoyProjectV1,
  type SpikeProject,
} from '@joy-media/project-schema';
import { EditorSession } from './editor-session.js';
import { applyTransaction, type CommandTransaction } from '@joy-media/commands';
import {
  emptySpikeProject,
  makeCompositionClip,
  makeVideoClip,
  SECOND_US,
  withClips,
} from '@joy-media/test-fixtures';
import { createMissingMediaHost, type MissingMediaSession } from './missing-media-host.js';
import { missingExportClips } from './export-missing-media.js';
import { describeMedia } from './media-import.js';
import type { RelinkCache } from './media-relink.js';
import type { OriginalAssetDescriptor } from './opfs-original-asset-cache.js';

const encode = (text: string): Uint8Array<ArrayBuffer> =>
  new Uint8Array(new TextEncoder().encode(text));

vi.mock('./media-import.js', () => ({ describeMedia: vi.fn() }));

beforeEach(() => {
  vi.mocked(describeMedia).mockImplementation(async (_file, _kind, mimeType) => ({
    mimeType,
    durationUs: 8 * SECOND_US,
  }));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const replacementFile = (bytes = encode('a different file'), mimeType = 'video/mp4'): File =>
  new File([bytes], 'replacement', { type: mimeType });

async function sha256(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', await new Blob([bytes]).arrayBuffer());
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function recordFor(id: string, bytes: Uint8Array<ArrayBuffer>): Promise<AssetRecordV1> {
  return {
    id,
    kind: 'video',
    displayName: `${id}.mp4`,
    sha256: await sha256(bytes),
    bytes: bytes.byteLength,
    descriptor: { mimeType: 'video/mp4' },
  };
}

/**
 * A cache holding the given ids. A file put into it is returned as written; a pre-filled id holds
 * its bytes from `contents`, or `cached`.
 */
function memoryCache(
  cached: readonly string[],
  contents: Readonly<Record<string, Uint8Array<ArrayBuffer>>> = {},
): RelinkCache & {
  readonly stored: Set<string>;
  readonly removed: string[];
  remove(assetId: string): Promise<void>;
} {
  const stored = new Set(cached);
  const written = new Map<string, Blob>();
  const removed: string[] = [];
  return {
    stored,
    removed,
    async get(assetId) {
      if (!stored.has(assetId)) return undefined;
      return written.get(assetId) ?? new Blob([contents[assetId] ?? 'cached']);
    },
    async put(descriptor: OriginalAssetDescriptor, file: Blob) {
      stored.add(descriptor.assetId);
      written.set(descriptor.assetId, file);
    },
    async remove(assetId) {
      removed.push(assetId);
      stored.delete(assetId);
      written.delete(assetId);
    },
  };
}

/**
 * A session that really applies timeline transactions, keeps the visual asset map, and keeps a
 * linear history like the editor's: a dispatch adds an entry and drops every redo entry; undo and
 * redo move the cursor and swap the document and timeline between the two states of an entry.
 */
function fakeSession(
  timeline: SpikeProject,
  assets: Record<string, AssetRecordV1>,
): MissingMediaSession & {
  readonly state: { timeline: SpikeProject; visual: JoyProjectV1; dispatches: string[] };
  undo(): void;
  redo(): void;
  /** An unrelated edit: a new history entry, which discards every redo entry. */
  unrelatedEdit(): void;
  failNextDispatch(): void;
} {
  const state = {
    timeline,
    visual: { assets } as unknown as JoyProjectV1,
    dispatches: [] as string[],
  };
  const entries: {
    sequence: number;
    before: { timeline: SpikeProject; visual: JoyProjectV1 };
    after: { timeline: SpikeProject; visual: JoyProjectV1 };
  }[] = [];
  let cursor = 0; // entries[0..cursor) are applied; the rest are redoable
  let sequence = 0;
  let failing = false;
  const push = (next: { timeline: SpikeProject; visual: JoyProjectV1 }): void => {
    entries.length = cursor;
    entries.push({
      sequence: ++sequence,
      before: { timeline: state.timeline, visual: state.visual },
      after: next,
    });
    cursor = entries.length;
    state.timeline = next.timeline;
    state.visual = next.visual;
  };
  return {
    state,
    get timelineProject() {
      return state.timeline;
    },
    get visualProject() {
      return state.visual;
    },
    get historyEntries() {
      return entries.map((entry) => ({ sequence: entry.sequence }));
    },
    get historyCursorSequence() {
      return cursor === 0 ? 0 : entries[cursor - 1]!.sequence;
    },
    dispatchCompound(label, parts) {
      if (failing) {
        failing = false;
        throw new Error('persistence failed');
      }
      state.dispatches.push(label);
      push({
        visual: parts.document ?? state.visual,
        timeline:
          parts.timeline === undefined
            ? state.timeline
            : applyTransaction(state.timeline, parts.timeline as CommandTransaction).project,
      });
    },
    undo() {
      const entry = entries[--cursor]!;
      state.timeline = entry.before.timeline;
      state.visual = entry.before.visual;
    },
    redo() {
      const entry = entries[cursor++]!;
      state.timeline = entry.after.timeline;
      state.visual = entry.after.visual;
    },
    unrelatedEdit() {
      push({ timeline: state.timeline, visual: { ...state.visual } });
    },
    failNextDispatch() {
      failing = true;
    },
  };
}

describe('missing media host', () => {
  it('does not claim success when the project closes during native restore', async () => {
    const bytes = encode('pending native bridge');
    const record = await recordFor('asset-1', bytes);
    const timeline = withClips(emptySpikeProject({ trackCount: 1 }), 'track-0', [
      makeVideoClip('clip-1', 0, SECOND_US, { assetId: 'asset-1' }),
    ]);
    const cache = memoryCache([]);
    let release!: () => void;
    let started!: () => void;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const host = createMissingMediaHost(
      fakeSession(timeline, { 'asset-1': record }),
      async () => cache,
      undefined,
      {
        restoreNative: async () => {
          started();
          await pending;
          return { ok: true };
        },
      },
    );
    const [entry] = await host.list();
    const relink = host.relink(entry!, new Blob([bytes]));
    await entered;
    host.retire();
    release();
    expect(await relink).toEqual({ ok: false, reason: 'stale-kept' });
    expect(cache.stored.size).toBe(0);
  });
  it('reports a rejected native bridge restore as a failure', async () => {
    const bytes = encode('native bridge');
    const record = await recordFor('asset-1', bytes);
    const timeline = withClips(emptySpikeProject({ trackCount: 1 }), 'track-0', [
      makeVideoClip('clip-1', 0, SECOND_US, { assetId: 'asset-1' }),
    ]);
    const cache = memoryCache([]);
    const host = createMissingMediaHost(
      fakeSession(timeline, { 'asset-1': record }),
      async () => cache,
      undefined,
      {
        restoreNative: async () => {
          throw new Error('IPC request failed');
        },
      },
    );
    const [entry] = await host.list();
    expect(await host.relink(entry!, new Blob([bytes]))).toEqual({
      ok: false,
      reason: 'write-failed',
    });
  });
  it('requires native restore to succeed before reporting an exact relink successful', async () => {
    const bytes = encode('native original');
    const record = await recordFor('asset-1', bytes);
    const timeline = withClips(emptySpikeProject({ trackCount: 1 }), 'track-0', [
      makeVideoClip('clip-1', 0, SECOND_US, { assetId: 'asset-1' }),
    ]);
    const cache = memoryCache([]);
    const guarded = {
      ...cache,
      supportsGuardedWrite: () => true,
      putIfAbsent: async (descriptor: OriginalAssetDescriptor, file: Blob) => {
        await cache.put(descriptor, file);
        return true;
      },
    };
    const restore = vi.fn(async () => ({ ok: false as const, reason: 'write-failed' as const }));
    const host = createMissingMediaHost(
      fakeSession(timeline, { 'asset-1': record }),
      async () => guarded,
      undefined,
      { restoreNative: restore },
    );
    const [entry] = await host.list();
    expect(await host.relink(entry!, new Blob([encode('wrong contents')]))).toMatchObject({
      ok: false,
    });
    expect(restore).not.toHaveBeenCalled();
    expect(await host.relink(entry!, new Blob([bytes]))).toEqual({
      ok: false,
      reason: 'write-failed',
    });
    expect(restore).toHaveBeenCalledTimes(1);
  });
  it('refreshes an already resolved desktop source after an exact relink', async () => {
    vi.stubGlobal('window', { joyDesktop: {} });
    const bytes = encode('restored clip');
    const id = `joylib-${await sha256(bytes)}`;
    const record = await recordFor(id, bytes);
    const timeline = withClips(emptySpikeProject({ trackCount: 1 }), 'track-0', [
      makeVideoClip('clip-1', 0, SECOND_US, { assetId: id }),
    ]);
    const session = fakeSession(timeline, { [id]: record });
    const cache = memoryCache([]);
    const guardedCache = {
      ...cache,
      supportsGuardedWrite: () => true,
      putIfAbsent: async (
        descriptor: OriginalAssetDescriptor,
        file: Blob,
        options?: { stillWanted?: () => boolean },
      ) => {
        if (cache.stored.has(descriptor.assetId) || options?.stillWanted?.() === false)
          return false;
        await cache.put(descriptor, file);
        return true;
      },
    };
    const resolver = new ProjectMediaResolver({
      projectId: 'project-1',
      project: session.visualProject,
      controlPlaneReady: false,
      client: { assets: async () => [] },
      originalCache: guardedCache,
    });
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:restored');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    try {
      expect((await resolver.resolve(id)).source).toBe('desktop');
      const host = createMissingMediaHost(session, async () => guardedCache, undefined, {
        onExactRelink: () => resolver.clear(),
      });
      const [entry] = await host.list();
      expect(await host.relink(entry!, new Blob([bytes]))).toEqual({ ok: true });
      expect(await resolver.resolve(id)).toMatchObject({ source: 'opfs', url: 'blob:restored' });
    } finally {
      resolver.clear();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });
  it('keeps the export missing-media list on the frozen project while a catalog read waits', async () => {
    const asset = await recordFor('frozen-missing', encode('not cached'));
    const timeline = withClips(emptySpikeProject({ trackCount: 1 }), 'track-0', [
      makeVideoClip('frozen-clip', 0, SECOND_US, { assetId: 'frozen-missing' }),
    ]);
    const session = fakeSession(timeline, { 'frozen-missing': asset });
    const frozenVisual = structuredClone(session.visualProject);
    const frozenTimeline = structuredClone(session.timelineProject);
    let releaseCatalog!: () => void;
    const catalog = new Promise<void>((resolve) => {
      releaseCatalog = resolve;
    });
    const host = createMissingMediaHost(session, async () => memoryCache([]), undefined, {
      snapshot: { visualProject: frozenVisual, timelineProject: frozenTimeline },
      catalogSnapshot: async () => {
        await catalog;
        return undefined;
      },
    });
    const pending = host.list();
    session.state.timeline = emptySpikeProject({ trackCount: 1 });
    session.state.visual = { ...session.state.visual, assets: {} };
    releaseCatalog();
    const entries = await pending;
    expect(entries.map((entry) => entry.assetId)).toEqual(['frozen-missing']);
    expect(
      missingExportClips(frozenTimeline, entries, {}, frozenVisual).map((clip) => clip.clipId),
    ).toEqual(['frozen-clip']);
    const live = createMissingMediaHost(session, async () => memoryCache([]));
    expect(await live.list()).toEqual([]);
    expect(session.state.dispatches).toEqual([]);
  });

  it('lists only assets a clip still references and that have no cached original', async () => {
    const used = await recordFor('asset-used', encode('used'));
    const unused = await recordFor('asset-unused', encode('unused'));
    const cached = await recordFor('asset-cached', encode('cached'));
    const timeline = withClips(emptySpikeProject({ trackCount: 1 }), 'track-0', [
      makeVideoClip('clip-1', 0, SECOND_US, { assetId: 'asset-used' }),
      makeVideoClip('clip-2', SECOND_US, SECOND_US, { assetId: 'asset-cached' }),
    ]);
    const session = fakeSession(timeline, {
      'asset-used': used,
      'asset-unused': unused,
      'asset-cached': cached,
    });
    const host = createMissingMediaHost(session, async () => memoryCache(['asset-cached']));
    expect((await host.list()).map((entry) => entry.assetId)).toEqual(['asset-used']);
  });

  it('lists only enabled, root-reachable clips, including nested compositions and configured audio sources', async () => {
    const nested = await recordFor('asset-nested', encode('nested'));
    const disabled = await recordFor('asset-disabled', encode('disabled'));
    const orphan = await recordFor('asset-orphan', encode('orphan'));
    const audio = await recordFor('asset-audio', encode('audio'));
    const childBase = emptySpikeProject({ durationUs: 4 * SECOND_US, trackCount: 1 });
    const childProject = {
      ...childBase,
      id: 'child-project',
      rootCompositionId: 'child',
      compositions: { child: { ...childBase.compositions.root!, id: 'child' } },
    };
    const child = withClips(childProject, 'track-0', [
      makeVideoClip('nested-clip', 0, 4 * SECOND_US, { assetId: 'asset-nested' }),
    ]).compositions.child!;
    const orphanProject = {
      ...childProject,
      id: 'orphan-project',
      rootCompositionId: 'orphan',
      compositions: { orphan: { ...childBase.compositions.root!, id: 'orphan' } },
    };
    const orphanComposition = withClips(orphanProject, 'track-0', [
      makeVideoClip('orphan-clip', 0, SECOND_US, { assetId: 'asset-orphan' }),
    ]).compositions.orphan!;
    const base = emptySpikeProject({ durationUs: 10 * SECOND_US, trackCount: 2 });
    const withCompound = withClips(base, 'track-0', [
      makeCompositionClip('compound', 0, 4 * SECOND_US, 'child'),
    ]);
    const withDisabledClip = withClips(withCompound, 'track-1', [
      makeVideoClip('disabled-clip', 0, SECOND_US, { assetId: 'asset-disabled' }),
    ]);
    const root = withDisabledClip.compositions[withDisabledClip.rootCompositionId]!;
    const timeline = {
      ...withDisabledClip,
      compositions: {
        ...withDisabledClip.compositions,
        [root.id]: {
          ...root,
          tracks: root.tracks.map((track) =>
            track.id === 'track-1' ? { ...track, enabled: false } : track,
          ),
        },
        child,
        orphan: orphanComposition,
      },
    };
    const session = fakeSession(timeline, {
      'asset-nested': nested,
      'asset-disabled': disabled,
      'asset-orphan': orphan,
      'asset-audio': audio,
    });
    session.state.visual = {
      ...session.state.visual,
      audio: {
        clips: {
          'nested-clip': {
            sourceAssetId: 'asset-audio',
            gain: 1,
            pan: 0,
            mute: false,
            solo: false,
          },
        },
        buses: [],
        effects: [],
      },
    };
    const host = createMissingMediaHost(session, async () => memoryCache([]));

    expect((await host.list()).map((entry) => entry.assetId).sort()).toEqual([
      'asset-audio',
      'asset-nested',
    ]);
  });

  it('waits for the sample media copy: a sample asset is never listed as missing, even briefly (T-R01)', async () => {
    const bytes = encode('sample intro');
    const record = await recordFor('asset-intro', bytes);
    const timeline = withClips(emptySpikeProject({ trackCount: 1 }), 'track-0', [
      makeVideoClip('clip-1', 0, SECOND_US, { assetId: 'asset-intro' }),
    ]);
    const session = fakeSession(timeline, { 'asset-intro': record });
    const cache = memoryCache([]);
    let finishCopy: () => void = () => undefined;
    const copy = new Promise<void>((resolve) => {
      finishCopy = resolve;
    });
    const host = createMissingMediaHost(session, async () => cache, copy);

    const listing = host.list().then(() => 'listed');
    const early = await Promise.race([
      listing,
      new Promise((resolve) => setTimeout(() => resolve('waiting'), 0)),
    ]);
    expect(early).toBe('waiting');

    // The copy writes the original and settles; only then does the list run.
    await cache.put(
      {
        assetId: 'asset-intro',
        sha256: record.sha256!,
        bytes: bytes.byteLength,
        mimeType: 'video/mp4',
      },
      new Blob([bytes]),
    );
    finishCopy();
    expect(await host.list()).toEqual([]);
  });

  // A guarded relink needs a lock and a staged commit (see media-identity-recovery for the real cache).
  it('refuses an exact match on a cache that cannot write conditionally and atomically', async () => {
    const bytes = encode('exact clip');
    const record = await recordFor('asset-1', bytes);
    const timeline = withClips(emptySpikeProject({ trackCount: 1 }), 'track-0', [
      makeVideoClip('clip-1', 0, SECOND_US, { assetId: 'asset-1' }),
    ]);
    const cache = memoryCache([]);
    const session = fakeSession(timeline, { 'asset-1': record });
    const host = createMissingMediaHost(session, async () => cache);
    const [entry] = await host.list();
    expect(await host.relink(entry!, new Blob([bytes]))).toEqual({
      ok: false,
      reason: 'no-atomic-write',
    });
    expect(cache.stored.has('asset-1')).toBe(false);
    expect(await host.list()).toHaveLength(1);
  });

  it('refuses a mismatched file and leaves the cache untouched', async () => {
    const record = await recordFor('asset-1', encode('exact clip'));
    const timeline = withClips(emptySpikeProject({ trackCount: 1 }), 'track-0', [
      makeVideoClip('clip-1', 0, SECOND_US, { assetId: 'asset-1' }),
    ]);
    const cache = memoryCache([]);
    const host = createMissingMediaHost(
      fakeSession(timeline, { 'asset-1': record }),
      async () => cache,
    );
    const [entry] = await host.list();
    expect(await host.relink(entry!, new Blob([encode('other clip')]))).toEqual({
      ok: false,
      reason: 'hash-mismatch',
    });
    expect(cache.stored.size).toBe(0);
  });

  it.each(['browser cache', 'saved folder'] as const)(
    'refuses a fitting replacement for a live authored speed source before writing to %s',
    async (storageRoute) => {
      const originalBytes = encode('authored speed original');
      const original = {
        ...(await recordFor('curve-source', originalBytes)),
        descriptor: { mimeType: 'video/mp4', durationUs: 5 * SECOND_US },
      };
      const initial = createEmptyEditorProject({
        projectId: 'native-project-id',
        title: 'Speed source review',
        now: '2026-12-01T00:00:00Z',
        width: 320,
        height: 180,
        fps: 30,
      });
      const placement = createSpeedCurvePlacement(
        {
          version: 1,
          preservePitch: false,
          points: [
            { at: 0, speed: 1, easing: 'hold' },
            { at: 1, speed: 1, easing: 'hold' },
          ],
        },
        { startUs: 0, endUs: SECOND_US, mediaDurationUs: 5 * SECOND_US, direction: 'forward' },
        SECOND_US,
      );
      const sourceFrameRate = { num: 30, den: 1 };
      const compiled = resolveSpeedCurveEdit(placement, { sourceFrameRate });
      if (!compiled.ok) throw new Error(compiled.reason);
      const clip = makeVideoClip('authored-clip', 0, SECOND_US, {
        assetId: original.id,
        sourceInUs: compiled.remap.keyframes[0]!.sourceTimeUs,
        timeRemap: compiled.remap,
        speedCurve: {
          version: 1,
          placement: compiled.placement,
          effectiveSpeedScale: compiled.effectiveSpeedScale,
          pitchMode: 'follow-rate',
          assetId: original.id,
          kind: 'video',
          sha256: original.sha256!,
          bytes: original.bytes!,
          sourceFrameRate,
        },
      });
      const timeline = withClips(initial.timeline, 'track-0', [clip]);
      const values = new Map<string, string>();
      const storage = {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: vi.fn((key: string, value: string) => void values.set(key, value)),
      };
      const session = new EditorSession(storage, timeline, {
        ...initial.visual,
        assets: { [original.id]: original },
      });
      const cache = memoryCache([]);
      const put = vi.spyOn(cache, 'put');
      const preview = 'desktop.media.project.folder.preview';
      const restore = 'desktop.media.project.folder.restore-original';
      const replace = 'desktop.media.project.folder.import-replacement';
      const invoke = vi.fn(async (channel: string, payload: Record<string, unknown>) => {
        if (channel === restore) return { kind: 'restored', revision: 'revision-1' };
        if (channel === replace)
          return {
            kind: 'imported',
            revision: 'revision-1',
            replacementId: payload.replacementId,
            sha256: payload.sha256,
            bytes: payload.bytes,
          };
        return {
          kind: 'missing',
          revision: 'revision-1',
          sha256: original.sha256,
          bytes: original.bytes,
          mimeType: 'video/mp4',
        };
      });
      if (storageRoute === 'saved folder')
        vi.stubGlobal('window', {
          location: { origin: 'joy-media-app://renderer' },
          joyDesktop: { channels: [preview, restore, replace], invoke },
        });
      const host = createMissingMediaHost(session, async () => cache);
      const [entry] = await host.list();
      expect(entry).toBeDefined();
      if (storageRoute === 'saved folder')
        expect(entry!.folderExactRestoreRevision).toBe('revision-1');

      const before = {
        revision: session.projectRevisionId,
        visual: session.visualProject,
        timeline: session.timelineProject,
        history: session.historyEntries,
        journal: [...values],
      };
      storage.setItem.mockClear();
      vi.mocked(describeMedia).mockClear();
      const different = replacementFile();
      const readDifferent = vi.spyOn(different, 'arrayBuffer');
      expect(await host.useDifferentFile(entry!, different)).toEqual({
        ok: false,
        reason: 'authored-speed-source',
      });
      expect(vi.mocked(describeMedia)).not.toHaveBeenCalled();
      expect(readDifferent).not.toHaveBeenCalled();
      expect(put).not.toHaveBeenCalled();
      expect(invoke.mock.calls.some(([channel]) => channel === replace)).toBe(false);

      if (storageRoute === 'saved folder') {
        expect(await host.relink(entry!, replacementFile(originalBytes))).toEqual({ ok: true });
        expect(invoke.mock.calls.some(([channel]) => channel === restore)).toBe(true);
      }
      expect(session.projectRevisionId).toBe(before.revision);
      expect(session.visualProject).toBe(before.visual);
      expect(session.timelineProject).toBe(before.timeline);
      expect(session.historyEntries).toEqual(before.history);
      expect([...values]).toEqual(before.journal);
      expect(storage.setItem).not.toHaveBeenCalled();
      expect(cache.stored.size).toBe(0);
    },
  );

  it('use-different-file adds a replacement asset, repoints the clips, and keeps the original intact', async () => {
    const originalBytes = encode('original clip');
    const original = await recordFor('asset-1', originalBytes);
    const timeline = withClips(emptySpikeProject({ trackCount: 1 }), 'track-0', [
      makeVideoClip('clip-1', 0, SECOND_US, { assetId: 'asset-1' }),
      makeVideoClip('clip-2', SECOND_US, SECOND_US, { assetId: 'asset-1' }),
    ]);
    const cache = memoryCache([]);
    const session = fakeSession(timeline, { 'asset-1': original });
    const host = createMissingMediaHost(session, async () => cache);
    const [entry] = await host.list();
    const replacement = encode('a different file');
    const outcome = await host.useDifferentFile(entry!, replacementFile(replacement));
    expect(outcome).toMatchObject({ ok: true, clipCount: 2 });
    const replacementId = (outcome as { replacementId: string }).replacementId;

    const clips = session.state.timeline.compositions['root']!.tracks[0]!.clips;
    expect(clips.map((clip) => clip.kind === 'video' && clip.assetId)).toEqual([
      replacementId,
      replacementId,
    ]);
    expect(session.state.visual.assets[replacementId]).toMatchObject({
      sha256: await sha256(replacement),
      bytes: replacement.byteLength,
      descriptor: { mimeType: 'video/mp4', durationUs: 8 * SECOND_US },
    });
    expect(session.state.visual.assets['asset-1']).toEqual(original);
    expect(cache.stored.has(replacementId)).toBe(true);
    expect(cache.stored.has('asset-1')).toBe(false);
    // Nothing references the original now, so it leaves the missing list.
    expect(await host.list()).toEqual([]);
  });

  it('rejects short or unprobed different media before a browser cache write or dispatch', async () => {
    const original = {
      ...(await recordFor('asset-1', encode('original clip'))),
      descriptor: { mimeType: 'video/mp4', durationUs: 5 * SECOND_US },
    };
    const timeline = withClips(emptySpikeProject({ trackCount: 1 }), 'track-0', [
      makeVideoClip('clip-1', 0, SECOND_US, {
        assetId: 'asset-1',
        sourceInUs: SECOND_US,
        playbackRate: 0.5,
      }),
    ]);
    const cache = memoryCache([]);
    const put = vi.spyOn(cache, 'put');
    const session = fakeSession(timeline, { 'asset-1': original });
    const host = createMissingMediaHost(session, async () => cache);
    const [entry] = await host.list();

    // Last sampled source microsecond is 1,500,000, so a duration of 1,500,000 is short.
    vi.mocked(describeMedia).mockResolvedValueOnce({
      mimeType: 'video/mp4',
      durationUs: 1_500_000,
    });
    expect(await host.useDifferentFile(entry!, replacementFile())).toEqual({
      ok: false,
      reason: 'source-boundary',
    });
    expect(
      await host.useDifferentFile(entry!, new Blob(['unprobed'], { type: 'video/mp4' })),
    ).toEqual({
      ok: false,
      reason: 'source-boundary',
    });
    expect(put).not.toHaveBeenCalled();
    expect(session.state.dispatches).toEqual([]);

    vi.mocked(describeMedia).mockResolvedValueOnce({
      mimeType: 'video/mp4',
      durationUs: 1_500_001,
    });
    expect(await host.useDifferentFile(entry!, replacementFile())).toMatchObject({ ok: true });
    expect(put).toHaveBeenCalledOnce();
  });

  it('removes a browser copy if a same-id source window grows during the write', async () => {
    const original = await recordFor('asset-1', encode('original clip'));
    const clip = makeVideoClip('clip-1', 0, SECOND_US, { assetId: 'asset-1', sourceInUs: 0 });
    const timeline = withClips(emptySpikeProject({ trackCount: 1 }), 'track-0', [clip]);
    const session = fakeSession(timeline, { 'asset-1': original });
    const cache = memoryCache([]);
    const put = cache.put.bind(cache);
    cache.put = async (descriptor, file) => {
      await put(descriptor, file);
      session.state.timeline = withClips(timeline, 'track-0', [
        { ...clip, sourceInUs: 8 * SECOND_US },
      ]);
    };
    const host = createMissingMediaHost(session, async () => cache);
    const [entry] = await host.list();

    expect(await host.useDifferentFile(entry!, replacementFile())).toEqual({
      ok: false,
      reason: 'stale',
    });
    expect(cache.removed).toHaveLength(1);
    expect(cache.stored.size).toBe(0);
    expect(session.state.dispatches).toEqual([]);
  });

  it('use-different-file replaces a missing configured audio source', async () => {
    const video = await recordFor('asset-video', encode('video'));
    const audioBase = await recordFor('asset-audio', encode('original voiceover'));
    const audio: AssetRecordV1 = {
      ...audioBase,
      kind: 'audio',
      displayName: 'voiceover.wav',
      descriptor: { mimeType: 'audio/wav' },
    };
    const timeline = withClips(emptySpikeProject({ trackCount: 1 }), 'track-0', [
      makeVideoClip('clip-1', 0, SECOND_US, { assetId: 'asset-video' }),
    ]);
    const session = fakeSession(timeline, { 'asset-video': video, 'asset-audio': audio });
    session.state.visual = {
      ...session.state.visual,
      audio: {
        clips: {
          'clip-1': {
            sourceAssetId: 'asset-audio',
            gain: 1,
            pan: 0,
            mute: false,
            solo: false,
          },
        },
        buses: [],
        effects: [],
      },
    };
    const cache = memoryCache(['asset-video'], { 'asset-video': encode('video') });
    const host = createMissingMediaHost(session, async () => cache);
    const [missingAudio] = await host.list();
    expect(missingAudio?.assetId).toBe('asset-audio');

    const outcome = await host.useDifferentFile(
      missingAudio!,
      replacementFile(encode('new voiceover'), 'audio/wav'),
    );
    expect(outcome).toMatchObject({ ok: true, clipCount: 1 });
    const replacementId = (outcome as { replacementId: string }).replacementId;
    expect(session.state.visual.audio?.clips['clip-1']?.sourceAssetId).toBe(replacementId);
    expect(await host.list()).toEqual([]);
  });

  it('removes a partial replacement when the cache write fails', async () => {
    const original = await recordFor('asset-1', encode('original clip'));
    const timeline = withClips(emptySpikeProject({ trackCount: 1 }), 'track-0', [
      makeVideoClip('clip-1', 0, SECOND_US, { assetId: 'asset-1' }),
    ]);
    const cache = memoryCache([]);
    const putError = new Error('cache write failed');
    const partialIds: string[] = [];
    cache.put = async (descriptor) => {
      partialIds.push(descriptor.assetId);
      cache.stored.add(descriptor.assetId);
      throw putError;
    };
    const session = fakeSession(timeline, { 'asset-1': original });
    const host = createMissingMediaHost(session, async () => cache);
    const [entry] = await host.list();

    await expect(host.useDifferentFile(entry!, replacementFile())).resolves.toEqual({
      ok: false,
      reason: 'write-failed',
    });

    expect(partialIds).toHaveLength(1);
    expect(cache.removed).toEqual(partialIds);
    expect(cache.stored.size).toBe(0);
  });

  it('reports the write failure even if removing its partial replacement also fails', async () => {
    const original = await recordFor('asset-1', encode('original clip'));
    const timeline = withClips(emptySpikeProject({ trackCount: 1 }), 'track-0', [
      makeVideoClip('clip-1', 0, SECOND_US, { assetId: 'asset-1' }),
    ]);
    const cache = memoryCache([]);
    const putError = new Error('cache write failed');
    const cleanupError = new Error('cache cleanup failed');
    cache.put = async () => {
      throw putError;
    };
    cache.remove = async (assetId) => {
      cache.removed.push(assetId);
      throw cleanupError;
    };
    const session = fakeSession(timeline, { 'asset-1': original });
    const host = createMissingMediaHost(session, async () => cache);
    const [entry] = await host.list();

    await expect(host.useDifferentFile(entry!, replacementFile())).resolves.toEqual({
      ok: false,
      reason: 'write-failed',
    });
    expect(cache.removed).toHaveLength(1);
  });

  describe('the replacement copy in the original cache is kept', () => {
    async function withReplacement() {
      const original = await recordFor('asset-1', encode('original clip'));
      const timeline = withClips(emptySpikeProject({ trackCount: 1 }), 'track-0', [
        makeVideoClip('clip-1', 0, SECOND_US, { assetId: 'asset-1' }),
      ]);
      const cache = memoryCache([]);
      const session = fakeSession(timeline, { 'asset-1': original });
      const host = createMissingMediaHost(session, async () => cache);
      const [entry] = await host.list();
      const outcome = await host.useDifferentFile(entry!, replacementFile());
      const replacementId = (outcome as { replacementId: string }).replacementId;
      return { cache, session, host, replacementId };
    }

    it('keeps the copy while the edit is applied', async () => {
      const { cache, host, replacementId } = await withReplacement();
      await host.list();
      expect(cache.stored.has(replacementId)).toBe(true);
      expect(cache.removed).toEqual([]);
    });

    it('keeps the copy after Undo, because Redo needs it, and after Redo too', async () => {
      const { cache, session, host, replacementId } = await withReplacement();
      session.undo();
      await host.list();
      expect(cache.stored.has(replacementId)).toBe(true);
      session.redo();
      await host.list();
      expect(cache.stored.has(replacementId)).toBe(true);
      expect(session.state.visual.assets[replacementId]).toBeDefined();
      expect(cache.removed).toEqual([]);
    });

    it('keeps the copy even once the undone edit can no longer be redone (another project may use it)', async () => {
      const { cache, session, host, replacementId } = await withReplacement();
      session.undo();
      session.unrelatedEdit();
      await host.list();
      await host.list();
      // One session's history cannot prove that no duplicate still names this asset id.
      expect(cache.removed).toEqual([]);
      expect(cache.stored.has(replacementId)).toBe(true);
    });

    it('keeps the copy after later edits when the edit is still in the Undo history', async () => {
      const { cache, session, host, replacementId } = await withReplacement();
      session.unrelatedEdit();
      await host.list();
      expect(cache.stored.has(replacementId)).toBe(true);
    });

    it('does not remove a copy before its edit is on the history (the write comes first)', async () => {
      const original = await recordFor('asset-1', encode('original clip'));
      const timeline = withClips(emptySpikeProject({ trackCount: 1 }), 'track-0', [
        makeVideoClip('clip-1', 0, SECOND_US, { assetId: 'asset-1' }),
      ]);
      const cache = memoryCache([]);
      const session = fakeSession(timeline, { 'asset-1': original });
      const host = createMissingMediaHost(session, async () => cache);
      const [entry] = await host.list();
      // A list that runs while the file is being written must not take it away.
      const realPut = cache.put.bind(cache);
      let listedDuringWrite: Promise<unknown> | undefined;
      cache.put = async (descriptor, file) => {
        await realPut(descriptor, file);
        listedDuringWrite = host.list();
        await listedDuringWrite;
      };
      await host.useDifferentFile(entry!, replacementFile());
      expect(cache.removed).toEqual([]);
    });

    it('removes the copy again when the edit could not be applied', async () => {
      const original = await recordFor('asset-1', encode('original clip'));
      const timeline = withClips(emptySpikeProject({ trackCount: 1 }), 'track-0', [
        makeVideoClip('clip-1', 0, SECOND_US, { assetId: 'asset-1' }),
      ]);
      const cache = memoryCache([]);
      const session = fakeSession(timeline, { 'asset-1': original });
      const host = createMissingMediaHost(session, async () => cache);
      const [entry] = await host.list();
      session.failNextDispatch();
      await expect(host.useDifferentFile(entry!, replacementFile())).rejects.toThrow(
        'persistence failed',
      );
      expect(cache.stored.size).toBe(0);
      expect(session.state.visual.assets['asset-1']).toEqual(original);
    });
  });

  it('lists nothing when the original cache cannot be read (OPFS unavailable), not every asset', async () => {
    const record = await recordFor('asset-1', encode('clip'));
    const timeline = withClips(emptySpikeProject({ trackCount: 1 }), 'track-0', [
      makeVideoClip('clip-1', 0, SECOND_US, { assetId: 'asset-1' }),
    ]);
    const unreadable: RelinkCache = {
      isAvailable: () => false,
      async get() {
        return undefined;
      },
      async put() {},
    };
    const host = createMissingMediaHost(
      fakeSession(timeline, { 'asset-1': record }),
      async () => unreadable,
    );
    expect(await host.list()).toEqual([]);
  });

  it('refuses an empty file for use-different-file without any change', async () => {
    const record = await recordFor('asset-1', encode('x'));
    const timeline = withClips(emptySpikeProject({ trackCount: 1 }), 'track-0', [
      makeVideoClip('clip-1', 0, SECOND_US, { assetId: 'asset-1' }),
    ]);
    const session = fakeSession(timeline, { 'asset-1': record });
    const cache = memoryCache([]);
    const host = createMissingMediaHost(session, async () => cache);
    const [entry] = await host.list();
    expect(await host.useDifferentFile(entry!, new Blob([]))).toEqual({
      ok: false,
      reason: 'empty-file',
    });
    expect(session.state.dispatches).toEqual([]);
    expect(cache.stored.size).toBe(0);
  });

  it('batch matching pairs files with missing assets by content and reports the rest', async () => {
    const one = encode('clip one');
    const two = encode('clip two');
    const timeline = withClips(emptySpikeProject({ trackCount: 1 }), 'track-0', [
      makeVideoClip('clip-1', 0, SECOND_US, { assetId: 'asset-1' }),
      makeVideoClip('clip-2', SECOND_US, SECOND_US, { assetId: 'asset-2' }),
    ]);
    const session = fakeSession(timeline, {
      'asset-1': await recordFor('asset-1', one),
      'asset-2': await recordFor('asset-2', two),
    });
    const host = createMissingMediaHost(session, async () => memoryCache([]));
    const result = await host.matchFiles([
      { file: new Blob([two]), fileName: 'two.mp4' },
      { file: new Blob([encode('stranger')]), fileName: 'stranger.mp4' },
    ]);
    expect(result.matches.map((match) => [match.assetId, match.fileName])).toEqual([
      ['asset-2', 'two.mp4'],
    ]);
    expect(result.unmatchedFileNames).toEqual(['stranger.mp4']);
    expect(result.unresolvedAssetIds).toEqual(['asset-1']);
  });
});
