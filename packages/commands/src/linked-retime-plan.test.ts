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
import { createLinkedRetimeExecutor, createLinkedRetimePlanner } from './linked-retime-plan.js';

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

  it('refuses when a partner track is locked in timelineTrackDeck', () => {
    const { request, proof } = fixture();
    const visual = {
      ...request.visual,
      timelineTrackDeck: {
        schemaVersion: 1 as const,
        rows: [
          {
            compositionId: 'root',
            trackId: 'track-1',
            family: 'audio' as const,
            order: 1,
            name: 'A1',
            enabled: true,
            locked: true,
            muted: false,
            solo: false,
          },
        ],
      },
    };
    const result = createLinkedRetimePlanner({
      resolve: () => ({ ...proof, visual }),
    })({ ...request, visual });
    expect(result).toMatchObject({ ok: false, code: 'locked' });
  });

  it('preserves relative offsets under the same map for J/L-cut linked members and refuses offset collisions', () => {
    const { request, proof, video, audio } = fixture();
    // Shift linked audio by +500_000us (J/L-cut offset) with its own 1s duration and same curve shape.
    const offsetAudio: VideoClip = {
      ...audio,
      startUs: video.startUs + 500_000,
      durationUs: second,
    };
    const root = request.timeline.compositions.root!;
    const offsetTrack1: Track = { ...root.tracks[1]!, clips: [offsetAudio] };
    const timeline = {
      ...request.timeline,
      compositions: {
        ...request.timeline.compositions,
        root: {
          ...root,
          tracks: [root.tracks[0]!, offsetTrack1, root.tracks[2]!],
        },
      },
    };
    const offsetProof = {
      ...proof,
      timeline,
      members: [
        proof.members[0]!,
        { ...proof.members[1]!, track: offsetTrack1, clip: offsetAudio },
      ],
    };

    // Scale 1.0s -> 2.0s around start (2.0s): relative offset +0.5s scales to +1.0s -> audio at [3.0s, 5.0s].
    const forwardStart = createLinkedRetimePlanner({ resolve: () => offsetProof })({
      ...request,
      timeline,
      fixedEdge: 'start',
      targetDurationUs: 2 * second,
    });
    if (!forwardStart.ok) throw new Error(forwardStart.reason);
    const [nextVideo, nextAudio] = forwardStart.members.map((m) => m.after);
    expect(nextVideo!.startUs).toBe(2 * second);
    expect(nextVideo!.durationUs).toBe(2 * second);
    expect(nextAudio!.startUs).toBe(3 * second);
    expect(nextAudio!.durationUs).toBe(2 * second);

    // Scale 1.0s -> 2.0s around end (3.0s): anchor moves to [1.0s, 3.0s], offset audio (old [2.5s, 3.5s])
    // has relStart = -0.5s -> -1.0s (2.0s) and relEnd = +0.5s -> +1.0s (4.0s).
    const fixedEnd = createLinkedRetimePlanner({ resolve: () => offsetProof })({
      ...request,
      timeline,
      fixedEdge: 'end',
      targetDurationUs: 2 * second,
    });
    if (!fixedEnd.ok) throw new Error(fixedEnd.reason);
    expect(fixedEnd.members[0]!.after).toMatchObject({ startUs: second, durationUs: 2 * second });
    expect(fixedEnd.members[1]!.after).toMatchObject({
      startUs: 2 * second,
      durationUs: 2 * second,
    });

    // Place an obstacle at 4.5s on track-1: video has room to 4.0s, but offset audio needs 5.0s -> whole op refuses.
    const blockedTrack1: Track = {
      ...offsetTrack1,
      clips: [offsetAudio, makeVideoClip('blocker', 4_500_000, second)],
    };
    const blockedTimeline = {
      ...timeline,
      compositions: {
        ...timeline.compositions,
        root: {
          ...root,
          tracks: [root.tracks[0]!, blockedTrack1, root.tracks[2]!],
        },
      },
    };
    const blocked = createLinkedRetimePlanner({
      resolve: () => ({
        ...offsetProof,
        timeline: blockedTimeline,
        members: [
          proof.members[0]!,
          { ...proof.members[1]!, track: blockedTrack1, clip: offsetAudio },
        ],
      }),
    })({
      ...request,
      timeline: blockedTimeline,
      fixedEdge: 'start',
      targetDurationUs: 2 * second,
    });
    expect(blocked).toMatchObject({ ok: false, code: 'collision' });
    expect(blocked).not.toHaveProperty('members');
  });

  it('commits all linked members atomically, keeps detached audio independent, and enforces unforgeable undo/redo', () => {
    const { request, proof, detached, video, audio } = fixture();
    const visualWithUniversal = {
      ...request.visual,
      universalTimeline: {
        schemaVersion: 1 as const,
        items: [
          {
            id: video.id,
            compositionId: 'root',
            trackId: 'track-0',
            elementKind: 'video' as const,
            startUs: video.startUs,
            durationUs: video.durationUs,
            sourceInUs: video.sourceInUs,
            source: { kind: 'asset' as const, id: video.assetId },
            withinTrackOrder: 0,
          },
          {
            id: audio.id,
            compositionId: 'root',
            trackId: 'track-1',
            elementKind: 'audio' as const,
            startUs: audio.startUs,
            durationUs: audio.durationUs,
            sourceInUs: audio.sourceInUs,
            source: { kind: 'asset' as const, id: audio.assetId },
            withinTrackOrder: 0,
          },
          {
            id: detached.id,
            compositionId: 'root',
            trackId: 'track-2',
            elementKind: 'audio' as const,
            startUs: detached.startUs,
            durationUs: detached.durationUs,
            sourceInUs: detached.sourceInUs,
            source: { kind: 'asset' as const, id: detached.assetId },
            withinTrackOrder: 0,
          },
        ],
      },
    };
    const beforeSnapshot = JSON.stringify({
      timeline: request.timeline,
      visual: visualWithUniversal,
    });
    const authority = {
      resolve: () => ({ ...proof, visual: visualWithUniversal }),
    };
    const executor = createLinkedRetimeExecutor(authority);
    const committed = executor.execute({
      ...request,
      visual: visualWithUniversal,
      nextRevision: 'confirmed-revision-2',
    });
    if (!committed.ok) throw new Error(committed.reason);

    // Embedded/linked video & audio updated atomically; detached unlinked audio untouched.
    const nextRoot = committed.timeline.compositions.root!;
    expect(nextRoot.tracks[0]!.clips[0]).toMatchObject({
      startUs: 2 * second,
      durationUs: 1_500_000,
    });
    expect(nextRoot.tracks[1]!.clips[0]).toMatchObject({
      startUs: 2 * second,
      durationUs: 1_500_000,
    });
    expect(nextRoot.tracks[2]!.clips[0]).toBe(detached);
    expect(
      committed.visual.universalTimeline?.items.find((i) => i.id === video.id)?.durationUs,
    ).toBe(1_500_000);
    expect(
      committed.visual.universalTimeline?.items.find((i) => i.id === audio.id)?.durationUs,
    ).toBe(1_500_000);
    expect(
      committed.visual.universalTimeline?.items.find((i) => i.id === detached.id),
    ).toMatchObject({ startUs: detached.startUs, durationUs: detached.durationUs });

    // Forged/serialized receipt is refused.
    const forgedReceipt = JSON.parse(JSON.stringify(committed.receipt));
    expect(
      executor.undo(forgedReceipt, {
        timeline: committed.timeline,
        visual: committed.visual,
        revision: 'confirmed-revision-2',
      }),
    ).toMatchObject({ ok: false, code: 'authority' });

    // Stale revision undo is refused.
    expect(
      executor.undo(committed.receipt, {
        timeline: committed.timeline,
        visual: committed.visual,
        revision: 'confirmed-revision-3',
      }),
    ).toMatchObject({ ok: false, code: 'authority' });

    // Exact host-owned undo & redo restore original and committed states cleanly.
    const undone = executor.undo(committed.receipt, {
      timeline: committed.timeline,
      visual: committed.visual,
      revision: 'confirmed-revision-2',
    });
    if (!undone.ok) throw new Error(undone.reason);
    expect(undone.revision).toBe('confirmed-revision-1');
    expect(undone.timeline).toBe(request.timeline);
    expect(undone.visual).toBe(visualWithUniversal);
    expect(JSON.stringify({ timeline: undone.timeline, visual: undone.visual })).toBe(
      beforeSnapshot,
    );

    const redone = executor.redo(committed.receipt, {
      timeline: undone.timeline,
      visual: undone.visual,
      revision: undone.revision,
    });
    if (!redone.ok) throw new Error(redone.reason);
    expect(redone.revision).toBe('confirmed-revision-2');
    expect(redone.timeline).toBe(committed.timeline);
    expect(redone.visual).toBe(committed.visual);

    // If universal timeline disagrees for one partner, atomic commit refuses all members.
    const brokenUniversal = {
      ...visualWithUniversal,
      universalTimeline: {
        ...visualWithUniversal.universalTimeline,
        items: visualWithUniversal.universalTimeline.items.map((item) =>
          item.id === audio.id ? { ...item, startUs: 999_999 } : item,
        ),
      },
    };
    const brokenExecutor = createLinkedRetimeExecutor({
      resolve: () => ({ ...proof, visual: brokenUniversal }),
    });
    expect(
      brokenExecutor.execute({
        ...request,
        visual: brokenUniversal,
        nextRevision: 'confirmed-revision-2',
      }),
    ).toMatchObject({ ok: false, code: 'identity' });
  });
});
