import type { AudioSample } from 'mediabunny';

export const MAX_LOOK_AUDIO_INPUT_BYTES = 128 * 1024 * 1024;
export const MAX_LOOK_AUDIO_PCM_BYTES = 512 * 1024 * 1024;
const SOURCE_CACHE_BYTES = 16 * 1024 * 1024;

export interface LookAudioSourceWindow {
  readonly sourceInUs: number;
  readonly durationUs: number;
}
export interface LookDecodedAudioWindow {
  readonly channels: readonly Float32Array[];
  readonly sampleRate: number;
  readonly firstSample: number;
}
type Sample = Pick<
  AudioSample,
  'numberOfChannels' | 'numberOfFrames' | 'sampleRate' | 'timestamp' | 'copyTo' | 'close'
>;
export interface LookAudioWindowTrack {
  readonly numberOfChannels: number;
  readonly sampleRate: number;
  computeDuration(): Promise<number>;
  samples(start: number, end: number): AsyncIterable<Sample>;
}
export interface LookAudioWindowInput {
  getAudioTrack(): Promise<LookAudioWindowTrack | undefined>;
  dispose(): void;
}
async function createWindowInput(blob: Blob): Promise<LookAudioWindowInput> {
  // Load the codec only when audio is requested, matching the existing timeline decoder.
  const { ALL_FORMATS, AudioSampleSink, BlobSource, Input } = await import('mediabunny');
  const input = new Input({
    formats: ALL_FORMATS,
    source: new BlobSource(blob, { maxCacheSize: SOURCE_CACHE_BYTES }),
  });
  return {
    async getAudioTrack() {
      const track = await input.getPrimaryAudioTrack();
      if (track === null) return undefined;
      return {
        numberOfChannels: track.numberOfChannels,
        sampleRate: track.sampleRate,
        computeDuration: () => track.computeDuration(),
        samples: (start, end) => new AudioSampleSink(track).samples(start, end),
      };
    },
    dispose: () => input.dispose(),
  };
}
export function lookAudioWindowBounds(
  window: LookAudioSourceWindow,
  sampleRate: number,
  channelCount: number,
  sourceDuration: number,
): { firstSample: number; endSample: number; frames: number; bytes: number } {
  if (
    !Number.isSafeInteger(window.sourceInUs) ||
    window.sourceInUs < 0 ||
    !Number.isSafeInteger(window.durationUs) ||
    window.durationUs <= 0 ||
    !Number.isSafeInteger(window.sourceInUs + window.durationUs) ||
    !Number.isSafeInteger(sampleRate) ||
    sampleRate < 8000 ||
    sampleRate > 192000 ||
    (channelCount !== 1 && channelCount !== 2) ||
    !Number.isFinite(sourceDuration) ||
    sourceDuration <= 0
  )
    throw new Error('Look audio has invalid source timing, rate or channel count.');
  const firstSample = Math.floor((window.sourceInUs / 1_000_000) * sampleRate);
  const endSample = Math.min(
    Math.ceil(((window.sourceInUs + window.durationUs) / 1_000_000) * sampleRate),
    Math.ceil(sourceDuration * sampleRate),
  );
  const frames = endSample - firstSample,
    bytes = frames * channelCount * 4;
  if (
    !Number.isSafeInteger(firstSample) ||
    !Number.isSafeInteger(endSample) ||
    !Number.isSafeInteger(frames) ||
    frames < 1 ||
    !Number.isSafeInteger(bytes) ||
    bytes > MAX_LOOK_AUDIO_PCM_BYTES
  )
    throw new Error('Look audio window is empty or exceeds its PCM memory limit.');
  return { firstSample, endSample, frames, bytes };
}

/** Decode the selected source interval with the existing Chromium streaming codec.
 * The byte budget is checked before channel allocation or starting sample decode.
 */
export async function decodeLookAudioWindow(
  bytes: ArrayBuffer,
  window: LookAudioSourceWindow,
  signal?: AbortSignal,
  createInput: (
    blob: Blob,
  ) => LookAudioWindowInput | Promise<LookAudioWindowInput> = createWindowInput,
): Promise<LookDecodedAudioWindow> {
  signal?.throwIfAborted();
  if (bytes.byteLength < 1 || bytes.byteLength > MAX_LOOK_AUDIO_INPUT_BYTES)
    throw new Error('The Look audio input exceeds its encoded byte limit.');
  const input = await createInput(new Blob([bytes]));
  let disposed = false;
  const dispose = () => {
    if (!disposed) {
      disposed = true;
      input.dispose();
    }
  };
  signal?.addEventListener('abort', dispose, { once: true });
  try {
    signal?.throwIfAborted();
    const track = await input.getAudioTrack();
    signal?.throwIfAborted();
    if (track === undefined) throw new Error('The Look source has no decodable audio track.');
    const duration = await track.computeDuration();
    signal?.throwIfAborted();
    const range = lookAudioWindowBounds(window, track.sampleRate, track.numberOfChannels, duration);
    const channels = Array.from(
      { length: track.numberOfChannels },
      () => new Float32Array(range.frames),
    );
    let copiedFrames = 0;
    for await (const sample of track.samples(
      range.firstSample / track.sampleRate,
      range.endSample / track.sampleRate,
    )) {
      try {
        signal?.throwIfAborted();
        if (
          sample.numberOfChannels !== channels.length ||
          sample.sampleRate !== track.sampleRate ||
          !Number.isSafeInteger(sample.numberOfFrames) ||
          sample.numberOfFrames < 1 ||
          !Number.isFinite(sample.timestamp)
        )
          throw new Error('Look audio changed its decoded sample shape.');
        const sampleStart = Math.round(sample.timestamp * track.sampleRate);
        if (
          !Number.isSafeInteger(sampleStart) ||
          !Number.isSafeInteger(sampleStart + sample.numberOfFrames)
        )
          throw new Error('Look audio has invalid decoded sample timing.');
        const from = Math.max(range.firstSample, sampleStart);
        const to = Math.min(range.endSample, sampleStart + sample.numberOfFrames);
        if (to <= from) continue;
        const count = to - from;
        channels.forEach((channel, planeIndex) => {
          const target = channel.subarray(from - range.firstSample, to - range.firstSample);
          sample.copyTo(target, {
            planeIndex,
            format: 'f32-planar',
            frameOffset: from - sampleStart,
            frameCount: count,
          });
          for (const value of target)
            if (!Number.isFinite(value)) throw new Error('Look audio contains non-finite PCM.');
        });
        copiedFrames += count;
      } finally {
        sample.close();
      }
    }
    signal?.throwIfAborted();
    if (copiedFrames === 0) throw new Error('The selected Look audio source window is empty.');
    return { channels, sampleRate: track.sampleRate, firstSample: range.firstSample };
  } finally {
    signal?.removeEventListener('abort', dispose);
    dispose();
  }
}
