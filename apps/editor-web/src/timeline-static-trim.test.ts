import { applyRecordedTransaction, applyTransaction } from '@joy-media/commands';
import type { AssetRecordV1 } from '@joy-media/project-schema';
import { emptySpikeProject, makeVideoClip } from '@joy-media/test-fixtures';
import { describe, expect, it } from 'vitest';
import { canTrimStill, staticTrimCommands } from './timeline-static-trim.js';
import { INITIAL_EDITOR_PROJECT } from './editor-project.js';
import { CLIP_OBJECTS_PLUGIN_KEY } from './sticker-bindings.js';

const asset: AssetRecordV1 = {
  id: 'still',
  kind: 'image',
  displayName: 'Still',
  descriptor: { mimeType: 'image/png', durationUs: 1 },
};

function fixture(nextStartUs = 7_000_000, sourceInUs = 0) {
  const base = emptySpikeProject({ trackCount: 1, durationUs: 9_000_000 });
  const compositionId = base.rootCompositionId;
  const composition = base.compositions[compositionId]!;
  const clip = makeVideoClip('still-clip', 3_000_000, 3_000_000, {
    assetId: asset.id,
    sourceInUs,
  });
  const previous = makeVideoClip('previous', 0, 1_000_000);
  const next = makeVideoClip('next', nextStartUs, 1_000_000);
  const track = { ...composition.tracks[0]!, clips: [previous, clip, next] };
  const project = {
    ...base,
    compositions: { [compositionId]: { ...composition, tracks: [track] } },
  };
  return { clip, compositionId, project, trackId: track.id, previous, next };
}

describe('static trim commands', () => {
  it.each([
    { edge: 'start', timeUs: 1_000_000, startUs: 1_000_000, durationUs: 5_000_000 },
    { edge: 'start', timeUs: 5_000_000, startUs: 5_000_000, durationUs: 1_000_000 },
    { edge: 'end', timeUs: 7_000_000, startUs: 3_000_000, durationUs: 4_000_000 },
    { edge: 'end', timeUs: 4_000_000, startUs: 3_000_000, durationUs: 1_000_000 },
  ] as const)(
    'trims $edge to $timeUs and restores the entire project on undo',
    ({ edge, timeUs, startUs, durationUs }) => {
      // The following clip touches the old end in the shrink-start case, so
      // moving first would fail even though the final trim fits.
      const nextStartUs = edge === 'start' && timeUs > 3_000_000 ? 6_000_000 : 7_000_000;
      const { clip, compositionId, project, trackId, previous, next } = fixture(nextStartUs);
      const transaction = {
        label: 'Trim static clip',
        commands: staticTrimCommands(compositionId, trackId, clip, edge, timeUs),
      };
      const result = applyTransaction(project, transaction, { [asset.id]: asset });
      expect(result.project.compositions[compositionId]!.tracks[0]!.clips).toEqual([
        previous,
        { ...clip, startUs, durationUs },
        next,
      ]);
      const undone = applyRecordedTransaction(result.project, result.record, 'undo');
      expect(undone).toEqual(project);
      expect(applyRecordedTransaction(undone, result.record, 'redo')).toEqual(result.project);
    },
  );

  it('keeps a legacy positive source offset through an extension', () => {
    const { clip, compositionId, project, trackId } = fixture(7_000_000, 500_000);
    const commands = staticTrimCommands(compositionId, trackId, clip, 'start', 1_000_000);
    const result = applyTransaction(
      project,
      { label: 'Extend still', commands },
      { [asset.id]: asset },
    );
    expect(result.project.compositions[compositionId]!.tracks[0]!.clips[1]).toEqual({
      ...clip,
      startUs: 1_000_000,
      durationUs: 5_000_000,
    });
  });

  it.each([
    { edge: 'start', timeUs: 999_999 },
    { edge: 'end', timeUs: 7_000_001 },
  ] as const)(
    'fails atomically when the $edge extension overlaps its neighbor',
    ({ edge, timeUs }) => {
      const { clip, compositionId, project, trackId } = fixture();
      const before = structuredClone(project);
      const commands = staticTrimCommands(compositionId, trackId, clip, edge, timeUs);
      expect(() => applyTransaction(project, { label: 'Overlap', commands })).toThrow(
        /overlaps clip/,
      );
      expect(project).toEqual(before);
    },
  );

  it('emits no transaction commands when either boundary stays in place', () => {
    const { clip, compositionId, trackId } = fixture();
    expect(staticTrimCommands(compositionId, trackId, clip, 'start', clip.startUs)).toEqual([]);
    expect(
      staticTrimCommands(compositionId, trackId, clip, 'end', clip.startUs + clip.durationUs),
    ).toEqual([]);
  });
});

describe('still trim qualification', () => {
  it.each([
    'unbound',
    'compatible',
    'conflicting',
    'unresolved',
    'ambiguous',
    'linked',
    'retimed',
    'reversed',
    'rate',
    'wrong-asset-id',
  ] as const)('qualifies only a uniquely owned compatible still: %s', (scenario) => {
    const { project: base, clip, compositionId } = fixture();
    const root = base.compositions[compositionId]!;
    const object = {
      id: 'object',
      kind: 'image' as const,
      assetId: clip.assetId,
      transform: {
        x: 0,
        y: 0,
        scaleX: 1,
        scaleY: 1,
        rotationDeg: 0,
        opacity: 1,
        crop: { left: 0, top: 0, right: 0, bottom: 0 },
      },
    };
    const actualClip =
      scenario === 'retimed'
        ? {
            ...clip,
            timeRemap: {
              version: 2 as const,
              direction: 'forward' as const,
              keyframes: [{ timeUs: 0, sourceTimeUs: 0, interpolation: 'linear' as const }],
            },
          }
        : scenario === 'reversed'
          ? { ...clip, reversed: true }
          : scenario === 'rate'
            ? { ...clip, playbackRate: 2 }
            : clip;
    const tracks = root.tracks.map((track) => ({
      ...track,
      clips: track.clips.map((item) => (item.id === clip.id ? actualClip : item)),
    }));
    const project = {
      ...base,
      compositions: {
        ...base.compositions,
        [compositionId]: {
          ...root,
          tracks:
            scenario === 'ambiguous'
              ? [...tracks, { ...tracks[0]!, id: 'duplicate-track', clips: [actualClip] }]
              : tracks,
        },
      },
      ...(scenario === 'linked'
        ? { linkGroups: [{ id: 'link', compositionId, clipIds: [clip.id, 'previous'] }] }
        : {}),
    };
    const entry: AssetRecordV1 =
      scenario === 'unresolved'
        ? { ...asset, originalIdentity: { state: 'unresolved-import' } }
        : scenario === 'wrong-asset-id'
          ? { ...asset, id: 'other' }
          : asset;
    const bound = scenario === 'compatible' || scenario === 'conflicting';
    const visual = {
      ...INITIAL_EDITOR_PROJECT,
      assets: { [clip.assetId]: entry },
      visualObjects: {
        object: scenario === 'conflicting' ? { ...object, assetId: 'other' } : object,
      },
      pluginData: bound ? { [CLIP_OBJECTS_PLUGIN_KEY]: { [clip.id]: 'object' } } : {},
    };
    expect(canTrimStill(project, visual, actualClip)).toBe(
      scenario === 'unbound' || scenario === 'compatible',
    );
  });
});
