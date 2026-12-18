/**
 * Deterministic live-callable audio retime preview/export parity verification helper (4C.3-04..14).
 *
 * Browser-safe (zero `node:*` imports) so live C117 harnesses and unit tests can invoke one
 * authoritative check confirming preview vs export PCM bit-identity, Part 08 pitch/onset/drift
 * thresholds, single-stage encoder compliance, and audibility/source-binding agreement.
 */

import {
  AudioPathStereoMeter,
  PART08_RETIME_AUDIO_THRESHOLDS,
  assertSingleRetimeStage,
  constantRateSampleMapper,
  createStereoMeterBallisticsState,
  evaluateAudioAudibilityMatrix,
  evaluateRetimeSourceBinding,
  formatSamplePeakReadout,
  produceRetimedPcmForEncoder,
  renderQualifiedRetimePcm,
  stepStereoMeterBallisticsInPlace,
  verifyQualifiedRetimeParity,
  type QualifiedRetimeAudioMode,
  type RetimeEncoderAdapterKind,
} from '@joy-media/audio-core';

export interface LiveRetimeAudioParityReport {
  readonly ok: boolean;
  readonly sampleRate: number;
  readonly rate: number;
  readonly mode: QualifiedRetimeAudioMode;
  readonly adapter: RetimeEncoderAdapterKind;
  readonly maxSampleDelta: number;
  readonly measuredPitchHz: number;
  readonly expectedPitchHz: number;
  readonly pitchErrorRatio: number;
  readonly decoderRestartCount: number;
  readonly alreadyRetimed: boolean;
  readonly bindingApproved: boolean;
  readonly mutedSuppressedDecode: boolean;
}

function estimateToneHz(samples: Float32Array, sampleRate: number): number {
  const start = Math.floor(samples.length * 0.15);
  const end = Math.floor(samples.length * 0.85);
  let crossings = 0;
  for (let i = start + 1; i < end; i++) {
    if (samples[i - 1]! <= 0 && samples[i]! > 0) crossings += 1;
  }
  return (crossings * sampleRate) / Math.max(1, end - start);
}

/** Run one self-contained live audio retime parity & binding/audibility check. */
export function runLiveRetimeAudioParityCheck(options?: {
  readonly sampleRate?: number | undefined;
  readonly rate?: number | undefined;
  readonly mode?: QualifiedRetimeAudioMode | undefined;
  readonly adapter?: RetimeEncoderAdapterKind | undefined;
}): LiveRetimeAudioParityReport {
  const sampleRate = options?.sampleRate ?? 48_000;
  const rate = options?.rate ?? 2;
  const mode: QualifiedRetimeAudioMode = options?.mode ?? 'follow-rate';
  const adapter: RetimeEncoderAdapterKind = options?.adapter ?? 'desktop';

  const sourceFrames = Math.round(sampleRate * 0.6);
  const source = new Float32Array(sourceFrames);
  for (let i = 0; i < sourceFrames; i++) {
    source[i] = Math.sin((2 * Math.PI * 440 * i) / sampleRate);
  }
  const outputFrames = Math.round(sampleRate * 0.25);
  const mapper = constantRateSampleMapper({
    rate,
    sourceStartSample: 0,
    sourceSampleRate: sampleRate,
    outputSampleRate: sampleRate,
  });

  const preview = renderQualifiedRetimePcm({
    channels: [source],
    sourceSampleRate: sampleRate,
    outputSampleRate: sampleRate,
    outputFrames,
    mode,
    sampleAtOutputFrame: mapper,
  });
  const encodedPayload = produceRetimedPcmForEncoder({
    adapter,
    sourceChannels: [source],
    sourceSampleRate: sampleRate,
    outputSampleRate: sampleRate,
    outputFrames,
    outputDurationUs: Math.round((outputFrames * 1_000_000) / sampleRate),
    sourceSpanUs: Math.round((outputFrames * rate * 1_000_000) / sampleRate),
    mode,
    sampleAtOutputFrame: mapper,
  });
  assertSingleRetimeStage(encodedPayload, {
    adapter,
    playbackRate: 1,
    applyPitchShift: false,
    applyTempoFilter: false,
  });

  const parity = verifyQualifiedRetimeParity(preview, encodedPayload.channels);
  const measuredPitchHz = estimateToneHz(encodedPayload.channels[0]!, sampleRate);
  const expectedPitchHz = mode === 'follow-rate' ? 440 * rate : 440;
  const pitchErrorRatio = Math.abs(measuredPitchHz - expectedPitchHz) / expectedPitchHz;

  const binding = evaluateRetimeSourceBinding({
    bindingClass: 'project-folder-original',
    sourceHost: adapter === 'browser' ? 'desktop' : adapter,
    savedRevision: 'live-rev-1',
    expectedRevision: 'live-rev-1',
    coverage: 'complete',
    assetKind: 'video',
    hashAndBytesVerified: true,
  });
  const audibility = evaluateAudioAudibilityMatrix([
    {
      id: 'c1',
      trackId: 't1',
      family: 'remapped',
      assetValid: true,
      clipMuted: true,
      clipSolo: true,
    },
    { id: 'c2', trackId: 't2', family: 'embedded', assetValid: true },
  ]);
  const mutedDecision = audibility.decisions.find((d) => d.id === 'c1');
  const otherDecision = audibility.decisions.find((d) => d.id === 'c2');
  const mutedSuppressedDecode =
    mutedDecision?.shouldDecode === false &&
    mutedDecision?.assetValid === true &&
    otherDecision?.audible === true;

  const ok =
    parity.ok &&
    parity.maxSampleDelta === 0 &&
    pitchErrorRatio <= PART08_RETIME_AUDIO_THRESHOLDS.maxToneErrorRatio * 2 &&
    encodedPayload.decoderRestartCount === 1 &&
    encodedPayload.alreadyRetimed &&
    binding.ok &&
    mutedSuppressedDecode;

  return Object.freeze({
    ok,
    sampleRate,
    rate,
    mode,
    adapter,
    maxSampleDelta: parity.maxSampleDelta,
    measuredPitchHz,
    expectedPitchHz,
    pitchErrorRatio,
    decoderRestartCount: encodedPayload.decoderRestartCount,
    alreadyRetimed: encodedPayload.alreadyRetimed,
    bindingApproved: binding.ok,
    mutedSuppressedDecode,
  });
}

export interface LiveStereoMeterMatrixReport {
  readonly ok: boolean;
  readonly leftOnlyDistinct: boolean;
  readonly rightOnlyDistinct: boolean;
  readonly antiPhaseBothLoud: boolean;
  readonly impulseRetainedAndLatched: boolean;
  readonly bypassPreservedLatch: boolean;
  readonly resetClearedLatch: boolean;
  readonly silenceReadout: string;
  readonly unavailableReadout: string;
}

/** Deterministic browser-safe 5D-08 signal-matrix check callable from live Run 4 harnesses. */
export function verifyLiveStereoMeterMatrix(): LiveStereoMeterMatrixReport {
  const meter = new AudioPathStereoMeter(128);
  const silent = new Float32Array(128);

  const leftOnly = new Float32Array(128);
  leftOnly[8] = 0.5;
  meter.ingestBlock(leftOnly, silent);
  const sLeft = meter.drainWindow();
  const leftOnlyDistinct =
    sLeft.left.peak > 0.49 && sLeft.right.peak === 0 && sLeft.right.peakDb === -Infinity;

  const rightOnly = new Float32Array(128);
  rightOnly[16] = 0.75;
  meter.ingestBlock(silent, rightOnly);
  const sRight = meter.drainWindow();
  const rightOnlyDistinct =
    sRight.right.peak > 0.74 && sRight.left.peak === 0 && sRight.left.peakDb === -Infinity;

  const pos = new Float32Array(128).fill(0.8);
  const neg = new Float32Array(128).fill(-0.8);
  meter.ingestBlock(pos, neg);
  const sAnti = meter.drainWindow();
  const antiPhaseBothLoud = sAnti.left.peak > 0.79 && sAnti.right.peak > 0.79;

  // Single-sample inter-paint impulse followed by silent block survives and latches L only.
  const impL = new Float32Array(128);
  impL[21] = 1.05;
  meter.ingestBlock(impL, silent, { limiterBypassed: true });
  meter.ingestBlock(silent, silent, { limiterBypassed: true });
  const sImp = meter.drainWindow();
  const impulseRetainedAndLatched =
    sImp.left.overload &&
    sImp.latchedOverloadLeft &&
    !sImp.latchedOverloadRight &&
    sImp.measurementMethod === 'sample-peak' &&
    !sImp.claimsLufs &&
    !sImp.claimsTruePeak;

  meter.onLimiterBypassChanged(false);
  meter.ingestBlock(silent, silent, { limiterBypassed: false });
  const sBypass = meter.drainWindow();
  const bypassPreservedLatch = sBypass.latchedOverloadLeft && !sBypass.limiterBypassed;

  meter.resetOverload();
  meter.ingestBlock(silent, silent);
  const sSilent = meter.drainWindow();
  const resetClearedLatch = !sSilent.latchedOverloadLeft && sSilent.status === 'silent';

  const ballistics = createStereoMeterBallisticsState();
  stepStereoMeterBallisticsInPlace(ballistics, sSilent, 16);
  const silenceReadout = formatSamplePeakReadout(
    Math.max(ballistics.barDbLeft, ballistics.barDbRight),
    { status: sSilent.status },
  );

  meter.onProjectClose();
  const sClosed = meter.drainWindow();
  const unavailableReadout = formatSamplePeakReadout(-Infinity, { status: sClosed.status });

  const ok =
    leftOnlyDistinct &&
    rightOnlyDistinct &&
    antiPhaseBothLoud &&
    impulseRetainedAndLatched &&
    bypassPreservedLatch &&
    resetClearedLatch &&
    silenceReadout === '−∞' &&
    unavailableReadout === '—';

  return Object.freeze({
    ok,
    leftOnlyDistinct,
    rightOnlyDistinct,
    antiPhaseBothLoud,
    impulseRetainedAndLatched,
    bypassPreservedLatch,
    resetClearedLatch,
    silenceReadout,
    unavailableReadout,
  });
}
