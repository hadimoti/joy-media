import { describe, expect, it } from 'vitest';
import {
  createSpeedCurvePlacement,
  resolveSpeedCurveEdit,
  type AssetRecordV1,
  type JoyProjectV1,
  type SpikeProject,
  type VideoClip,
} from '@joy-media/project-schema';
import {
  createLegacyAnimationFixture,
  emptySpikeProject,
  withClips,
} from '@joy-media/test-fixtures';
import {
  SPEED_CURVE_TOOL_CONTRACTS,
  previewSpeedCurveOperation,
  type SpeedCurveAdapterKind,
} from './speed-curve-tools.js';

function makeSavedHead() {
  const asset: AssetRecordV1 = {
    id: 'clip-asset',
    kind: 'video',
    displayName: 'Original video',
    sha256: 'a'.repeat(64),
    bytes: 4096,
    descriptor: { mimeType: 'video/mp4', durationUs: 8_000_000 },
  };
  const clocks = { sourceFrameRate: { num: 30, den: 1 }, audioSampleRate: 48_000 };
  const placement = createSpeedCurvePlacement(
    {
      version: 1,
      preservePitch: false,
      points: [
        { at: 0, speed: 1, easing: 'linear' },
        { at: 1, speed: 1, easing: 'linear' },
      ],
    },
    { startUs: 0, endUs: 4_000_000, mediaDurationUs: 8_000_000, direction: 'forward' },
    4_000_000,
  );
  const compiled = resolveSpeedCurveEdit(placement, clocks);
  if (!compiled.ok) throw new Error(compiled.reason);
  const clip: VideoClip = {
    id: 'clip-1',
    kind: 'video',
    assetId: asset.id,
    startUs: 1_000_000,
    durationUs: compiled.placement.durationUs,
    sourceInUs: compiled.remap.keyframes[0]!.sourceTimeUs,
    timeRemap: compiled.remap,
    speedCurve: {
      version: 1,
      placement: compiled.placement,
      effectiveSpeedScale: compiled.effectiveSpeedScale,
      pitchMode: 'follow-rate',
      assetId: asset.id,
      kind: 'video',
      sha256: asset.sha256!,
      bytes: asset.bytes!,
      ...clocks,
    },
  };
  const timeline: SpikeProject = withClips(
    emptySpikeProject({ trackCount: 1, durationUs: 10_000_000 }),
    'track-0',
    [clip],
  );
  const baseVisual = createLegacyAnimationFixture();
  const visual: JoyProjectV1 = {
    ...baseVisual,
    rootCompositionId: 'root',
    assets: { [asset.id]: asset },
    compositions: {},
    universalTimeline: {
      schemaVersion: 1,
      items: [
        {
          id: clip.id,
          compositionId: 'root',
          elementKind: 'video',
          trackId: 'track-0',
          startUs: clip.startUs,
          durationUs: clip.durationUs,
          sourceInUs: clip.sourceInUs,
          withinTrackOrder: 0,
          source: { kind: 'asset', id: asset.id },
        },
      ],
    },
  };
  return { revision: 'rev-100', bundle: { timeline, visual } };
}

describe('speed-curve & rate-stretch request contracts across adapters (4C.2-07)', () => {
  it('registers both contracts with XOR preset/points, XOR duration/edge target, pitch, identity, and baseRevision', () => {
    for (const mode of ['timeline.setSpeedCurve', 'timeline.rateStretchClip'] as const) {
      const contract = SPEED_CURVE_TOOL_CONTRACTS[mode];
      expect(contract.inputSchema.required).toEqual([
        'compositionId',
        'trackId',
        'clipId',
        'baseRevision',
        'preservePitch',
        'shape',
        'target',
      ]);
      expect(contract.targetConstraints).toMatchObject({
        compositionScope: 'root-only',
        requiresUnlockedTrack: true,
        requiresUnlinkedClip: true,
        requiresAuthoredSpeedCurve: true,
        requiresMatchingBaseRevision: true,
      });
    }
  });

  it('returns identical legal range, resolved duration, and deterministic proposalId on editor, agent-tool, and cli adapters', () => {
    const head = makeSavedHead();
    const request = {
      compositionId: 'root',
      trackId: 'track-0',
      clipId: 'clip-1',
      baseRevision: 'rev-100',
      preservePitch: false,
      shape: { preset: 'hero' },
      target: { durationUs: 3_000_000 },
    };

    const adapters: readonly SpeedCurveAdapterKind[] = ['editor', 'agent-tool', 'cli'];
    const results = adapters.map((adapter) =>
      previewSpeedCurveOperation(head, request, 'timeline.setSpeedCurve', adapter),
    );
    for (const res of results) {
      expect(res.ok).toBe(true);
      if (!res.ok) continue;
      expect(res.preview.legalRangeUs.minUs).toBeGreaterThan(0);
      expect(res.preview.legalRangeUs.maxUs).toBeGreaterThanOrEqual(res.preview.resolvedDurationUs);
      expect(res.preview.resolvedDurationUs).toBeGreaterThanOrEqual(res.preview.legalRangeUs.minUs);
      expect(res.preview.resolvedDurationUs).toBeCloseTo(3_000_000, -4);
      expect(res.preview.proposalId).toMatch(/^scprop_[0-9a-f]{16}$/);
    }
    const proposalIds = results.map((r) => (r.ok ? r.preview.proposalId : ''));
    const durations = results.map((r) => (r.ok ? r.preview.resolvedDurationUs : -1));
    expect(new Set(proposalIds).size).toBe(1);
    expect(new Set(durations).size).toBe(1);

    // Rate-stretch edge-target form returns identical preview across adapters.
    const stretchReq = {
      compositionId: 'root',
      trackId: 'track-0',
      clipId: 'clip-1',
      baseRevision: 'rev-100',
      preservePitch: false,
      shape: {
        points: [
          { at: 0, speed: 1, easing: 'linear' },
          { at: 1, speed: 1, easing: 'linear' },
        ],
      },
      target: { edge: 'end', timeUs: 3_500_000 },
    };
    const stretchResults = adapters.map((adapter) =>
      previewSpeedCurveOperation(head, stretchReq, 'timeline.rateStretchClip', adapter),
    );
    for (const res of stretchResults) {
      expect(res.ok).toBe(true);
      if (!res.ok) continue;
      expect(res.preview.resolvedDurationUs).toBeGreaterThanOrEqual(res.preview.legalRangeUs.minUs);
      expect(res.preview.resolvedDurationUs).toBeLessThanOrEqual(res.preview.legalRangeUs.maxUs);
      expect(res.preview.resolvedDurationUs).toBeCloseTo(2_500_000, -4);
      expect(res.preview.proposalId).toMatch(/^scprop_[0-9a-f]{16}$/);
    }
    expect(new Set(stretchResults.map((r) => (r.ok ? r.preview.proposalId : ''))).size).toBe(1);
  });

  it('refuses invalid XOR forms, stale revisions, locked tracks, and unsupported requests identically across all adapters', () => {
    const head = makeSavedHead();
    const baseReq = {
      compositionId: 'root',
      trackId: 'track-0',
      clipId: 'clip-1',
      baseRevision: 'rev-100',
      preservePitch: false,
      shape: { preset: 'hero' },
      target: { durationUs: 3_000_000 },
    };
    const adapters: readonly SpeedCurveAdapterKind[] = ['editor', 'agent-tool', 'cli'];

    // Both preset & points -> INVALID_REQUEST on every adapter.
    const bothShapes = adapters.map((a) =>
      previewSpeedCurveOperation(
        head,
        {
          ...baseReq,
          shape: {
            preset: 'hero',
            points: [
              { at: 0, speed: 1, easing: 'linear' },
              { at: 1, speed: 1, easing: 'linear' },
            ],
          },
        },
        'timeline.setSpeedCurve',
        a,
      ),
    );
    expect(bothShapes.every((r) => !r.ok && r.code === 'INVALID_REQUEST')).toBe(true);

    // Both durationUs & edge target -> INVALID_REQUEST on every adapter.
    const bothTargets = adapters.map((a) =>
      previewSpeedCurveOperation(
        head,
        { ...baseReq, target: { durationUs: 3_000_000, edge: 'end', timeUs: 4_000_000 } },
        'timeline.setSpeedCurve',
        a,
      ),
    );
    expect(bothTargets.every((r) => !r.ok && r.code === 'INVALID_REQUEST')).toBe(true);

    // Stale revision -> STALE_REVISION on every adapter.
    const stale = adapters.map((a) =>
      previewSpeedCurveOperation(
        head,
        { ...baseReq, baseRevision: 'rev-099' },
        'timeline.setSpeedCurve',
        a,
      ),
    );
    expect(stale.every((r) => !r.ok && r.code === 'STALE_REVISION')).toBe(true);

    // Locked track -> LOCKED_OR_LINKED on every adapter.
    const rootComp = head.bundle.timeline.compositions.root!;
    const lockedHead = {
      ...head,
      bundle: {
        ...head.bundle,
        timeline: {
          ...head.bundle.timeline,
          compositions: {
            root: {
              ...rootComp,
              tracks: [{ ...rootComp.tracks[0]!, locked: true }],
            },
          },
        },
      },
    };
    const locked = adapters.map((a) =>
      previewSpeedCurveOperation(lockedHead, baseReq, 'timeline.setSpeedCurve', a),
    );
    expect(locked.every((r) => !r.ok && r.code === 'LOCKED_OR_LINKED')).toBe(true);

    // Unsupported pitch mode -> UNSUPPORTED on every adapter.
    const unsupported = adapters.map((a) =>
      previewSpeedCurveOperation(
        head,
        { ...baseReq, preservePitch: true },
        'timeline.setSpeedCurve',
        a,
      ),
    );
    expect(unsupported.every((r) => !r.ok && r.code === 'UNSUPPORTED')).toBe(true);
  });
});
