import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { renderOfflineAudio } from '@joy-media/audio-core';
import { applyAudioCommand, type AudioState } from '@joy-media/commands';
import {
  createEmptyEditorProject,
  emptyLookInstancesDocument,
  validateJoyProjectV1,
  validateJoyProjectV2,
  validateJoyProjectV3,
} from '@joy-media/project-schema';
import {
  readSavedProjectHeadFromDatabase,
  SqliteProjectHeadStore,
} from '@joy-media/project-persistence/desktop';
import { loadAudioStateFromProject, withProjectAudio } from './audio-session.js';

const projectId = 'synthetic-master-limiter';
const initial = createEmptyEditorProject({
  projectId,
  title: 'Synthetic',
  now: '2026-12-04T00:00:00.000Z',
  width: 640,
  height: 360,
  fps: 30,
});
const master = {
  id: 'master',
  name: 'Master',
  gain: 1,
  pan: 0,
  mute: false,
  solo: false,
  inputs: [],
};
const limiter = { enabled: true, ceiling: -1, releaseUs: 100_000 };
const storage = { getItem: () => null, setItem: () => undefined };

function projectWithLimiter(value: unknown) {
  return {
    ...initial.visual,
    audio: { clips: {}, buses: [{ ...master, masterLimiter: value }], effects: [] },
  };
}

describe('master limiter project contract', () => {
  it('accepts old projects and valid enabled or disabled configurations in all schema versions', () => {
    expect(validateJoyProjectV1(initial.visual)).toEqual([]);
    expect(
      validateJoyProjectV1({
        ...initial.visual,
        audio: { clips: {}, buses: [master], effects: [] },
      }),
    ).toEqual([]);
    for (const config of [
      limiter,
      { enabled: false, ceiling: -120, releaseUs: 0 },
      { enabled: true, ceiling: 0, releaseUs: Number.MAX_SAFE_INTEGER },
    ]) {
      const document = projectWithLimiter(config);
      expect(validateJoyProjectV1(document)).toEqual([]);
      expect(validateJoyProjectV2({ ...document, schemaVersion: 2 })).toEqual([]);
      expect(validateJoyProjectV3({ ...document, schemaVersion: 3 })).toEqual([]);
    }
  });

  it('rejects malformed, non-finite and out-of-range settings with a precise path', () => {
    for (const [value, suffix] of [
      [null, ''],
      [[], ''],
      [{ ...limiter, enabled: 'true' }, '.enabled'],
      [{ ...limiter, enabled: undefined }, '.enabled'],
      [{ ...limiter, ceiling: undefined }, '.ceiling'],
      [{ ...limiter, ceiling: '0' }, '.ceiling'],
      [{ ...limiter, ceiling: NaN }, '.ceiling'],
      [{ ...limiter, ceiling: Infinity }, '.ceiling'],
      [{ ...limiter, ceiling: -120.01 }, '.ceiling'],
      [{ ...limiter, ceiling: 0.01 }, '.ceiling'],
      [{ ...limiter, releaseUs: -1 }, '.releaseUs'],
      [{ ...limiter, releaseUs: undefined }, '.releaseUs'],
      [{ ...limiter, releaseUs: null }, '.releaseUs'],
      [{ ...limiter, releaseUs: 1.5 }, '.releaseUs'],
      [{ ...limiter, releaseUs: Infinity }, '.releaseUs'],
      [{ ...limiter, releaseUs: Number.MAX_SAFE_INTEGER + 1 }, '.releaseUs'],
    ] as const) {
      const path = `audio.buses.0.masterLimiter${suffix}`;
      for (const [version, validate] of [
        [1, validateJoyProjectV1],
        [2, validateJoyProjectV2],
        [3, validateJoyProjectV3],
      ] as const) {
        const diagnostics = validate({ ...projectWithLimiter(value), schemaVersion: version });
        expect(diagnostics.some((entry) => entry.path === path)).toBe(true);
      }
    }
  });

  it('preserves the setting through editor hydration, mixer commands, and a saved head', () => {
    const extendedLimiter = { ...limiter, futureField: 'preserve' };
    const state: AudioState = {
      clips: {},
      buses: [{ ...master, masterLimiter: extendedLimiter }],
      effects: [],
    };
    const visual = withProjectAudio(initial.visual, state);
    expect(validateJoyProjectV1(visual)).toEqual([]);

    const db = new DatabaseSync(':memory:');
    try {
      const store = new SqliteProjectHeadStore({ database: db });
      const bundle = {
        timeline: initial.timeline,
        visual,
        lookInstances: emptyLookInstancesDocument(projectId),
      };
      const seed = store.commit({
        projectId,
        requestKey: 'seed',
        expectedRevision: null,
        policyDigest: 'policy',
        operationDigest: 'seed',
        bundle,
      });
      const opened = readSavedProjectHeadFromDatabase(db, projectId)!;
      const hydrated = loadAudioStateFromProject(storage, projectId, opened.bundle.visual, {
        allowLegacy: false,
      });
      expect(hydrated).toEqual(state);
      const edited = applyAudioCommand(hydrated, {
        type: 'audioBus.setGain',
        payload: { busId: 'master', gain: 0.75 },
      });
      expect(applyAudioCommand(edited.state, edited.inverse).state).toEqual(hydrated);
      const removed = applyAudioCommand(edited.state, {
        type: 'audioBus.remove',
        payload: { busId: 'master' },
      });
      expect(applyAudioCommand(removed.state, removed.inverse).state).toEqual(edited.state);

      const nextVisual = withProjectAudio(opened.bundle.visual, edited.state);
      const saved = store.commit({
        projectId,
        requestKey: 'edit',
        expectedRevision: seed.resultingRevision,
        policyDigest: 'policy',
        operationDigest: 'edit',
        bundle: { ...bundle, visual: nextVisual },
      });
      const reopened = readSavedProjectHeadFromDatabase(db, projectId)!;
      expect(reopened.revision).toBe(saved.resultingRevision);
      expect(reopened.bundle.visual.audio?.buses[0]).toEqual({
        ...master,
        gain: 0.75,
        masterLimiter: extendedLimiter,
      });
      const disabledState: AudioState = {
        ...edited.state,
        buses: [{ ...master, gain: 0.75, masterLimiter: { ...limiter, enabled: false } }],
      };
      const disabledVisual = withProjectAudio(reopened.bundle.visual, disabledState);
      const disabledSave = store.commit({
        projectId,
        requestKey: 'disable',
        expectedRevision: saved.resultingRevision,
        policyDigest: 'policy',
        operationDigest: 'disable',
        bundle: { ...bundle, visual: disabledVisual },
      });
      expect(readSavedProjectHeadFromDatabase(db, projectId)?.bundle.visual.audio?.buses[0]).toEqual(
        disabledState.buses[0],
      );

      const invalidVisual = withProjectAudio(disabledVisual, {
        ...disabledState,
        buses: [{ ...master, masterLimiter: { ...limiter, ceiling: 1 } }],
      });
      expect(() =>
        store.commit({
          projectId,
          requestKey: 'invalid',
          expectedRevision: disabledSave.resultingRevision,
          policyDigest: 'policy',
          operationDigest: 'invalid',
          bundle: { ...bundle, visual: invalidVisual },
        }),
      ).toThrow(/ceiling/);
      expect(readSavedProjectHeadFromDatabase(db, projectId)?.revision).toBe(
        disabledSave.resultingRevision,
      );
      store.close();
    } finally {
      db.close();
    }
  });

  it('applies the stored limiter only when enabled in offline output', () => {
    const samples = new Float32Array([1.5, 0.25]);
    const clips = [
      {
        clipId: 'synthetic-clip',
        samples,
        channelData: [samples, new Float32Array([0.5, -0.25])],
        startUs: 0,
        config: { gain: 1, pan: 0, mute: false, solo: false },
        effects: [],
      },
    ];
    for (const channels of [1, 2] as const) {
      const config = { sampleRate: 1_000_000, channels, startUs: 0, endUs: 2 };
      const original = renderOfflineAudio(clips, [master], config);
      const enabled = renderOfflineAudio(clips, [{ ...master, masterLimiter: limiter }], config);
      const disabled = renderOfflineAudio(
        clips,
        [{ ...master, masterLimiter: { ...limiter, enabled: false } }],
        config,
      );
      const channelSamples = (output: typeof original) =>
        output.channelData.map((data) => [...data]);
      expect(channelSamples(disabled)).toEqual(channelSamples(original));
      expect(original.channelData[0]![0]).toBeGreaterThan(1);
      expect(enabled.channelData[0]![0]).toBeCloseTo(Math.pow(10, limiter.ceiling / 20));
      expect(enabled.clipping).toBe(false);
      if (channels === 2)
        expect(enabled.channelData[1]![0]).toBeCloseTo(Math.pow(10, limiter.ceiling / 20) / 3);
    }
  });
});
