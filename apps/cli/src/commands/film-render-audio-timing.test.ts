import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { EMPTY_ARTIFACT_STORE } from '@joy-media/commands';
import { SqliteProjectHeadStore } from '@joy-media/project-persistence/desktop';
import type { ProjectDocumentBundle } from '@joy-media/project-persistence';
import {
  audioClipPropertyBinding,
  canonicalBindingKey,
  createEmptyEditorProject,
  createSpeedCurvePlacement,
  emptyLookInstancesDocument,
  EMPTY_WORKFLOW_GRAPH,
  resolveSpeedCurveEdit,
  type Clip,
  type SpikeProject,
  type VideoClip,
} from '@joy-media/project-schema';
import {
  assertFilmAudioTimingSupported,
  FilmAudioTimingUnsupportedError,
} from './film-render-audio-timing.js';
import { mixOfflineAudioRange, planFilmProgramAndRange } from './film-render-compositor.js';
import {
  FilmRenderCommandError,
  runWorkprintRender,
  submitMasterRenderJob,
} from './film-render.js';

const assetId = 'timed-source';
const clipId = 'timed-clip';
const sha256 = 'a'.repeat(64);
const bytes = 100_000;
const ordinary: VideoClip = {
  id: clipId,
  kind: 'video',
  assetId,
  startUs: 1_000_000,
  durationUs: 500_000,
  sourceInUs: 0,
};
const legacyMap = {
  version: 2,
  direction: 'forward',
  keyframes: [
    { timeUs: 0, sourceTimeUs: 0, interpolation: 'linear' },
    { timeUs: 500_000, sourceTimeUs: 1_000_000, interpolation: 'linear' },
  ],
} as const;

function withRootClips(timeline: SpikeProject, clips: readonly Clip[]): SpikeProject {
  const root = timeline.compositions[timeline.rootCompositionId]!;
  return {
    ...timeline,
    compositions: {
      ...timeline.compositions,
      [root.id]: {
        ...root,
        tracks: root.tracks.map((track) => (track.id === 'track-0' ? { ...track, clips } : track)),
      },
    },
  };
}

function fixture(clip: VideoClip, kind: 'audio' | 'video' = 'audio'): ProjectDocumentBundle {
  const projectId = 'film-audio-timing';
  const empty = createEmptyEditorProject({
    projectId,
    title: 'Film audio timing',
    now: '2026-12-15T00:00:00.000Z',
    width: 640,
    height: 360,
    fps: 24,
    durationUs: 4_000_000,
  });
  return {
    timeline: withRootClips(empty.timeline, [clip]),
    visual: {
      ...empty.visual,
      assets: {
        [assetId]: {
          id: assetId,
          displayName: 'Synthetic source',
          kind,
          sha256,
          bytes,
          descriptor: {
            durationUs: 2_000_000,
            mimeType: kind === 'audio' ? 'audio/wav' : 'video/mp4',
          },
        },
      },
    },
    graph: EMPTY_WORKFLOW_GRAPH,
    artifacts: EMPTY_ARTIFACT_STORE,
    lookInstances: emptyLookInstancesDocument(projectId),
  };
}

it.each([
  { playbackRate: 2 },
  { reversed: true, sourceInUs: 500_000 },
  { playbackRate: 0 },
  { timeRemap: legacyMap },
])('refuses potentially audible CPU film timing %j before mixing', (timing) => {
  const bundle = fixture({ ...ordinary, ...timing });
  for (const preset of ['workprint', 'master'] as const) {
    expect(() => planFilmProgramAndRange(bundle, { preset })).toThrow(
      FilmAudioTimingUnsupportedError,
    );
    expect(() =>
      planFilmProgramAndRange(bundle, { preset, startSec: 1.5, endSec: 2 }),
    ).not.toThrow();
  }
});

it('does not reject an unreferenced nested retime or a range before the visible child slice', () => {
  const bundle = fixture({ ...ordinary, startUs: 300_000, durationUs: 200_000, playbackRate: 2 });
  const original = bundle.timeline.compositions.root!;
  const child = { ...original, id: 'child', durationUs: 800_000 };
  const detached = {
    ...bundle,
    timeline: {
      ...bundle.timeline,
      compositions: {
        root: { ...original, tracks: original.tracks.map((track) => ({ ...track, clips: [] })) },
        child,
      },
    },
  };
  expect(() => assertFilmAudioTimingSupported(detached, 0, 4_000_000)).not.toThrow();
  const nested = {
    ...detached,
    timeline: withRootClips(detached.timeline, [
      {
        id: 'compound',
        kind: 'composition',
        compositionId: 'child',
        startUs: 2_000_000,
        durationUs: 500_000,
        childOffsetUs: 250_000,
      },
    ]),
  };
  expect(() => assertFilmAudioTimingSupported(nested, 2_000_000, 2_050_000)).not.toThrow();
  expect(() => assertFilmAudioTimingSupported(nested, 2_050_000, 2_100_000)).toThrow(
    FilmAudioTimingUnsupportedError,
  );
  const muted = {
    ...nested,
    timeline: {
      ...nested.timeline,
      compositions: {
        ...nested.timeline.compositions,
        root: {
          ...nested.timeline.compositions.root!,
          tracks: nested.timeline.compositions.root!.tracks.map((track) => ({
            ...track,
            muted: true,
          })),
        },
      },
    },
  };
  expect(() => assertFilmAudioTimingSupported(muted, 2_050_000, 2_100_000)).not.toThrow();
});

it('recognizes mute holds at the root boundaries and drops no unsafe samples into a permitted range', () => {
  const original = fixture({ ...ordinary, timeRemap: legacyMap });
  const binding = audioClipPropertyBinding(clipId, 'mute');
  const bundle: ProjectDocumentBundle = {
    ...original,
    visual: {
      ...original.visual,
      propertyAnimations: {
        [canonicalBindingKey(binding)]: {
          binding,
          value: {
            kind: 'boolean',
            keys: [
              { timeUs: 0, value: true },
              { timeUs: 1_250_000, value: false },
            ],
          },
        },
      },
    },
  };
  const before = planFilmProgramAndRange(bundle, { preset: 'master', startSec: 1, endSec: 1.25 });
  const audio = mixOfflineAudioRange(
    bundle,
    {
      images: new Map(),
      audioStereo: new Map([[assetId, [Float32Array.of(1), Float32Array.of(1)]]]),
      sceneTextures: new Map(),
    },
    before,
  );
  expect(audio.audioPeakDb).toBe(-120);
  expect(audio.pcmInterleavedF32.every((byte) => byte === 0)).toBe(true);
  expect(() =>
    planFilmProgramAndRange(bundle, { preset: 'master', startSec: 1.25, endSec: 1.5 }),
  ).toThrow(FilmAudioTimingUnsupportedError);
});

it('keeps verified silent video curves eligible without synthesizing a soundtrack', () => {
  const curve = {
    version: 1,
    preservePitch: false,
    points: [
      { at: 0, speed: 2, easing: 'linear' },
      { at: 1, speed: 2, easing: 'linear' },
    ],
  } as const;
  const placement = createSpeedCurvePlacement(
    curve,
    { startUs: 0, endUs: 1_000_000, mediaDurationUs: 2_000_000, direction: 'forward' },
    ordinary.durationUs,
  );
  const sourceFrameRate = { num: 30, den: 1 };
  const compiled = resolveSpeedCurveEdit(placement, { sourceFrameRate });
  if (!compiled.ok) throw new Error(compiled.reason);
  const original = fixture(
    {
      ...ordinary,
      timeRemap: compiled.remap,
      speedCurve: {
        version: 1,
        pitchMode: 'follow-rate',
        placement: compiled.placement,
        effectiveSpeedScale: compiled.effectiveSpeedScale,
        kind: 'video',
        assetId,
        bytes,
        sha256,
        sourceFrameRate,
      },
    },
    'video',
  );
  const bundle: ProjectDocumentBundle = {
    ...original,
    visual: {
      ...original.visual,
      audio: {
        clips: { [clipId]: { gain: 1, pan: 0, mute: false, solo: false } },
        buses: [],
        effects: [],
      },
    },
  };
  const plan = planFilmProgramAndRange(bundle, { preset: 'workprint' });
  const singleSilence = mixOfflineAudioRange(
    bundle,
    {
      images: new Map(),
      audioStereo: new Map(),
      sceneTextures: new Map(),
    },
    plan,
  );
  expect(singleSilence.audioPeakDb).toBe(-120);
  const replacement: ProjectDocumentBundle = {
    ...bundle,
    visual: {
      ...bundle.visual,
      audio: {
        clips: {
          [clipId]: { gain: 1, pan: 0, mute: false, solo: false, sourceAssetId: 'replacement' },
        },
        buses: [],
        effects: [],
      },
    },
  };
  expect(() => planFilmProgramAndRange(replacement, { preset: 'workprint' })).toThrow(
    FilmAudioTimingUnsupportedError,
  );
});

it('uses authored audio-clock evidence even without an explicit clip mixer binding', () => {
  const sourceFrameRate = { num: 30, den: 1 };
  const placement = createSpeedCurvePlacement(
    {
      version: 1,
      preservePitch: false,
      points: [
        { at: 0, speed: 2, easing: 'linear' },
        { at: 1, speed: 2, easing: 'linear' },
      ],
    },
    { startUs: 0, endUs: 1_000_000, mediaDurationUs: 2_000_000, direction: 'forward' },
    ordinary.durationUs,
  );
  const compiled = resolveSpeedCurveEdit(placement, { sourceFrameRate, audioSampleRate: 48_000 });
  if (!compiled.ok) throw new Error(compiled.reason);
  const bundle = fixture(
    {
      ...ordinary,
      timeRemap: compiled.remap,
      speedCurve: {
        version: 1,
        pitchMode: 'follow-rate',
        placement: compiled.placement,
        effectiveSpeedScale: compiled.effectiveSpeedScale,
        kind: 'video',
        assetId,
        bytes,
        sha256,
        sourceFrameRate,
        audioSampleRate: 48_000,
      },
    },
    'video',
  );
  expect(() => planFilmProgramAndRange(bundle, { preset: 'workprint' })).toThrow(
    FilmAudioTimingUnsupportedError,
  );
});

it('returns a typed refusal from both saved commands without publishing or queuing output', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'joy-film-timing-refusal-'));
  const sqlitePath = join(directory, 'profile.sqlite');
  const outputPath = join(directory, 'output.mp4');
  const bundle = fixture({ ...ordinary, timeRemap: legacyMap });
  try {
    const store = new SqliteProjectHeadStore(sqlitePath);
    try {
      store.commit({
        projectId: bundle.visual.id,
        expectedRevision: null,
        requestKey: 'timed-project',
        bundle,
        policyDigest: 'seed',
        operationDigest: sha256,
      });
    } finally {
      store.close();
    }
    const input = { sqlitePath, outputPath, projectId: bundle.visual.id };
    for (const run of [runWorkprintRender, submitMasterRenderJob]) {
      const job = run(input);
      await expect(job).rejects.toBeInstanceOf(FilmRenderCommandError);
      await expect(job).rejects.toMatchObject({
        code: 'FILM_AUDIO_RETIME_UNSUPPORTED',
        details: { clipId },
      });
    }
    expect(existsSync(outputPath)).toBe(false);
    expect(existsSync(join(directory, '.joy-film-jobs'))).toBe(false);
    const db = new DatabaseSync(sqlitePath);
    try {
      expect(
        db
          .prepare(
            "SELECT name FROM sqlite_master WHERE name IN ('film_render_receipts','local_film_jobs')",
          )
          .all(),
      ).toEqual([]);
    } finally {
      db.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
it('matches the current first-bus PCM policy when later buses disagree', () => {
  const bus = (id: string, mute: boolean) => ({
    id,
    name: id,
    gain: 1,
    pan: 0,
    mute,
    solo: false,
    inputs: [],
  });
  const ordinaryBundle = fixture(ordinary);
  const timedBundle = fixture({ ...ordinary, timeRemap: legacyMap });
  for (const [firstMuted, secondMuted] of [
    [true, false],
    [false, true],
  ] as const) {
    const audio = {
      clips: { [clipId]: { gain: 1, pan: 0, mute: false, solo: false, fadeInUs: 0, fadeOutUs: 0 } },
      buses: [bus('first', firstMuted), bus('second', secondMuted)],
      effects: [],
    };
    const ordinaryCase = { ...ordinaryBundle, visual: { ...ordinaryBundle.visual, audio } };
    const timedCase = { ...timedBundle, visual: { ...timedBundle.visual, audio } };
    const plan = planFilmProgramAndRange(ordinaryCase, { preset: 'workprint' });
    const pcm = mixOfflineAudioRange(
      ordinaryCase,
      {
        images: new Map(),
        audioStereo: new Map([
          [assetId, [new Float32Array(96000).fill(1), new Float32Array(96000).fill(1)]],
        ]),
        sceneTextures: new Map(),
      },
      plan,
    );
    expect(pcm.audioPeakDb === -120).toBe(firstMuted);
    if (firstMuted)
      expect(() => assertFilmAudioTimingSupported(timedCase, 0, 4_000_000)).not.toThrow();
    else
      expect(() => assertFilmAudioTimingSupported(timedCase, 0, 4_000_000)).toThrow(
        FilmAudioTimingUnsupportedError,
      );
  }
});
