import { describe, expect, it, vi } from 'vitest';
import {
  createSpeedCurvePlacement,
  frameStartUs,
  frameIndexAtUs,
  resolveSpeedCurveEdit,
  sampleTimeRemap,
  type Track,
  type VideoClip,
} from '@joy-media/project-schema';
import {
  createLegacyAnimationFixture,
  emptySpikeProject,
  makeVideoClip,
  withClips,
} from '@joy-media/test-fixtures';
import { createLinkedRetimePlanner } from './linked-retime-plan.js';

const second = 1_000_000;
const clocks = {
  sourceFrameRate: { num: 30, den: 1 },
  audioSampleRate: 48_000,
};

function fixture(reverse = false, obstacles = false) {
  const shape = createSpeedCurvePlacement(
    {
      version: 1,
      preservePitch: false,
      points: [
        { at: 0, speed: 1, easing: 'smooth' },
        { at: 1, speed: 2, easing: 'hold' },
      ],
    },
    {
      startUs: second,
      endUs: 2 * second,
      mediaDurationUs: 6 * second,
      direction: reverse ? 'reverse' : 'forward',
    },
    second,
  );
  const edit = resolveSpeedCurveEdit(shape, clocks);
  if (!edit.ok) throw new Error(edit.reason);
  const assets = ['video', 'audio'].map((name, i) => ({
    id: 'media-' + name,
    kind: i === 0 ? ('video' as const) : ('audio' as const),
    displayName: name,
    sha256: (i === 0 ? 'a' : 'b').repeat(64),
    bytes: 42 + i,
    descriptor: { durationUs: 6 * second, mimeType: i === 0 ? 'video/mp4' : 'audio/wav' },
  }));
  const [video, audio] = assets.map((asset) =>
    makeVideoClip(asset.kind, 2 * second, second, {
      assetId: asset.id,
      linkIdentity: 'issued-' + asset.kind,
      sourceInUs: edit.remap.keyframes[0]!.sourceTimeUs,
      timeRemap: edit.remap,
      speedCurve: {
        version: 1,
        placement: edit.placement,
        pitchMode: 'follow-rate',
        effectiveSpeedScale: edit.effectiveSpeedScale,
        assetId: asset.id,
        kind: asset.kind,
        sha256: asset.sha256,
        bytes: asset.bytes,
        ...clocks,
      },
    }),
  ) as [VideoClip, VideoClip];
  const detached = makeVideoClip('independent', 7 * second, second, { assetId: audio.assetId });
  let timeline = emptySpikeProject({
    trackCount: 3,
    durationUs: 10 * second,
    frameRate: { num: 30, den: 1 },
  });
  timeline = withClips(timeline, 'track-0', [video]);
  timeline = withClips(
    timeline,
    'track-1',
    obstacles ? [audio, makeVideoClip('neighbor', 3_300_000, second)] : [audio],
  );
  timeline = withClips(timeline, 'track-2', [detached]);
  const group = {
    compositionId: 'root',
    id: 'sync-a',
    clipIds: [video.id, audio.id],
    identityVersion: 1 as const,
    memberIdentities: [video, audio].map((clip) => ({
      clipId: clip.id,
      identity: clip.linkIdentity!,
    })),
  };
  timeline = { ...timeline, linkGroups: [group] };
  const initialVisual = createLegacyAnimationFixture();
  const visual = {
    ...initialVisual,
    id: timeline.id,
    assets: {
      ...initialVisual.assets,
      ...Object.fromEntries(assets.map((asset) => [asset.id, asset])),
    },
  };
  const revision = 'confirmed-revision-1';
  const scope = { projectId: timeline.id, revision, compositionId: 'root', groupId: group.id };
  const proofClock = {};
  const request = {
    ...scope,
    timeline,
    visual,
    fixedEdge: 'start' as const,
    targetDurationUs: 1_500_000,
  };
  const members = [video, audio].map((clip, index) => ({
    track: timeline.compositions.root!.tracks[index]!,
    clip,
    sourceClock: proofClock,
    original: {
      sha256: assets[index]!.sha256,
      bytes: assets[index]!.bytes,
      durationUs: 6 * second,
    },
    ...clocks,
  }));
  const proof = { timeline, visual, revision, group, members };
  return { request, proof, scope, detached, video, audio };
}

describe('isolated linked retime planning', () => {
  it.each([false, true])(
    'returns one grid-aligned plan for both directions (reverse=%s)',
    (reverse) => {
      const { request, proof, scope, detached } = fixture(reverse);
      const original = JSON.stringify(request.timeline);
      const resolve = vi.fn(() => proof);
      const plan = createLinkedRetimePlanner({ resolve })(request);
      expect(resolve).toHaveBeenCalledWith(scope);
      if (!plan.ok) throw new Error(plan.reason);
      expect(plan.baseRevision).toBe(scope.revision);
      expect(plan.members.map(({ before }) => before.id)).toEqual(['video', 'audio']);
      expect(plan.deltaUs).toBe(500_000);
      const [video, audio] = plan.members.map(({ after }) => after);
      expect(video!.timeRemap).toBe(audio!.timeRemap);
      expect(video!.speedCurve?.placement.source).toEqual(
        proof.members[0]?.clip.speedCurve?.placement.source,
      );
      expect(sampleTimeRemap(audio!.timeRemap!, 0)).toBe(reverse ? 1_999_999 : second);
      expect(sampleTimeRemap(audio!.timeRemap!, audio!.durationUs - 1)).toBeLessThan(2 * second);
      expect(sampleTimeRemap(audio!.timeRemap!, audio!.durationUs - 1)).toBeGreaterThanOrEqual(
        second,
      );
      expect(request.timeline.compositions.root!.tracks[2]!.clips[0]).toBe(detached);
      expect(JSON.stringify(request.timeline)).toBe(original);

      const otherEdge = createLinkedRetimePlanner({ resolve })({ ...request, fixedEdge: 'end' });
      if (!otherEdge.ok) throw new Error(otherEdge.reason);
      for (const { before, after } of otherEdge.members) {
        expect(after.startUs).toBe(1_500_000);
        expect(after.startUs + after.durationUs).toBe(before.startUs + before.durationUs);
      }
    },
  );

  it('refuses serialized metadata and unchanged-looking replacements without live authority', () => {
    const { request, proof } = fixture();
    const forged = JSON.parse(JSON.stringify(request)) as typeof request;
    expect(createLinkedRetimePlanner()(forged)).toMatchObject({ ok: false, code: 'authority' });
    const planner = createLinkedRetimePlanner({ resolve: () => proof });
    expect(planner(forged)).toMatchObject({ ok: false, code: 'authority' });
    expect(planner({ ...request, revision: 'later' })).toMatchObject({
      ok: false,
      code: 'authority',
    });
  });

  it.each(['locked', 'deleted', 'recreated', 'duplicated'] as const)(
    'refuses a %s partner before returning any result members',
    (kind) => {
      const { request, proof } = fixture();
      const track = proof.members[1]!.track;
      const clips =
        kind === 'deleted'
          ? []
          : kind === 'recreated'
            ? [{ ...track.clips[0]! }]
            : kind === 'duplicated'
              ? [track.clips[0]!, { ...track.clips[0]! }]
              : track.clips;
      const current: Track = { ...track, clips, ...(kind === 'locked' ? { locked: true } : {}) };
      const composition = request.timeline.compositions.root!;
      const timeline = {
        ...request.timeline,
        compositions: {
          ...request.timeline.compositions,
          root: {
            ...composition,
            tracks: composition.tracks.map((entry) => (entry === track ? current : entry)),
          },
        },
      };
      // The reference reader sees the new head, but cannot attest a new clip generation.
      const resolve = () => ({
        ...proof,
        timeline,
        members: [proof.members[0]!, { ...proof.members[1]!, track: current }],
      });
      const snapshot = JSON.stringify(timeline);
      const result = createLinkedRetimePlanner({ resolve })({ ...request, timeline });
      expect(result).toMatchObject({ ok: false, code: kind === 'locked' ? 'locked' : 'identity' });
      expect(result).not.toHaveProperty('members');
      expect(JSON.stringify(timeline)).toBe(snapshot);
    },
  );

  it('refuses a partner collision even though the anchor track has space', () => {
    const { request, proof } = fixture(false, true);
    const result = createLinkedRetimePlanner({ resolve: () => proof })(request);
    expect(result).toMatchObject({ ok: false, code: 'collision' });
    expect(result).not.toHaveProperty('members');
  });

  it('does not silently shrink a requested duration that the partner cannot play', () => {
    const { request, proof } = fixture();
    const result = createLinkedRetimePlanner({
      resolve: () => ({
        ...proof,
        members: [proof.members[0]!, { ...proof.members[1]!, limits: { min: 0.6, max: 8 } }],
      }),
    })({ ...request, targetDurationUs: 2 * second });
    expect(result).toMatchObject({ ok: false, code: 'infeasible' });
    expect(result).not.toHaveProperty('members');
  });

  it('refuses when a freshly verified partner original contradicts its saved identity', () => {
    const { request, proof } = fixture();
    const result = createLinkedRetimePlanner({
      resolve: () => ({
        ...proof,
        members: [
          proof.members[0]!,
          {
            ...proof.members[1]!,
            original: { ...proof.members[1]!.original, durationUs: 5 * second },
          },
        ],
      }),
    })(request);
    expect(result).toMatchObject({ ok: false, code: 'identity' });
    expect(result).not.toHaveProperty('members');
  });

  it('chooses a single absolute frame boundary at a fractional composition rate', () => {
    const { request, proof } = fixture();
    const rate = { num: 30_000, den: 1001 };
    const timeline = {
      ...request.timeline,
      compositions: {
        ...request.timeline.compositions,
        root: { ...request.timeline.compositions.root!, frameRate: rate },
      },
    };
    const plan = createLinkedRetimePlanner({ resolve: () => ({ ...proof, timeline }) })({
      ...request,
      timeline,
      targetDurationUs: 1_417_777,
    });
    if (!plan.ok) throw new Error(plan.reason);
    const [first, secondMember] = plan.members;
    const end = first!.after.startUs + first!.after.durationUs;
    expect(end).toBe(frameStartUs(frameIndexAtUs(end, rate), rate));
    expect(secondMember!.after.startUs + secondMember!.after.durationUs).toBe(end);
  });

  it('refuses different trusted clock origins without using matching clip data as authority', () => {
    const { request, proof } = fixture();
    const result = createLinkedRetimePlanner({
      resolve: () => ({
        ...proof,
        members: [proof.members[0]!, { ...proof.members[1]!, sourceClock: {} }],
      }),
    })(request);
    expect(result).toMatchObject({ ok: false, code: 'unsupported' });
    expect(result).not.toHaveProperty('members');
  });
});
