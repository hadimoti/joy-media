import { describe, expect, it } from 'vitest';
import { buildReferenceSpikeProject } from '@joy-media/test-fixtures';
import { canonicalBindingKey } from '@joy-media/project-schema';
import { INITIAL_EDITOR_PROJECT } from './editor-project.js';
import { EditorSession } from './editor-session.js';
import {
  bindClipToObject,
  readClipMediaKindMap,
  readClipObjectMap,
  writeClipMediaKind,
} from './sticker-bindings.js';
import { buildTimelineClipReplaceTransaction } from './timeline-clip-interaction.js';
import {
  buildTimelineCutPlan,
  buildTimelinePastePlan,
  copyTimelineClips,
  projectIdsInUse,
  timelinePastePlacements,
  type TimelineClipClipboardData,
} from './timeline-clip-clipboard.js';
import { audioStateFromProject } from './timeline-presentation.js';
import { applyTimelineMediaPlacement } from './timeline-media-placement.js';
import { readVideoMaskSourceMap, writeVideoMaskSource } from './masking.js';

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  };
}

describe('timeline media placement history', () => {
  it('undoes and redoes a media replacement with its visual binding and source kind', () => {
    const sourceTimeline = buildReferenceSpikeProject();
    const root = sourceTimeline.compositions.root!;
    const sourceTrack = root.tracks.find((track) =>
      track.clips.some((clip) => clip.id === 'product'),
    )!;
    const sourceClip = sourceTrack.clips.find((clip) => clip.id === 'product')!;
    const clipId = sourceClip.id;
    const originalAssetId = 'original-product-image';
    const replacementAssetId = 'replacement-product-video';
    const timeline = {
      ...sourceTimeline,
      compositions: {
        ...sourceTimeline.compositions,
        root: {
          ...root,
          tracks: root.tracks.map((track) =>
            track.id === sourceTrack.id
              ? {
                  ...track,
                  clips: track.clips.map((clip) =>
                    clip.id === clipId && clip.kind === 'video'
                      ? { ...clip, assetId: originalAssetId }
                      : clip,
                  ),
                }
              : track,
          ),
        },
      },
    };
    const controllerId = `media-controller-${clipId}`;
    const originalBinding = {
      ...INITIAL_EDITOR_PROJECT.visualObjects['product-image']!,
      id: controllerId,
      assetId: originalAssetId,
    };
    const initialVisual = writeClipMediaKind(
      bindClipToObject(
        {
          ...INITIAL_EDITOR_PROJECT,
          assets: {
            ...INITIAL_EDITOR_PROJECT.assets,
            [originalAssetId]: {
              id: originalAssetId,
              kind: 'image',
              displayName: 'Original product image',
            },
          },
          visualObjects: {
            ...INITIAL_EDITOR_PROJECT.visualObjects,
            [controllerId]: originalBinding,
          },
        },
        clipId,
        controllerId,
      ),
      clipId,
      'image',
    );
    const session = new EditorSession(memoryStorage(), timeline, initialVisual);
    const transaction = buildTimelineClipReplaceTransaction({
      composition: timeline.compositions.root!,
      trackId: sourceTrack.id,
      clip: sourceClip.kind === 'video' ? { ...sourceClip, assetId: originalAssetId } : sourceClip,
      assetId: replacementAssetId,
      displayName: 'Replacement product video',
    });
    expect(transaction).toBeDefined();
    if (transaction === undefined) return;

    if (sourceClip.kind !== 'video') throw new Error('Expected the product video fixture');
    const beforeTimeline = session.timelineProject;
    const beforeVisual = session.visualProject;
    const beforeRevision = session.projectRevisionId;
    const beforeHistory = session.historyEntries;
    const unmeasured = {
      id: replacementAssetId,
      kind: 'video' as const,
      displayName: 'Replacement product video',
      descriptor: { mimeType: 'video/mp4' },
    };
    expect(() =>
      applyTimelineMediaPlacement(session, audioStateFromProject(initialVisual), transaction, [
        { clipId, asset: unmeasured },
      ]),
    ).toThrow(expect.objectContaining({ code: 'COMMAND_VALIDATION_SOURCE_BOUNDARY' }));
    expect(session.timelineProject).toBe(beforeTimeline);
    expect(session.visualProject).toBe(beforeVisual);
    expect(session.projectRevisionId).toBe(beforeRevision);
    expect(session.historyEntries).toEqual(beforeHistory);

    applyTimelineMediaPlacement(session, audioStateFromProject(initialVisual), transaction, [
      {
        clipId,
        asset: {
          ...unmeasured,
          descriptor: {
            ...unmeasured.descriptor,
            durationUs: sourceClip.sourceInUs + sourceClip.durationUs,
          },
        },
      },
    ]);

    session.undo();

    const undoneClip = session.timelineProject.compositions
      .root!.tracks.flatMap((track) => track.clips)
      .find((clip) => clip.id === clipId);
    expect(undoneClip).toMatchObject({ id: clipId, assetId: originalAssetId });
    expect(readClipObjectMap(session.visualProject)[clipId]).toBe(controllerId);
    expect(session.visualProject.visualObjects[controllerId]?.assetId).toBe(originalAssetId);
    expect(readClipMediaKindMap(session.visualProject)[clipId]).toBe('image');

    session.redo();

    const redoneClip = session.timelineProject.compositions
      .root!.tracks.flatMap((track) => track.clips)
      .find((clip) => clip.id === clipId);
    expect(redoneClip).toMatchObject({ id: clipId, assetId: replacementAssetId });
    expect(session.visualProject.visualObjects[controllerId]?.assetId).toBe(replacementAssetId);
    expect(readClipMediaKindMap(session.visualProject)[clipId]).toBe('video');
  });
});

describe('replacement of a masked clip', () => {
  it('clears the old derivative binding and restores it on Undo', () => {
    const timeline = buildReferenceSpikeProject();
    const track = timeline.compositions.root!.tracks.find((row) =>
      row.clips.some((item) => item.id === 'product'),
    )!;
    const clip = track.clips.find((item) => item.id === 'product')!;
    if (clip.kind !== 'video') throw new Error('Expected product video');
    const mask = {
      id: 'old-mask',
      kind: 'video' as const,
      displayName: 'Old mask',
      descriptor: { mimeType: 'video/webm', durationUs: 30_000_000 },
    };
    const initialVisual = writeVideoMaskSource(
      {
        ...INITIAL_EDITOR_PROJECT,
        universalTimeline: {
          schemaVersion: 1,
          items: [
            {
              id: clip.id,
              compositionId: timeline.rootCompositionId,
              trackId: track.id,
              elementKind: 'video',
              startUs: clip.startUs,
              durationUs: clip.durationUs,
              sourceInUs: clip.sourceInUs,
              source: { kind: 'asset', id: clip.assetId },
              withinTrackOrder: 0,
            },
          ],
        },
        assets: { ...INITIAL_EDITOR_PROJECT.assets, [mask.id]: mask },
        pluginData: {
          ...INITIAL_EDITOR_PROJECT.pluginData,
          'joy.masking': {
            [clip.id]: {
              provider: 'auto',
              lastJob: { id: 'old-job', state: 'completed', resultAssetId: mask.id },
            },
          },
          'joy.videoMaskSource': { sibling: mask.id },
        },
      },
      clip.id,
      mask.id,
    );
    const session = new EditorSession(memoryStorage(), timeline, initialVisual);
    const beforeTimeline = session.timelineProject;
    const beforeVisual = session.visualProject;
    const replacement = {
      id: 'new-source',
      kind: 'video' as const,
      displayName: 'New source',
      descriptor: { mimeType: 'video/mp4', durationUs: 30_000_000 },
    };
    const transaction = buildTimelineClipReplaceTransaction({
      composition: timeline.compositions.root!,
      trackId: track.id,
      clip,
      assetId: replacement.id,
      displayName: replacement.displayName,
    });
    expect(transaction).toBeDefined();
    applyTimelineMediaPlacement(session, audioStateFromProject(initialVisual), transaction!, [
      { clipId: clip.id, asset: replacement },
    ]);
    const afterTimeline = session.timelineProject;
    const afterVisual = session.visualProject;
    expect(
      afterTimeline.compositions
        .root!.tracks.find((row) => row.id === track.id)!
        .clips.find((item) => item.id === clip.id),
    ).toMatchObject({ assetId: replacement.id });
    expect(readVideoMaskSourceMap(afterVisual)[clip.id]).toBeUndefined();
    expect(readVideoMaskSourceMap(afterVisual).sibling).toBe(mask.id);
    expect(afterVisual.universalTimeline?.items[0]?.source).toEqual({
      kind: 'asset',
      id: replacement.id,
    });
    expect(afterVisual.pluginData['joy.masking']).toEqual({ [clip.id]: { provider: 'auto' } });
    expect(afterVisual.assets[mask.id]).toEqual(mask);
    session.undo();
    expect(session.timelineProject).toStrictEqual(beforeTimeline);
    expect(session.visualProject).toStrictEqual(beforeVisual);
    expect(readVideoMaskSourceMap(session.visualProject)[clip.id]).toBe(mask.id);
    session.redo();
    expect(session.timelineProject).toStrictEqual(afterTimeline);
    expect(session.visualProject).toStrictEqual(afterVisual);
    expect(readVideoMaskSourceMap(session.visualProject)[clip.id]).toBeUndefined();
  });
});

describe('timeline paste history', () => {
  /** A copy of the reference product clip, pasted after the end of the timeline. */
  function pasteFixture(placeMedia: boolean) {
    const timeline = buildReferenceSpikeProject();
    const root = timeline.compositions.root!;
    const sourceClip = root.tracks
      .flatMap((track) => track.clips)
      .find((clip) => clip.id === 'product')!;
    expect(sourceClip.kind).toBe('video');
    const assetId = sourceClip.kind === 'video' ? sourceClip.assetId : 'unused';
    const sourceControllerId = `media-controller-${sourceClip.id}`;
    const visual = writeClipMediaKind(
      bindClipToObject(
        {
          ...INITIAL_EDITOR_PROJECT,
          assets: {
            ...INITIAL_EDITOR_PROJECT.assets,
            [assetId]: { id: assetId, kind: 'image', displayName: 'Product still' },
          },
          visualObjects: {
            ...INITIAL_EDITOR_PROJECT.visualObjects,
            [sourceControllerId]: {
              ...INITIAL_EDITOR_PROJECT.visualObjects['product-image']!,
              id: sourceControllerId,
              assetId,
            },
          },
        },
        sourceClip.id,
        sourceControllerId,
      ),
      sourceClip.id,
      'image',
    );
    const clipboard = copyTimelineClips(root, [sourceClip.id])!;
    const plan = buildTimelinePastePlan({
      composition: root,
      clipboard,
      playheadUs: root.durationUs + 1_000_000,
      reservedIds: projectIdsInUse(timeline, visual),
      idGenerator: () => 'pasted-product',
    });
    if (!plan.ok) throw new Error(plan.reason);
    const placements = placeMedia
      ? timelinePastePlacements(plan.pastes, visual.assets, {
          width: root.width,
          height: root.height,
        })
      : [];
    const session = new EditorSession(memoryStorage(), timeline, visual);
    applyTimelineMediaPlacement(
      session,
      audioStateFromProject(visual),
      plan.transaction,
      placements,
      plan.pastes.map((paste) => ({ sourceClipId: paste.sourceClipId, clipId: paste.clipId })),
    );
    return { session, pastedId: plan.pastedClipIds[0]!, sourceClipId: sourceClip.id };
  }

  const pastedClipOf = (session: EditorSession, clipId: string) =>
    session.timelineProject.compositions
      .root!.tracks.flatMap((track) => track.clips)
      .find((clip) => clip.id === clipId);

  it('pastes a media clip with its fresh controller and kind, and undoes and redoes both together', () => {
    const { session, pastedId } = pasteFixture(true);
    const controllerId = `media-controller-${pastedId}`;

    expect(pastedClipOf(session, pastedId)).toBeDefined();
    expect(readClipObjectMap(session.visualProject)[pastedId]).toBe(controllerId);
    expect(session.visualProject.visualObjects[controllerId]).toBeDefined();
    expect(readClipMediaKindMap(session.visualProject)[pastedId]).toBe('image');

    session.undo();
    expect(pastedClipOf(session, pastedId)).toBeUndefined();
    expect(session.visualProject.visualObjects[controllerId]).toBeUndefined();
    expect(readClipObjectMap(session.visualProject)[pastedId]).toBeUndefined();

    session.redo();
    expect(pastedClipOf(session, pastedId)).toBeDefined();
    expect(session.visualProject.visualObjects[controllerId]).toBeDefined();
    expect(readClipObjectMap(session.visualProject)[pastedId]).toBe(controllerId);
  });

  it('copies the source clip-object binding when no media is placed, as Duplicate does', () => {
    const { session, pastedId, sourceClipId } = pasteFixture(false);
    expect(pastedClipOf(session, pastedId)).toBeDefined();
    expect(readClipObjectMap(session.visualProject)[pastedId]).toBe(
      readClipObjectMap(session.visualProject)[sourceClipId],
    );
  });

  it('places media only for video clips whose asset is a real image, video or audio', () => {
    const clip = (id: string, assetId: string) => ({
      id,
      kind: 'video' as const,
      assetId,
      startUs: 0,
      durationUs: 1_000_000,
      sourceInUs: 0,
    });
    const pastes = [
      { clipId: 'p-image', sourceClipId: 's', trackId: 't', clip: clip('p-image', 'img') },
      { clipId: 'p-lut', sourceClipId: 's', trackId: 't', clip: clip('p-lut', 'lut') },
      { clipId: 'p-missing', sourceClipId: 's', trackId: 't', clip: clip('p-missing', 'gone') },
      {
        clipId: 'p-comp',
        sourceClipId: 's',
        trackId: 't',
        clip: {
          id: 'p-comp',
          kind: 'composition' as const,
          compositionId: 'c',
          startUs: 0,
          durationUs: 1,
          childOffsetUs: 0,
        },
      },
    ];
    const assets = {
      img: { id: 'img', kind: 'image' as const, displayName: 'Still' },
      lut: { id: 'lut', kind: 'lut' as const, displayName: 'Grade' },
    };
    const placements = timelinePastePlacements(pastes, assets, { width: 1920, height: 1080 });
    expect(placements.map((placement) => placement.clipId)).toEqual(['p-image']);
    expect(placements[0]?.frame).toEqual({ width: 1920, height: 1080 });
  });
});

describe('timeline clip state paste (look and keyframes)', () => {
  const look = {
    x: 120,
    y: -40,
    scaleX: 0.5,
    scaleY: 0.75,
    rotationDeg: 15,
    opacity: 0.6,
    crop: { left: 0.1, top: 0.05, right: 0, bottom: 0.2 },
  };

  /** A product clip whose controller has a non-default look and one opacity keyframe curve. */
  function lookFixture() {
    const timeline = buildReferenceSpikeProject();
    const root = timeline.compositions.root!;
    const sourceClip = root.tracks
      .flatMap((track) => track.clips)
      .find((clip) => clip.id === 'product')!;
    expect(sourceClip.kind).toBe('video');
    const assetId = sourceClip.kind === 'video' ? sourceClip.assetId : 'unused';
    const sourceControllerId = `media-controller-${sourceClip.id}`;
    const animation = {
      binding: {
        ownerKind: 'clip' as const,
        ownerId: sourceClip.id,
        propertyId: 'opacity',
        timeDomain: 'clip-local' as const,
      },
      value: {
        kind: 'scalar' as const,
        curve: {
          keyframes: [
            { timeUs: 0, value: 0, interpolation: 'linear' as const },
            { timeUs: 1_000_000, value: 1, interpolation: 'linear' as const },
          ],
        },
      },
    };
    const visual = writeClipMediaKind(
      bindClipToObject(
        {
          ...INITIAL_EDITOR_PROJECT,
          assets: {
            ...INITIAL_EDITOR_PROJECT.assets,
            [assetId]: { id: assetId, kind: 'image', displayName: 'Product still' },
          },
          visualObjects: {
            ...INITIAL_EDITOR_PROJECT.visualObjects,
            [sourceControllerId]: {
              ...INITIAL_EDITOR_PROJECT.visualObjects['product-image']!,
              id: sourceControllerId,
              assetId,
              transform: look,
            },
          },
          propertyAnimations: { [canonicalBindingKey(animation.binding)]: animation },
        },
        sourceClip.id,
        sourceControllerId,
      ),
      sourceClip.id,
      'image',
    );
    return { timeline, root, visual, sourceClip, sourceControllerId };
  }

  const clipAnimations = (session: EditorSession, clipId: string) =>
    Object.values(session.visualProject.propertyAnimations ?? {}).filter(
      (animation) => animation.binding.ownerKind === 'clip' && animation.binding.ownerId === clipId,
    );

  /** The animations of one clip, re-owned to another clip id. */
  const retargeted = (animations: ReturnType<typeof clipAnimations>, clipId: string) =>
    animations.map((animation) => ({
      binding: { ...animation.binding, ownerId: clipId },
      value: animation.value,
    }));

  /** Pastes a clipboard at the playhead through the same path the App uses. */
  function pasteClipboard(
    session: EditorSession,
    clipboard: TimelineClipClipboardData,
    playheadUs: number,
    id: string,
  ): string {
    const root = session.timelineProject.compositions.root!;
    const plan = buildTimelinePastePlan({
      composition: root,
      clipboard,
      playheadUs,
      reservedIds: projectIdsInUse(session.timelineProject, session.visualProject),
      idGenerator: () => id,
    });
    if (!plan.ok) throw new Error(plan.reason);
    applyTimelineMediaPlacement(
      session,
      audioStateFromProject(session.visualProject),
      plan.transaction,
      timelinePastePlacements(plan.pastes, session.visualProject.assets, {
        width: root.width,
        height: root.height,
      }),
      plan.pastes.map((paste) => ({
        sourceClipId: paste.sourceClipId,
        clipId: paste.clipId,
        ...(paste.state === undefined ? {} : { state: paste.state }),
      })),
    );
    return plan.pastedClipIds[0]!;
  }

  it('gives the pasted controller the source transform, crop and opacity, and re-creates its keyframes', () => {
    const { timeline, root, visual, sourceClip, sourceControllerId } = lookFixture();
    const session = new EditorSession(memoryStorage(), timeline, visual);
    const sourceAnimations = clipAnimations(session, sourceClip.id);
    expect(sourceAnimations).toHaveLength(1);

    const clipboard = copyTimelineClips(root, [sourceClip.id], visual)!;
    const pastedId = pasteClipboard(session, clipboard, root.durationUs + 1_000_000, 'pasted-look');
    const controllerId = `media-controller-${pastedId}`;

    expect(readClipObjectMap(session.visualProject)[pastedId]).toBe(controllerId);
    expect(session.visualProject.visualObjects[controllerId]?.transform).toEqual(
      session.visualProject.visualObjects[sourceControllerId]?.transform,
    );
    expect(session.visualProject.visualObjects[controllerId]?.transform).toEqual(look);
    expect(clipAnimations(session, pastedId)).toEqual(retargeted(sourceAnimations, pastedId));
    expect(clipAnimations(session, sourceClip.id)).toEqual(sourceAnimations);
  });

  it('keeps the keyframes and the controller look when a cut clip is pasted', () => {
    const { timeline, root, visual, sourceClip } = lookFixture();
    const session = new EditorSession(memoryStorage(), timeline, visual);
    const sourceAnimations = clipAnimations(session, sourceClip.id);

    const cut = buildTimelineCutPlan({
      composition: root,
      selectedClipIds: [sourceClip.id],
      visualProject: visual,
    });
    if (!cut.ok) throw new Error(cut.reason);
    applyTimelineMediaPlacement(session, audioStateFromProject(visual), cut.transaction, []);
    expect(clipAnimations(session, sourceClip.id)).toHaveLength(0);

    const pastedId = pasteClipboard(
      session,
      cut.clipboard,
      root.durationUs + 1_000_000,
      'pasted-cut',
    );
    const controllerId = `media-controller-${pastedId}`;

    expect(session.visualProject.visualObjects[controllerId]?.transform).toEqual(look);
    expect(clipAnimations(session, pastedId)).toEqual(retargeted(sourceAnimations, pastedId));
  });

  it('undoes a media paste as one step: the clip, its controller and its keyframes', () => {
    const { timeline, root, visual, sourceClip } = lookFixture();
    const session = new EditorSession(memoryStorage(), timeline, visual);
    const clipboard = copyTimelineClips(root, [sourceClip.id], visual)!;
    const pastedId = pasteClipboard(session, clipboard, root.durationUs + 1_000_000, 'pasted-undo');
    const controllerId = `media-controller-${pastedId}`;
    const clipIds = () =>
      session.timelineProject.compositions
        .root!.tracks.flatMap((track) => track.clips)
        .map((clip) => clip.id);
    expect(clipIds()).toContain(pastedId);
    expect(clipAnimations(session, pastedId)).toHaveLength(1);

    session.undo();

    expect(clipIds()).not.toContain(pastedId);
    expect(session.visualProject.visualObjects[controllerId]).toBeUndefined();
    expect(readClipObjectMap(session.visualProject)[pastedId]).toBeUndefined();
    expect(clipAnimations(session, pastedId)).toHaveLength(0);
    expect(clipAnimations(session, sourceClip.id)).toHaveLength(1);

    session.redo();

    expect(clipIds()).toContain(pastedId);
    expect(session.visualProject.visualObjects[controllerId]?.transform).toEqual(look);
    expect(clipAnimations(session, pastedId)).toHaveLength(1);
  });

  /** A composition-time position keyframe curve (x and y) on one visual object. */
  const positionAnimation = (controllerId: string, timesUs: readonly number[]) => ({
    binding: {
      ownerKind: 'visual-object' as const,
      ownerId: controllerId,
      propertyId: 'visual.transform.position',
      timeDomain: 'composition' as const,
    },
    value: {
      kind: 'vector' as const,
      curve: {
        x: {
          keyframes: timesUs.map((timeUs, index) => ({
            timeUs,
            value: 100 * (index + 1),
            interpolation: 'linear' as const,
          })),
        },
        y: {
          keyframes: timesUs.map((timeUs, index) => ({
            timeUs,
            value: -50 * (index + 1),
            interpolation: 'linear' as const,
          })),
        },
      },
    },
  });

  /** The lookFixture project with a position keyframe pair on the source controller (10 s, 12 s). */
  function withPositionKeys(
    visual: ReturnType<typeof lookFixture>['visual'],
    controllerId: string,
  ) {
    const animation = positionAnimation(controllerId, [10_000_000, 12_000_000]);
    return {
      ...visual,
      propertyAnimations: {
        ...visual.propertyAnimations,
        [canonicalBindingKey(animation.binding)]: animation,
      },
    };
  }

  /** Composition times of every position key of one visual object, x then y. */
  const positionKeyTimes = (session: EditorSession, objectId: string): number[] =>
    Object.values(session.visualProject.propertyAnimations ?? {})
      .filter(
        (animation) =>
          animation.binding.ownerKind === 'visual-object' &&
          animation.binding.ownerId === objectId &&
          animation.value.kind === 'vector',
      )
      .flatMap((animation) =>
        animation.value.kind === 'vector'
          ? Object.values(animation.value.curve).flatMap((curve) =>
              curve.keyframes.map((key) => key.timeUs),
            )
          : [],
      );

  it('moves a pasted controller position keyframes with the clip to the pasted playhead', () => {
    const { timeline, root, visual, sourceClip, sourceControllerId } = lookFixture();
    const withKeys = withPositionKeys(visual, sourceControllerId);
    const session = new EditorSession(memoryStorage(), timeline, withKeys);
    expect(positionKeyTimes(session, sourceControllerId)).toEqual([
      10_000_000, 12_000_000, 10_000_000, 12_000_000,
    ]);

    const clipboard = copyTimelineClips(root, [sourceClip.id], withKeys)!;
    const pastedId = pasteClipboard(session, clipboard, 40_000_000, 'pasted-position');
    const controllerId = `media-controller-${pastedId}`;

    // The pasted clip starts at 40 s, 30 s after the source at 10 s: its keys move by 30 s.
    expect(positionKeyTimes(session, controllerId)).toEqual([
      40_000_000, 42_000_000, 40_000_000, 42_000_000,
    ]);
    expect(positionKeyTimes(session, sourceControllerId)).toEqual([
      10_000_000, 12_000_000, 10_000_000, 12_000_000,
    ]);
  });

  it('moves the keyframes of a cut clip to its pasted playhead', () => {
    const { timeline, root, visual, sourceClip, sourceControllerId } = lookFixture();
    const withKeys = withPositionKeys(visual, sourceControllerId);
    const session = new EditorSession(memoryStorage(), timeline, withKeys);

    const cut = buildTimelineCutPlan({
      composition: root,
      selectedClipIds: [sourceClip.id],
      visualProject: withKeys,
    });
    if (!cut.ok) throw new Error(cut.reason);
    applyTimelineMediaPlacement(session, audioStateFromProject(withKeys), cut.transaction, []);

    const pastedId = pasteClipboard(session, cut.clipboard, 40_000_000, 'pasted-cut-position');
    expect(positionKeyTimes(session, `media-controller-${pastedId}`)).toEqual([
      40_000_000, 42_000_000, 40_000_000, 42_000_000,
    ]);
  });

  it('restores the original controller and clip keyframes when a cut is undone', () => {
    const { timeline, root, visual, sourceClip, sourceControllerId } = lookFixture();
    const withKeys = withPositionKeys(visual, sourceControllerId);
    const session = new EditorSession(memoryStorage(), timeline, withKeys);
    const before = session.visualProject.propertyAnimations;
    const sourceAnimations = clipAnimations(session, sourceClip.id);
    expect(sourceAnimations).toHaveLength(1);

    const cut = buildTimelineCutPlan({
      composition: root,
      selectedClipIds: [sourceClip.id],
      visualProject: withKeys,
    });
    if (!cut.ok) throw new Error(cut.reason);
    applyTimelineMediaPlacement(session, audioStateFromProject(withKeys), cut.transaction, []);
    expect(clipAnimations(session, sourceClip.id)).toHaveLength(0);

    session.undo();

    expect(session.visualProject.propertyAnimations).toEqual(before);
    expect(clipAnimations(session, sourceClip.id)).toEqual(sourceAnimations);
    expect(positionKeyTimes(session, sourceControllerId)).toEqual([
      10_000_000, 12_000_000, 10_000_000, 12_000_000,
    ]);
  });
});
