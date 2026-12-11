import { ALL_FORMATS, AudioSampleSink, BlobSource, Input, type AudioSample } from 'mediabunny';
import { exportAudioSourceWindow, type ExportAudioClipTiming } from './export-audio.js';

/**
 * The longest window one clip may decode. A window this long means a whole-file decode has come
 * back, which is the failure this module exists to prevent.
 */
export const EXPORT_AUDIO_MAX_WINDOW_SECONDS = 3_600;

/** Compressed bytes the Blob reader keeps in memory, as the video frame source does. */
const SOURCE_CACHE_BYTES = 16 * 1024 * 1024;

export interface ExportAudioWindow {
  /** Planar source channels, starting at source sample `firstSample`. */
  readonly channels: readonly Float32Array[];
  /** The source's own sample rate, which `channels` are in. */
  readonly sampleRate: number;
  /** Source sample index of the first frame in `channels`. */
  readonly firstSample: number;
}

export interface StrictExportAudioWindowOptions {
  readonly blob: Blob;
  /** Compute the exact half-open interval after the source sample rate is known. */
  readonly sourceWindow: (sampleRate: number) => {
    readonly startSample: number;
    readonly endSample: number;
  };
  readonly label: string;
  readonly signal: AbortSignal;
}

export type StrictExportAudioWindowResult =
  | { readonly status: 'no-audio' }
  | ({ readonly status: 'complete' } & ExportAudioWindow)
  | ({
      readonly status: 'incomplete';
      readonly missing: readonly {
        readonly startSample: number;
        readonly endSample: number;
        /** EOF is the demuxed last packet end, not a claim about its decoded contents. */
        readonly reason: 'gap' | 'eof';
      }[];
    } & ExportAudioWindow);

export interface DecodeExportAudioWindowOptions {
  readonly blob: Blob;
  readonly clip: ExportAudioClipTiming;
  readonly outputSampleRate: number;
  /** Names the source in errors. */
  readonly label: string;
  readonly signal: AbortSignal;
}

/**
 * Decodes only the source samples one clip reads, never the whole file. Resolves `undefined` when
 * the source has no audio track, and the caller plays that clip as silence.
 */
export async function decodeExportAudioWindow(
  options: DecodeExportAudioWindowOptions,
): Promise<ExportAudioWindow | undefined> {
  const { blob, clip, outputSampleRate, label, signal } = options;
  throwIfAborted(signal);
  const input = new Input({
    formats: ALL_FORMATS,
    source: new BlobSource(blob, { maxCacheSize: SOURCE_CACHE_BYTES }),
  });
  try {
    const track = await input.getPrimaryAudioTrack();
    if (track === null) return undefined;
    if (track.numberOfChannels > 2)
      throw new Error('Export currently supports mono or stereo source audio');
    const range = exportAudioSourceWindow(clip, track.sampleRate, outputSampleRate);
    const frames = range.endSample - range.startSample;
    const seconds = frames / track.sampleRate;
    if (seconds > EXPORT_AUDIO_MAX_WINDOW_SECONDS)
      throw new Error(`Export audio window too long: ${Math.ceil(seconds)} s for ${label}`);
    const channels = Array.from({ length: track.numberOfChannels }, () => new Float32Array(frames));
    const sink = new AudioSampleSink(track);
    for await (const sample of sink.samples(
      range.startSample / track.sampleRate,
      range.endSample / track.sampleRate,
    )) {
      try {
        throwIfAborted(signal);
        copySampleIntoWindow(sample, channels, range.startSample, track.sampleRate);
      } finally {
        sample.close();
      }
    }
    return { channels, sampleRate: track.sampleRate, firstSample: range.startSample };
  } finally {
    input.dispose();
  }
}

/** Strictly reports decoded coverage; zero-valued PCM still counts as decoded audio. */
export async function decodeStrictExportAudioWindow({
  blob,
  sourceWindow,
  label,
  signal,
}: StrictExportAudioWindowOptions): Promise<StrictExportAudioWindowResult> {
  throwIfAborted(signal);
  const input = new Input({
    formats: ALL_FORMATS,
    source: new BlobSource(blob, { maxCacheSize: SOURCE_CACHE_BYTES }),
  });
  try {
    const track = await input.getPrimaryAudioTrack();
    throwIfAborted(signal);
    if (track === null) return { status: 'no-audio' };
    if (track.numberOfChannels < 1 || track.numberOfChannels > 2)
      throw new Error('Export currently supports mono or stereo source audio');
    const rate = track.sampleRate;
    const range = sourceWindow(rate);
    if (
      !Number.isSafeInteger(rate) ||
      rate <= 0 ||
      !Number.isSafeInteger(range.startSample) ||
      !Number.isSafeInteger(range.endSample) ||
      range.startSample < 0 ||
      range.endSample <= range.startSample
    )
      throw new Error('Invalid strict export audio window');
    const frames = range.endSample - range.startSample;
    if (frames / rate > EXPORT_AUDIO_MAX_WINDOW_SECONDS)
      throw new Error(`Export audio window too long: ${Math.ceil(frames / rate)} s for ${label}`);
    const duration = await track.computeDuration();
    throwIfAborted(signal);
    const eof = Math.floor(duration * rate);
    if (!Number.isFinite(duration) || duration < 0 || !Number.isSafeInteger(eof))
      throw new Error('Invalid export audio track end');
    const channels = Array.from({ length: track.numberOfChannels }, () => new Float32Array(frames));
    const covered: Array<{ start: number; end: number }> = [];
    const sink = new AudioSampleSink(track);
    for await (const sample of sink.samples(range.startSample / rate, range.endSample / rate)) {
      try {
        throwIfAborted(signal);
        const start = Math.round(sample.timestamp * rate);
        const end = start + sample.numberOfFrames;
        if (
          !Number.isSafeInteger(start) ||
          !Number.isSafeInteger(end) ||
          !Number.isSafeInteger(sample.numberOfFrames) ||
          sample.numberOfFrames < 0 ||
          sample.sampleRate !== rate
        )
          throw new Error('Invalid decoded export audio sample');
        copySampleIntoWindow(sample, channels, range.startSample, rate);
        const from = Math.max(start, range.startSample);
        const to = Math.min(end, range.endSample);
        if (from < to) covered.push({ start: from, end: to });
      } finally {
        sample.close();
      }
    }
    throwIfAborted(signal);
    covered.sort((a, b) => a.start - b.start || a.end - b.end);
    const missing: Array<{ startSample: number; endSample: number; reason: 'gap' | 'eof' }> = [];
    const addMissing = (start: number, end: number): void => {
      if (start < Math.min(end, eof))
        missing.push({ startSample: start, endSample: Math.min(end, eof), reason: 'gap' });
      if (Math.max(start, eof) < end)
        missing.push({ startSample: Math.max(start, eof), endSample: end, reason: 'eof' });
    };
    let cursor = range.startSample;
    for (const span of covered) {
      if (span.start > cursor) addMissing(cursor, span.start);
      cursor = Math.max(cursor, span.end);
    }
    if (cursor < range.endSample) addMissing(cursor, range.endSample);
    const window = { channels, sampleRate: rate, firstSample: range.startSample };
    return missing.length === 0
      ? { status: 'complete', ...window }
      : { status: 'incomplete', ...window, missing };
  } finally {
    input.dispose();
  }
}

/** Copies the frames of one decoded sample that fall inside the window. */
function copySampleIntoWindow(
  sample: AudioSample,
  channels: readonly Float32Array[],
  windowStart: number,
  sampleRate: number,
): void {
  if (sample.numberOfChannels !== channels.length)
    throw new Error('Export audio changed its channel count part way through the file');
  if (sample.sampleRate !== sampleRate)
    throw new Error('Export audio changed its sample rate part way through the file');
  const sampleStart = Math.round(sample.timestamp * sampleRate);
  const from = Math.max(windowStart, sampleStart);
  const to = Math.min(windowStart + channels[0]!.length, sampleStart + sample.numberOfFrames);
  if (to <= from) return;
  const count = to - from;
  channels.forEach((channel, planeIndex) => {
    const plane = new Float32Array(count);
    sample.copyTo(plane, {
      planeIndex,
      format: 'f32-planar',
      frameOffset: from - sampleStart,
      frameCount: count,
    });
    channel.set(plane, from - windowStart);
  });
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw new DOMException('Export cancelled', 'AbortError');
}
