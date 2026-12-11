import { expect, it } from 'vitest';
import { projectTrackBusInputs } from '@joy-media/audio-core';
import { migrateV0ToV1, rational, validateJoyProjectV1 } from '@joy-media/project-schema';
import { applyAudioCommand, type AudioState } from './audio-commands.js';

it('round-trips a scoped track bus and derives membership from the current timeline', () => {
  const initial: AudioState = {
    clips: {},
    buses: [
      { id: 'master', name: 'Master', gain: 1, pan: 0, mute: false, solo: false, inputs: [] },
    ],
    effects: [],
  };
  const created = applyAudioCommand(initial, {
    type: 'audioBus.create',
    payload: { id: 'track-bus', name: 'Track', track: { compositionId: 'root', trackId: 'a' } },
  });
  const removed = applyAudioCommand(created.state, created.inverse);
  expect(removed.state).toEqual(initial);
  expect(applyAudioCommand(removed.state, removed.inverse).state).toEqual(created.state);
  const project = migrateV0ToV1({
    schemaVersion: 0,
    id: 'test',
    rootCompositionId: 'root',
    compositions: {
      root: {
        id: 'root',
        name: 'Root',
        width: 100,
        height: 100,
        frameRate: rational(30, 1),
        durationUs: 1000000,
        tracks: [],
      },
    },
  });
  const saved = JSON.parse(JSON.stringify({ ...project.project, audio: created.state }));
  expect(validateJoyProjectV1(saved)).toEqual([]);
  expect(saved.audio.buses[1].track).toEqual({ compositionId: 'root', trackId: 'a' });
  const tracks = {
    root: {
      tracks: [
        { id: 'a', clips: [{ id: 'one' }] },
        { id: 'b', clips: [] },
      ],
    },
    other: { tracks: [{ id: 'a', clips: [{ id: 'other' }] }] },
  };
  expect(projectTrackBusInputs(saved.audio.buses, tracks)).toEqual([
    { busId: 'track-bus', clipIds: ['one'], status: 'active' },
  ]);
  const moved = {
    ...tracks,
    root: {
      tracks: [
        { id: 'b', clips: [{ id: 'one' }] },
        { id: 'a', clips: [{ id: 'two' }, { id: 'three' }] },
      ],
    },
  };
  expect(projectTrackBusInputs(saved.audio.buses, moved)[0]).toEqual({
    busId: 'track-bus',
    clipIds: ['two', 'three'],
    status: 'active',
  });
  expect(projectTrackBusInputs(saved.audio.buses, {})[0]!.status).toBe('orphan');
  expect(
    projectTrackBusInputs(
      [...saved.audio.buses, { ...saved.audio.buses[1], id: 'duplicate' }],
      tracks,
    ).every((x) => x.status === 'ambiguous'),
  ).toBe(true);
  expect(
    projectTrackBusInputs(
      [{ ...saved.audio.buses[0], inputs: ['one'] }, saved.audio.buses[1]],
      tracks,
    )[0]!.status,
  ).toBe('ambiguous');
  saved.audio.buses[1].track.trackId = '';
  expect(validateJoyProjectV1(saved).some((d) => d.code === 'PROJECT_SCHEMA_V1_AUDIO_TRACK')).toBe(
    true,
  );
});
