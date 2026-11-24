import { describe, expect, it } from 'vitest';
import { buildReferenceSpikeProject } from '@joy-media/test-fixtures';
import { INITIAL_EDITOR_PROJECT } from './editor-project.js';
import { EditorSession } from './editor-session.js';
import { EMPTY_AUDIO_STATE, withProjectAudio } from './audio-session.js';
import { buildAudioDetachPlan } from './audio-detach.js';

function fixture() {
  const source = buildReferenceSpikeProject();
  const root = source.compositions.root!;
  const sourceTrack = root.tracks.find((track) =>
    track.clips.some((clip) => clip.id === 'product'),
  )!;
  const original = sourceTrack.clips.find((clip) => clip.id === 'product')!;
  if (original.kind !== 'video') throw new Error('expected fixture video');
  const clip = { ...original, assetId: 'camera-video', playbackRate: 1.5, reversed: true };
  const track = {
    ...sourceTrack,
    clips: sourceTrack.clips.map((item) => (item.id === clip.id ? clip : item)),
  };
  const audioTrack = {
    id: 'A1',
    kind: 'video' as const,
    family: 'audio' as const,
    order: 0,
    enabled: true,
    clips: [],
  };
  const project = {
    ...source,
    compositions: {
      ...source.compositions,
      root: {
        ...root,
        tracks: [...root.tracks.map((item) => (item.id === track.id ? track : item)), audioTrack],
      },
    },
  };
  return { project, clip, sourceTrackId: track.id, composition: project.compositions.root! };
}

describe('audio detach', () => {
  function refusalReason(plan: ReturnType<typeof buildAudioDetachPlan>) {
    return plan.ok ? undefined : plan.reason;
  }
  it('preserves the source window, timing, speed, reverse, and clip mix in one compound undo', () => {
    const { project, clip, sourceTrackId, composition } = fixture();
    const audio = {
      ...EMPTY_AUDIO_STATE,
      clips: { [clip.id]: { gain: 0.6, pan: -0.25, mute: false, solo: true, fadeInUs: 200 } },
      effects: [{ id: 'eq-1', targetId: clip.id, effect: { kind: 'eq' as const, bands: [] } }],
    };
    const plan = buildAudioDetachPlan({
      project,
      compositionId: composition.id,
      sourceTrackId,
      sourceClipId: clip.id,
      expectedClip: clip,
      audio,
      hasAudio: true,
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    const alreadyDetached = {
      ...project,
      compositions: {
        ...project.compositions,
        root: {
          ...composition,
          tracks: composition.tracks.map((track) =>
            track.id === 'A1'
              ? {
                  ...track,
                  clips: [
                    {
                      id: plan.clipId,
                      kind: 'video' as const,
                      assetId: clip.assetId,
                      startUs: clip.startUs,
                      durationUs: clip.durationUs,
                      sourceInUs: clip.sourceInUs,
                    },
                  ],
                }
              : track,
          ),
        },
      },
    };
    expect(
      refusalReason(
        buildAudioDetachPlan({
          project: alreadyDetached,
          compositionId: composition.id,
          sourceTrackId,
          sourceClipId: clip.id,
          expectedClip: clip,
          audio,
          hasAudio: true,
        }),
      ),
    ).toBe('already-detached');
    const session = new EditorSession(
      { getItem: () => null, setItem: () => {} },
      project,
      withProjectAudio(INITIAL_EDITOR_PROJECT, audio),
    );
    session.dispatchCompound('Detach embedded audio', {
      timeline: plan.transaction,
      document: withProjectAudio(session.visualProject, plan.audio),
    });
    const after = session.timelineProject.compositions.root!.tracks.find(
      (track) => track.id === 'A1',
    )!.clips[0]!;
    expect(after).toMatchObject({
      kind: 'video',
      assetId: clip.assetId,
      startUs: clip.startUs,
      durationUs: clip.durationUs,
      sourceInUs: clip.sourceInUs,
      playbackRate: 1.5,
      reversed: true,
    });
    expect(session.visualProject.audio?.clips[clip.id]?.mute).toBe(true);
    expect(session.visualProject.audio?.clips[plan.clipId]).toMatchObject({
      gain: 0.6,
      pan: -0.25,
      mute: false,
      solo: true,
      fadeInUs: 200,
    });
    expect(session.visualProject.audio?.effects).toContainEqual({
      id: `eq-1-${plan.clipId}`,
      targetId: plan.clipId,
      effect: { kind: 'eq', bands: [] },
    });
    session.undo();
    expect(
      session.timelineProject.compositions.root!.tracks.find((track) => track.id === 'A1')!.clips,
    ).toHaveLength(0);
    expect(session.visualProject.audio?.clips[clip.id]?.mute).toBe(false);
    expect(session.visualProject.audio?.clips[plan.clipId]).toBeUndefined();
    expect(session.visualProject.audio?.effects).toHaveLength(1);
  });

  it('refuses stale selection, absent audio, locked targets, occupied lanes, and unsupported remaps', () => {
    const { project, clip, sourceTrackId, composition } = fixture();
    const base = {
      project,
      compositionId: composition.id,
      sourceTrackId,
      sourceClipId: clip.id,
      expectedClip: clip,
      audio: EMPTY_AUDIO_STATE,
      hasAudio: true,
    };
    expect(
      refusalReason(
        buildAudioDetachPlan({ ...base, expectedClip: { ...clip, startUs: clip.startUs + 1 } }),
      ),
    ).toBe('stale');
    expect(refusalReason(buildAudioDetachPlan({ ...base, hasAudio: false }))).toBe('missing-audio');
    const lockedSource = {
      ...project,
      compositions: {
        ...project.compositions,
        root: {
          ...composition,
          tracks: composition.tracks.map((track) =>
            track.id === sourceTrackId ? { ...track, locked: true } : track,
          ),
        },
      },
    };
    expect(refusalReason(buildAudioDetachPlan({ ...base, project: lockedSource }))).toBe('locked');
    expect(
      refusalReason(
        buildAudioDetachPlan({
          ...base,
          audio: {
            ...EMPTY_AUDIO_STATE,
            clips: {
              [clip.id]: { gain: 1, pan: 0, mute: false, solo: false, sourceAssetId: 'other' },
            },
          },
        }),
      ),
    ).toBe('unsupported');
    const locked = {
      ...project,
      compositions: {
        ...project.compositions,
        root: {
          ...composition,
          tracks: composition.tracks.map((track) =>
            track.id === 'A1' ? { ...track, locked: true } : track,
          ),
        },
      },
    };
    expect(refusalReason(buildAudioDetachPlan({ ...base, project: locked }))).toBe(
      'no-audio-track',
    );
    const occupied = {
      ...project,
      compositions: {
        ...project.compositions,
        root: {
          ...composition,
          tracks: composition.tracks.map((track) =>
            track.id === 'A1' ? { ...track, clips: [clip] } : track,
          ),
        },
      },
    };
    const placedOnNewTrack = buildAudioDetachPlan({ ...base, project: occupied });
    expect(placedOnNewTrack.ok).toBe(true);
    if (placedOnNewTrack.ok)
      expect(placedOnNewTrack.transaction.commands.map((command) => command.type)).toEqual([
        'timeline.addTrack',
        'timeline.insertClip',
      ]);
    const remapped = {
      ...clip,
      timeRemap: {
        version: 2 as const,
        direction: 'forward' as const,
        keyframes: [{ timeUs: 0, sourceTimeUs: 0, interpolation: 'linear' as const }],
      },
    };
    const remapProject = {
      ...project,
      compositions: {
        ...project.compositions,
        root: {
          ...composition,
          tracks: composition.tracks.map((track) =>
            track.id === sourceTrackId
              ? {
                  ...track,
                  clips: track.clips.map((item) => (item.id === clip.id ? remapped : item)),
                }
              : track,
          ),
        },
      },
    };
    expect(
      refusalReason(
        buildAudioDetachPlan({ ...base, project: remapProject, expectedClip: remapped }),
      ),
    ).toBe('unsupported');
  });

  it('undoes a newly created audio lane and detached clip in one step when A1 is occupied', () => {
    const { project, clip, sourceTrackId, composition } = fixture();
    const occupied = {
      ...project,
      compositions: {
        ...project.compositions,
        root: {
          ...composition,
          tracks: composition.tracks.map((track) =>
            track.id === 'A1'
              ? {
                  ...track,
                  clips: [
                    {
                      id: 'existing-audio',
                      kind: 'video' as const,
                      assetId: 'existing-sound',
                      startUs: clip.startUs,
                      durationUs: clip.durationUs,
                      sourceInUs: 0,
                    },
                  ],
                }
              : track,
          ),
        },
      },
    };
    const plan = buildAudioDetachPlan({
      project: occupied,
      compositionId: composition.id,
      sourceTrackId,
      sourceClipId: clip.id,
      expectedClip: clip,
      audio: EMPTY_AUDIO_STATE,
      hasAudio: true,
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    const session = new EditorSession(
      { getItem: () => null, setItem: () => {} },
      occupied,
      withProjectAudio(INITIAL_EDITOR_PROJECT, EMPTY_AUDIO_STATE),
    );
    const originalTrackCount = session.timelineProject.compositions.root!.tracks.length;
    session.dispatchCompound('Detach embedded audio', {
      timeline: plan.transaction,
      document: withProjectAudio(session.visualProject, plan.audio),
    });
    expect(session.timelineProject.compositions.root!.tracks).toHaveLength(originalTrackCount + 1);
    session.undo();
    expect(session.timelineProject.compositions.root!.tracks).toHaveLength(originalTrackCount);
    expect(
      session.timelineProject.compositions.root!.tracks.find((track) => track.id === 'A1')!.clips,
    ).toHaveLength(1);
    expect(session.visualProject.audio?.clips[clip.id]?.mute).toBeUndefined();
  });
});
