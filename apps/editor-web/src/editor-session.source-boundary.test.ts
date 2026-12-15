import { audioStateFromProject, prepareTimelinePresentation } from './timeline-presentation.js';
import { describe, expect, it, vi } from 'vitest';
import type { CommandTransaction } from '@joy-media/commands';
import {
  buildReferenceSpikeProject,
  emptySpikeProject,
  makeVideoClip,
  withClips,
} from '@joy-media/test-fixtures';
import { INITIAL_EDITOR_PROJECT } from './editor-project.js';
import {
  EditorSession,
  editorSessionCompoundJournalKey,
  VISUAL_OBJECT_PROJECT_LOG_KEY,
} from './editor-session.js';
import { isProjectHeadBundle } from './project-head-client.js';
import { createSpeedCurvePlacement, resolveSpeedCurveEdit } from '@joy-media/project-schema';
import { writeVideoMaskSource } from './masking.js';
import {
  editableSpeedPlacement,
  prepareInspectorCurve,
  restoreInspectorConstant,
} from './inspector-speed-curve.js';
import { livePlaybackMode, shouldAdvanceReadyMediaAtEof } from './playback-operation.js';
import { sourceTimeForTransitionSample } from './transition-source-time.js';
import { trimSourceAuthority } from './timeline-trim-authority.js';

describe('EditorSession replacement source boundaries', () => {
  it('refuses unbound other-media extension while preserving safe inward trim and history', () => {
    const clip = makeVideoClip('unbound', 2_000_000, 3_000_000, { sourceInUs: 0 });
    const timeline = withClips(emptySpikeProject({ trackCount: 1 }), 'track-0', [clip]);
    const asset = { id: clip.assetId, kind: 'other' as const, displayName: 'Unmeasured' };
    const visual = { ...INITIAL_EDITOR_PROJECT, pluginData: {}, assets: { [asset.id]: asset } };
    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: vi.fn((key: string, value: string) => void values.set(key, value)),
      removeItem: vi.fn((key: string) => void values.delete(key)),
    };
    const target = { compositionId: 'root', trackId: 'track-0', clipId: clip.id };
    expect(trimSourceAuthority(visual, undefined, timeline)(target, clip)).toBe('unverified');
    const session = new EditorSession(storage, timeline, visual);
    const revision = session.projectRevisionId;
    storage.setItem.mockClear();
    const trim = (newEndUs: number): CommandTransaction => ({
      label: 'Trim',
      commands: [{ type: 'timeline.trimClipEnd', payload: { ...target, newEndUs } }],
    });
    expect(() => session.dispatchTimeline(trim(6_000_000))).toThrow(
      expect.objectContaining({ code: 'COMMAND_VALIDATION_SOURCE_BOUNDARY' }),
    );
    expect(session.projectRevisionId).toBe(revision);
    expect(session.timelineProject).toStrictEqual(timeline);
    expect(session.canUndo).toBe(false);
    expect(storage.setItem).not.toHaveBeenCalled();
    session.dispatchTimeline(trim(4_000_000));
    expect(session.timelineProject.compositions.root!.tracks[0]!.clips[0]!.durationUs).toBe(
      2_000_000,
    );
    session.undo();
    expect(session.timelineProject).toStrictEqual(timeline);
    session.redo();
    expect(session.timelineProject.compositions.root!.tracks[0]!.clips[0]!.durationUs).toBe(
      2_000_000,
    );
  });
  it.each(['timeline', 'timeline-only compound', 'companion document'] as const)(
    'rejects a shorter replacement atomically through %s',
    (route) => {
      const values = new Map<string, string>();
      const storage = {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: vi.fn((key: string, value: string) => values.set(key, value)),
        removeItem: vi.fn((key: string) => values.delete(key)),
      };
      const initialTimeline = buildReferenceSpikeProject();
      const compositionId = initialTimeline.rootCompositionId;
      const track = initialTimeline.compositions[compositionId]!.tracks[0]!;
      const clip = track.clips.find((candidate) => candidate.id === 'product');
      if (clip?.kind !== 'video') throw new Error('Expected the product video fixture');
      const sourceEndUs = (clip.sourceInUs ?? 0) + clip.durationUs;
      const original = {
        id: clip.assetId,
        kind: 'video' as const,
        displayName: 'Product',
        descriptor: { mimeType: 'video/mp4', durationUs: sourceEndUs },
      };
      const shorter = {
        id: 'shorter-product-source',
        kind: 'video' as const,
        displayName: 'Short product replacement',
        descriptor: { mimeType: 'video/mp4', durationUs: sourceEndUs - 1_000_000 },
      };
      const initialDocument = {
        ...INITIAL_EDITOR_PROJECT,
        assets: {
          ...INITIAL_EDITOR_PROJECT.assets,
          [original.id]: original,
          ...(route === 'companion document' ? {} : { [shorter.id]: shorter }),
        },
      };
      const session = new EditorSession(storage, initialTimeline, initialDocument);
      session.dispatchTimeline({
        label: 'Lock track for later',
        commands: [
          {
            type: 'timeline.setTrackLocked',
            payload: { compositionId, trackId: track.id, locked: true },
          },
        ],
      });
      session.undo();
      expect(session.canRedo).toBe(true);

      const transaction: CommandTransaction = {
        label: 'Replace product media',
        commands: [
          {
            type: 'timeline.setClipAsset',
            payload: { compositionId, trackId: track.id, clipId: clip.id, assetId: shorter.id },
          },
        ],
      };
      const before = {
        revision: session.projectRevisionId,
        timeline: session.timelineProject,
        document: session.visualProject,
        history: session.historyEntries,
        cursor: session.historyCursorSequence,
        values: [...values],
      };
      storage.setItem.mockClear();
      storage.removeItem.mockClear();

      const replace = () => {
        if (route === 'timeline') {
          session.dispatchTimeline(transaction);
          return;
        }
        session.dispatchCompound(transaction.label, {
          timeline: transaction,
          ...(route === 'companion document'
            ? {
                document: {
                  ...before.document,
                  assets: { ...before.document.assets, [shorter.id]: shorter },
                },
              }
            : {}),
        });
      };

      expect(replace).toThrow(
        expect.objectContaining({ code: 'COMMAND_VALIDATION_SOURCE_BOUNDARY' }),
      );
      expect(session.projectRevisionId).toBe(before.revision);
      expect(session.timelineProject).toStrictEqual(before.timeline);
      expect(session.visualProject).toStrictEqual(before.document);
      expect(session.historyEntries).toStrictEqual(before.history);
      expect(session.historyCursorSequence).toBe(before.cursor);
      expect(session.canRedo).toBe(true);
      expect(storage.setItem).not.toHaveBeenCalled();
      expect(storage.removeItem).not.toHaveBeenCalled();
      expect([...values]).toStrictEqual(before.values);
    },
  );

  it('accepts a paired replacement whose newly added source exactly covers the clip and replays it', () => {
    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => void values.set(key, value),
      removeItem: (key: string) => void values.delete(key),
    };
    const timeline = buildReferenceSpikeProject();
    const compositionId = timeline.rootCompositionId;
    const track = timeline.compositions[compositionId]!.tracks[0]!;
    const clip = track.clips.find((candidate) => candidate.id === 'product');
    if (clip?.kind !== 'video') throw new Error('Expected the product video fixture');
    const replacement = {
      id: 'exact-product-source',
      kind: 'video' as const,
      displayName: 'Exact replacement',
      descriptor: { mimeType: 'video/mp4', durationUs: clip.sourceInUs + clip.durationUs },
    };
    const session = new EditorSession(storage, timeline, INITIAL_EDITOR_PROJECT);
    const beforeTimeline = session.timelineProject;
    const beforeDocument = session.visualProject;
    expect(beforeDocument.assets[replacement.id]).toBeUndefined();
    const transaction: CommandTransaction = {
      label: 'Replace product media',
      commands: [
        {
          type: 'timeline.setClipAsset',
          payload: { compositionId, trackId: track.id, clipId: clip.id, assetId: replacement.id },
        },
      ],
    };
    session.dispatchCompound(transaction.label, {
      timeline: transaction,
      document: {
        ...beforeDocument,
        assets: { ...beforeDocument.assets, [replacement.id]: replacement },
      },
    });
    const afterTimeline = session.timelineProject;
    const afterDocument = session.visualProject;
    expect(
      afterTimeline.compositions[compositionId]!.tracks[0]!.clips.find(
        (item) => item.id === clip.id,
      ),
    ).toEqual({ ...clip, assetId: replacement.id });
    expect(afterDocument.assets[replacement.id]).toEqual(replacement);
    session.undo();
    expect(session.timelineProject).toStrictEqual(beforeTimeline);
    expect(session.visualProject).toStrictEqual(beforeDocument);
    session.redo();
    expect(session.timelineProject).toStrictEqual(afterTimeline);
    expect(session.visualProject).toStrictEqual(afterDocument);
  });
});

function trimFixture(masked: boolean) {
  const assetId = 'shared-original';
  const maskId = 'short-mask';
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: vi.fn((key: string, value: string) => values.set(key, value)),
    removeItem: vi.fn((key: string) => values.delete(key)),
  };
  const initialTimeline = withClips(
    emptySpikeProject({ trackCount: 1, durationUs: 15_000_000 }),
    'track-0',
    [
      makeVideoClip('subject', 1_000_000, 3_000_000, { assetId, sourceInUs: 1_000_000 }),
      makeVideoClip('plain-sibling', 8_000_000, 3_000_000, { assetId, sourceInUs: 1_000_000 }),
    ],
  );
  const document = {
    ...INITIAL_EDITOR_PROJECT,
    assets: {
      ...INITIAL_EDITOR_PROJECT.assets,
      [assetId]: {
        id: assetId,
        kind: 'video' as const,
        displayName: 'Shared original',
        descriptor: { mimeType: 'video/mp4', durationUs: 12_000_000 },
      },
      [maskId]: {
        id: maskId,
        kind: 'video' as const,
        displayName: 'Short mask',
        descriptor: { mimeType: 'video/webm', durationUs: 4_000_000 },
      },
    },
  };
  const initialDocument = masked ? writeVideoMaskSource(document, 'subject', maskId) : document;
  const open = () => new EditorSession(storage, initialTimeline, initialDocument);
  const compositionId = initialTimeline.rootCompositionId;
  const trim = (clipId: string, newEndUs: number): CommandTransaction => ({
    label: `Trim ${clipId}`,
    commands: [
      {
        type: 'timeline.trimClipEnd',
        payload: { compositionId, trackId: 'track-0', clipId, newEndUs },
      },
    ],
  });
  const snapshot = (session: EditorSession) => ({
    revision: session.projectRevisionId,
    timeline: session.timelineProject,
    document: session.visualProject,
    history: session.historyEntries,
    cursor: session.historyCursorSequence,
    canRedo: session.canRedo,
    storage: [...values],
  });
  const durations = (session: EditorSession) =>
    session.timelineProject.compositions[compositionId]!.tracks[0]!.clips.map(
      (clip) => clip.durationUs,
    );
  return { assetId, storage, open, trim, snapshot, durations };
}

describe('EditorSession ordinary trim source boundaries', () => {
  it.each(['timeline', 'timeline-only compound', 'companion document'] as const)(
    'refuses a masked outward trim through %s and replays the plain sibling edit',
    (route) => {
      const { storage, open, trim, snapshot, durations } = trimFixture(true);
      const session = open();
      session.dispatchTimeline(trim('plain-sibling', 12_000_000));
      expect(durations(session)).toEqual([3_000_000, 4_000_000]);
      session.undo();
      expect(session.canRedo).toBe(true);

      const before = snapshot(session);
      storage.setItem.mockClear();
      storage.removeItem.mockClear();
      const transaction = trim('subject', 5_000_000);
      const extend = () =>
        route === 'timeline'
          ? session.dispatchTimeline(transaction)
          : session.dispatchCompound(transaction.label, {
              timeline: transaction,
              ...(route === 'companion document'
                ? { document: { ...session.visualProject, title: 'Uncommitted title' } }
                : {}),
            });
      expect(extend).toThrow(
        expect.objectContaining({ code: 'COMMAND_VALIDATION_SOURCE_BOUNDARY' }),
      );
      expect(snapshot(session)).toStrictEqual(before);
      expect(storage.setItem).not.toHaveBeenCalled();
      expect(storage.removeItem).not.toHaveBeenCalled();

      session.redo();
      expect(durations(session)).toEqual([3_000_000, 4_000_000]);
      const reopened = open();
      expect(reopened.projectRevisionId).toBe(session.projectRevisionId);
      expect(reopened.timelineProject).toStrictEqual(session.timelineProject);
      expect(reopened.visualProject).toStrictEqual(before.document);
    },
  );

  it('refuses an offline extension and persists and replays an inward trim', () => {
    const { assetId, storage, open, trim, snapshot, durations } = trimFixture(false);
    const session = open();
    session.setTrimMissingAssets(new Set([assetId]));
    const before = snapshot(session);
    storage.setItem.mockClear();
    storage.removeItem.mockClear();
    expect(() => session.dispatchTimeline(trim('subject', 5_000_000))).toThrow(
      expect.objectContaining({ code: 'COMMAND_VALIDATION_SOURCE_BOUNDARY' }),
    );
    expect(snapshot(session)).toStrictEqual(before);
    expect(storage.setItem).not.toHaveBeenCalled();
    expect(storage.removeItem).not.toHaveBeenCalled();

    session.dispatchTimeline(trim('subject', 3_000_000));
    expect(durations(session)).toEqual([2_000_000, 3_000_000]);
    session.undo();
    expect(session.timelineProject).toStrictEqual(before.timeline);
    session.redo();
    const reopened = open();
    expect(durations(reopened)).toEqual([2_000_000, 3_000_000]);
    expect(reopened.timelineProject).toStrictEqual(session.timelineProject);
    expect(reopened.projectRevisionId).toBe(session.projectRevisionId);
  });
});

function authoredSpeedFixture() {
  const sourceFrameRate = { num: 30, den: 1 };
  const placement = createSpeedCurvePlacement(
    {
      version: 1,
      preservePitch: false,
      points: [
        { at: 0, speed: 1, easing: 'hold' },
        { at: 1, speed: 1, easing: 'hold' },
      ],
    },
    { startUs: 0, endUs: 4_000_000, mediaDurationUs: 12_000_000, direction: 'forward' },
    4_000_000,
  );
  const compiled = resolveSpeedCurveEdit(placement, { sourceFrameRate });
  if (!compiled.ok) throw new Error(compiled.reason);
  const bytes = 123;
  const asset = {
    id: 'authored-source',
    kind: 'video' as const,
    displayName: 'Authored media',
    sha256: 'a'.repeat(64),
    bytes,
    descriptor: { mimeType: 'video/mp4', durationUs: 12_000_000 },
  };
  const clip = makeVideoClip('authored-clip', 0, placement.durationUs, {
    assetId: asset.id,
    sourceInUs: compiled.remap.keyframes[0]!.sourceTimeUs,
    timeRemap: compiled.remap,
    speedCurve: {
      version: 1,
      placement,
      effectiveSpeedScale: compiled.effectiveSpeedScale,
      pitchMode: 'follow-rate',
      assetId: asset.id,
      kind: asset.kind,
      sha256: asset.sha256,
      bytes,
      sourceFrameRate,
    },
  });
  return { asset, clip };
}

describe('EditorSession authored speed source binding', () => {
  it('stretches a 30-second stereo source to 10 seconds, trims inward and undoes while retaining the output cap', () => {
    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => void values.set(key, value),
      removeItem: (key: string) => void values.delete(key),
    };
    const asset = {
      id: 'long-stereo',
      kind: 'video' as const,
      displayName: '30 second stereo video',
      sha256: 'a'.repeat(64),
      bytes: 42,
      descriptor: { mimeType: 'video/mp4', durationUs: 30_000_000 },
    };
    const clip = makeVideoClip('long-clip', 0, 30_000_000, {
      assetId: asset.id,
      sourceInUs: 0,
    });
    const timeline = withClips(
      emptySpikeProject({ trackCount: 1, durationUs: 60_000_000, frameRate: { num: 30, den: 1 } }),
      'track-0',
      [clip],
    );
    const visual = { ...INITIAL_EDITOR_PROJECT, assets: { [asset.id]: asset } };
    const session = new EditorSession(storage, timeline, visual);
    const base = editableSpeedPlacement(clip, asset)!;
    const clocks = { sourceFrameRate: { num: 30, den: 1 }, audioSampleRate: 48_000 };
    const prepare = (durationUs: number) =>
      prepareInspectorCurve('root', 'track-0', clip, asset, { ...base, durationUs }, clocks, 0);
    expect(() => prepare(11_000_000)).toThrow(
      'Shorten the output duration to at most 10.416 seconds before editing speed.',
    );
    expect(session.timelineProject).toEqual(timeline);
    expect(session.canUndo).toBe(false);
    const transaction = prepare(10_000_000);
    expect(transaction).toBeDefined();
    session.dispatchTimeline(transaction!);
    const stretched = session.timelineProject;
    const stretchedClip = stretched.compositions.root!.tracks[0]!.clips[0]!;
    expect(stretchedClip).toMatchObject({
      durationUs: 10_000_000,
      speedCurve: {
        effectiveSpeedScale: 3,
        audioSampleRate: 48_000,
        placement: { source: { startUs: 0, endUs: 30_000_000 } },
      },
    });
    session.dispatchTimeline({
      label: 'Trim inward',
      commands: [
        {
          type: 'timeline.trimClipEnd',
          payload: {
            compositionId: 'root',
            trackId: 'track-0',
            clipId: clip.id,
            newEndUs: 9_000_000,
          },
        },
      ],
    });
    expect(session.timelineProject.compositions.root!.tracks[0]!.clips[0]!.durationUs).toBe(
      9_000_000,
    );
    session.undo();
    expect(session.timelineProject).toEqual(stretched);
    session.undo();
    expect(session.timelineProject).toEqual(timeline);
  });
  it.each([1.5, 2])(
    'retains the original source span across %ix constant → curve → constant',
    (playbackRate) => {
      const { storage, visual, asset, empty } = fixture();
      const original = makeVideoClip('fast', 0, 2_000_000, {
        assetId: asset.id,
        sourceInUs: 100_000,
        playbackRate,
      });
      const initial = withClips(empty, 'track-0', [original]);
      const session = new EditorSession(storage, initial, visual);
      const base = editableSpeedPlacement(original, asset)!;
      expect(base.source.endUs).toBe(100_000 + 2_000_000 * playbackRate);
      const next = {
        ...base,
        curve: {
          ...base.curve,
          points: [
            { at: 0, speed: 1, easing: 'smooth' as const },
            { at: 1, speed: 2, easing: 'linear' as const },
          ],
        },
      };
      session.dispatchTimeline(
        prepareInspectorCurve('root', 'track-0', original, asset, next, {
          sourceFrameRate: { num: 30, den: 1 },
        })!,
      );
      const result = session.timelineProject.compositions.root!.tracks[0]!.clips[0]!;
      if (result.kind !== 'video') throw new Error('Expected video');
      expect(result.playbackRate).toBeUndefined();
      session.dispatchTimeline(restoreInspectorConstant('root', 'track-0', result));
      expect(session.timelineProject).toEqual(initial);
    },
  );

  it('refuses authoring with a mask in either side of the paired session write', () => {
    const { storage, values, visual, asset, clip, empty } = fixture();
    const before = makeVideoClip(clip.id, clip.startUs, clip.durationUs, {
      assetId: asset.id,
      sourceInUs: clip.sourceInUs,
    });
    const timeline = withClips(empty, 'track-0', [before]);
    const masked = writeVideoMaskSource(visual, clip.id, asset.id);
    const transaction: CommandTransaction = {
      label: 'Author clip speed',
      commands: [
        {
          type: 'timeline.retimeClip',
          payload: {
            compositionId: 'root',
            trackId: 'track-0',
            clipId: clip.id,
            before,
            after: clip,
          },
        },
      ],
    };
    for (const [current, document] of [
      [visual, masked],
      [masked, visual],
    ] as const) {
      values.clear();
      const session = new EditorSession(storage, timeline, current);
      const snapshot = [...values];
      const revision = session.projectRevisionId;
      storage.setItem.mockClear();
      storage.removeItem.mockClear();
      expect(() =>
        session.dispatchCompound(transaction.label, { timeline: transaction, document }),
      ).toThrow(/requires a standalone clip/);
      expect(storage.setItem).not.toHaveBeenCalled();
      expect(storage.removeItem).not.toHaveBeenCalled();
      expect([...values]).toEqual(snapshot);
      expect(session.projectRevisionId).toBe(revision);
      expect(session.canUndo).toBe(false);
    }
  });

  it.each([
    [0, 6_000_000],
    [2_000_000, 2_000_000],
  ])(
    'stretches at %i to %i while keeping the source span and opposite edge',
    (startUs, durationUs) => {
      const { storage, visual, asset, empty } = fixture();
      const clip = makeVideoClip('stretch', 0, 4_000_000, {
        assetId: asset.id,
        sourceInUs: 100_000,
      });
      const timeline = withClips(empty, 'track-0', [clip]);
      const session = new EditorSession(storage, timeline, visual);
      const base = editableSpeedPlacement(clip, asset)!;
      const clocks = { sourceFrameRate: { num: 30, den: 1 } };
      const request = (start: number, duration: number) =>
        prepareInspectorCurve(
          empty.rootCompositionId,
          'track-0',
          clip,
          asset,
          { ...base, durationUs: duration },
          clocks,
          start,
        );
      expect(() => request(1_000_000, 5_000_000)).toThrow(/range/);
      const transaction = request(startUs, durationUs)!;
      session.dispatchTimeline(transaction);
      const saved = session.timelineProject;
      const result = saved.compositions[empty.rootCompositionId]!.tracks[0]!.clips[0]!;
      if (result.kind !== 'video') throw new Error('Expected video');
      expect(result).toMatchObject({
        startUs,
        durationUs,
        speedCurve: { placement: { source: base.source, domain: base.domain } },
      });
      expect(result.speedCurve!.effectiveSpeedScale).toBeCloseTo(4_000_000 / durationUs);
      expect(new EditorSession(storage, timeline, visual).timelineProject).toEqual(saved);
      session.undo();
      expect(session.timelineProject).toEqual(timeline);
      expect(session.canUndo).toBe(false);
      session.redo();
      expect(session.timelineProject).toEqual(saved);
    },
  );

  it('mirrors Inspector direction to the scoped placement and keeps one exact Undo and Redo', () => {
    const { storage, visual, asset, clip, empty } = fixture();
    const before = makeVideoClip(clip.id, clip.startUs, clip.durationUs, {
      assetId: asset.id,
      sourceInUs: 0,
    });
    const timeline = withClips(empty, 'track-0', [before]);
    const item = {
      id: before.id,
      compositionId: 'root',
      trackId: 'track-0',
      elementKind: 'video' as const,
      startUs: before.startUs,
      durationUs: before.durationUs,
      source: { kind: 'asset' as const, id: asset.id },
      sourceInUs: 0,
      withinTrackOrder: 11,
    };
    const paired = { ...visual, universalTimeline: { schemaVersion: 2 as const, items: [item] } };
    const authored = clip.speedCurve!;
    const compiled = resolveSpeedCurveEdit(
      { ...authored.placement, source: { ...authored.placement.source, direction: 'reverse' } },
      { sourceFrameRate: authored.sourceFrameRate! },
    );
    if (!compiled.ok) throw new Error(compiled.reason);
    const after = {
      ...before,
      sourceInUs: compiled.remap.keyframes[0]!.sourceTimeUs,
      timeRemap: compiled.remap,
      speedCurve: {
        ...authored,
        placement: compiled.placement,
        effectiveSpeedScale: compiled.effectiveSpeedScale,
      },
    };
    const transaction: CommandTransaction = {
      label: 'Reverse authored timing',
      commands: [
        {
          type: 'timeline.retimeClip',
          payload: { compositionId: 'root', trackId: 'track-0', clipId: before.id, before, after },
        },
      ],
    };
    const prepared = prepareTimelinePresentation(
      paired,
      audioStateFromProject(paired),
      timeline,
      transaction,
    );
    expect(prepared.project.universalTimeline).toEqual({
      schemaVersion: 2,
      items: [{ ...item, sourceInUs: 3_999_999 }],
    });
    const stale = {
      ...paired,
      universalTimeline: { ...paired.universalTimeline, items: [{ ...item, sourceInUs: 1 }] },
    };
    expect(() =>
      prepareTimelinePresentation(stale, audioStateFromProject(stale), timeline, transaction),
    ).toThrow(/placement does not match/);
    const session = new EditorSession(storage, timeline, paired);
    session.dispatchCompound(transaction.label, {
      timeline: transaction,
      document: prepared.project,
    });
    expect(session.timelineProject.compositions.root!.tracks[0]!.clips).toEqual([after]);
    expect(session.visualProject.universalTimeline).toEqual(prepared.project.universalTimeline);
    session.undo();
    expect(session.timelineProject).toEqual(timeline);
    expect(session.visualProject).toEqual(paired);
    session.redo();
    const reopened = new EditorSession(storage, timeline, paired);
    expect(reopened.timelineProject.compositions.root!.tracks[0]!.clips).toEqual([after]);
    expect(reopened.visualProject.universalTimeline).toEqual(prepared.project.universalTimeline);
  });

  function fixture() {
    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: vi.fn((key: string, value: string) => void values.set(key, value)),
      removeItem: vi.fn((key: string) => void values.delete(key)),
    };
    const { asset, clip } = authoredSpeedFixture();
    const empty = emptySpikeProject();
    const timeline = withClips(empty, 'track-0', [clip]);
    const visual = {
      ...INITIAL_EDITOR_PROJECT,
      assets: { ...INITIAL_EDITOR_PROJECT.assets, [asset.id]: asset },
    };
    const changed = {
      ...visual,
      assets: {
        ...visual.assets,
        [asset.id]: { ...asset, descriptor: { ...asset.descriptor, durationUs: 11_000_000 } },
      },
    };
    return { storage, values, asset, clip, empty, timeline, visual, changed };
  }

  it('round-trips an Inspector curve in one history step and refuses stale submits without writes', () => {
    const { storage, values, visual, asset, empty } = fixture();
    const clip = makeVideoClip('speed-target', 0, 4_000_000, {
      assetId: asset.id,
      sourceInUs: 100_000,
    });
    const initial = withClips(empty, 'track-0', [clip]);
    const session = new EditorSession(storage, initial, visual);
    const base = editableSpeedPlacement(clip, asset)!;
    const clocks = { sourceFrameRate: { num: 30, den: 1 }, audioSampleRate: 48_000 };
    const prepare = (placement: typeof base) =>
      prepareInspectorCurve(empty.rootCompositionId, 'track-0', clip, asset, placement, clocks);
    expect(prepare(base)).toBeUndefined();
    expect(() => prepare({ ...base, durationUs: 1 })).toThrow(/range/);
    const next = {
      ...base,
      curve: {
        ...base.curve,
        points: [
          { at: 0, speed: 0.5, easing: 'smooth' as const },
          { at: 1, speed: 1.5, easing: 'linear' as const },
        ],
      },
    };
    const transaction = prepare(next)!;
    const command = transaction.commands[0]!;
    if (command.type !== 'timeline.retimeClip') throw new Error('Expected atomic retime');
    const { after } = command.payload;
    expect(livePlaybackMode(clip)).toBe('forward');
    expect(livePlaybackMode(after)).toBe('curve');
    expect(
      shouldAdvanceReadyMediaAtEof(livePlaybackMode(after), { ended: true, seeking: false }),
    ).toBe(false);
    expect(sourceTimeForTransitionSample(after, 2_000_000, undefined)).toBeCloseTo(1_475_000, -2);
    session.dispatchTimeline(transaction);
    const saved = session.timelineProject;
    expect(saved.compositions[empty.rootCompositionId]!.tracks[0]!.clips[0]).toMatchObject({
      speedCurve: { placement: next },
      timeRemap: { version: 2 },
    });
    const snapshot = [...values];
    expect(() => session.dispatchTimeline(transaction)).toThrow(/changed/);
    expect([...values]).toEqual(snapshot);
    session.undo();
    expect(session.timelineProject).toEqual(initial);
    expect(session.canUndo).toBe(false);
    session.redo();
    expect(session.timelineProject).toEqual(saved);
    expect(new EditorSession(storage, initial, visual).timelineProject).toEqual(saved);
    session.dispatchTimeline(restoreInspectorConstant(empty.rootCompositionId, 'track-0', after));
    expect(session.timelineProject).toEqual(initial);
    session.undo();
    expect(session.timelineProject).toEqual(saved);
  });

  it('rejects a mismatched native envelope or browser seed before creating logs', () => {
    const { storage, values, timeline, visual, changed } = fixture();
    const lookInstances = { id: timeline.id, schemaVersion: 1 as const, instances: {} };
    expect(isProjectHeadBundle({ timeline, visual, lookInstances })).toBe(true);
    expect(isProjectHeadBundle({ timeline, visual: changed, lookInstances })).toBe(false);
    expect(() => new EditorSession(storage, timeline, changed)).toThrow(
      /Authored speed source changed/,
    );
    expect(storage.setItem).not.toHaveBeenCalled();
    expect(storage.removeItem).not.toHaveBeenCalled();
    expect(values.size).toBe(0);
  });

  it('moves reversed constant timing to a single reverse map without applying direction twice', () => {
    const { storage, visual, asset, empty } = fixture();
    const clip = makeVideoClip('reverse-curve', 0, 4_000_000, {
      assetId: asset.id,
      sourceInUs: 4_099_999,
      reversed: true,
      playbackRate: 1,
    });
    const initial = withClips(empty, 'track-0', [clip]);
    const session = new EditorSession(storage, initial, visual);
    const base = editableSpeedPlacement(clip, asset)!;
    expect(base.source).toMatchObject({ startUs: 100_000, endUs: 4_100_000, direction: 'reverse' });
    const transaction = prepareInspectorCurve(
      empty.rootCompositionId,
      'track-0',
      clip,
      asset,
      {
        ...base,
        curve: {
          ...base.curve,
          points: [
            { at: 0, speed: 1, easing: 'smooth' },
            { at: 1, speed: 2, easing: 'linear' },
          ],
        },
      },
      { sourceFrameRate: { num: 30, den: 1 } },
    )!;
    session.dispatchTimeline(transaction);
    const saved = new EditorSession(storage, initial, visual).timelineProject;
    const result = saved.compositions[empty.rootCompositionId]!.tracks[0]!.clips[0]!;
    if (result.kind !== 'video') throw new Error('Expected video');
    expect(result.reversed).toBeUndefined();
    expect(result.timeRemap?.direction).toBe('reverse');
    expect(sourceTimeForTransitionSample(result, 0, undefined)).toBe(4_099_999);
    session.undo();
    expect(session.timelineProject).toEqual(initial);
  });

  it.each(['snapshot', 'compound', 'synchronization'] as const)(
    'refuses a descriptor change before the %s can write',
    (route) => {
      const { storage, values, timeline, visual, changed } = fixture();
      const session = new EditorSession(storage, timeline, visual);
      const before = [...values];
      const revision = session.projectRevisionId;
      storage.setItem.mockClear();
      storage.removeItem.mockClear();
      const mutate = () => {
        if (route === 'snapshot') return session.replaceVisualProject(changed);
        if (route === 'compound')
          return session.dispatchCompound('Change source', { document: changed });
        return session.synchronizeVisualProject(changed);
      };
      expect(mutate).toThrow(/Authored speed source changed/);
      expect(storage.setItem).not.toHaveBeenCalled();
      expect(storage.removeItem).not.toHaveBeenCalled();
      expect([...values]).toEqual(before);
      expect(session.projectRevisionId).toBe(revision);
      expect(session.timelineProject).toEqual(timeline);
      expect(session.visualProject).toEqual(visual);
      expect(session.canUndo).toBe(false);
    },
  );

  it('leaves a prepared journal byte-identical if its restored source conflicts with the timeline', () => {
    const { storage, values, empty, timeline, visual, changed } = fixture();
    new EditorSession(storage, empty, changed);
    const invalidPreimage = JSON.parse(storage.getItem(VISUAL_OBJECT_PROJECT_LOG_KEY)!).projects[
      visual.id
    ];
    values.clear();
    new EditorSession(storage, timeline, visual);
    const journalKey = editorSessionCompoundJournalKey(timeline.id);
    values.set(
      journalKey,
      JSON.stringify({
        version: 2,
        state: 'prepared',
        projectId: timeline.id,
        previous: [
          {
            storageKey: VISUAL_OBJECT_PROJECT_LOG_KEY,
            projectId: visual.id,
            storageKind: 'project-log',
            serialized: JSON.stringify(invalidPreimage),
          },
        ],
      }),
    );
    const before = [...values];
    storage.setItem.mockClear();
    storage.removeItem.mockClear();
    expect(() => new EditorSession(storage, timeline, visual)).toThrow(
      /Authored speed source changed/,
    );
    expect(storage.setItem).not.toHaveBeenCalled();
    expect(storage.removeItem).not.toHaveBeenCalled();
    expect([...values]).toEqual(before);
  });

  it('checks the final paired document before saving a clip, and refuses stale history before writing', () => {
    const { storage, values, asset, clip, empty, timeline, visual, changed } = fixture();
    const session = new EditorSession(storage, empty, changed);
    const insert: CommandTransaction = {
      label: 'Insert persisted authored clip fixture',
      commands: [
        {
          type: 'timeline.insertClip',
          payload: { compositionId: 'root', trackId: 'track-0', clip },
        },
      ],
    };
    const emptyHistoryState = [...values];
    storage.setItem.mockClear();
    expect(() => session.dispatchTimeline(insert)).toThrow(/Authored speed source changed/);
    expect(storage.setItem).not.toHaveBeenCalled();
    expect([...values]).toEqual(emptyHistoryState);
    session.dispatchCompound(insert.label, { timeline: insert, document: visual });
    expect(session.timelineProject).toEqual(timeline);
    expect(session.visualProject).toEqual(visual);

    session.setTrimMissingAssets(new Set([asset.id]));
    session.synchronizeVisualProject({ ...visual, title: 'Source offline' });
    const reopened = new EditorSession(storage, empty, changed);
    expect(reopened.timelineProject).toEqual(timeline);
    expect(reopened.visualProject).toEqual({ ...visual, title: 'Source offline' });
    reopened.dispatchTimeline({
      label: 'Remove authored clip',
      commands: [
        {
          type: 'timeline.removeClip',
          payload: { compositionId: 'root', trackId: 'track-0', clipId: clip.id },
        },
      ],
    });
    reopened.synchronizeVisualProject(changed);
    const beforeUndo = [...values];
    storage.setItem.mockClear();
    storage.removeItem.mockClear();
    expect(() => reopened.undo()).toThrow(/Authored speed source changed/);
    expect(reopened.timelineProject).toEqual(empty);
    expect(reopened.visualProject).toEqual(changed);
    expect(reopened.canUndo).toBe(true);
    expect(storage.setItem).not.toHaveBeenCalled();
    expect(storage.removeItem).not.toHaveBeenCalled();
    expect([...values]).toEqual(beforeUndo);
  });
});
