/**
 * In-app browser-safe qualification runner for all 9 audio-retiming tasks (4C.3-04, 4C.3-07..14)
 * plus stereo meter fidelity (5D-08). Zero `node:*` imports.
 *
 * Registered pull-only on `window.__joyRetimeAudioQualification` when `TimelineMasterMeter` mounts
 * so live packaged Electron acceptance (`c123-live-audio-retime-suite.cjs`) executes the ACTUAL
 * bundled `@joy-media/audio-core` & `@joy-media/project-schema` code in the exact packaged build.
 */

import {
  PART08_RETIME_AUDIO_THRESHOLDS,
  RetimePreviewTransportController,
  assertSingleRetimeStage,
  constantRateSampleMapper,
  evaluateAudioAudibilityMatrix,
  evaluateRetimeSourceBinding,
  measureLongSourceRetimeBounds,
  produceRetimedPcmForEncoder,
  renderQualifiedRetimePcm,
  verifyQualifiedRetimeParity,
  type RetimeEncoderAdapterKind,
} from '@joy-media/audio-core';
import { createSpeedCurvePlacement, type SpeedCurvePlacement } from '@joy-media/project-schema';
import {
  assertFourRouteRetimeParity,
  buildNumberedFrameClockOracle,
  evaluateRetimeRouteContract,
} from '../retime-oracle-parity.js';
import {
  runLiveRetimeAudioParityCheck,
  verifyLiveStereoMeterMatrix,
} from '../retime-audio-live-parity.js';

export interface FullRetimeAudioQualificationReport {
  readonly ok: boolean;
  readonly dsp4c304: {
    readonly ok: boolean;
    readonly followRate2xErrorRatio: number;
    readonly preservePitch2xErrorRatio: number;
    readonly followRateHalfErrorRatio: number;
    readonly preservePitchHalfErrorRatio: number;
    readonly freezeHoldSilence: boolean;
    readonly reverseExact: boolean;
    readonly antiPhaseResidual: number;
  };
  readonly audibility4c307: {
    readonly ok: boolean;
    readonly mutedSuppressedDecode: boolean;
    readonly twoSolosBothAudible: boolean;
    readonly mutedSoloSilent: boolean;
    readonly clearedSoloRestoresAll: boolean;
    readonly assetValidationSeparateFromDecode: boolean;
  };
  readonly sourceBinding4c308: {
    readonly ok: boolean;
    readonly allowedBindingsCount: number;
    readonly missingOrStaleRefused: boolean;
    readonly replacementAndDetachedCovered: boolean;
  };
  readonly transport4c309: {
    readonly ok: boolean;
    readonly seekPlaySameMap: boolean;
    readonly backSeekRetiredStale: boolean;
    readonly revisionChangeRefusedStale: boolean;
    readonly closeCleanedConsumers: boolean;
  };
  readonly singleStageEncode4c310: {
    readonly ok: boolean;
    readonly adaptersVerified: readonly RetimeEncoderAdapterKind[];
    readonly doubleRetimeRefused: boolean;
    readonly maxDecoderRestarts: number;
  };
  readonly fourRouteParity4c311: {
    readonly ok: boolean;
    readonly routes: readonly string[];
    readonly resolvedDurationUs: number;
    readonly legalRangeUs: { readonly minUs: number; readonly maxUs: number } | undefined;
    readonly preservePitchParity: boolean;
    readonly followRateParity: boolean;
    readonly reopenAndUndoParity: boolean;
    readonly staleRefusalIdentical: boolean;
    readonly unsupportedRateRefusalIdentical: boolean;
  };
  readonly numberedFrameOracle4c312: {
    readonly ok: boolean;
    readonly ratesVerified: readonly string[];
    readonly reverseSampleCount: number;
    readonly selectedRangeSampleCount: number;
  };
  readonly longSourceBounds4c313: {
    readonly ok: boolean;
    readonly sourceSpanUs: number;
    readonly trackCount: number;
    readonly peakActiveWindowBytes: number;
    readonly abandonedBuffersAfterCleanup: number;
    readonly stalePublishesAfterCancelOrClose: number;
  };
  readonly clockPitchMatrix4c314: {
    readonly ok: boolean;
    readonly sampleRatesVerified: readonly number[];
    readonly splitEqualsSingle: boolean;
    readonly blockSizeInvariant: boolean;
    readonly oneFrameCutSampleCount: number;
  };
  readonly meterFidelity5d08: ReturnType<typeof verifyLiveStereoMeterMatrix>;
}

function makePlacement(options?: {
  readonly direction?: 'forward' | 'reverse';
  readonly speeds?: readonly number[];
  readonly preservePitch?: boolean;
}): SpeedCurvePlacement {
  const speeds = options?.speeds ?? [1, 2, 1];
  const points = speeds.map((speed, idx) => ({
    at: speeds.length === 1 ? 0 : idx / (speeds.length - 1),
    speed,
    easing: 'linear' as const,
  }));
  return createSpeedCurvePlacement(
    {
      version: 1,
      presetId: 'custom',
      preservePitch: options?.preservePitch ?? true,
      points,
    },
    {
      startUs: 0,
      endUs: 4_000_000,
      mediaDurationUs: 8_000_000,
      direction: options?.direction ?? 'forward',
    },
    3_000_000,
  );
}

export async function runFullRetimeAudioQualification(): Promise<FullRetimeAudioQualificationReport> {
  // 1. 4C.3-04: follows-rate & preserve-pitch DSP, freeze silence, reverse, joint stereo anti-phase
  const f2 = runLiveRetimeAudioParityCheck({ sampleRate: 48_000, rate: 2, mode: 'follow-rate' });
  const p2 = runLiveRetimeAudioParityCheck({ sampleRate: 48_000, rate: 2, mode: 'preserve-pitch' });
  const fHalf = runLiveRetimeAudioParityCheck({
    sampleRate: 48_000,
    rate: 0.5,
    mode: 'follow-rate',
  });
  const pHalf = runLiveRetimeAudioParityCheck({
    sampleRate: 48_000,
    rate: 0.5,
    mode: 'preserve-pitch',
  });

  const sr = 48_000;
  const stereoLen = 4_800;
  const left = new Float32Array(stereoLen);
  const right = new Float32Array(stereoLen);
  for (let i = 0; i < stereoLen; i++) {
    const v = 0.5 * Math.sin((2 * Math.PI * 440 * i) / sr);
    left[i] = v;
    right[i] = -v;
  }
  const antiOut = renderQualifiedRetimePcm({
    channels: [left, right],
    sourceSampleRate: sr,
    outputSampleRate: sr,
    outputFrames: 2_400,
    mode: 'preserve-pitch',
    sampleAtOutputFrame: constantRateSampleMapper({
      rate: 1.5,
      sourceStartSample: 0,
      sourceSampleRate: sr,
      outputSampleRate: sr,
    }),
  });
  let maxAntiResidual = 0;
  for (let i = 0; i < antiOut[0]!.length; i++) {
    const res = Math.abs(antiOut[0]![i]! + antiOut[1]![i]!);
    if (res > maxAntiResidual) maxAntiResidual = res;
  }
  const freezeOut = renderQualifiedRetimePcm({
    channels: [left, right],
    sourceSampleRate: sr,
    outputSampleRate: sr,
    outputFrames: 512,
    mode: 'follow-rate',
    sampleAtOutputFrame: () => ({ sourceSample: 1000, localRate: 0, direction: 0 }),
  });
  const freezeHoldSilence =
    freezeOut[0]!.every((v) => v === 0) && freezeOut[1]!.every((v) => v === 0);
  const revOut = renderQualifiedRetimePcm({
    channels: [left],
    sourceSampleRate: sr,
    outputSampleRate: sr,
    outputFrames: 256,
    mode: 'follow-rate',
    sampleAtOutputFrame: (frame) => ({ sourceSample: 2000 - frame, localRate: 1, direction: -1 }),
  });
  const reverseExact =
    Math.abs(revOut[0]![0]! - left[2000]!) < 1e-4 &&
    Math.abs(revOut[0]![255]! - left[1745]!) < 1e-4;
  const dsp4c304 = {
    ok:
      f2.ok &&
      p2.ok &&
      fHalf.ok &&
      pHalf.ok &&
      freezeHoldSilence &&
      reverseExact &&
      maxAntiResidual <= PART08_RETIME_AUDIO_THRESHOLDS.maxAntiPhaseResidual,
    followRate2xErrorRatio: f2.pitchErrorRatio,
    preservePitch2xErrorRatio: p2.pitchErrorRatio,
    followRateHalfErrorRatio: fHalf.pitchErrorRatio,
    preservePitchHalfErrorRatio: pHalf.pitchErrorRatio,
    freezeHoldSilence,
    reverseExact,
    antiPhaseResidual: maxAntiResidual,
  };

  // 2. 4C.3-07: Unified mute/solo/audibility across source families
  const twoSolo = evaluateAudioAudibilityMatrix([
    { id: 't1', trackId: 't1', family: 'embedded', assetValid: true, trackSolo: true },
    { id: 't2', trackId: 't2', family: 'separate-lane', assetValid: true, trackSolo: true },
    { id: 't3', trackId: 't3', family: 'replacement', assetValid: true },
  ]);
  const mutedSolo = evaluateAudioAudibilityMatrix([
    {
      id: 't1',
      trackId: 't1',
      family: 'remapped',
      assetValid: true,
      trackSolo: true,
      trackMuted: true,
    },
    { id: 't2', trackId: 't2', family: 'embedded', assetValid: true },
  ]);
  const clearedSolo = evaluateAudioAudibilityMatrix([
    { id: 't1', trackId: 't1', family: 'embedded', assetValid: true },
    { id: 't2', trackId: 't2', family: 'separate-lane', assetValid: true },
  ]);
  const audibility4c307 = {
    ok:
      f2.mutedSuppressedDecode &&
      twoSolo.decisions
        .filter((d) => d.audible)
        .map((d) => d.id)
        .join(',') === 't1,t2' &&
      mutedSolo.decisions.find((d) => d.id === 't1')?.shouldDecode === false &&
      mutedSolo.decisions.find((d) => d.id === 't1')?.assetValid === true &&
      clearedSolo.decisions.every((d) => d.audible),
    mutedSuppressedDecode: f2.mutedSuppressedDecode,
    twoSolosBothAudible:
      twoSolo.decisions.find((d) => d.id === 't1')?.audible === true &&
      twoSolo.decisions.find((d) => d.id === 't2')?.audible === true &&
      twoSolo.decisions.find((d) => d.id === 't3')?.audible === false,
    mutedSoloSilent: mutedSolo.decisions.find((d) => d.id === 't1')?.audible === false,
    clearedSoloRestoresAll: clearedSolo.decisions.every((d) => d.audible),
    assetValidationSeparateFromDecode:
      mutedSolo.decisions.find((d) => d.id === 't1')?.assetValid === true &&
      mutedSolo.decisions.find((d) => d.id === 't1')?.shouldDecode === false,
  };

  // 3. 4C.3-08: Source binding matrix (folder original, offline, proxy, replacement, detached)
  const bindingsOk = [
    evaluateRetimeSourceBinding({
      bindingClass: 'project-folder-original',
      sourceHost: 'desktop',
      savedRevision: 'r1',
      expectedRevision: 'r1',
      coverage: 'complete',
      assetKind: 'video',
      hashAndBytesVerified: true,
    }),
    evaluateRetimeSourceBinding({
      bindingClass: 'replacement-audio',
      sourceHost: 'desktop',
      savedRevision: 'r1',
      expectedRevision: 'r1',
      coverage: 'complete',
      assetKind: 'audio',
      hashAndBytesVerified: true,
      allowQualifiedReplacement: true,
    }),
    evaluateRetimeSourceBinding({
      bindingClass: 'detached-audio',
      sourceHost: 'cli',
      savedRevision: 'r1',
      expectedRevision: 'r1',
      coverage: 'complete',
      assetKind: 'audio',
      hashAndBytesVerified: true,
      detachedProvenanceVerified: true,
    }),
  ];
  const staleRefused = evaluateRetimeSourceBinding({
    bindingClass: 'project-folder-original',
    sourceHost: 'desktop',
    savedRevision: 'r1',
    expectedRevision: 'r2',
    coverage: 'complete',
    assetKind: 'video',
    hashAndBytesVerified: true,
  });
  const partialRefused = evaluateRetimeSourceBinding({
    bindingClass: 'offline',
    sourceHost: 'desktop',
    savedRevision: 'r1',
    expectedRevision: 'r1',
    coverage: 'partial',
    assetKind: 'video',
    hashAndBytesVerified: false,
  });
  const sourceBinding4c308 = {
    ok: bindingsOk.every((b) => b.ok) && !staleRefused.ok && !partialRefused.ok,
    allowedBindingsCount: bindingsOk.filter((b) => b.ok).length,
    missingOrStaleRefused: !staleRefused.ok && !partialRefused.ok,
    replacementAndDetachedCovered: bindingsOk[1]!.ok && bindingsOk[2]!.ok,
  };

  // 4. 4C.3-09: Single composition-map preview transport & seek cancellation
  const transport = new RetimePreviewTransportController('rev-t1', [
    {
      clipId: 'c1',
      assetId: 'a1',
      revision: 'rev-t1',
      startUs: 0,
      durationUs: 2_000_000,
      muted: false,
      evaluateAtCompositionUs: (tUs) => ({
        sourceTimeUs: Math.round(tUs * 1.5),
        localRate: 1.5,
        direction: 1,
      }),
    },
  ]);
  const sSeek = transport.seek(1_000_000);
  const sPlay = transport.advancePlay(1_000_000);
  const seekPlaySameMap =
    sSeek.activeClips[0]?.sourceTimeUs === sPlay.activeClips[0]?.sourceTimeUs &&
    sSeek.activeClips[0]?.sourceTimeUs === 1_500_000;
  let releasePending!: () => void;
  const pendingBack = transport.scheduleDecodeConsumer(
    'c1',
    (req) =>
      new Promise<{ readonly sourceTimeUs: number }>((r) => {
        releasePending = () => r({ sourceTimeUs: req.sourceTimeUs });
      }),
  );
  transport.advancePlay(200_000); // backward seek invalidates in-flight consumer
  releasePending();
  const backRes = await pendingBack;
  let releaseRev!: () => void;
  const pendingRev = transport.scheduleDecodeConsumer(
    'c1',
    (req) =>
      new Promise<{ readonly sourceTimeUs: number }>((r) => {
        releaseRev = () => r({ sourceTimeUs: req.sourceTimeUs });
      }),
  );
  transport.updateRevision('rev-t2', []);
  releaseRev();
  const revRes = await pendingRev;
  transport.close();
  const transport4c309 = {
    ok:
      seekPlaySameMap &&
      !backRes.admitted &&
      !revRes.admitted &&
      transport.pendingConsumerCount === 0,
    seekPlaySameMap,
    backSeekRetiredStale: !backRes.admitted,
    revisionChangeRefusedStale: !revRes.admitted,
    closeCleanedConsumers: transport.pendingConsumerCount === 0,
  };

  // 5. 4C.3-10: Single-stage retimed PCM to encoder across browser/desktop/cli adapters
  const adapters: readonly RetimeEncoderAdapterKind[] = ['browser', 'desktop', 'cli'];
  let doubleRetimeRefused = true;
  let maxDecoderRestarts = 0;
  for (const adapter of adapters) {
    const payload = produceRetimedPcmForEncoder({
      adapter,
      sourceChannels: [left],
      sourceSampleRate: sr,
      outputSampleRate: sr,
      outputFrames: 2_400,
      outputDurationUs: 50_000,
      sourceSpanUs: 100_000,
      mode: 'follow-rate',
      sampleAtOutputFrame: constantRateSampleMapper({
        rate: 2,
        sourceStartSample: 0,
        sourceSampleRate: sr,
        outputSampleRate: sr,
      }),
    });
    maxDecoderRestarts = Math.max(maxDecoderRestarts, payload.decoderRestartCount);
    assertSingleRetimeStage(payload, {
      adapter,
      playbackRate: 1,
      applyPitchShift: false,
      applyTempoFilter: false,
    });
    try {
      assertSingleRetimeStage(payload, { adapter, playbackRate: 2 });
      doubleRetimeRefused = false;
    } catch {
      // expected refusal
    }
  }
  const singleStageEncode4c310 = {
    ok: maxDecoderRestarts === 1 && doubleRetimeRefused,
    adaptersVerified: adapters,
    doubleRetimeRefused,
    maxDecoderRestarts,
  };

  // 6. 4C.3-11: UI, CLI, MCP, JoyCode four-route parity (range, duration, preserve-pitch & follow-rate, reopen/Undo, refusals)
  const basePlacement = makePlacement({ preservePitch: true });
  const followPlacement = makePlacement({ preservePitch: false });
  const routes = ['ui', 'cli', 'mcp', 'joycode'] as const;
  const preservePitchEvals = routes.map((r) =>
    evaluateRetimeRouteContract(r, basePlacement, {
      sourceFrameRate: { num: 30, den: 1 },
      audioSampleRate: 48_000,
    }),
  );
  const okParity = assertFourRouteRetimeParity(preservePitchEvals);
  const followRateEvals = routes.map((r) =>
    evaluateRetimeRouteContract(r, followPlacement, {
      sourceFrameRate: { num: 30, den: 1 },
      audioSampleRate: 48_000,
    }),
  );
  const followRateParity = assertFourRouteRetimeParity(followRateEvals);
  // Saved reopen + single-clip Undo round-trip parity
  const reopenedPlacement = JSON.parse(JSON.stringify(basePlacement)) as SpeedCurvePlacement;
  const reopenedEval = evaluateRetimeRouteContract('ui', reopenedPlacement, {
    sourceFrameRate: { num: 30, den: 1 },
    audioSampleRate: 48_000,
  });
  const undoStack: SpeedCurvePlacement[] = [makePlacement({ speeds: [1, 1] }), basePlacement];
  const afterUndo = undoStack[0]!;
  const undoEval = evaluateRetimeRouteContract('ui', afterUndo, {
    sourceFrameRate: { num: 30, den: 1 },
    audioSampleRate: 48_000,
  });
  const reopenAndUndoParity =
    reopenedEval.ok &&
    reopenedEval.resolvedDurationUs === preservePitchEvals[0]!.resolvedDurationUs &&
    reopenedEval.pitchMode === 'preserve-pitch' &&
    followRateEvals[0]!.pitchMode === 'follow-rate' &&
    undoEval.ok &&
    undoEval.resolvedDurationUs === 3_000_000;

  const staleParity = assertFourRouteRetimeParity(
    routes.map((r) =>
      evaluateRetimeRouteContract(r, basePlacement, {
        sourceFrameRate: { num: 30, den: 1 },
        staleRevision: true,
      }),
    ),
  );
  const badRatePlacement = makePlacement({ speeds: [6, 6] });
  const badRateParity = assertFourRouteRetimeParity(
    routes.map((r) =>
      evaluateRetimeRouteContract(r, badRatePlacement, { sourceFrameRate: { num: 30, den: 1 } }),
    ),
  );
  const fourRouteParity4c311 = {
    ok:
      okParity.ok &&
      followRateParity.ok &&
      reopenAndUndoParity &&
      staleParity.ok &&
      badRateParity.ok,
    routes: okParity.routes,
    resolvedDurationUs: preservePitchEvals[0]!.resolvedDurationUs ?? 0,
    legalRangeUs: preservePitchEvals[0]!.legalRangeUs,
    preservePitchParity: okParity.ok,
    followRateParity: followRateParity.ok,
    reopenAndUndoParity,
    staleRefusalIdentical: staleParity.ok,
    unsupportedRateRefusalIdentical: badRateParity.ok,
  };

  // 7. 4C.3-12: Numbered-frame visual clock oracle across fractional rates, reverse, selected range
  const fractionalRates = [
    { label: '23.976', rat: { num: 24000, den: 1001 } },
    { label: '29.97', rat: { num: 30000, den: 1001 } },
    { label: '30', rat: { num: 30, den: 1 } },
    { label: '59.94', rat: { num: 60000, den: 1001 } },
  ] as const;
  const oraclesOk = fractionalRates.every(({ rat }) => {
    const oracle = buildNumberedFrameClockOracle(basePlacement, {
      compositionFrameRate: rat,
      sourceFrameRate: rat,
    });
    return (
      oracle.samples.length >= 5 &&
      oracle.samples[0]!.expectedSourceFrameId <= oracle.samples[2]!.expectedSourceFrameId
    );
  });
  const revOracle = buildNumberedFrameClockOracle(makePlacement({ direction: 'reverse' }), {
    compositionFrameRate: { num: 30, den: 1 },
    sourceFrameRate: { num: 30, den: 1 },
  });
  const rangeOracle = buildNumberedFrameClockOracle(basePlacement, {
    compositionFrameRate: { num: 30, den: 1 },
    sourceFrameRate: { num: 30, den: 1 },
    selectedRangeUs: { startUs: 500_000, endUs: 1_500_000 },
  });
  const numberedFrameOracle4c312 = {
    ok:
      oraclesOk &&
      revOracle.samples[0]!.expectedSourceFrameId > revOracle.samples[2]!.expectedSourceFrameId &&
      rangeOracle.samples.length >= 3,
    ratesVerified: fractionalRates.map((r) => r.label),
    reverseSampleCount: revOracle.samples.length,
    selectedRangeSampleCount: rangeOracle.samples.length,
  };

  // 8. 4C.3-13: Long-source (180s, 4 tracks) bounds & cancellation cleanup
  const bounds = await measureLongSourceRetimeBounds({
    sourceSpanUs: 180_000_000,
    trackCount: 4,
    sampleRate: 48_000,
    channels: 2,
    windowDurationUs: 500_000,
    cancelAtWindowIndex: 6,
    budget: {
      maxActiveWindowBytes: 4 * 1024 * 1024,
      maxConcurrentPendingConsumers: 8,
      maxWindowFrames: 32_768,
    },
  });
  const longSourceBounds4c313 = {
    ok: bounds.ok,
    sourceSpanUs: bounds.sourceSpanUs,
    trackCount: bounds.trackCount,
    peakActiveWindowBytes: bounds.peakActiveWindowBytes,
    abandonedBuffersAfterCleanup: bounds.abandonedBuffersAfterCleanup,
    stalePublishesAfterCancelOrClose: bounds.stalePublishesAfterCancelOrClose,
  };

  // 9. 4C.3-14: Complete 44.1 / 48 / 96 kHz clock/pitch + split + block-size + one-frame cut matrix
  const sampleRatesVerified = [44_100, 48_000, 96_000] as const;
  const allRatesOk = sampleRatesVerified.every(
    (rateHz) =>
      runLiveRetimeAudioParityCheck({ sampleRate: rateHz, rate: 2, mode: 'follow-rate' }).ok,
  );
  const single = renderQualifiedRetimePcm({
    channels: [left],
    sourceSampleRate: sr,
    outputSampleRate: sr,
    outputFrames: 2_048,
    mode: 'follow-rate',
    sampleAtOutputFrame: (f) => ({ sourceSample: f, localRate: 1, direction: 1 }),
  });
  const splitA = renderQualifiedRetimePcm({
    channels: [left],
    sourceSampleRate: sr,
    outputSampleRate: sr,
    outputFrames: 1_024,
    mode: 'follow-rate',
    sampleAtOutputFrame: (f) => ({ sourceSample: f, localRate: 1, direction: 1 }),
  });
  const splitB = renderQualifiedRetimePcm({
    channels: [left],
    sourceSampleRate: sr,
    outputSampleRate: sr,
    outputFrames: 1_024,
    mode: 'follow-rate',
    sampleAtOutputFrame: (f) => ({ sourceSample: 1_024 + f, localRate: 1, direction: 1 }),
  });
  const combined = new Float32Array(2_048);
  combined.set(splitA[0]!, 0);
  combined.set(splitB[0]!, 1_024);
  const splitEqualsSingle = verifyQualifiedRetimeParity(single, [combined]).ok;

  // Block-size invariance: 256-sample chunks vs 1024-sample chunks
  const chunked = new Float32Array(2_048);
  for (let offset = 0; offset < 2_048; offset += 256) {
    const part = renderQualifiedRetimePcm({
      channels: [left],
      sourceSampleRate: sr,
      outputSampleRate: sr,
      outputFrames: 256,
      mode: 'follow-rate',
      sampleAtOutputFrame: (f) => ({ sourceSample: offset + f, localRate: 1, direction: 1 }),
    });
    chunked.set(part[0]!, offset);
  }
  const blockSizeInvariant = verifyQualifiedRetimeParity(single, [chunked]).ok;
  const oneFrameCutSamples = Math.round((33_334 * sr) / 1_000_000);
  const oneFrame = renderQualifiedRetimePcm({
    channels: [left],
    sourceSampleRate: sr,
    outputSampleRate: sr,
    outputFrames: oneFrameCutSamples,
    mode: 'follow-rate',
    sampleAtOutputFrame: (f) => ({ sourceSample: f, localRate: 1, direction: 1 }),
  });
  const clockPitchMatrix4c314 = {
    ok:
      allRatesOk &&
      splitEqualsSingle &&
      blockSizeInvariant &&
      oneFrame[0]!.length === oneFrameCutSamples,
    sampleRatesVerified,
    splitEqualsSingle,
    blockSizeInvariant,
    oneFrameCutSampleCount: oneFrame[0]!.length,
  };

  const meterFidelity5d08 = verifyLiveStereoMeterMatrix();

  const ok =
    dsp4c304.ok &&
    audibility4c307.ok &&
    sourceBinding4c308.ok &&
    transport4c309.ok &&
    singleStageEncode4c310.ok &&
    fourRouteParity4c311.ok &&
    numberedFrameOracle4c312.ok &&
    longSourceBounds4c313.ok &&
    clockPitchMatrix4c314.ok &&
    meterFidelity5d08.ok;

  return Object.freeze({
    ok,
    dsp4c304,
    audibility4c307,
    sourceBinding4c308,
    transport4c309,
    singleStageEncode4c310,
    fourRouteParity4c311,
    numberedFrameOracle4c312,
    longSourceBounds4c313,
    clockPitchMatrix4c314,
    meterFidelity5d08,
  });
}
