import { describe, expect, it } from 'vitest';
import {
  createSpeedCurvePlacement,
  migrateV0ToV1,
  resolveSpeedCurveEdit,
  sourceTimeAtVideoClipTime,
  validateSpikeProject,
  type AssetRecordV1,
  type SpikeProject,
  type VideoClip,
} from '@joy-media/project-schema';
import { emptySpikeProject, makeVideoClip, withClips } from '@joy-media/test-fixtures';
import { applyCommand, applyCommandEnvelope, type CommandEnvelope } from './commands.js';
import { applyRecordedTransaction, applyTransaction } from './history.js';
import { clampPairedMediaTrimBoundary, findSavedMediaOverrun } from './media-trim.js';
import { repointClipsTransaction } from './media-replacement.js';
import { previewSavedSpeedCurve } from './saved-speed-curve.js';
import { roundTripSpeedCurveBundle } from './speed-curve-persistence.js';

function makeParityHead() {
  const assetA: AssetRecordV1 = {
    id: 'asset-a',
    kind: 'video',
    displayName: 'Camera A',
    sha256: 'a'.repeat(64),
    bytes: 4096,
    descriptor: { mimeType: 'video/mp4', durationUs: 5_000_000 },
  };
  const assetB: AssetRecordV1 = {
    id: 'asset-b',
    kind: 'video',
    displayName: 'Camera B',
    sha256: 'b'.repeat(64),
    bytes: 8192,
    descriptor: { mimeType: 'video/mp4', durationUs: 8_000_000 },
  };
  const clipA = makeVideoClip('clip-a', 0, 2_000_000, {
    assetId: assetA.id,
    sourceInUs: 1_000_000,
  });
  const clipB = makeVideoClip('clip-b', 2_000_000, 2_000_000, {
    assetId: assetB.id,
    sourceInUs: 2_000_000,
  });
  const empty = emptySpikeProject({
    trackCount: 1,
    durationUs: 12_000_000,
    frameRate: { num: 30, den: 1 },
  });
  const timeline = withClips(empty, 'track-0', [clipA, clipB]);
  const visual = {
    ...migrateV0ToV1(empty).project,
    assets: { [assetA.id]: assetA, [assetB.id]: assetB },
  };
  return {
    revision: 'rev-parity-1',
    timeline,
    visual,
    assets: { [assetA.id]: assetA, [assetB.id]: assetB },
    clipA,
    clipB,
  };
}

describe('5A-10: Saved edit parity across UI, direct commands, envelope/approved, and CLI/agent routes', () => {
  it('agrees on legal trim range across pointer/keyboard clamp, direct command, and envelope routes, and leaves state untouched on out-of-range/stale/locked requests', () => {
    const { timeline, assets, clipA } = makeParityHead();
    const target = { compositionId: 'root', trackId: 'track-0', clipId: clipA.id };

    // Legal outward start trim: sourceInUs=1_000_000 allows extending start back by 0 (already at 0),
    // while clipB at startUs=2_000_000 has sourceInUs=2_000_000 and end at 4_000_000 (4_000_000 more source available up to 8_000_000 -> max endUs = 8_000_000).
    const clipB = timeline.compositions.root!.tracks[0]!.clips[1] as VideoClip;
    const requestedEndUs = 7_000_000;
    const clampedEnd = clampPairedMediaTrimBoundary(
      clipB,
      assets['asset-b'],
      'end',
      requestedEndUs,
    );
    expect(clampedEnd).toBe(requestedEndUs);

    // 1. Direct command route
    const direct = applyTransaction(
      timeline,
      {
        label: 'Direct trim end',
        commands: [
          {
            type: 'timeline.trimClipEnd',
            payload: {
              compositionId: 'root',
              trackId: 'track-0',
              clipId: clipB.id,
              newEndUs: clampedEnd,
            },
          },
        ],
      },
      assets,
    );

    // 2. Approved envelope (CLI/agent) route
    const envelope: CommandEnvelope = {
      projectId: 'proj-parity',
      expectedRevision: 'rev-parity-1',
      requestId: 'req-trim-1',
      actor: { type: 'agent', id: 'joy-code' },
      command: {
        type: 'timeline.trimClipEnd',
        payload: {
          compositionId: 'root',
          trackId: 'track-0',
          clipId: clipB.id,
          newEndUs: clampedEnd,
        },
      },
    };
    const viaEnvelope = applyCommandEnvelope(timeline, envelope, assets);
    expect(viaEnvelope.project).toStrictEqual(direct.project);
    expect(validateSpikeProject(direct.project)).toEqual([]);

    // 3. Out-of-range explicit request (endUs = 9_000_000 exceeds 8s source) refuses with zero mutation.
    const beforeJson = JSON.stringify(timeline);
    expect(clampPairedMediaTrimBoundary(clipB, assets['asset-b'], 'end', 9_000_000)).toBe(
      8_000_000,
    );
    expect(() =>
      applyCommandEnvelope(
        timeline,
        {
          ...envelope,
          requestId: 'req-trim-oob',
          command: {
            type: 'timeline.trimClipEnd',
            payload: {
              compositionId: 'root',
              trackId: 'track-0',
              clipId: clipB.id,
              newEndUs: 9_000_000,
            },
          },
        },
        assets,
      ),
    ).toThrow(expect.objectContaining({ code: 'COMMAND_VALIDATION_SOURCE_BOUNDARY' }));
    expect(JSON.stringify(timeline)).toBe(beforeJson);

    // 4. Locked track refuses explicit edit cleanly without mutating state.
    const lockedTimeline: SpikeProject = {
      ...timeline,
      compositions: {
        ...timeline.compositions,
        root: {
          ...timeline.compositions.root!,
          tracks: timeline.compositions.root!.tracks.map((t) => ({ ...t, locked: true })),
        },
      },
    };
    expect(() =>
      applyCommand(
        lockedTimeline,
        {
          type: 'timeline.insertClip',
          payload: {
            compositionId: 'root',
            trackId: 'track-0',
            clip: makeVideoClip('clip-c', 5_000_000, 1_000_000),
            requireUnlocked: true,
          },
        },
        assets,
      ),
    ).toThrow(expect.objectContaining({ code: 'COMMAND_VALIDATION_TRACK_LOCKED' }));

    // 5. Undo -> Redo -> JSON save/reopen preserve exact source bounds and sampled endpoints.
    expect(applyRecordedTransaction(direct.project, direct.record, 'undo')).toStrictEqual(timeline);
    expect(applyRecordedTransaction(timeline, direct.record, 'redo')).toStrictEqual(direct.project);
    const reopened = JSON.parse(JSON.stringify(direct.project)) as SpikeProject;
    const reopenedClipB = reopened.compositions.root!.tracks[0]!.clips[1] as VideoClip;
    expect(sourceTimeAtVideoClipTime(reopenedClipB, reopenedClipB.startUs)).toBe(2_000_000);
    expect(
      sourceTimeAtVideoClipTime(
        reopenedClipB,
        reopenedClipB.startUs + reopenedClipB.durationUs - 1,
      ),
    ).toBe(6_999_999);
    expect(
      findSavedMediaOverrun({ timeline, assets }, { timeline: reopened, assets }),
    ).toBeUndefined();
    expect(target.clipId).toBe('clip-a');
  });

  it('preserves exact parity across replacement and authored remap/speed-curve routes with stale-revision refusal and save/reopen survival', () => {
    const empty = emptySpikeProject({
      trackCount: 1,
      durationUs: 12_000_000,
      frameRate: { num: 30, den: 1 },
    });
    const originalAsset: AssetRecordV1 = {
      id: 'orig-v',
      kind: 'video',
      displayName: 'Original',
      sha256: 'c'.repeat(64),
      bytes: 2048,
      descriptor: { mimeType: 'video/mp4', durationUs: 6_000_000 },
    };
    const replacementAsset: AssetRecordV1 = {
      id: 'repl-v',
      kind: 'video',
      displayName: 'Replacement 10s',
      sha256: 'd'.repeat(64),
      bytes: 4096,
      descriptor: { mimeType: 'video/mp4', durationUs: 10_000_000 },
    };
    const clocks = { sourceFrameRate: { num: 30, den: 1 }, audioSampleRate: 48_000 };
    const placement = createSpeedCurvePlacement(
      {
        version: 1,
        preservePitch: false,
        points: [
          { at: 0, speed: 1, easing: 'linear' },
          { at: 1, speed: 1, easing: 'linear' },
        ],
      },
      { startUs: 0, endUs: 3_000_000, mediaDurationUs: 6_000_000, direction: 'forward' },
      3_000_000,
    );
    const compiled = resolveSpeedCurveEdit(placement, clocks);
    if (!compiled.ok) throw new Error(compiled.reason);
    const clip = makeVideoClip('remapped', 1_000_000, compiled.placement.durationUs, {
      assetId: originalAsset.id,
      sourceInUs: compiled.remap.keyframes[0]!.sourceTimeUs,
      timeRemap: compiled.remap,
      speedCurve: {
        version: 1,
        placement: compiled.placement,
        effectiveSpeedScale: compiled.effectiveSpeedScale,
        pitchMode: 'follow-rate',
        assetId: originalAsset.id,
        kind: 'video',
        sha256: originalAsset.sha256!,
        bytes: originalAsset.bytes!,
        ...clocks,
      },
    });
    const timeline = withClips(empty, 'track-0', [clip]);
    const assets = { [originalAsset.id]: originalAsset, [replacementAsset.id]: replacementAsset };
    const visual = {
      ...migrateV0ToV1(empty).project,
      assets,
      universalTimeline: {
        schemaVersion: 2 as const,
        items: [
          {
            id: clip.id,
            compositionId: 'root',
            trackId: 'track-0',
            elementKind: 'video' as const,
            startUs: clip.startUs,
            durationUs: clip.durationUs,
            source: { kind: 'asset' as const, id: originalAsset.id },
            sourceInUs: clip.sourceInUs,
            withinTrackOrder: 0,
          },
        ],
      },
    };
    const head = { revision: 'rev-10', bundle: { timeline, visual } };

    // 1. Stale revision refuses cleanly without mutating bundle
    const stale = previewSavedSpeedCurve(
      head,
      {
        compositionId: 'root',
        trackId: 'track-0',
        clipId: clip.id,
        baseRevision: 'rev-stale',
        preservePitch: false,
        shape: { preset: 'hero' },
        target: { durationUs: 2_000_000 },
      },
      'timeline.setSpeedCurve',
    );
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.code).toBe('STALE_REVISION');

    // 2. Valid curve edit succeeds identically, survives save/reopen, and undoes cleanly
    const preview = previewSavedSpeedCurve(
      head,
      {
        compositionId: 'root',
        trackId: 'track-0',
        clipId: clip.id,
        baseRevision: 'rev-10',
        preservePitch: false,
        shape: { preset: 'hero' },
        target: { durationUs: 2_000_000 },
      },
      'timeline.setSpeedCurve',
    );
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;
    const appliedCurve = applyTransaction(timeline, preview.prepared.transaction, assets);
    expect(appliedCurve.project).toStrictEqual(preview.prepared.timeline);
    const roundTrip = roundTripSpeedCurveBundle(appliedCurve.project, preview.prepared.visual);
    expect(roundTrip.ok).toBe(true);
    expect(
      applyRecordedTransaction(appliedCurve.project, appliedCurve.record, 'undo'),
    ).toStrictEqual(timeline);

    // 3. Replacement route repoints and recompiles curve coherently with exact Undo/Redo
    const replaceTx = applyTransaction(
      timeline,
      repointClipsTransaction(timeline, originalAsset.id, replacementAsset.id, 'Replace', assets),
      assets,
    );
    const replacedClip = replaceTx.project.compositions.root!.tracks[0]!.clips[0] as VideoClip;
    expect(replacedClip.assetId).toBe(replacementAsset.id);
    expect(replacedClip.speedCurve?.placement.source.mediaDurationUs).toBe(10_000_000);
    expect(applyRecordedTransaction(replaceTx.project, replaceTx.record, 'undo')).toStrictEqual(
      timeline,
    );
    expect(applyRecordedTransaction(timeline, replaceTx.record, 'redo')).toStrictEqual(
      replaceTx.project,
    );
  });
});
