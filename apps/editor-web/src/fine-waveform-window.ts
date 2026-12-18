import type { WaveformPeakIdentity } from '@joy-media/audio-core';

export const MAX_FINE_WAVEFORM_FRAMES = 65_536;
export interface FineWaveformRequest {
  readonly identity: WaveformPeakIdentity;
  readonly generation: number;
  readonly startFrame: number;
  readonly endFrame: number;
}
export type FineWaveformState =
  | { readonly kind: 'pending'; readonly request: FineWaveformRequest }
  | {
      readonly kind: 'ready';
      readonly request: FineWaveformRequest;
      readonly channels: readonly Float32Array[];
    }
  | { readonly kind: 'silent'; readonly request: FineWaveformRequest }
  | {
      readonly kind: 'offline' | 'unsupported';
      readonly request: FineWaveformRequest;
    };
const sameIdentity = (a: WaveformPeakIdentity, b: WaveformPeakIdentity) =>
  a.sha256 === b.sha256 &&
  a.sourceBytes === b.sourceBytes &&
  a.streamIndex === b.streamIndex &&
  a.decoderVersion === b.decoderVersion &&
  a.sampleRate === b.sampleRate &&
  a.channels === b.channels &&
  a.sampleCount === b.sampleCount &&
  a.durationUs === b.durationUs;
/** Maps an already remap-aware source interval to an exact bounded half-open PCM window. */
export function fineWaveformRequest(
  identity: WaveformPeakIdentity,
  generation: number,
  interval: { readonly startUs: number; readonly endUs: number },
): FineWaveformRequest {
  const {
    sampleRate,
    sampleCount,
    channels,
    sourceBytes,
    streamIndex,
    decoderVersion,
    durationUs,
  } = identity;
  if (
    !/^[a-f0-9]{64}$/.test(identity.sha256) ||
    ![
      generation,
      sampleRate,
      sampleCount,
      channels,
      sourceBytes,
      streamIndex,
      decoderVersion,
      durationUs,
      interval.startUs,
      interval.endUs,
    ].every(Number.isSafeInteger) ||
    generation < 0 ||
    sampleRate <= 0 ||
    sampleCount <= 0 ||
    channels < 1 ||
    channels > 32 ||
    sourceBytes <= 0 ||
    streamIndex < 0 ||
    decoderVersion <= 0 ||
    durationUs <= 0 ||
    interval.startUs < 0 ||
    interval.endUs <= interval.startUs
  )
    throw new RangeError('Invalid waveform window');
  const frames = fineWaveformFrameRange(identity, interval);
  if (frames.endFrame === frames.startFrame) throw new RangeError('Empty waveform window');
  return Object.freeze({ identity: Object.freeze({ ...identity }), generation, ...frames });
}

/** Converts a verified source interval, including sub-frame intervals, onto the PCM grid. */
export function fineWaveformFrameRange(
  { sampleRate, sampleCount }: WaveformPeakIdentity,
  interval: { readonly startUs: number; readonly endUs: number },
  includesSourceTail = false,
) {
  const rate = BigInt(sampleRate);
  const ceil = (time: number) => (BigInt(time) * rate + 999999n) / 1000000n;

  // The final sample edge may round up to the next integer microsecond.
  const tailUs = (BigInt(sampleCount) * 1000000n + rate - 1n) / rate;
  const start =
    includesSourceTail && BigInt(interval.startUs) === tailUs
      ? BigInt(sampleCount)
      : ceil(interval.startUs);
  const endUs = BigInt(interval.endUs);
  const end =
    endUs === tailUs || (includesSourceTail && endUs === tailUs + 1n)
      ? BigInt(sampleCount)
      : ceil(interval.endUs);
  if (
    end > BigInt(sampleCount) ||
    end < start ||
    end - start > BigInt(MAX_FINE_WAVEFORM_FRAMES) ||
    end > BigInt(Number.MAX_SAFE_INTEGER)
  )
    throw new RangeError('Waveform window outside source or budget');
  return { startFrame: Number(start), endFrame: Number(end) };
}
/** Per-consumer monotonic generation fence; caller owns decode and cancellation. */
export class FineWaveformWindow {
  #generation = -1;
  #state: FineWaveformState | undefined;
  begin(
    identity: WaveformPeakIdentity,
    generation: number,
    interval: { readonly startUs: number; readonly endUs: number },
  ): FineWaveformRequest {
    if (!Number.isSafeInteger(generation) || generation <= this.#generation)
      throw new RangeError('Stale waveform generation');
    const request = fineWaveformRequest(identity, generation, interval);
    this.#generation = generation;
    this.#state = { kind: 'pending', request };
    return request;
  }
  get state(): FineWaveformState | undefined {
    return this.#state;
  }
  finish(
    request: FineWaveformRequest,
    result:
      | { readonly kind: 'offline' | 'unsupported' }
      | { readonly kind: 'pcm'; readonly channels: readonly Float32Array[] },
  ): boolean {
    const state = this.#state;
    if (
      !state ||
      state.kind !== 'pending' ||
      request.generation !== this.#generation ||
      request.startFrame !== state.request.startFrame ||
      request.endFrame !== state.request.endFrame ||
      !sameIdentity(request.identity, state.request.identity)
    )
      return false;
    if (result.kind !== 'pcm') {
      this.#state = { kind: result.kind, request: state.request };
      return true;
    }
    const length = request.endFrame - request.startFrame;
    if (
      result.channels.length !== request.identity.channels ||
      result.channels.some(
        (c) =>
          !(c instanceof Float32Array) || c.length !== length || c.some((v) => !Number.isFinite(v)),
      )
    )
      throw new RangeError('Invalid waveform PCM');
    const channels = result.channels.map((c) => c.slice());
    this.#state = channels.every((c) => c.every((v) => v === 0))
      ? { kind: 'silent', request: state.request }
      : { kind: 'ready', request: state.request, channels };
    return true;
  }
  invalidate(): void {
    this.#generation++;
    this.#state = undefined;
  }
}
