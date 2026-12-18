import {
  renderQualifiedRetimePcm,
  type QualifiedRetimeAudioMode,
  type RetimeSamplePoint,
} from './retime-dsp.js';

/**
 * Common single-pass retimed PCM pipeline for browser, Desktop, and CLI encoders (4C.3-10).
 *
 * Guarantees:
 * - Retimed PCM is produced ONCE and stamped `alreadyRetimed: true` / `encoderMustNotRetime: true`.
 * - Encoder stages are explicitly forbidden from applying a second playback-rate or pitch transform.
 * - Dense curve/remap knots use a single continuous decoder window pass (`decoderRestartCount === 1`).
 * - Output duration, source span, and sample count match the prepared retime result on every adapter.
 */

export type RetimeEncoderAdapterKind = 'browser' | 'desktop' | 'cli';

export interface PreparedRetimeContract {
  readonly adapter: RetimeEncoderAdapterKind;
  readonly pitchMode: QualifiedRetimeAudioMode;
  readonly outputSampleRate: number;
  readonly sourceSampleRate: number;
  readonly outputDurationUs: number;
  readonly sourceSpanUs: number;
  readonly sampleCount: number;
  readonly channelCount: number;
}

export interface RetimedEncoderPcmPayload {
  /** Declares to every downstream encoder/muxer that time-remapping & pitch DSP are already complete. */
  readonly alreadyRetimed: true;
  readonly encoderMustNotRetime: true;
  readonly contract: PreparedRetimeContract;
  readonly decoderRestartCount: number;
  readonly channels: readonly Float32Array[];
}

export interface EncoderStageTransformDeclaration {
  readonly adapter: RetimeEncoderAdapterKind;
  readonly playbackRate?: number | undefined;
  readonly applyPitchShift?: boolean | undefined;
  readonly applyTempoFilter?: boolean | undefined;
}

export interface RetimePcmPipelineRequest {
  readonly adapter: RetimeEncoderAdapterKind;
  readonly sourceChannels: readonly Float32Array[];
  readonly sourceSampleRate: number;
  readonly outputSampleRate: number;
  readonly outputFrames: number;
  readonly outputDurationUs: number;
  readonly sourceSpanUs: number;
  readonly mode: QualifiedRetimeAudioMode;
  readonly sampleAtOutputFrame: (outputFrame: number) => RetimeSamplePoint;
  readonly sourceFirstSample?: number | undefined;
}

/**
 * Produce encoder-ready retimed PCM in a single continuous pass over the supplied source window.
 * Never restarts the decoder per remap knot (`decoderRestartCount === 1`).
 */
export function produceRetimedPcmForEncoder(
  request: RetimePcmPipelineRequest,
): RetimedEncoderPcmPayload {
  if (!Number.isSafeInteger(request.outputDurationUs) || request.outputDurationUs < 0) {
    throw new RangeError('outputDurationUs must be a non-negative integer');
  }
  if (!Number.isSafeInteger(request.sourceSpanUs) || request.sourceSpanUs < 0) {
    throw new RangeError('sourceSpanUs must be a non-negative integer');
  }
  const offset = request.sourceFirstSample ?? 0;
  const sampleAtOutputFrame =
    offset === 0
      ? request.sampleAtOutputFrame
      : (outputFrame: number): RetimeSamplePoint => {
          const pt = request.sampleAtOutputFrame(outputFrame);
          return { ...pt, sourceSample: pt.sourceSample - offset };
        };
  const channels = renderQualifiedRetimePcm({
    channels: request.sourceChannels,
    sourceSampleRate: request.sourceSampleRate,
    outputSampleRate: request.outputSampleRate,
    outputFrames: request.outputFrames,
    mode: request.mode,
    sampleAtOutputFrame,
  });
  const sampleCount = channels[0]?.length ?? 0;
  if (sampleCount !== request.outputFrames) {
    throw new RangeError(
      `Retimed PCM sample count mismatch: expected ${request.outputFrames}, got ${sampleCount}`,
    );
  }
  return Object.freeze({
    alreadyRetimed: true as const,
    encoderMustNotRetime: true as const,
    decoderRestartCount: 1,
    contract: Object.freeze({
      adapter: request.adapter,
      pitchMode: request.mode,
      outputSampleRate: request.outputSampleRate,
      sourceSampleRate: request.sourceSampleRate,
      outputDurationUs: request.outputDurationUs,
      sourceSpanUs: request.sourceSpanUs,
      sampleCount,
      channelCount: channels.length,
    }),
    channels,
  });
}

/**
 * Guard every encoder adapter (browser WebCodecs/MediaRecorder, Desktop FFmpeg, CLI FFmpeg)
 * against accidentally adding a second playback-rate or pitch transform to already-retimed PCM.
 */
export function assertSingleRetimeStage(
  payload: Pick<RetimedEncoderPcmPayload, 'alreadyRetimed' | 'encoderMustNotRetime' | 'contract'>,
  encoderStage: EncoderStageTransformDeclaration,
): void {
  if (!payload.alreadyRetimed || !payload.encoderMustNotRetime) return;
  const rate = encoderStage.playbackRate ?? 1;
  if (!Number.isFinite(rate) || Math.abs(rate - 1) > 1e-9) {
    throw new RangeError(
      `Encoder adapter "${encoderStage.adapter}" attempted a second playback-rate transform (${rate}x) on already-retimed PCM.`,
    );
  }
  if (encoderStage.applyPitchShift === true || encoderStage.applyTempoFilter === true) {
    throw new RangeError(
      `Encoder adapter "${encoderStage.adapter}" attempted a second pitch/tempo transform on already-retimed PCM.`,
    );
  }
}
