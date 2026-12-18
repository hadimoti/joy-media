import { describe, expect, it } from 'vitest';
import {
  emptySpikeProject,
  makeCompositionClip,
  makeVideoClip,
  withClips,
} from '@joy-media/test-fixtures';
import { INITIAL_EDITOR_PROJECT } from './editor-project.js';
import { flattenRootTimelineVideoClips } from './timeline-nested-playback.js';
import {
  markedExportDependencies,
  markedExportOwnerMatches,
  markedFrameTime,
  planStudioMarkedExport,
} from './studio-marked-export.js';

describe('Studio marked export', () => {
  it('keeps adjacent fractional windows half-open and samples the absolute grid', () => {
    const rate = { num: 30000, den: 1001 };
    const first = planStudioMarkedExport(
      2_000_000,
      rate,
      { startUs: 200_000, endUs: 400_000 },
      false,
    );
    const second = planStudioMarkedExport(
      2_000_000,
      rate,
      { startUs: 400_000, endUs: 600_000 },
      false,
    );
    expect(first).toMatchObject({
      firstFrame: 6,
      frameCount: 6,
      durationUs: 200200,
      sourceRange: { startUs: 200200, endUs: 400400 },
    });
    expect(markedFrameTime(first, 0, false)).toBe(200200);
    expect(markedFrameTime(second, 0, false)).toBe(400400);
    expect(first.sourceRange.endUs).toBe(second.sourceRange.startUs);
  });

  it('retains raw marks for retry when the snapped end exceeds the authored end', () => {
    const rate = { num: 30000, den: 1001 };
    const marks = { startUs: 500_000, endUs: 1_000_000 };
    const first = planStudioMarkedExport(1_000_000, rate, marks, false);
    expect(first.sourceRange).toEqual({ startUs: 500500, endUs: 1001000 });
    expect(planStudioMarkedExport(1_000_000, rate, marks, false)).toEqual(first);
    expect(() => planStudioMarkedExport(1_000_000, rate, first.sourceRange, false)).toThrow();
  });

  it('rejects prompt ownership from another project, session, root or revision', () => {
    const owner = {
      projectId: 'a',
      session: {},
      rootId: 'root',
      projectRevision: 'r1',
      historyRevision: 1,
      savedRevision: 's1',
    };
    expect(markedExportOwnerMatches(owner, { ...owner })).toBe(true);
    for (const change of [
      { projectId: 'b' },
      { session: {} },
      { rootId: 'other' },
      { projectRevision: 'r2' },
      { historyRevision: 2 },
      { savedRevision: 's2' },
    ])
      expect(markedExportOwnerMatches(owner, { ...owner, ...change })).toBe(false);
  });

  it('excludes missing media outside the selected occurrence window', async () => {
    const timeline = withClips(
      emptySpikeProject({ trackCount: 1, durationUs: 2_000_000 }),
      'track-0',
      [
        makeVideoClip('inside', 0, 500_000, { assetId: 'inside' }),
        makeVideoClip('outside', 1_000_000, 500_000, { assetId: 'outside' }),
      ],
    );
    const plan = planStudioMarkedExport(
      1_500_000,
      { num: 30, den: 1 },
      { startUs: 0, endUs: 500_000 },
      true,
    );
    const deps = await markedExportDependencies({
      project: INITIAL_EDITOR_PROJECT,
      timeline,
      clips: flattenRootTimelineVideoClips(timeline),
      hidden: new Set(),
      plan,
      legacyPreset: true,
    });
    expect([...deps.keys]).toEqual([JSON.stringify([null, ['inside']])]);
  });

  it('includes short audio intersections even when no video sample falls inside', async () => {
    const timeline = withClips(
      emptySpikeProject({ trackCount: 1, durationUs: 1_000_000 }),
      'track-0',
      [makeVideoClip('brief', 10_000, 5_000, { assetId: 'brief' })],
    );
    const plan = planStudioMarkedExport(
      1_000_000,
      { num: 30, den: 1 },
      { startUs: 0, endUs: 100_000 },
      true,
    );
    const deps = await markedExportDependencies({
      project: INITIAL_EDITOR_PROJECT,
      timeline,
      clips: flattenRootTimelineVideoClips(timeline),
      hidden: new Set(),
      plan,
      legacyPreset: true,
    });
    const key = JSON.stringify([null, ['brief']]);
    expect(deps.keys.has(key)).toBe(false);
    expect(deps.audioKeys.has(key)).toBe(true);
  });

  it('can include audio warm-up clips without retaining their earlier picture dependencies', async () => {
    const timeline = withClips(
      emptySpikeProject({ trackCount: 1, durationUs: 1_000_000 }),
      'track-0',
      [
        makeVideoClip('before-in', 0, 100_000),
        makeVideoClip('within-range', 150_000, 250_000),
        makeVideoClip('after-out', 500_000, 100_000),
      ],
    );
    const plan = planStudioMarkedExport(
      1_000_000,
      { num: 30, den: 1 },
      { startUs: 200_000, endUs: 400_000 },
      true,
    );
    const dependencies = await markedExportDependencies({
      project: INITIAL_EDITOR_PROJECT,
      timeline,
      clips: flattenRootTimelineVideoClips(timeline),
      hidden: new Set(),
      plan,
      audioStartUs: 0,
      legacyPreset: true,
    });
    const keys = ['before-in', 'within-range'].map((id) => JSON.stringify([null, [id]]));
    expect([...dependencies.keys]).toEqual([keys[1]]);
    expect([...dependencies.audioKeys]).toEqual(keys);
  });

  it('finds nested transition partners while an unrelated root transition is active', async () => {
    const base = emptySpikeProject({ trackCount: 2, durationUs: 1_000_000 });
    const root = withClips(base, 'track-0', [
      makeVideoClip('root-left', 0, 500_000),
      makeVideoClip('root-right', 500_000, 500_000),
    ]);
    const child = withClips(
      emptySpikeProject({ trackCount: 1, durationUs: 1_000_000 }),
      'track-0',
      [makeVideoClip('child-left', 0, 200_000), makeVideoClip('child-right', 500_000, 500_000)],
    ).compositions.root!;
    const withNested = withClips(root, 'track-1', [
      makeCompositionClip('nested', 0, 1_000_000, 'child', 0),
    ]);
    const timeline = {
      ...withNested,
      compositions: { ...withNested.compositions, child: { ...child, id: 'child' } },
    };
    const visual = {
      ...INITIAL_EDITOR_PROJECT,
      transitions: [
        {
          id: 'root-fade',
          trackId: 'track-0',
          leftClipId: 'root-left',
          rightClipId: 'root-right',
          type: 'fade',
          durationUs: 500_000,
        },
        {
          id: 'child-fade',
          trackId: 'track-0',
          leftClipId: 'child-left',
          rightClipId: 'child-right',
          type: 'fade',
          durationUs: 500_000,
        },
      ],
    };
    const plan = planStudioMarkedExport(
      1_000_000,
      { num: 30, den: 1 },
      { startUs: 333_333, endUs: 433_333 },
      true,
    );
    const deps = await markedExportDependencies({
      project: visual,
      timeline,
      clips: flattenRootTimelineVideoClips(timeline),
      hidden: new Set(),
      plan,
      legacyPreset: true,
    });
    expect(deps.keys.has(JSON.stringify([null, ['nested', 'child-left']]))).toBe(true);
  });

  it('yields and stops when the captured owner becomes stale', async () => {
    const clips = Array.from({ length: 130 }, (_, i) =>
      makeVideoClip(`clip-${i}`, i * 1_000, 1_000),
    );
    const timeline = withClips(
      emptySpikeProject({ trackCount: 1, durationUs: 1_000_000 }),
      'track-0',
      clips,
    );
    const plan = planStudioMarkedExport(
      1_000_000,
      { num: 30, den: 1 },
      { startUs: 0, endUs: 100_000 },
      true,
    );
    let current = true;
    await expect(
      markedExportDependencies({
        project: INITIAL_EDITOR_PROJECT,
        timeline,
        clips: flattenRootTimelineVideoClips(timeline),
        hidden: new Set(),
        plan,
        legacyPreset: true,
        isCurrent: () => current,
        yieldControl: async () => {
          current = false;
        },
      }),
    ).rejects.toThrow(/project changed/i);
  });

  it('stops a long dependency scan when cancelled', async () => {
    const clips = Array.from({ length: 130 }, (_, i) =>
      makeVideoClip(`clip-${i}`, i * 1_000, 1_000),
    );
    const timeline = withClips(
      emptySpikeProject({ trackCount: 1, durationUs: 1_000_000 }),
      'track-0',
      clips,
    );
    const plan = planStudioMarkedExport(
      1_000_000,
      { num: 30, den: 1 },
      { startUs: 0, endUs: 100_000 },
      true,
    );
    const controller = new AbortController();
    await expect(
      markedExportDependencies({
        project: INITIAL_EDITOR_PROJECT,
        timeline,
        clips: flattenRootTimelineVideoClips(timeline),
        hidden: new Set(),
        plan,
        legacyPreset: true,
        signal: controller.signal,
        yieldControl: async () => {
          controller.abort();
        },
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });
});
