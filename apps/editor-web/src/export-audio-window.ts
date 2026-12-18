import { ALL_FORMATS, AudioSampleSink, BlobSource, Input, type AudioSample } from 'mediabunny';
import {
  exportAudioSourceWindow,
  type ExportAudioClipTiming,
  type RemappedAudioSelection,
} from './export-audio.js';

/**
 * The longest window one clip may decode. A window this long means a whole-file decode has come
 * back, which is the failure this module exists to prevent.
 */
export const EXPORT_AUDIO_MAX_WINDOW_SECONDS = 3_600;
/** The reusable strict decoder allocates at most eight MB of planar PCM per read. */
export const STRICT_EXPORT_AUDIO_MAX_WINDOW_FRAMES = 1_000_000;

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

interface AudioSampleInterval {
  readonly startSample: number;
  readonly endSample: number;
}

export interface StrictExportAudioWindowSessionOptions {
  readonly blob: Blob;
  readonly label: string;
  readonly signal: AbortSignal;
}

export interface StrictExportAudioWindowOptions extends StrictExportAudioWindowSessionOptions {
  /** Compute the exact half-open interval after the source sample rate is known. */
  readonly sourceWindow: (sampleRate: number) => AudioSampleInterval;
}

type StrictAudioCoverage =
  | ({ readonly status: 'complete' } & ExportAudioWindow)
  | ({
      readonly status: 'incomplete';
      readonly missing: readonly (AudioSampleInterval & {
        /** EOF is the demuxed last packet end, not a claim about its decoded contents. */
        readonly reason: 'gap' | 'eof';
      })[];
    } & ExportAudioWindow);

export type StrictExportAudioWindowResult = { readonly status: 'no-audio' } | StrictAudioCoverage;

export type StrictExportAudioWindowSession =
  | { readonly status: 'no-audio' }
  | {
      readonly status: 'ready';
      readonly sampleRate: number;
      /** Read one half-open sample window. Consecutive calls may seek in either direction. */
      read(range: AudioSampleInterval): Promise<StrictAudioCoverage>;
      /** Cancel an active read and free the input. Safe to call more than once. */
      dispose(): void;
    };

export interface DecodeExportAudioWindowOptions {
  /** Available during source decode, after reserving the retained clip PCM. */
  readonly maxSourceBytes?: number;
  readonly blob: Blob;
  readonly clip: ExportAudioClipTiming;
  readonly outputSampleRate: number;
  readonly selection?: RemappedAudioSelection;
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
    const range = exportAudioSourceWindow(
      clip,
      track.sampleRate,
      outputSampleRate,
      2,
      options.selection,
    );
    const frames = range.endSample - range.startSample;
    const seconds = frames / track.sampleRate;
    if (seconds > EXPORT_AUDIO_MAX_WINDOW_SECONDS)
      throw new Error(`Export audio window too long: ${Math.ceil(seconds)} s for ${label}`);
    const bytes = frames * track.numberOfChannels * Float32Array.BYTES_PER_ELEMENT;
    if (
      options.maxSourceBytes !== undefined &&
      (!Number.isSafeInteger(options.maxSourceBytes) || bytes > options.maxSourceBytes)
    )
      throw new RangeError(`Source audio exceeds the offline PCM budget for ${label}`);
    const channels = Array.from({ length: track.numberOfChannels }, () => new Float32Array(frames));
    if (frames === 0)
      return { channels, sampleRate: track.sampleRate, firstSample: range.startSample };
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
    return {
      channels,
      sampleRate: track.sampleRate,
      firstSample: range.startSample,
    };
  } finally {
    input.dispose();
  }
}

/** Strictly reports decoded coverage; zero-valued PCM still counts as decoded audio. */
export async function decodeStrictExportAudioWindow({
  sourceWindow,
  ...options
}: StrictExportAudioWindowOptions): Promise<StrictExportAudioWindowResult> {
  const session = await openStrictAudioSession(options, Infinity);
  if (session.status === 'no-audio') return session;
  try {
    return await session.read(sourceWindow(session.sampleRate));
  } finally {
    session.dispose();
  }
}

/** Open the source once for a sequence of bounded reads, including reverse traversal. */
export function openStrictExportAudioWindowSession(
  options: StrictExportAudioWindowSessionOptions,
): Promise<StrictExportAudioWindowSession> {
  return openStrictAudioSession(options, STRICT_EXPORT_AUDIO_MAX_WINDOW_FRAMES);
}

async function openStrictAudioSession(
  { blob, label, signal }: StrictExportAudioWindowSessionOptions,
  maxFrames: number,
): Promise<StrictExportAudioWindowSession> {
  throwIfAborted(signal);
  const input = new Input({
    formats: ALL_FORMATS,
    source: new BlobSource(blob, { maxCacheSize: SOURCE_CACHE_BYTES }),
  });
  let disposed = false;
  function dispose() {
    if (disposed) return;
    disposed = true;
    signal.removeEventListener('abort', dispose);
    input.dispose();
  }
  function assertOpen() {
    throwIfAborted(signal);
    if (disposed) throw new Error('Export audio window session is closed');
  }
  signal.addEventListener('abort', dispose, { once: true });
  try {
    const track = await input.getPrimaryAudioTrack();
    assertOpen();
    if (track === null) {
      dispose();
      return { status: 'no-audio' };
    }
    const { numberOfChannels: channelCount, sampleRate: rate } = track;
    if (channelCount !== 1 && channelCount !== 2)
      throw new Error('Export currently supports mono or stereo source audio');
    if (!Number.isSafeInteger(rate) || rate <= 0)
      throw new Error('Invalid strict export audio window');
    const sink = new AudioSampleSink(track);
    let knownEnd: number | undefined;
    let reading = false;
    return {
      status: 'ready',
      sampleRate: rate,
      async read({ startSample, endSample }) {
        assertOpen();
        if (reading) throw new Error('Export audio window reads must be sequential');
        if (
          !Number.isSafeInteger(startSample) ||
          !Number.isSafeInteger(endSample) ||
          startSample < 0 ||
          endSample <= startSample
        )
          throw new Error('Invalid strict export audio window');
        const frames = endSample - startSample;
        const seconds = frames / rate;
        if (seconds > EXPORT_AUDIO_MAX_WINDOW_SECONDS)
          throw new Error(`Export audio window too long: ${Math.ceil(seconds)} s for ${label}`);
        if (frames > maxFrames)
          throw new RangeError(`Export audio window exceeds ${maxFrames} frames for ${label}`);
        reading = true;
        try {
          if (knownEnd === undefined) {
            const duration = await track.computeDuration();
            assertOpen();
            const end = Math.floor(duration * rate);
            if (!Number.isFinite(duration) || duration < 0 || !Number.isSafeInteger(end))
              throw new Error('Invalid export audio track end');
            knownEnd = end;
          }
          return await readStrictWindow(
            sink,
            rate,
            channelCount,
            knownEnd,
            { startSample, endSample },
            assertOpen,
          );
        } catch (error) {
          assertOpen();
          throw error;
        } finally {
          reading = false;
        }
      },
      dispose,
    };
  } catch (error) {
    dispose();
    throwIfAborted(signal);
    throw error;
  }
}

async function readStrictWindow(
  sink: AudioSampleSink,
  rate: number,
  channelCount: number,
  eof: number,
  { startSample, endSample }: AudioSampleInterval,
  assertOpen: () => void,
): Promise<StrictAudioCoverage> {
  const frames = endSample - startSample;
  const channels = Array.from({ length: channelCount }, () => new Float32Array(frames));
  const covered: Array<{ start: number; end: number }> = [];
  for await (const sample of sink.samples(startSample / rate, endSample / rate)) {
    try {
      assertOpen();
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
      copySampleIntoWindow(sample, channels, startSample, rate);
      const from = Math.max(start, startSample);
      const to = Math.min(end, endSample);
      if (from < to) {
        const last = covered.at(-1);
        if (last && last.start <= from && from <= last.end) last.end = Math.max(last.end, to);
        else covered.push({ start: from, end: to });
      }
    } finally {
      sample.close();
    }
  }
  assertOpen();
  covered.sort((a, b) => a.start - b.start || a.end - b.end);
  const missing: Array<{
    startSample: number;
    endSample: number;
    reason: 'gap' | 'eof';
  }> = [];
  const addMissing = (start: number, end: number): void => {
    if (start < Math.min(end, eof))
      missing.push({
        startSample: start,
        endSample: Math.min(end, eof),
        reason: 'gap',
      });
    if (Math.max(start, eof) < end)
      missing.push({
        startSample: Math.max(start, eof),
        endSample: end,
        reason: 'eof',
      });
  };
  let cursor = startSample;
  for (const span of covered) {
    if (span.start > cursor) addMissing(cursor, span.start);
    cursor = Math.max(cursor, span.end);
  }
  if (cursor < endSample) addMissing(cursor, endSample);
  const window = { channels, sampleRate: rate, firstSample: startSample };
  return missing.length === 0
    ? { status: 'complete', ...window }
    : { status: 'incomplete', ...window, missing };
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
