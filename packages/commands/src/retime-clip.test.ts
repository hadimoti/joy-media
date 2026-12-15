import { describe, expect, it } from 'vitest';
import {
  createSpeedCurvePlacement,
  resolveSpeedCurveEdit,
  type AssetRecordV1,
  type SpikeProject,
  type VideoClip,
} from '@joy-media/project-schema';
import { emptySpikeProject, makeVideoClip, withClips } from '@joy-media/test-fixtures';
import { applyCommand, validateCommandEnvelope, type RetimeClipPayload } from './commands.js';
import { applyRecordedTransaction, applyTransaction, ProjectHistory } from './history.js';

const asset: AssetRecordV1 = {
  id: 'media-a',
  kind: 'video',
  displayName: 'Verified video',
  sha256: 'a'.repeat(64),
  bytes: 42,
  descriptor: { mimeType: 'video/mp4', durationUs: 7_000_000 },
};
const assets = { [asset.id]: asset };

const before: VideoClip = {
  id: 'clip-a',
  kind: 'video',
  assetId: asset.id,
  startUs: 2_000_000,
  durationUs: 1_000_000,
  sourceInUs: 2_500_000,
  reversed: true,
  playbackRate: 1.5,
};
const clocks = { sourceFrameRate: { num: 30_000, den: 1_001 }, audioSampleRate: 48_000 };
const placement = createSpeedCurvePlacement(
  {
    version: 1,
    preservePitch: false,
    points: [
      { at: 0, speed: 1, easing: 'smooth' },
      { at: 1, speed: 2, easing: 'linear' },
    ],
  },
  { startUs: 1_300_000, endUs: 3_300_000, mediaDurationUs: 7_000_000, direction: 'reverse' },
  2_500_000,
);
const edit = resolveSpeedCurveEdit(placement, clocks);
if (!edit.ok) throw new Error(edit.reason);

const after: VideoClip = {
  id: before.id,
  kind: before.kind,
  assetId: before.assetId,
  startUs: 1_500_000,
  durationUs: edit.placement.durationUs,
  sourceInUs: edit.remap.keyframes[0]!.sourceTimeUs,
  timeRemap: edit.remap,
  speedCurve: {
    version: 1,
    placement: edit.placement,
    effectiveSpeedScale: edit.effectiveSpeedScale,
    pitchMode: 'follow-rate',
    assetId: asset.id,
    kind: 'video',
    sha256: 'a'.repeat(64),
    bytes: 42,
    ...clocks,
  },
};

const target = { compositionId: 'root', trackId: 'track-0', clipId: before.id };
const left = makeVideoClip('left', 0, 1_000_000);
const right = makeVideoClip('right', 4_500_000, 500_000);
const base = emptySpikeProject({ trackCount: 1, durationUs: 10_000_000 });
const root = base.compositions.root!;
const project = {
  ...base,
  compositions: {
    root: { ...root, tracks: [{ ...root.tracks[0]!, clips: [right, before, left] }] },
  },
} satisfies SpikeProject;
const command = (patch: Partial<RetimeClipPayload> = {}) => ({
  type: 'timeline.retimeClip' as const,
  payload: { ...target, before, after, ...patch },
});
const transaction = (patch: Partial<RetimeClipPayload> = {}) => ({
  label: 'Author clip speed curve',
  commands: [command(patch)],
});
const clips = (state: SpikeProject) => state.compositions.root!.tracks[0]!.clips;

describe('atomic authored clip retime', () => {
  it('moves and lengthens the clip with its entire map in a single transaction with an exact inverse', () => {
    const input = JSON.stringify(project);
    const prepared = structuredClone(transaction());
    const result = applyTransaction(project, prepared, assets);

    expect(clips(result.project)).toStrictEqual([right, after, left]);
    expect(clips(result.project)[0]).toBe(clips(project)[0]);
    expect(clips(result.project)[2]).toBe(clips(project)[2]);
    expect(result.record.inverses).toStrictEqual([command({ before: after, after: before })]);
    expect(applyRecordedTransaction(result.project, result.record, 'undo')).toStrictEqual(project);
    expect(applyRecordedTransaction(project, result.record, 'redo')).toStrictEqual(result.project);
    expect(JSON.stringify(project)).toBe(input);
    expect(clips(result.project)[1]).not.toBe(prepared.commands[0]!.payload.after);
    expect(clips(result.project)[1]).not.toHaveProperty('playbackRate');
    expect(clips(result.project)[1]).not.toHaveProperty('reversed');
  });

  it('uses the entire structural old state, independent of property ordering', () => {
    const reordered = Object.fromEntries(Object.entries(before).reverse()) as unknown as VideoClip;
    expect(clips(applyCommand(project, command({ before: reordered }), assets).project)[1]).toEqual(
      after,
    );

    const newer = withClips(base, target.trackId, [
      right,
      { ...before, sourceInUs: 2_600_000 },
      left,
    ]);
    expect(() => applyTransaction(newer, transaction(), assets)).toThrow(
      expect.objectContaining({ code: 'COMMAND_CONFLICT_STALE_TARGET' }),
    );
    expect(clips(newer)[1]).toMatchObject({ sourceInUs: 2_600_000 });

    const currentAuthored = applyCommand(project, command(), assets).project;
    const stale = {
      ...after,
      timeRemap: { ...after.timeRemap!, keyframes: after.timeRemap!.keyframes.slice(0, -1) },
    };
    expect(() => applyCommand(currentAuthored, command({ before: stale }), assets)).toThrow(
      expect.objectContaining({ code: 'COMMAND_CONFLICT_STALE_TARGET' }),
    );
  });

  it('does not create undo history for an exact retry or discard an existing redo on a no-op', () => {
    const history = new ProjectHistory(project);
    const applied = history.apply(transaction());
    expect(history.undoRecords).toHaveLength(1);
    expect(history.apply(transaction({ before: after }))).toBe(applied);
    expect(history.undoRecords).toHaveLength(1);

    const moved = { ...after, startUs: 1_750_000 };
    history.apply(transaction({ before: after, after: moved }));
    const undone = history.undo();
    expect(undone).toStrictEqual(applied);
    expect(history.apply(transaction({ before: after }))).toBe(undone);
    expect(history.canRedo).toBe(true);
    expect(() =>
      history.apply(transaction({ before: after, after: { ...after, sourceInUs: 0 } })),
    ).toThrow();
    expect(history.canRedo).toBe(true);
    expect(clips(history.redo())[1]).toStrictEqual(moved);
    history.undo();
    expect(history.undo()).toStrictEqual(project);
    expect(history.canUndo).toBe(false);
  });

  it.each([
    ['source in', { ...after, sourceInUs: 0 }, 'COMMAND_VALIDATION_RESULT_INVALID'],
    ['duration', { ...after, durationUs: 2_000_000 }, 'COMMAND_VALIDATION_RESULT_INVALID'],
    ['legacy reverse', { ...after, reversed: true }, 'COMMAND_VALIDATION_RESULT_INVALID'],
    [
      'map reverse',
      { ...after, timeRemap: { ...after.timeRemap!, direction: 'forward' } },
      'COMMAND_VALIDATION_RESULT_INVALID',
    ],
    [
      'map keys',
      {
        ...after,
        timeRemap: { ...after.timeRemap!, keyframes: after.timeRemap!.keyframes.slice(0, -1) },
      },
      'COMMAND_VALIDATION_RESULT_INVALID',
    ],
    ['legacy rate', { ...after, playbackRate: 2 }, 'COMMAND_VALIDATION_RESULT_INVALID'],
    ['overlap', { ...after, startUs: 500_000 }, 'COMMAND_VALIDATION_OVERLAP'],
    ['skip past neighbor', { ...after, startUs: 5_000_000 }, 'COMMAND_VALIDATION_OVERLAP'],
    ['composition end', { ...after, startUs: 9_000_000 }, 'COMMAND_VALIDATION_RANGE'],
    ['asset id', { ...after, assetId: 'another' }, 'COMMAND_VALIDATION_UNSUPPORTED'],
    [
      'clip incarnation',
      { ...after, linkIdentity: 'different-incarnation' },
      'COMMAND_VALIDATION_UNSUPPORTED',
    ],
  ] as const)('rejects invalid %s atomically', (_label, candidate, code) => {
    const beforeAttempt = JSON.stringify(project);
    expect(() => applyTransaction(project, transaction({ after: candidate }), assets)).toThrow(
      expect.objectContaining({ code }),
    );
    expect(JSON.stringify(project)).toBe(beforeAttempt);
  });

  it('requires the current paired assets and authority to support the authored source identity', () => {
    for (const current of [
      undefined,
      { ...asset, id: 'other' },
      { ...asset, sha256: 'b'.repeat(64) },
      { ...asset, bytes: 43 },
      { ...asset, originalIdentity: { state: 'unresolved-import' as const } },
      { ...asset, descriptor: { ...asset.descriptor!, durationUs: 4_000_000 } },
    ]) {
      const currentAssets = current === undefined ? {} : { [asset.id]: current };
      expect(() => applyTransaction(project, transaction(), currentAssets)).toThrow(
        expect.objectContaining({ code: 'COMMAND_VALIDATION_SOURCE_BOUNDARY' }),
      );
    }
    expect(() => applyTransaction(project, transaction(), assets, () => 'unverified')).toThrow(
      expect.objectContaining({ code: 'COMMAND_VALIDATION_SOURCE_BOUNDARY' }),
    );
  });

  it('refuses locked rows, linked members and child occurrence retiming', () => {
    const root = project.compositions.root!;
    const track = root.tracks[0]!;
    const locked = {
      ...project,
      compositions: { root: { ...root, tracks: [{ ...track, locked: true }] } },
    };
    expect(() => applyCommand(locked, command(), assets)).toThrow(
      expect.objectContaining({ code: 'COMMAND_VALIDATION_TRACK_LOCKED' }),
    );
    const linked = {
      ...project,
      linkGroups: [{ id: 'pair', compositionId: 'root', clipIds: [before.id, left.id] }],
    };
    expect(() => applyCommand(linked, command(), assets)).toThrow(
      expect.objectContaining({ code: 'COMMAND_CONFLICT_LINK_AUTHORITY_UNAVAILABLE' }),
    );
    const nested = { ...project, compositions: { root, child: { ...root, id: 'child' } } };
    expect(() => applyCommand(nested, command({ compositionId: 'child' }), assets)).toThrow(
      expect.objectContaining({ code: 'COMMAND_VALIDATION_UNSUPPORTED' }),
    );
  });

  it('accepts a serialized command envelope and rejects null snapshots before application', () => {
    const envelope = {
      projectId: 'project',
      expectedRevision: 'revision-a',
      requestId: 'request-a',
      actor: { type: 'human' as const, id: 'user' },
      command: command(),
    };
    expect(() => validateCommandEnvelope(JSON.parse(JSON.stringify(envelope)))).not.toThrow();
    const malformed = {
      ...envelope,
      command: { ...envelope.command, payload: { ...envelope.command.payload, after: null } },
    };
    expect(() => validateCommandEnvelope(JSON.parse(JSON.stringify(malformed)))).toThrow(
      expect.objectContaining({ code: 'COMMAND_VALIDATION_INVALID_ENVELOPE' }),
    );
  });
});
