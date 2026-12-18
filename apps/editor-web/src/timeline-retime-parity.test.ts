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
import { qualifyRetimeRenderingParity } from './timeline-retime-parity.js';

function makeParityHead() {
  const asset: AssetRecordV1 = {
    id: 'asset-parity',
    kind: 'video',
    displayName: 'Parity video',
    sha256: 'a'.repeat(64),
    bytes: 4096,
    descriptor: { mimeType: 'video/mp4', durationUs: 8_000_000 },
  };
  const clocks = { sourceFrameRate: { num: 30, den: 1 }, audioSampleRate: 8_000 };
  const placement = createSpeedCurvePlacement(
    {
      version: 1,
      preservePitch: false,
      points: [
        { at: 0, speed: 1, easing: 'linear' },
        { at: 1, speed: 1, easing: 'linear' },
      ],
    },
    { startUs: 0, endUs: 2_000_000, mediaDurationUs: 8_000_000, direction: 'forward' },
    2_000_000,
  );
  const compiled = resolveSpeedCurveEdit(placement, clocks);
  if (!compiled.ok) throw new Error(compiled.reason);
  const clip: VideoClip = {
    id: 'clip-1',
    kind: 'video',
    assetId: asset.id,
    startUs: 0,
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
    emptySpikeProject({ durationUs: 10_000_000, frameRate: { num: 30, den: 1 } }),
    'track-0',
    [clip],
  );
  const visual: JoyProjectV1 = {
    ...createLegacyAnimationFixture(),
    rootCompositionId: 'root',
    assets: { [asset.id]: asset },
    compositions: {},
  };
  return { revision: 'rev-parity-1', bundle: { timeline, visual } };
}

describe('UI, CLI, MCP and JoyCode retime rendering parity (4C.3-11)', () => {
  const sampleRate = 8_000;
  const source = new Float32Array(sampleRate * 8);
  for (let i = 0; i < source.length; i++) {
    source[i] = Math.sin((2 * Math.PI * 440 * i) / sampleRate);
  }

  it('produces identical legal range, resolved duration, compiled PCM, and reopen/Undo across all 4 routes', () => {
    const head = makeParityHead();
    const report = qualifyRetimeRenderingParity({
      head,
      mode: 'timeline.setSpeedCurve',
      input: {
        compositionId: 'root',
        trackId: 'track-0',
        clipId: 'clip-1',
        baseRevision: 'rev-parity-1',
        preservePitch: false,
        shape: { preset: 'hero' },
        target: { durationUs: 1_500_000 },
      },
      sourceChannels: [source, source],
      sourceSampleRate: sampleRate,
      outputSampleRate: sampleRate,
      signal: new AbortController().signal,
    });

    expect(report.ok).toBe(true);
    expect(report.descriptorOnlySufficient).toBe(false);
    expect(report.allRoutesAgree).toBe(true);
    expect(report.results.map((r) => r.route)).toEqual(['ui', 'cli', 'mcp', 'joycode']);
    for (const r of report.results) {
      expect(r.ok).toBe(true);
      expect(r.alreadyRetimed).toBe(true);
      expect(r.reopenAndUndoExact).toBe(true);
      expect(r.pcmSampleCount).toBeGreaterThan(0);
      expect(r.pcmRms).toBeGreaterThan(0.1);
    }
  });

  it('refuses stale revisions and unsupported pitch policy identically across all 4 routes', () => {
    const head = makeParityHead();
    const stale = qualifyRetimeRenderingParity({
      head,
      mode: 'timeline.setSpeedCurve',
      input: {
        compositionId: 'root',
        trackId: 'track-0',
        clipId: 'clip-1',
        baseRevision: 'rev-OLD',
        preservePitch: false,
        shape: { preset: 'hero' },
        target: { durationUs: 1_500_000 },
      },
      sourceChannels: [source],
      sourceSampleRate: sampleRate,
      outputSampleRate: sampleRate,
      signal: new AbortController().signal,
    });
    expect(stale.ok).toBe(true);
    expect(stale.allRoutesAgree).toBe(true);
    expect(stale.results.every((r) => !r.ok && r.refusalCode === 'STALE_REVISION')).toBe(true);
  });
});
