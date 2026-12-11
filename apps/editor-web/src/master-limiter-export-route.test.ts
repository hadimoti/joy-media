import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import { createEmptyEditorProject, emptyLookInstancesDocument } from '@joy-media/project-schema';
import {
  readSavedProjectHeadFromDatabase,
  SqliteProjectHeadStore,
} from '@joy-media/project-persistence/desktop';
import { makeVideoClip, withClips } from '@joy-media/test-fixtures';
import type { OfflineAacTrackOptions, OfflineAacTrackDeps } from './offline-aac-track.js';
import type * as OfflineAacTrack from './offline-aac-track.js';

const harness = vi.hoisted(() => ({
  native: false,
  samples: [] as Float32Array[],
  capture: {
    composition: {
      snapshot: {},
      readiness: { check: vi.fn(async () => ({ font: 'ready', asset: 'ready' })) },
    },
    paintFrame: vi.fn(async () => ({})),
    release: vi.fn(),
  },
}));

vi.mock('./media-observation/isolated-composition-capture.js', () => ({
  createIsolatedCompositionCapture: () => harness.capture,
}));
vi.mock('./offline-mp4-export.js', () => ({
  detectOfflineMp4Capability: vi.fn(async (input: { needsAudio: boolean }) =>
    harness.native && input.needsAudio
      ? {
          ok: false,
          reason: 'This browser cannot encode AAC audio, so it cannot export MP4 with audio.',
        }
      : { ok: true },
  ),
  exportOfflineMp4: vi.fn(async (input: { audio?: { finish: () => Promise<void> } }) => {
    if (input.audio) {
      await input.audio.finish();
      throw new Error('synthetic encoder boundary');
    }
    return { blob: new Blob(['synthetic video']) };
  }),
}));
vi.mock('./offline-aac-track.js', async (importOriginal) => {
  const actual = await importOriginal<typeof OfflineAacTrack>();
  return {
    ...actual,
    createOfflineAacTrack: (options: OfflineAacTrackOptions) => {
      const deps: OfflineAacTrackDeps = {
        createAudioSampleSource: () => ({ add: async () => {}, close: () => {} }),
        createAudioSample: (sample) => {
          harness.samples.push(sample.data.slice());
          return { close: () => {} };
        },
      };
      return actual.createOfflineAacTrack(options, deps);
    },
  };
});

import { renderHeadlessMp4 } from './headless-mp4-render.js';

const rate = 48_000;
const durationUs = 100_000;
const frames = (rate * durationUs) / 1_000_000;

function syntheticWav(): Blob {
  const data = new ArrayBuffer(44 + frames * 4);
  const view = new DataView(data);
  const text = (offset: number, value: string) => {
    for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i));
  };
  text(0, 'RIFF');
  view.setUint32(4, data.byteLength - 8, true);
  text(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 2, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 4, true);
  view.setUint16(32, 4, true);
  view.setUint16(34, 16, true);
  text(36, 'data');
  view.setUint32(40, frames * 4, true);
  for (let i = 0; i < frames; i++) {
    view.setInt16(44 + i * 4, 24_576, true);
    view.setInt16(46 + i * 4, 8_192, true);
  }
  return new Blob([data], { type: 'audio/wav' });
}

function savedBundle(enabled: boolean) {
  const projectId = 'synthetic-limiter-export';
  const initial = createEmptyEditorProject({
    projectId,
    title: 'Synthetic',
    now: '2026-12-04T00:00:00.000Z',
    width: 640,
    height: 360,
    fps: 30,
  });
  const visual = {
    ...initial.visual,
    audio: {
      clips: {},
      effects: [],
      buses: [
        {
          id: 'master',
          name: 'Master',
          gain: 1,
          pan: 0,
          mute: false,
          solo: false,
          inputs: ['one', 'two'],
          masterLimiter: { enabled, ceiling: -6, releaseUs: 100_000 },
        },
      ],
    },
  };
  const db = new DatabaseSync(':memory:');
  try {
    const store = new SqliteProjectHeadStore({ database: db });
    store.commit({
      projectId,
      requestKey: 'seed',
      expectedRevision: null,
      policyDigest: 'policy',
      operationDigest: 'seed',
      bundle: { ...initial, visual, lookInstances: emptyLookInstancesDocument(projectId) },
    });
    const saved = readSavedProjectHeadFromDatabase(db, projectId)!.bundle;
    store.close();
    // Only the source fixture is added after reopening; the limiter is the saved setting.
    return {
      ...saved,
      visual: {
        ...saved.visual,
        assets: {
          fixture: { id: 'fixture', kind: 'audio' as const, displayName: 'Synthetic WAV' },
        },
      },
      timeline: withClips(saved.timeline, 'track-1', [
        makeVideoClip('one', 0, durationUs, { assetId: 'fixture', sourceInUs: 0 }),
        makeVideoClip('two', 0, durationUs, { assetId: 'fixture', sourceInUs: 0 }),
      ]),
    };
  } finally {
    db.close();
  }
}

describe('saved master limiter through headless export', () => {
  it.each(['webcodecs', 'native'] as const)(
    'delivers enabled and disabled mixes to the %s AAC boundary',
    async (route) => {
      const results: Float32Array[][] = [];
      for (const enabled of [false, true]) {
        harness.native = route === 'native';
        harness.samples.length = 0;
        const bundle = savedBundle(enabled);
        expect(bundle.visual.audio?.buses[0]?.masterLimiter).toEqual({
          enabled,
          ceiling: -6,
          releaseUs: 100_000,
        });
        const loadAsset = vi.fn(async () => syntheticWav());
        const nativeAacMux = vi.fn(async (_video: Blob, channels: readonly Float32Array[]) => {
          harness.samples.push(...channels.map((channel) => channel.slice()));
          throw new Error('synthetic encoder boundary');
        });
        await expect(
          renderHeadlessMp4({
            bundle,
            preset: 'custom',
            loadAsset,
            signal: new AbortController().signal,
            ...(harness.native ? { prepareNativeAac: async () => {}, nativeAacMux } : {}),
          }),
        ).rejects.toThrow('synthetic encoder boundary');
        expect(loadAsset).toHaveBeenCalledTimes(2);
        if (harness.native) {
          expect(nativeAacMux).toHaveBeenCalledOnce();
          expect(harness.samples).toHaveLength(2);
          results.push(harness.samples.map((channel) => channel.slice()));
        } else {
          expect(harness.samples).toHaveLength(1);
          expect(harness.samples[0]).toHaveLength(frames * 2);
          results.push([harness.samples[0]!.slice(0, frames), harness.samples[0]!.slice(frames)]);
        }
      }
      const [disabled, enabled] = results;
      expect(disabled![0]![0]).toBeCloseTo(1.5, 5);
      expect(disabled![1]![0]).toBeCloseTo(0.5, 5);
      const ceiling = 10 ** (-6 / 20);
      expect(enabled![0]![0]).toBeCloseTo(ceiling, 5);
      expect(enabled![1]![0]).toBeCloseTo(ceiling / 3, 5);
      expect(Math.max(...enabled![0]!.map(Math.abs))).toBeLessThanOrEqual(ceiling + 1e-6);
    },
  );
});
