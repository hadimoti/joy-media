import { describe, expect, it } from 'vitest';
import {
  createSpeedCurvePlacement,
  createSpeedCurveSampler,
  sampleTimeRemap,
  resolveSpeedCurveEdit,
  trimSpeedCurve,
  validateSpikeProject,
  VIDEO_MASK_SOURCE_PLUGIN_KEY,
  type AssetRecordV1,
  type SpikeProject,
  type VideoClip,
} from '@joy-media/project-schema';
import {
  createLegacyAnimationFixture,
  emptySpikeProject,
  makeVideoClip,
  withClips,
} from '@joy-media/test-fixtures';
import { applyCommand, validateCommandEnvelope, type SpikeCommand } from './commands.js';
import { applyRecordedTransaction, applyTransaction, ProjectHistory } from './history.js';
import { repointClipsTransaction } from './media-replacement.js';
import {
  assessAuthoredCurveCoherence,
  planCurveAssetReplacement,
  planCurveDirectionChange,
  planCurveRateChange,
} from './speed-curve-lifecycle.js';

const original = createSpeedCurvePlacement(
  {
    version: 1,
    preservePitch: true,
    points: [
      { at: 0, speed: 1, easing: 'smooth' },
      { at: 1, speed: 3, easing: 'hold' },
    ],
  },
  { startUs: 30, endUs: 8_192_030, mediaDurationUs: 9_000_000, direction: 'forward' },
  4_096_000,
);
const clocks = { sourceFrameRate: { num: 30_000, den: 1_001 }, audioSampleRate: 48_000 };
const edit = resolveSpeedCurveEdit(trimSpeedCurve(original, 1_024_000, 3_072_000), clocks);
if (!edit.ok) throw new Error(edit.reason);
const clip: VideoClip = {
  id: 'authored',
  kind: 'video',
  assetId: 'asset-a',
  startUs: 0,
  durationUs: edit.placement.durationUs,
  sourceInUs: edit.remap.keyframes[0]!.sourceTimeUs,
  timeRemap: edit.remap,
  speedCurve: {
    version: 1,
    placement: edit.placement,
    effectiveSpeedScale: edit.effectiveSpeedScale,
    pitchMode: 'preserve',
    assetId: 'asset-a',
    kind: 'video',
    sha256: 'a'.repeat(64),
    bytes: 421,
    ...clocks,
  },
};
const target = { compositionId: 'root', trackId: 'track-0', clipId: clip.id };
const project = withClips(emptySpikeProject({ trackCount: 1, durationUs: 10_000_000 }), 'track-0', [
  clip,
]);

describe('authored speed command protection', () => {
  it.each([
    { type: 'timeline.setTimeRemap', payload: { ...target } },
    {
      type: 'timeline.setTimeRemap',
      payload: {
        ...target,
        timeRemap: {
          version: 2,
          direction: 'forward',
          keyframes: [{ timeUs: 0, sourceTimeUs: clip.sourceInUs, interpolation: 'hold' }],
        },
      },
    },
    { type: 'timeline.setClipAsset', payload: { ...target, assetId: 'other' } },
    { type: 'timeline.setClipRate', payload: { ...target, playbackRate: 0 } },
    { type: 'timeline.setClipRate', payload: { ...target, playbackRate: 2 } },
    { type: 'timeline.toggleClipReverse', payload: target },
    {
      type: 'timeline.freezeFrame',
      payload: {
        ...target,
        atUs: 1_000_000,
        holdUs: 200_000,
        freezeClipId: 'hold',
        rightClipId: 'right',
      },
    },
  ] as SpikeCommand[])(
    'rejects stale authored metadata after $type without mutation',
    (command) => {
      expect(validateSpikeProject(project)).toEqual([]);
      const before = JSON.stringify(project);
      expect(() => applyCommand(project, command)).toThrow();
      expect(JSON.stringify(project)).toBe(before);
    },
  );

  it('moves an authored clip without changing its source mapping', () => {
    expect(validateSpikeProject(project)).toEqual([]);
    const result = applyCommand(project, {
      type: 'timeline.moveClip',
      payload: { ...target, newStartUs: 1_000_000 },
    });
    expect(result.project.compositions.root!.tracks[0]!.clips[0]).toEqual({
      ...clip,
      startUs: 1_000_000,
    });
    expect(applyCommand(result.project, result.inverse).project).toEqual(project);
  });
});

const asset: AssetRecordV1 = {
  id: clip.assetId,
  kind: 'video',
  displayName: 'Original',
  sha256: clip.speedCurve!.sha256,
  bytes: clip.speedCurve!.bytes,
  descriptor: { durationUs: original.source.mediaDurationUs, mimeType: 'video/mp4' },
};
const assets = { [asset.id]: asset };

function authoredClip(state: SpikeProject, id = clip.id): VideoClip {
  const match = state.compositions.root!.tracks[0]!.clips.find((item) => item.id === id);
  if (match?.kind !== 'video' || match.speedCurve === undefined)
    throw new Error('Missing authored clip');
  return match;
}

const head = (newStartUs: number) => ({
  type: 'timeline.trimClipStart' as const,
  payload: { ...target, newStartUs },
});
const tail = (newEndUs: number) => ({
  type: 'timeline.trimClipEnd' as const,
  payload: { ...target, newEndUs },
});
const split = (atUs: number) => ({
  type: 'timeline.splitClip' as const,
  payload: { ...target, atUs, newClipId: 'split-right' },
});

describe('retained-domain authored trim and split', () => {
  it.each([
    ['head', head(512_000), { start: 0.375, end: 0.75 }, 512_000, 1_887_030],
    ['tail', tail(1_536_000), { start: 0.25, end: 0.625 }, 0, 1_136_030],
  ] as const)(
    'restricts the original curve on %s trims and replays the exact snapshots',
    (_edge, command, domain, startUs, sourceInUs) => {
      const transaction = { label: 'Trim authored clip', commands: [command] };
      const result = applyTransaction(project, transaction, assets);
      const trimmed = authoredClip(result.project);
      expect(trimmed).toMatchObject({
        startUs,
        durationUs: 1_536_000,
        sourceInUs,
        speedCurve: {
          placement: { source: original.source, curve: original.curve, domain },
          pitchMode: 'preserve',
        },
      });
      const curve = createSpeedCurveSampler(trimmed.speedCurve!.placement);
      const parent = createSpeedCurveSampler(edit.placement);
      for (const localUs of [0, 1, 237_011, 786_457, trimmed.durationUs - 1]) {
        expect(curve.sourceBoundaryAtUs(localUs)).toBeCloseTo(
          parent.sourceBoundaryAtUs(localUs + startUs),
          7,
        );
      }
      expect(sampleTimeRemap(trimmed.timeRemap!, 0)).toBe(sourceInUs);
      expect(validateSpikeProject(result.project)).toEqual([]);
      expect(applyRecordedTransaction(result.project, result.record, 'undo')).toStrictEqual(
        project,
      );
      expect(applyRecordedTransaction(project, result.record, 'redo')).toStrictEqual(
        result.project,
      );
    },
  );

  it('re-extends either edge only inside the retained parent and does not drift through repeated edits', () => {
    const moved = withClips(project, target.trackId, [{ ...clip, startUs: 2_000_000 }]);
    const leftTrim = applyCommand(moved, head(2_432_127), assets).project;
    const trimmed = applyCommand(leftTrim, tail(3_579_921), assets).project;
    const restoredHead = applyCommand(trimmed, head(976_000), assets).project;
    const full = applyCommand(restoredHead, tail(5_072_000), assets).project;
    const fullyRestored = authoredClip(full);
    expect(fullyRestored.speedCurve!.placement).toEqual(original);
    const canonical = resolveSpeedCurveEdit(original, clocks);
    if (!canonical.ok) throw new Error(canonical.reason);
    expect(fullyRestored.timeRemap).toEqual(canonical.remap);
    expect(fullyRestored.sourceInUs).toBe(30);
    expect(() => applyCommand(full, head(975_999), assets)).toThrow(
      expect.objectContaining({ code: 'COMMAND_VALIDATION_SOURCE_BOUNDARY' }),
    );
    expect(() => applyCommand(full, tail(5_072_001), assets)).toThrow(
      expect.objectContaining({ code: 'COMMAND_VALIDATION_SOURCE_BOUNDARY' }),
    );
    const undoExtension = applyCommand(restoredHead, tail(5_072_000), assets).inverse;
    expect(applyCommand(full, undoExtension).project).toStrictEqual(restoredHead);
  });

  it.each(['forward', 'reverse'] as const)(
    'splits the original %s domain and restores the exact order and clip on Undo',
    (direction) => {
      const parent = trimSpeedCurve(
        { ...original, source: { ...original.source, direction } },
        1_024_000,
        3_072_000,
      );
      const compiled = resolveSpeedCurveEdit(parent, clocks);
      if (!compiled.ok) throw new Error(compiled.reason);
      const source: VideoClip = {
        ...clip,
        timeRemap: compiled.remap,
        sourceInUs: compiled.remap.keyframes[0]!.sourceTimeUs,
        speedCurve: {
          ...clip.speedCurve!,
          placement: compiled.placement,
          effectiveSpeedScale: compiled.effectiveSpeedScale,
        },
      };
      const root = project.compositions.root!;
      const neighbor = makeVideoClip('neighbor', 4_000_000, 500_000);
      const initial = {
        ...project,
        compositions: {
          root: { ...root, tracks: [{ ...root.tracks[0]!, clips: [neighbor, source] }] },
        },
      };
      const transaction = { label: 'Split authored clip', commands: [split(512_000)] };
      const result = applyTransaction(initial, transaction, assets);
      const first = authoredClip(result.project);
      const second = authoredClip(result.project, 'split-right');
      expect(first.durationUs).toBe(512_000);
      expect(second).toMatchObject({ startUs: 512_000, durationUs: 1_536_000 });
      expect(first.speedCurve!.placement.domain).toEqual({ start: 0.25, end: 0.375 });
      expect(second.speedCurve!.placement.domain).toEqual({ start: 0.375, end: 0.75 });
      const firstCurve = createSpeedCurveSampler(first.speedCurve!.placement);
      const secondCurve = createSpeedCurveSampler(second.speedCurve!.placement);
      const parentCurve = createSpeedCurveSampler(parent);
      expect(firstCurve.sourceBoundaryAtUs(first.durationUs)).toBe(
        secondCurve.sourceBoundaryAtUs(0),
      );
      for (const localUs of [0, 29, 200_013, second.durationUs - 1]) {
        expect(secondCurve.sourceBoundaryAtUs(localUs)).toBeCloseTo(
          parentCurve.sourceBoundaryAtUs(localUs + 512_000),
          7,
        );
      }
      expect(validateSpikeProject(result.project)).toEqual([]);
      expect(
        validateCommandEnvelope({
          projectId: 'project',
          expectedRevision: 'rev',
          requestId: 'request',
          actor: { type: 'human', id: 'editor' },
          command: JSON.parse(JSON.stringify(result.record.inverses[0]!)),
        }),
      ).toBeUndefined();
      expect(applyRecordedTransaction(result.project, result.record, 'undo')).toStrictEqual(
        initial,
      );
      expect(applyRecordedTransaction(initial, result.record, 'redo')).toStrictEqual(
        result.project,
      );
      const newer = applyCommand(result.project, {
        type: 'timeline.moveClip',
        payload: { ...target, clipId: neighbor.id, newStartUs: 5_000_000 },
      }).project;
      expect(() => applyRecordedTransaction(newer, result.record, 'undo')).toThrow(
        expect.objectContaining({ code: 'COMMAND_CONFLICT_STALE_TARGET' }),
      );
    },
  );

  it('leaves authored trim no-ops outside history and refuses stale sources, locks and linked edits', () => {
    const history = new ProjectHistory(project);
    const before = history.present;
    expect(history.apply({ label: 'Unchanged edge', commands: [head(0)] })).toBe(before);
    expect(history.canUndo).toBe(false);
    const root = project.compositions.root!;
    const locked = {
      ...project,
      compositions: { root: { ...root, tracks: [{ ...root.tracks[0]!, locked: true }] } },
    };
    expect(() => applyCommand(locked, split(100_000), assets)).toThrow(
      expect.objectContaining({ code: 'COMMAND_VALIDATION_TRACK_LOCKED' }),
    );
    const linked = {
      ...project,
      linkGroups: [{ id: 'link-a', compositionId: 'root', clipIds: [clip.id, 'neighbor'] }],
    };
    expect(() => applyCommand(linked, head(512_000), assets)).toThrow(
      expect.objectContaining({ code: 'COMMAND_CONFLICT_LINK_AUTHORITY_UNAVAILABLE' }),
    );
    const shorter = {
      ...asset,
      descriptor: { ...asset.descriptor!, durationUs: 6_000_000 },
    };
    for (const command of [head(512_000), tail(1_800_000), split(512_000)]) {
      expect(() => applyCommand(project, command, { [asset.id]: shorter })).toThrow(
        expect.objectContaining({ code: 'COMMAND_VALIDATION_SOURCE_BOUNDARY' }),
      );
    }
    expect(() => applyCommand(project, tail(1_800_000), assets, () => 'unverified')).toThrow(
      expect.objectContaining({ code: 'COMMAND_VALIDATION_SOURCE_BOUNDARY' }),
    );
  });

  it('refuses mask, transition and replacement audio companions in a paired transaction', () => {
    const visual = { ...createLegacyAnimationFixture(), assets, pluginData: {} };
    const masked = {
      ...visual,
      pluginData: { [VIDEO_MASK_SOURCE_PLUGIN_KEY]: { [clip.id]: 'mask-a' } },
    };
    const transitioned = {
      ...visual,
      transitions: [
        {
          id: 'transition-a',
          trackId: target.trackId,
          leftClipId: 'another',
          rightClipId: clip.id,
          type: 'gl:fade',
          durationUs: 60_000,
        },
      ],
    };
    const processedAudio = {
      ...visual,
      audio: {
        ...visual.audio,
        clips: {
          [clip.id]: { sourceAssetId: 'processed', gain: 1, pan: 0, mute: false, solo: false },
        },
        buses: [],
        effects: [],
      },
    };
    for (const next of [masked, transitioned, processedAudio]) {
      expect(() =>
        applyTransaction(
          project,
          { label: 'Split with companion', commands: [split(512_000)] },
          assets,
          undefined,
          { before: visual, after: next },
        ),
      ).toThrow(expect.objectContaining({ code: 'COMMAND_VALIDATION_UNSUPPORTED' }));
    }
  });
});

describe('authored speed curve lifecycle coherency (4C.2-05)', () => {
  it('inspects legacy and stale documents read-only without mutating them', () => {
    const legacyClip = makeVideoClip('legacy', 0, 1_000_000);
    const beforeLegacy = JSON.stringify(legacyClip);
    expect(assessAuthoredCurveCoherence(legacyClip, asset)).toEqual({ status: 'none' });
    expect(JSON.stringify(legacyClip)).toBe(beforeLegacy);

    const beforeAuthored = JSON.stringify(clip);
    expect(assessAuthoredCurveCoherence(clip, asset)).toEqual({ status: 'coherent' });
    const shrunkAsset: AssetRecordV1 = {
      ...asset,
      descriptor: { ...asset.descriptor!, durationUs: 4_000_000 },
    };
    expect(assessAuthoredCurveCoherence(clip, shrunkAsset).status).toBe('descriptor-shrunk');
    expect(assessAuthoredCurveCoherence(clip, { ...asset, sha256: 'b'.repeat(64) }).status).toBe(
      'stale-identity',
    );
    expect(assessAuthoredCurveCoherence(clip, undefined).status).toBe('unverified');
    expect(JSON.stringify(clip)).toBe(beforeAuthored);
  });

  it('recompiles direction flip and explicitly invalidates on constant rate change with exact Undo/Redo', () => {
    const dirPlan = planCurveDirectionChange(target, clip, asset);
    expect(dirPlan.action).toBe('recompile');
    const dirTx = applyTransaction(
      project,
      { label: 'Flip authored curve direction', commands: [dirPlan.command] },
      assets,
    );
    const flipped = authoredClip(dirTx.project);
    expect(flipped.speedCurve!.placement.source.direction).toBe('reverse');
    expect(flipped.timeRemap!.direction).toBe('reverse');
    expect(validateSpikeProject(dirTx.project)).toEqual([]);
    expect(applyRecordedTransaction(dirTx.project, dirTx.record, 'undo')).toStrictEqual(project);
    expect(applyRecordedTransaction(project, dirTx.record, 'redo')).toStrictEqual(dirTx.project);

    const ratePlan = planCurveRateChange(target, clip, 2, asset);
    expect(ratePlan.action).toBe('invalidate');
    const rateTx = applyTransaction(
      project,
      { label: 'Apply constant 2x rate', commands: [ratePlan.command] },
      assets,
    );
    const constantClip = rateTx.project.compositions.root!.tracks[0]!.clips[0] as VideoClip;
    expect(constantClip.speedCurve).toBeUndefined();
    expect(constantClip.timeRemap).toBeUndefined();
    expect(constantClip.playbackRate).toBe(2);
    expect(validateSpikeProject(rateTx.project)).toEqual([]);
    expect(applyRecordedTransaction(rateTx.project, rateTx.record, 'undo')).toStrictEqual(project);
    expect(applyRecordedTransaction(project, rateTx.record, 'redo')).toStrictEqual(rateTx.project);
  });

  it('recompiles compatible replace/relink/moderate-shrink and invalidates incompatible shrink while keeping corrective edits possible', () => {
    // 1. Replace with a longer verified asset via repointClipsTransaction -> recompiles curve cleanly.
    const longerReplacement: AssetRecordV1 = {
      id: 'asset-b',
      kind: 'video',
      displayName: 'Longer replacement',
      sha256: 'b'.repeat(64),
      bytes: 999,
      descriptor: { mimeType: 'video/mp4', durationUs: 12_000_000 },
    };
    const replaceTx = applyTransaction(
      project,
      repointClipsTransaction(project, asset.id, longerReplacement.id, 'Replace media', {
        [asset.id]: asset,
        [longerReplacement.id]: longerReplacement,
      }),
      { [asset.id]: asset, [longerReplacement.id]: longerReplacement },
    );
    const replaced = authoredClip(replaceTx.project);
    expect(replaced.assetId).toBe('asset-b');
    expect(replaced.speedCurve!.sha256).toBe('b'.repeat(64));
    expect(replaced.speedCurve!.placement.source.mediaDurationUs).toBe(12_000_000);
    expect(validateSpikeProject(replaceTx.project)).toEqual([]);
    expect(applyRecordedTransaction(replaceTx.project, replaceTx.record, 'undo')).toStrictEqual(
      project,
    );
    expect(applyRecordedTransaction(project, replaceTx.record, 'redo')).toStrictEqual(
      replaceTx.project,
    );

    // 2. Relink same assetId with new sha256/bytes and moderate shrink (still >= source.endUs 8_192_030) -> recompiles!
    const relinkedModShrink: AssetRecordV1 = {
      ...asset,
      sha256: 'c'.repeat(64),
      bytes: 512,
      descriptor: { mimeType: 'video/mp4', durationUs: 8_500_000 },
    };
    const relinkPlan = planCurveAssetReplacement(target, clip, relinkedModShrink);
    expect(relinkPlan.action).toBe('recompile');
    const relinkTx = applyTransaction(
      project,
      { label: 'Relink & recompile curve', commands: [relinkPlan.command] },
      { [asset.id]: relinkedModShrink },
    );
    const relinked = authoredClip(relinkTx.project);
    expect(relinked.speedCurve!.sha256).toBe('c'.repeat(64));
    expect(relinked.speedCurve!.placement.source.mediaDurationUs).toBe(8_500_000);
    expect(validateSpikeProject(relinkTx.project)).toEqual([]);
    expect(applyRecordedTransaction(relinkTx.project, relinkTx.record, 'undo')).toStrictEqual(
      project,
    );
    expect(applyRecordedTransaction(project, relinkTx.record, 'redo')).toStrictEqual(
      relinkTx.project,
    );

    // 3. Descriptor shrink below source.endUs (9s -> 4s) -> explicitly invalidates stale curve, clamps into 4s,
    //    allows subsequent corrective trim, and supports exact Undo back to pre-correction snapshot!
    const shrunkAsset: AssetRecordV1 = {
      ...asset,
      sha256: 'd'.repeat(64),
      bytes: 300,
      descriptor: { mimeType: 'video/mp4', durationUs: 4_000_000 },
    };
    const shrinkPlan = planCurveAssetReplacement(target, clip, shrunkAsset);
    expect(shrinkPlan.action).toBe('invalidate');
    const shrinkTx = applyTransaction(
      project,
      { label: 'Invalidate shrunk curve', commands: [shrinkPlan.command] },
      { [asset.id]: shrunkAsset },
    );
    const invalidated = shrinkTx.project.compositions.root!.tracks[0]!.clips[0] as VideoClip;
    expect(invalidated.speedCurve).toBeUndefined();
    expect(invalidated.timeRemap).toBeUndefined();
    expect(invalidated.sourceInUs + invalidated.durationUs).toBeLessThanOrEqual(4_000_000);
    expect(validateSpikeProject(shrinkTx.project)).toEqual([]);
    // Subsequent corrective trim edit on the invalidated clip works cleanly!
    const trimmedAfterInvalidation = applyCommand(
      shrinkTx.project,
      {
        type: 'timeline.trimClipEnd',
        payload: { ...target, newEndUs: invalidated.startUs + 1_000_000 },
      },
      { [asset.id]: shrunkAsset },
    );
    expect(
      trimmedAfterInvalidation.project.compositions.root!.tracks[0]!.clips[0]!.durationUs,
    ).toBe(1_000_000);
    expect(applyRecordedTransaction(shrinkTx.project, shrinkTx.record, 'undo')).toStrictEqual(
      project,
    );
    expect(applyRecordedTransaction(project, shrinkTx.record, 'redo')).toStrictEqual(
      shrinkTx.project,
    );

    // 4. Replace with much shorter different asset -> explicitly invalidates stale curve with exact Undo/Redo!
    const shortOther: AssetRecordV1 = {
      id: 'asset-short',
      kind: 'video',
      displayName: 'Short clip',
      sha256: 'e'.repeat(64),
      bytes: 200,
      descriptor: { mimeType: 'video/mp4', durationUs: 1_500_000 },
    };
    const shortReplaceTx = applyTransaction(
      project,
      repointClipsTransaction(project, asset.id, shortOther.id, 'Replace with shorter media', {
        [asset.id]: asset,
        [shortOther.id]: shortOther,
      }),
      { [asset.id]: asset, [shortOther.id]: shortOther },
    );
    const shortReplaced = shortReplaceTx.project.compositions.root!.tracks[0]!
      .clips[0] as VideoClip;
    expect(shortReplaced.assetId).toBe('asset-short');
    expect(shortReplaced.speedCurve).toBeUndefined();
    expect(shortReplaced.timeRemap).toBeUndefined();
    expect(shortReplaced.sourceInUs + shortReplaced.durationUs).toBeLessThanOrEqual(1_500_000);
    expect(validateSpikeProject(shortReplaceTx.project)).toEqual([]);
    expect(
      applyRecordedTransaction(shortReplaceTx.project, shortReplaceTx.record, 'undo'),
    ).toStrictEqual(project);
    expect(applyRecordedTransaction(project, shortReplaceTx.record, 'redo')).toStrictEqual(
      shortReplaceTx.project,
    );
  });
});
