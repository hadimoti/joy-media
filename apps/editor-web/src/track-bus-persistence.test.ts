import { expect, it } from 'vitest';
import { migrateV0ToV1, rational } from '@joy-media/project-schema';
import { loadAudioStateFromProject, withProjectAudio } from './audio-session.js';

it('keeps a track binding in the saved project audio graph', () => {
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
  }).project;
  const state = {
    clips: {},
    buses: [
      {
        id: 'bus',
        name: 'Track',
        gain: 1,
        pan: 0,
        mute: false,
        solo: false,
        inputs: [],
        track: { compositionId: 'root', trackId: 'track' },
      },
    ],
    effects: [],
  };
  const saved = JSON.parse(JSON.stringify(withProjectAudio(project, state)));
  const storage = { getItem: () => null, setItem: () => {} };
  expect(loadAudioStateFromProject(storage, 'test', saved)).toEqual(state);
});
