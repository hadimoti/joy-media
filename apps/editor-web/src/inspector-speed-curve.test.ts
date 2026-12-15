import { describe, expect, it } from 'vitest';
import { emptySpikeProject, makeVideoClip, withClips } from '@joy-media/test-fixtures';
import { validateCommandEnvelope } from '@joy-media/commands';
import { resolveSavedCurveReplacementId } from './editor-pointer-dnd.js';
import { EditorSession } from './editor-session.js';
import { INITIAL_EDITOR_PROJECT } from './editor-project.js';
import {
  editableSpeedPlacement,
  prepareInspectorCurve,
  prepareAuthoredCurveSourceReplacement,
} from './inspector-speed-curve.js';
import { audioStateFromProject, prepareTimelinePresentation } from './timeline-presentation.js';

describe('inspector speed duration guidance', () => {
  const clip = makeVideoClip('fast', 0, 2_000_000, {
    assetId: 'source',
    sourceInUs: 0,
    playbackRate: 2,
  });
  const asset = {
    id: 'source',
    kind: 'video' as const,
    displayName: 'Source',
    sha256: 'a'.repeat(64),
    bytes: 1000,
    descriptor: { mimeType: 'video/mp4', durationUs: 30_000_000 },
  };
  const clocks = { sourceFrameRate: { num: 30, den: 1 }, audioSampleRate: 48_000 };

  it('advertises a duration rounded down to an editable millisecond', () => {
    const base = editableSpeedPlacement(clip, asset)!;
    expect(() =>
      prepareInspectorCurve(
        'root',
        'track',
        clip,
        asset,
        { ...base, durationUs: 10_417_000 },
        clocks,
        0,
      ),
    ).toThrow('Shorten the output duration to at most 10.416 seconds');
    expect(
      prepareInspectorCurve(
        'root',
        'track',
        clip,
        asset,
        { ...base, durationUs: 10_416_000 },
        clocks,
        0,
      ),
    ).toBeDefined();
  });

  it('compiles a short retained window near the end of a 90-second original', () => {
    const nearEnd = { ...clip, playbackRate: 1, sourceInUs: 88_000_000 };
    const longAsset = { ...asset, descriptor: { ...asset.descriptor, durationUs: 90_000_000 } };
    const base = editableSpeedPlacement(nearEnd, longAsset)!;
    const transaction = prepareInspectorCurve(
      'root',
      'track',
      nearEnd,
      longAsset,
      { ...base, durationUs: 1_500_000 },
      clocks,
      0,
    );
    expect(transaction?.commands[0]).toMatchObject({
      type: 'timeline.retimeClip',
      payload: {
        after: {
          durationUs: 1_500_000,
          sourceInUs: 88_000_000,
          speedCurve: {
            placement: {
              source: { startUs: 88_000_000, endUs: 90_000_000, mediaDurationUs: 90_000_000 },
            },
          },
        },
      },
    });
    expect(
      editableSpeedPlacement(nearEnd, { ...longAsset, bytes: 128 * 1024 * 1024 + 1 }),
    ).toBeUndefined();
  });

  it.each([
    [48_000, 10_416_667, '10.416'],
    [undefined, 60_000_001, '60'],
  ] as const)(
    'refuses over-limit output from a 90-second original at audio rate %s',
    (rate, duration, max) => {
      const longAsset = { ...asset, descriptor: { ...asset.descriptor, durationUs: 90_000_000 } };
      const placement = editableSpeedPlacement(clip, longAsset)!;
      const sourceClocks = {
        sourceFrameRate: clocks.sourceFrameRate,
        ...(rate === undefined ? {} : { audioSampleRate: rate }),
      };
      expect(() =>
        prepareInspectorCurve(
          'root',
          'track',
          clip,
          longAsset,
          { ...placement, durationUs: duration },
          sourceClocks,
          0,
        ),
      ).toThrow(`Shorten the output duration to at most ${max} seconds`);
    },
  );

  it('allows a compatible fast source at 48 kHz', () => {
    const base = editableSpeedPlacement(clip, asset)!;
    const transaction = prepareInspectorCurve(
      'root',
      'track',
      clip,
      asset,
      { ...base, durationUs: 1_000_000 },
      clocks,
      0,
    );
    expect(transaction).toBeDefined();
  });

  it('updates the curve, controller and universal asset together and preserves exact history', () => {
    const placement = editableSpeedPlacement(clip, asset)!;
    const authored = prepareInspectorCurve(
      'root',
      'track-0',
      clip,
      asset,
      {
        ...placement,
        curve: {
          ...placement.curve,
          points: [
            { at: 0, speed: 1, easing: 'linear' },
            { at: 1, speed: 1.5, easing: 'linear' },
          ],
        },
      },
      clocks,
    )!.commands[0]!;
    if (authored.type !== 'timeline.retimeClip') throw new Error('Expected curve fixture');
    const before = authored.payload.after;
    const replacement = {
      ...asset,
      id: 'folder-import-c8cb7a9a4cdca6dd0f29916ad3909ca4',
      sha256: 'cdbd553fde88fad2824ec63f85ffcad0be4942b590cedfb501e7aa41853a8efd',
      bytes: 2_425_692,
    };
    const timeline = withClips(emptySpikeProject(), 'track-0', [before]);
    const visual = {
      ...INITIAL_EDITOR_PROJECT,
      assets: { source: asset, [replacement.id]: replacement },
      pluginData: { 'joy.clipObjects': { [before.id]: 'source-controller' } },
      visualObjects: {
        'source-controller': {
          kind: 'null' as const,
          id: 'source-controller',
          assetId: asset.id,
          transform: {
            x: 7,
            y: 8,
            scaleX: 1,
            scaleY: 1,
            rotationDeg: 0,
            opacity: 1,
            crop: { left: 0, right: 0, top: 0, bottom: 0 },
          },
        },
      },
      universalTimeline: {
        schemaVersion: 1 as const,
        items: [
          {
            id: before.id,
            compositionId: 'root',
            trackId: 'track-0',
            elementKind: 'video' as const,
            startUs: before.startUs,
            durationUs: before.durationUs,
            sourceInUs: before.sourceInUs,
            source: { kind: 'asset' as const, id: asset.id },
            withinTrackOrder: 0,
          },
        ],
      },
    };
    const records = new Map<string, string>();
    const storage = {
      getItem: (key: string) => records.get(key) ?? null,
      setItem: (key: string, value: string) => void records.set(key, value),
    };
    const session = new EditorSession(storage, timeline, visual);
    const catalogCard = { ...replacement, assetId: `joylib-${replacement.sha256}` };
    const replacementId = resolveSavedCurveReplacementId(session.visualProject.assets, catalogCard);
    expect(replacementId).toBe(replacement.id);
    const transaction = prepareAuthoredCurveSourceReplacement(
      session.visualProject,
      'root',
      'track-0',
      before,
      replacementId!,
    );
    expect(() =>
      validateCommandEnvelope({
        projectId: 'fixture',
        expectedRevision: 'revision',
        requestId: 'test',
        actor: { type: 'human', id: 'fixture' },
        command: transaction.commands[0]!,
      }),
    ).toThrow(/invalid command envelope/i);
    expect(() =>
      prepareAuthoredCurveSourceReplacement(
        {
          ...visual,
          assets: {
            source: asset,
            [replacement.id]: {
              ...replacement,
              descriptor: { ...replacement.descriptor, durationUs: 29_000_000 },
            },
          },
        },
        'root',
        'track-0',
        before,
        replacement.id,
      ),
    ).toThrow(/same original duration/);
    const prepared = prepareTimelinePresentation(
      session.visualProject,
      audioStateFromProject(session.visualProject),
      session.timelineProject,
      transaction,
    );
    const { universalTimeline: _binding, ...unbound } = session.visualProject;
    expect(() =>
      prepareTimelinePresentation(
        unbound,
        audioStateFromProject(unbound),
        session.timelineProject,
        transaction,
      ),
    ).toThrow(/saved timeline placement/);
    session.dispatchCompound(transaction.label, {
      timeline: transaction,
      document: prepared.project,
    });
    const updated = session.timelineProject;
    const paired = session.visualProject;
    expect(updated.compositions.root!.tracks[0]!.clips[0]).toEqual({
      ...before,
      assetId: replacement.id,
      speedCurve: {
        ...before.speedCurve,
        assetId: replacement.id,
        sha256: replacement.sha256,
        bytes: replacement.bytes,
      },
    });
    expect(paired.visualObjects['source-controller']).toEqual({
      ...visual.visualObjects['source-controller'],
      assetId: replacement.id,
    });
    expect(paired.universalTimeline?.items[0]?.source).toEqual({
      kind: 'asset',
      id: replacement.id,
    });
    session.undo();
    expect(session.timelineProject).toEqual(timeline);
    expect(session.visualProject).toEqual(visual);
    session.redo();
    const reopened = new EditorSession(storage, timeline, visual);
    expect(reopened.timelineProject).toEqual(updated);
    expect(reopened.visualProject).toEqual(paired);
  });

  it('refuses catalog replacements without a unique exact saved byte identity', () => {
    const card = { ...asset, assetId: `joylib-${asset.sha256}` };
    const duplicate = { ...asset, id: 'other-folder-original' };
    expect(resolveSavedCurveReplacementId({}, card)).toBeUndefined();
    expect(
      resolveSavedCurveReplacementId({ source: asset }, { ...card, bytes: 999 }),
    ).toBeUndefined();
    expect(
      resolveSavedCurveReplacementId(
        { source: asset },
        { ...card, assetId: `joylib-${'b'.repeat(64)}` },
      ),
    ).toBeUndefined();
    expect(
      resolveSavedCurveReplacementId({ source: asset, [duplicate.id]: duplicate }, card),
    ).toBeUndefined();
  });

  it('refuses a stale direct project card after its saved bytes change', () => {
    const card = { ...asset, assetId: asset.id };
    expect(resolveSavedCurveReplacementId({ source: asset }, card)).toBe(asset.id);
    expect(
      resolveSavedCurveReplacementId({ source: { ...asset, sha256: 'b'.repeat(64) } }, card),
    ).toBeUndefined();
    expect(
      resolveSavedCurveReplacementId({ source: { ...asset, bytes: 999 } }, card),
    ).toBeUndefined();
  });
});
