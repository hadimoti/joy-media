import { describe, expect, it, vi } from 'vitest';
import {
  createCreativeSkillRunner,
  loadAi05EditingRecipes,
  type CreativeSkillRunAdapter,
  type CreativeSkillStepResult,
} from './skill-runner.js';
import { JOY_EDITOR_OPERATION_DEFINITIONS } from '@joy-media/agent-tools';
import { detectSilence } from '@joy-media/audio-core/analysis';
import { applyTransaction } from '@joy-media/commands';
import { createEmptyEditorProject } from '@joy-media/project-schema';
import {
  assembleSilenceTrimmedRoughCut,
  assembleSourcedDocumentaryRecipe,
  detectShotBoundaries,
  editShotBoundaryMarker,
  evaluateShotBoundaryDetection,
  type ExpectedShotBoundary,
  type FrameSequenceSample,
} from './editing-recipes.js';

const runtime = {
  capabilities: [
    'project-context',
    'canonical-prepare',
    'preview',
    'approval',
    'source-observation',
    'evidence-coverage',
    'bounded-source-moment',
    'transcript-evidence',
    'audio-analysis',
    'audio-mix',
    'rtl-text',
    'composition-capture',
    'encoded-output-verification',
  ] as const,
  operationDefinitions: JOY_EDITOR_OPERATION_DEFINITIONS,
};

function adapter(): CreativeSkillRunAdapter {
  return {
    inspect: vi.fn(async (): Promise<CreativeSkillStepResult> => ({
      artifacts: [{ id: 'context-1', kind: 'context', summary: 'Read' }],
    })),
    observe: vi.fn(async (): Promise<CreativeSkillStepResult> => ({
      artifacts: [{ id: 'evidence-1', kind: 'evidence', summary: 'Read' }],
    })),
    propose: vi.fn(async (): Promise<CreativeSkillStepResult> => ({
      artifacts: [{ id: 'prepared-1', kind: 'prepared-change', summary: 'Prepared' }],
    })),
    preview: vi.fn(async (): Promise<CreativeSkillStepResult> => ({
      artifacts: [{ id: 'preview-1', kind: 'preview', summary: 'Shown' }],
    })),
    verify: vi.fn(async (): Promise<CreativeSkillStepResult> => ({
      artifacts: [{ id: 'verification-1', kind: 'verification', summary: 'Measured' }],
    })),
  };
}

describe('creative skill runner', () => {
  it('distinguishes an audible middle from a fully silent source', () => {
    expect(detectSilence(new Float32Array([0, 0, 0.5, 0, 0]), -40)).toEqual({
      silent: false,
      silentRegions: [
        { start: 0, end: 2 },
        { start: 3, end: 5 },
      ],
    });
    expect(detectSilence(new Float32Array([0, 0, 0]), -40)).toEqual({
      silent: true,
      silentRegions: [{ start: 0, end: 3 }],
    });
    expect(detectSilence(new Float32Array(), -40)).toEqual({
      silent: false,
      silentRegions: [],
    });
  });

  it('keeps the failure code an adapter step threw, and never its text', async () => {
    const failing = Object.assign(
      new Error('JOY_CREATIVE_SKILL_HOST_NO_PREPARED_CHANGE:secret-path'),
      {
        code: 'NO_PREPARED_CHANGE',
      },
    );
    const worker: CreativeSkillRunAdapter = {
      ...adapter(),
      propose: vi.fn(async (): Promise<CreativeSkillStepResult> => {
        throw failing;
      }),
    };
    const runner = createCreativeSkillRunner({
      runtime,
      adapter: worker,
      isAuthorityCurrent: () => true,
    });
    const result = await runner.run({
      skillId: 'build-rough-cut',
      scope: { projectId: 'project-1', runId: 'run-1', epoch: 1, revision: 'revision-1' },
    });

    expect(result.kind).toBe('blocked');
    expect(result).toMatchObject({ reason: 'adapter-failed', failureCode: 'NO_PREPARED_CHANGE' });
    expect(JSON.stringify(result)).not.toContain('secret-path');
  });

  it('drops a failure code that is not one the table knows', async () => {
    const worker: CreativeSkillRunAdapter = {
      ...adapter(),
      observe: vi.fn(async (): Promise<CreativeSkillStepResult> => {
        throw Object.assign(new Error('boom'), { code: 'NOT_A_KNOWN_CODE' });
      }),
    };
    const runner = createCreativeSkillRunner({
      runtime,
      adapter: worker,
      isAuthorityCurrent: () => true,
    });
    const result = await runner.run({
      skillId: 'build-rough-cut',
      scope: { projectId: 'project-1', runId: 'run-1', epoch: 1, revision: 'revision-1' },
    });

    expect(result).toMatchObject({ kind: 'blocked', reason: 'adapter-failed' });
    expect(result).not.toHaveProperty('failureCode');
  });

  it('runs only the bounded declared checkpoints and stops before any apply authority', async () => {
    const events: string[] = [];
    const worker = adapter();
    const runner = createCreativeSkillRunner({
      runtime,
      adapter: worker,
      isAuthorityCurrent: () => true,
      now: () => '2026-09-06T00:00:00.000Z',
    });
    const result = await runner.run({
      skillId: 'build-rough-cut',
      scope: { projectId: 'project-1', runId: 'run-1', epoch: 1, revision: 'revision-1' },
      onEvent: (event) => events.push(`${event.state}:${event.checkpointId}`),
    });

    expect(result.kind).toBe('ready-for-approval');
    expect(result.artifacts.map((artifact) => artifact.kind)).toEqual([
      'context',
      'evidence',
      'prepared-change',
      'preview',
    ]);
    expect(events).toEqual([
      'started:inspect-targets',
      'completed:inspect-targets',
      'started:observe-sources',
      'completed:observe-sources',
      'started:prepare-rough-cut',
      'completed:prepare-rough-cut',
      'started:preview-rough-cut',
      'completed:preview-rough-cut',
    ]);
    expect(worker.inspect).toHaveBeenCalledTimes(1);
    expect(worker.observe).toHaveBeenCalledTimes(1);
    expect(worker.propose).toHaveBeenCalledTimes(1);
    expect(worker.preview).toHaveBeenCalledTimes(1);
    expect('apply' in worker).toBe(false);
  });

  it('does not run a recipe whose verified operation or adapter is unavailable', async () => {
    const worker = adapter();
    const runner = createCreativeSkillRunner({
      runtime: {
        ...runtime,
        operationDefinitions: JOY_EDITOR_OPERATION_DEFINITIONS.map((definition) =>
          definition.kind === 'timeline.trimClip'
            ? {
                ...definition,
                evidence: { ...definition.evidence, status: 'unsupported' as const },
              }
            : definition,
        ),
      },
      adapter: worker,
      isAuthorityCurrent: () => true,
    });
    await expect(
      runner.run({
        skillId: 'build-rough-cut',
        scope: { projectId: 'project-1', runId: 'run-1', epoch: 1, revision: 'revision-1' },
      }),
    ).resolves.toMatchObject({ kind: 'unavailable', missingOperations: ['timeline.trimClip'] });
    expect(worker.inspect).not.toHaveBeenCalled();

    const partialAdapter: CreativeSkillRunAdapter = {
      inspect: vi.fn(async (): Promise<CreativeSkillStepResult> => ({
        artifacts: [{ id: 'context-1', kind: 'context', summary: 'Read' }],
      })),
    };
    const adapterUnavailable = createCreativeSkillRunner({
      runtime,
      adapter: partialAdapter,
      isAuthorityCurrent: () => true,
    });
    await expect(
      adapterUnavailable.run({
        skillId: 'watch-and-map',
        scope: { projectId: 'project-1', runId: 'run-2', epoch: 1, revision: 'revision-1' },
      }),
    ).resolves.toMatchObject({ kind: 'blocked', reason: 'adapter-unavailable', artifacts: [] });
  });

  it('blocks stale or cancelled work after every async checkpoint instead of leaking a late artifact', async () => {
    let current = true;
    const worker = adapter();
    (worker.inspect as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
      current = false;
      return {
        artifacts: [{ id: 'context-1', kind: 'context' as const, summary: 'Read' }],
      } satisfies CreativeSkillStepResult;
    });
    const runner = createCreativeSkillRunner({
      runtime,
      adapter: worker,
      isAuthorityCurrent: () => current,
    });
    await expect(
      runner.run({
        skillId: 'creative-brief',
        scope: { projectId: 'project-1', runId: 'run-1', epoch: 1, revision: 'revision-1' },
      }),
    ).resolves.toMatchObject({ kind: 'blocked', reason: 'stale-authority', artifacts: [] });
    expect(worker.propose).not.toHaveBeenCalled();
  });

  it('does not mislabel a no-op advisory recipe as an edit awaiting approval', async () => {
    const runner = createCreativeSkillRunner({
      runtime,
      adapter: adapter(),
      isAuthorityCurrent: () => true,
    });
    await expect(
      runner.run({
        skillId: 'watch-and-map',
        scope: { projectId: 'project-1', runId: 'run-1', epoch: 1, revision: 'revision-1' },
      }),
    ).resolves.toMatchObject({ kind: 'completed' });
  });

  it('rejects an untrusted artifact result and honours cancellation before an adapter is called', async () => {
    const worker = adapter();
    (worker.inspect as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      artifacts: [{ id: 'unsafe-1', kind: 'context', summary: 'https://example.invalid' }],
    });
    const runner = createCreativeSkillRunner({
      runtime,
      adapter: worker,
      isAuthorityCurrent: () => true,
    });
    await expect(
      runner.run({
        skillId: 'creative-brief',
        scope: { projectId: 'project-1', runId: 'run-1', epoch: 1, revision: 'revision-1' },
      }),
    ).resolves.toMatchObject({ kind: 'blocked', reason: 'invalid-artifact' });

    const controller = new AbortController();
    controller.abort();
    await expect(
      runner.run({
        skillId: 'creative-brief',
        scope: { projectId: 'project-1', runId: 'run-3', epoch: 1, revision: 'revision-1' },
        signal: controller.signal,
      }),
    ).resolves.toMatchObject({ kind: 'blocked', reason: 'cancelled' });
  });

  it('retains safe evidence IDs and rejects duplicate provenance IDs at normalization', async () => {
    const worker = adapter();
    (worker.inspect as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      artifacts: [
        {
          id: 'context-1',
          kind: 'context',
          summary: 'Read',
          evidenceIds: ['evidence-a', 'evidence-b'],
        },
      ],
    });
    const runner = createCreativeSkillRunner({
      runtime,
      adapter: worker,
      isAuthorityCurrent: () => true,
    });
    const result = await runner.run({
      skillId: 'creative-brief',
      scope: { projectId: 'project-1', runId: 'run-1', epoch: 1, revision: 'revision-1' },
    });
    expect(result.kind).toBe('ready-for-approval');
    expect(result.artifacts[0]?.evidenceIds).toEqual(['evidence-a', 'evidence-b']);
    expect(Object.isFrozen(result.artifacts[0]?.evidenceIds)).toBe(true);

    (worker.inspect as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      artifacts: [
        {
          id: 'context-2',
          kind: 'context',
          summary: 'Read',
          evidenceIds: ['evidence-a', 'evidence-a'],
        },
      ],
    });
    const rejected = await runner.run({
      skillId: 'creative-brief',
      scope: { projectId: 'project-1', runId: 'run-2', epoch: 1, revision: 'revision-1' },
    });
    expect(rejected).toMatchObject({ kind: 'blocked', reason: 'invalid-artifact', artifacts: [] });
  });
});

describe('AI-05-T4 shot boundaries (OM4), silence rough-cut & sourced documentary recipe (OM1)', () => {
  function makeShotHistogram(shotIndex: number): number[] {
    const bins = new Array<number>(16).fill(0.01);
    const primary = (shotIndex * 3) % 16;
    const secondary = (shotIndex * 3 + 5) % 16;
    bins[primary] = 0.62;
    bins[secondary] = 0.24;
    return bins;
  }

  function buildSeeded20HardCuts5DissolvesSequence(): {
    readonly frames: FrameSequenceSample[];
    readonly expected: ExpectedShotBoundary[];
  } {
    const frames: FrameSequenceSample[] = [];
    const expected: ExpectedShotBoundary[] = [];
    // 26 shots -> 25 transitions: 20 hard cuts + 5 dissolves (interleaved every 5th transition).
    let currentHist = makeShotHistogram(0);
    let frameCursor = 0;

    const pushSteady = (count: number, hist: number[]) => {
      for (let i = 0; i < count; i += 1) {
        // Subtle natural jitter <= 0.015 total TV distance inside each shot.
        const jittered = hist.map((val, bin) =>
          Math.max(0.001, val + ((frameCursor + bin) % 2 === 0 ? 0.0008 : -0.0008)),
        );
        frames.push({ frameIndex: frameCursor, lumaHistogram: jittered });
        frameCursor += 1;
      }
    };

    pushSteady(14, currentHist);

    for (let t = 1; t <= 25; t += 1) {
      const nextHist = makeShotHistogram(t);
      const isDissolve = t % 5 === 0; // t = 5, 10, 15, 20, 25 -> 5 dissolves, 20 hard cuts
      if (isDissolve) {
        const dissolveLen = 10;
        const startFrame = frameCursor;
        for (let step = 1; step <= dissolveLen; step += 1) {
          const alpha = step / dissolveLen;
          const blended = currentHist.map((a, idx) => (1 - alpha) * a + alpha * nextHist[idx]!);
          frames.push({ frameIndex: frameCursor, lumaHistogram: blended });
          frameCursor += 1;
        }
        const endFrame = frameCursor - 1;
        expected.push({
          boundaryKind: 'dissolve',
          frameIndex: Math.round((startFrame + endFrame) / 2),
        });
      } else {
        expected.push({ boundaryKind: 'hard-cut', frameIndex: frameCursor });
      }
      currentHist = nextHist;
      pushSteady(14, currentHist);
    }

    return { frames, expected };
  }

  it('OM4: detects 20 hard cuts and 5 dissolves with precision/recall within ±2 frames and emits editable markers', async () => {
    const mod = await loadAi05EditingRecipes();
    expect(mod.detectShotBoundaries).toBe(detectShotBoundaries);

    const rate = { num: 24000, den: 1001 } as const;
    const { frames, expected } = buildSeeded20HardCuts5DissolvesSequence();
    const detected = detectShotBoundaries(frames, { frameRate: rate });
    const report = evaluateShotBoundaryDetection(detected.boundaries, expected, 2);

    expect(report.totalExpected).toBe(25);
    expect(report.hardCutStats).toMatchObject({
      expected: 20,
      matched: 20,
      precision: 1,
      recall: 1,
    });
    expect(report.dissolveStats).toMatchObject({
      expected: 5,
      matched: 5,
      precision: 1,
      recall: 1,
    });
    expect(report.precision).toBe(1);
    expect(report.recall).toBe(1);
    expect(report.falsePositives).toEqual([]);

    expect(detected.markers).toHaveLength(25);
    expect(detected.markers.every((m) => m.editable === true && m.timeUs > 0)).toBe(true);

    // Edit one marker and verify rational time update.
    const targetMarker = detected.markers[0]!;
    const edited = editShotBoundaryMarker(detected.markers, targetMarker.id, rate, {
      label: 'Adjusted Cut Point',
      frameIndex: targetMarker.frameIndex + 1,
    });
    expect(edited[0]?.label).toBe('Adjusted Cut Point');
    expect(edited[0]?.frameIndex).toBe(targetMarker.frameIndex + 1);
    expect(edited[0]?.timeUs).toBeGreaterThan(targetMarker.timeUs);

    // Also verify false positives are explicitly surfaced if an extra glitch boundary is present.
    const glitchReport = evaluateShotBoundaryDetection(
      [
        ...detected.boundaries,
        {
          boundaryKind: 'hard-cut',
          frameIndex: 9999,
          spanStartFrame: 9998,
          spanEndFrame: 9999,
          timeUs: 417_041_667,
          confidence: 0.72,
          stepMetric: 0.51,
          netChange: 0.51,
        },
      ],
      expected,
      2,
    );
    expect(glitchReport.falsePositivesCount).toBe(1);
    expect(glitchReport.falsePositives[0]?.frameIndex).toBe(9999);
    expect(glitchReport.precision).toBeCloseTo(25 / 26, 4);
  });

  it('assembles a silence-trimmed rough cut on the rational grid with Undo receipt', () => {
    const { timeline } = createEmptyEditorProject({
      projectId: 'proj-rough-cut',
      title: 'Rough Cut Test',
      now: '2026-12-10T12:00:00.000Z',
      width: 1920,
      height: 1080,
      fps: 24,
      durationUs: 10_000_000,
    });
    const sampleRate = 1000;
    const samples = new Float32Array(5000); // 5.0 seconds total
    // Speech 1: 0.5s .. 1.5s, Speech 2: 2.5s .. 3.8s, silence elsewhere
    for (let i = 500; i < 1500; i += 1) samples[i] = 0.4;
    for (let i = 2500; i < 3800; i += 1) samples[i] = 0.45;

    const rough = assembleSilenceTrimmedRoughCut({
      project: timeline,
      trackId: 'track-0',
      assetId: 'asset-interview-1',
      samples,
      sampleRate,
      thresholdDb: -38,
      minSilenceDurationMs: 300,
      minKeepDurationMs: 200,
      padFrames: 1,
    });

    expect(rough.keptClips).toHaveLength(2);
    expect(rough.durationSavedUs).toBeGreaterThan(2_000_000);
    expect(rough.nextProject.compositions.root?.tracks[0]?.clips).toHaveLength(2);
    expect(rough.keptClips[1]?.timelineStartUs).toBe(rough.keptClips[0]?.timelineEndUs);

    const undone = applyTransaction(rough.nextProject, {
      label: 'Undo rough cut',
      commands: rough.inverse,
    });
    expect(undone.project.compositions.root?.tracks[0]?.clips).toHaveLength(0);
  });

  it('OM1: turns a 3-source rights-cleared brief into 6 traceable editable timeline shots', () => {
    const { timeline } = createEmptyEditorProject({
      projectId: 'proj-doc-om1',
      title: 'Neapolitan Oven Doc',
      now: '2026-12-10T12:00:00.000Z',
      width: 1920,
      height: 1080,
      fps: 24,
      durationUs: 60_000_000,
    });

    const sources = [
      {
        sourceId: 'src-archive-flour',
        sourceUrl: 'https://archive.example.org/items/san-marzano-mill',
        title: 'Heritage Mill Footage',
        rights: 'Cleared Documentary Master License',
        license: 'CC-BY-4.0',
        cleared: true,
        assetId: 'asset-mill-01',
        assetDurationUs: 20_000_000,
        segments: [
          {
            segmentId: 'seg-grain',
            topic: 'Stone mill grinding wheat',
            sourceInUs: 1_000_000,
            durationUs: 3_000_000,
          },
          {
            segmentId: 'seg-knead',
            topic: 'Baker folding hydrated dough',
            sourceInUs: 6_000_000,
            durationUs: 2_500_000,
          },
        ],
      },
      {
        sourceId: 'src-oven-fire',
        sourceUrl: 'https://local.project/assets/oven-master-reel',
        title: 'Wood-Fired Hearth Camera A',
        rights: 'Project-Owned Production Shoot',
        license: 'Project-Owned',
        cleared: true,
        assetId: 'asset-oven-02',
        assetDurationUs: 25_000_000,
        segments: [
          {
            segmentId: 'seg-ignite',
            topic: 'Oak logs igniting dome',
            sourceInUs: 2_000_000,
            durationUs: 3_000_000,
          },
          {
            segmentId: 'seg-bake',
            topic: '90-second blistered crust',
            sourceInUs: 10_000_000,
            durationUs: 3_500_000,
          },
        ],
      },
      {
        sourceId: 'src-street-service',
        sourceUrl: 'https://stock.example.org/clips/evening-pizzeria-service',
        title: 'Evening Pizzeria Service',
        rights: 'Cleared Royalty-Free Stock',
        license: 'Royalty-Free-Editorial',
        cleared: true,
        assetId: 'asset-service-03',
        assetDurationUs: 18_000_000,
        segments: [
          {
            segmentId: 'seg-basil',
            topic: 'Fresh basil & olive oil finish',
            sourceInUs: 1_500_000,
            durationUs: 2_000_000,
          },
          {
            segmentId: 'seg-serve',
            topic: 'Table service evening rush',
            sourceInUs: 8_000_000,
            durationUs: 3_000_000,
          },
        ],
      },
    ] as const;

    const beats = [
      {
        beatId: 'b1',
        title: 'Grain Foundation',
        sourceId: 'src-archive-flour',
        segmentId: 'seg-grain',
      },
      {
        beatId: 'b2',
        title: 'Igniting the Hearth',
        sourceId: 'src-oven-fire',
        segmentId: 'seg-ignite',
      },
      {
        beatId: 'b3',
        title: 'Hand Hydration',
        sourceId: 'src-archive-flour',
        segmentId: 'seg-knead',
      },
      { beatId: 'b4', title: 'Blister at 485C', sourceId: 'src-oven-fire', segmentId: 'seg-bake' },
      {
        beatId: 'b5',
        title: 'Basil Garnish',
        sourceId: 'src-street-service',
        segmentId: 'seg-basil',
      },
      {
        beatId: 'b6',
        title: 'Evening Table',
        sourceId: 'src-street-service',
        segmentId: 'seg-serve',
      },
    ] as const;

    const assembled = assembleSourcedDocumentaryRecipe({
      project: timeline,
      trackId: 'track-0',
      briefTitle: '90 Seconds in Naples',
      sources,
      beats,
    });

    expect(assembled.ok).toBe(true);
    if (!assembled.ok) throw new Error('expected documentary recipe ok');
    expect(assembled.distinctSourceCount).toBe(3);
    expect(assembled.shots).toHaveLength(6);

    const trackClips = assembled.nextProject.compositions.root?.tracks[0]?.clips ?? [];
    expect(trackClips).toHaveLength(6);

    for (const shot of assembled.shots) {
      expect(shot.editable).toBe(true);
      expect(shot.sourceId).toMatch(/^src-/);
      expect(shot.sourceUrl.length).toBeGreaterThan(10);
      expect(shot.license.length).toBeGreaterThan(0);
      expect(shot.rights.length).toBeGreaterThan(0);
      expect(shot.sourceTimecodeIn).toMatch(/^\d{2}:\d{2}:\d{2}:\d{2}$/);
      expect(shot.timelineTimecodeIn).toMatch(/^\d{2}:\d{2}:\d{2}:\d{2}$/);
    }

    // Prove shots remain genuinely editable on the timeline via @joy-media/commands.
    const firstClip = trackClips[0]!;
    const trimmed = applyTransaction(assembled.nextProject, {
      label: 'Trim first documentary shot',
      commands: [
        {
          type: 'timeline.trimClipEnd',
          payload: {
            compositionId: 'root',
            trackId: 'track-0',
            clipId: firstClip.id,
            newEndUs: firstClip.startUs + 2_000_000,
          },
        },
      ],
    });
    expect(trimmed.project.compositions.root?.tracks[0]?.clips[0]?.durationUs).toBe(2_000_000);

    // Prove uncleared sources are refused without modifying the timeline.
    const refused = assembleSourcedDocumentaryRecipe({
      project: timeline,
      trackId: 'track-0',
      briefTitle: 'Uncleared Test',
      sources: [{ ...sources[0]!, cleared: false }],
      beats: [beats[0]!],
    });
    expect(refused).toMatchObject({ ok: false, code: 'SOURCE_RIGHTS_NOT_CLEARED' });

    const emptyBeats = assembleSourcedDocumentaryRecipe({
      project: timeline,
      trackId: 'track-0',
      briefTitle: 'Empty Beats',
      sources,
      beats: [],
    });
    expect(emptyBeats).toMatchObject({ ok: false, code: 'EMPTY_BRIEF_BEATS' });
  });
});
