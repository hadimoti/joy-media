import {
  UrlSource,
  type Source,
  ALL_FORMATS,
  BlobSource,
  EncodedPacketSink,
  Input,
  VideoSampleSink,
  type VideoSample,
} from 'mediabunny';
import type { DecodedFrame } from '@joy-media/playback-engine';
import {
  abortable,
  abortIfCancelled,
  frameTimesOf,
  frameTimingOf,
  timestampToleranceUs,
  type SeekFrameTiming,
} from './export-seek-target.js';
import {
  createSequentialFrameCursor,
  type CursorFrame,
  type SequentialFrameCursor,
} from './sequential-frame-cursor.js';
import { runExportPreloadStage } from './export-preload.js';

/**
 * Source frames for an export, decoded forward-only instead of by seeking a video element.
 *
 * `frameAt` answers with the frame on screen at a source time. It resolves `undefined` when this
 * clip should be served another way (the source times jump around too much, the decoder failed or
 * stalled), and the caller then falls back to seeking a video element for that clip. It rejects
 * with an AbortError when `signal` aborts, after stopping the decoder.
 */
export interface ExportFrameSource {
  frameAt(
    sourceUs: number,
    requestToken: number,
    signal?: AbortSignal,
  ): Promise<DecodedFrame | undefined>;
  /** Width and height of the frames, after rotation, once the first one has been served. */
  readonly size: () => { readonly width: number; readonly height: number };
  /** Frame timing for the seek fallback, so a clip that hands over to seeking aims the same way. */
  readonly seekTiming: SeekFrameTiming | undefined;
  /** Frees the decoder of a clip that has ended; a later request reopens it. */
  release(): void;
  close(): void;
}

export interface OpenExportFrameSourceOptions {
  /**
   * The longest one frame may take to decode before the clip is handed back to the seeking path.
   * The seeking path gives each seek the same 15 seconds (`EXPORT_PRELOAD_TIMEOUT_MS`).
   */
  readonly decodeTimeoutMs?: number;
  /** Stops the one-off scan of the stored frame times when the export is cancelled. */
  readonly signal?: AbortSignal;
}

/** Compressed bytes the Blob reader keeps in memory; the clip itself is already held as a Blob. */
const SOURCE_CACHE_BYTES = 16 * 1024 * 1024;
/** A transition makes the incoming clip snap back once; a clip that jumps more often is seeked. */
const MAX_RESTARTS = 16;
/** Past this gap, jumping to the nearest keyframe is cheaper than decoding every frame between. */
const MAX_FORWARD_GAP_US = 8_000_000;
const DEFAULT_DECODE_TIMEOUT_MS = 15_000;

interface DecodedSample extends CursorFrame {
  readonly sample: VideoSample;
}

const decodeTimedOut = Symbol('decode timed out');

/** Inspect only explicit video transfer metadata; absent or unreadable metadata remains unknown. */
export async function explicitHdrTransfer(
  blob: Blob | Source,
  signal: AbortSignal,
): Promise<'pq' | 'hlg' | undefined> {
  const input = new Input({
    formats: ALL_FORMATS,
    source:
      blob instanceof Blob ? new BlobSource(blob, { maxCacheSize: SOURCE_CACHE_BYTES }) : blob,
  });
  try {
    abortIfCancelled(signal);
    const track = await abortable(input.getPrimaryVideoTrack(), signal);
    if (track === null) return undefined;
    const config = await abortable(track.getDecoderConfig(), signal);
    // Chromium reports PQ/HLG even when the bundled DOM typings omit them.
    const transfer: unknown = config?.colorSpace?.transfer;
    return transfer === 'pq' || transfer === 'hlg' ? transfer : undefined;
  } catch (error) {
    abortIfCancelled(signal);
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    return undefined;
  } finally {
    input.dispose();
  }
}

/**
 * Use a ranged URL source when the server proves it supports byte ranges. URLs without that
 * guarantee keep the existing Blob path, including blob: and data: URLs.
 */
export async function openExportSourceFromUrl(
  sourceUrl: string,
  signal: AbortSignal,
): Promise<Source | undefined> {
  if (signal.aborted) abortIfCancelled(signal);
  let source: Source | undefined;
  if (/^(joy-media-app|joy-asset|https?):/i.test(sourceUrl)) {
    try {
      const probe = await fetch(sourceUrl, {
        headers: { Range: 'bytes=0-0' },
        signal,
      });
      const supportsRanges = probe.status === 206 && probe.headers.get('Content-Range') !== null;
      try {
        await probe.body?.cancel();
      } catch {
        // The probe body is intentionally discarded; cancel errors do not change source choice.
      }
      abortIfCancelled(signal);
      if (supportsRanges) {
        source = new UrlSource(sourceUrl, { requestInit: {}, maxCacheSize: SOURCE_CACHE_BYTES });
      }
    } catch (error) {
      abortIfCancelled(signal);
      if (error instanceof DOMException && error.name === 'AbortError') throw error;
      // A failed probe keeps the previous full-response path.
    }
  }
  if (source !== undefined) return source;

  try {
    const response = await fetch(sourceUrl, { signal });
    if (!response.ok) {
      abortIfCancelled(signal);
      return undefined;
    }
    return new BlobSource(await response.blob(), { maxCacheSize: SOURCE_CACHE_BYTES });
  } catch (error) {
    abortIfCancelled(signal);
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    return undefined;
  }
}

/** One export checks each verified original only once before any video decode path. */
export function createSdrSourceChecker(): (url: string, signal: AbortSignal) => Promise<void> {
  const checked = new Set<string>();
  return async (url, signal) => {
    abortIfCancelled(signal);
    if (checked.has(url)) return;
    const source = await openExportSourceFromUrl(url, signal);
    if (source === undefined) {
      checked.add(url);
      return;
    }
    const transfer = await explicitHdrTransfer(source, signal);
    if (transfer !== undefined)
      throw new Error(
        `This ${transfer.toUpperCase()} video cannot preserve HDR in the SDR BT.709 export. HDR conversion is not supported.`,
      );
    checked.add(url);
  };
}

/** Open a forward source with bounded fallback; dispose a late successful open. */
export async function openForwardExportFrameSource(
  sourceUrl: string,
  assetId: string,
  signal: AbortSignal,
): Promise<ExportFrameSource | undefined> {
  let opening: Promise<ExportFrameSource | undefined> | undefined;
  try {
    return await runExportPreloadStage(
      'loading detached video',
      (stageSignal) => {
        opening = (async () => {
          const source = await openExportSourceFromUrl(sourceUrl, stageSignal);
          return source === undefined
            ? undefined
            : openExportFrameSource(source, assetId, { signal: stageSignal });
        })();
        return opening;
      },
      signal,
    );
  } catch (error) {
    void opening?.then(
      (late) => late?.close(),
      () => undefined,
    );
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    return undefined;
  }
}

/**
 * Opens `blob` for forward decoding, or resolves `undefined` when it cannot: no video track, a
 * codec this browser cannot decode, or any failure while opening. The export then keeps using
 * the seeking path, so a clip that worked before still works.
 */
export async function openExportFrameSource(
  blobOrSource: Blob | Source,
  assetId: string,
  options: OpenExportFrameSourceOptions = {},
): Promise<ExportFrameSource | undefined> {
  const signal = options.signal;
  // A cancelled export never gets a source back, even on a browser that cannot decode.
  if (signal !== undefined) abortIfCancelled(signal);
  if (typeof document === 'undefined' || typeof VideoDecoder === 'undefined') return undefined;
  const decodeTimeoutMs = options.decodeTimeoutMs ?? DEFAULT_DECODE_TIMEOUT_MS;
  const input = new Input({
    formats: ALL_FORMATS,
    source:
      blobOrSource instanceof Blob
        ? new BlobSource(blobOrSource, { maxCacheSize: SOURCE_CACHE_BYTES })
        : blobOrSource,
  });
  try {
    const track = signal
      ? await abortable(input.getPrimaryVideoTrack(), signal)
      : await input.getPrimaryVideoTrack();
    const decodable =
      track === null
        ? false
        : signal
          ? await abortable(track.canDecode(), signal)
          : await track.canDecode();
    if (track === null || !decodable) {
      input.dispose();
      if (signal !== undefined) abortIfCancelled(signal);
      return undefined;
    }
    // The container's own timestamp resolution decides how much rounding to forgive (see
    // timestampToleranceUs): 500 us for WebM and Matroska, about 33 us for the C7 MP4. A track that
    // cannot report it keeps the exact lookup, so the forward decoder still works for it.
    const resolutionRead = track.getTimeResolution().catch(() => 0);
    const timeResolution = signal ? await abortable(resolutionRead, signal) : await resolutionRead;
    const lookupToleranceUs = timestampToleranceUs(timeResolution);
    // The same timing the seek fallback uses, so a clip that hands over to seeking aims at the same
    // frames (App.tsx reads it from here instead of fetching the clip again). The stored frame
    // times are the ones the lookup compares, so the seek picks the frame the lookup picks.
    const timing = await frameTimingOf(track, lookupToleranceUs, signal);
    const storedFrameUs =
      timing === undefined
        ? undefined
        : await frameTimesOf(
            () =>
              new EncodedPacketSink(track).packets(undefined, undefined, { metadataOnly: true }),
            timeResolution,
            signal,
          );
    // Cancelled while the timing was read: throw, and the catch below releases the input.
    if (signal !== undefined) abortIfCancelled(signal);
    // The forward lookup and the seek fallback must pick the same frame, so a clip is decoded
    // forward only with its stored frame times in hand. Without them it stays on the seeking path,
    // where every seek uses the same nominal frames throughout.
    if (timing === undefined || storedFrameUs === undefined) {
      input.dispose();
      return undefined;
    }
    const seekTiming: SeekFrameTiming = { ...timing, storedFrameUs };
    const sink = new VideoSampleSink(track);
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d');
    if (context === null) {
      input.dispose();
      return undefined;
    }
    let closed = false;
    let failed = false;
    const cursor: SequentialFrameCursor<DecodedSample> = createSequentialFrameCursor(
      (startUs): AsyncIterator<DecodedSample> => {
        const samples = sink.samples(startUs / 1_000_000);
        return {
          next: async () => {
            const result = await samples.next();
            if (result.done === true) return { done: true, value: undefined };
            const sample = result.value;
            return {
              done: false,
              value: {
                sample,
                timestampUs: sample.microsecondTimestamp,
                close: () => sample.close(),
              },
            };
          },
          return: async () => {
            await samples.return(undefined);
            return { done: true, value: undefined };
          },
        };
      },
      {
        maxRestarts: MAX_RESTARTS,
        maxForwardGapUs: MAX_FORWARD_GAP_US,
        lookupToleranceUs,
      },
    );
    const close = () => {
      if (closed) return;
      closed = true;
      cursor.close();
      input.dispose();
      canvas.width = 0;
      canvas.height = 0;
    };
    const decode = async (
      sourceUs: number,
      requestToken: number,
    ): Promise<DecodedFrame | undefined> => {
      const frame = await cursor.frameAt(sourceUs);
      if (frame === undefined) return undefined;
      const width = Math.max(1, Math.round(frame.sample.displayWidth));
      const height = Math.max(1, Math.round(frame.sample.displayHeight));
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
      }
      // A transparent frame must not show the previous one through it.
      context.clearRect(0, 0, width, height);
      frame.sample.draw(context, 0, 0, width, height);
      return {
        assetId,
        sourceTimeUs: sourceUs,
        token: `html-media:${requestToken}`,
        bitmap: context.getImageData(0, 0, width, height),
      };
    };
    return {
      async frameAt(sourceUs, requestToken, signal) {
        // A function, so TypeScript does not narrow `aborted` to false after the first check.
        const isCancelled = () => signal?.aborted === true;
        if (isCancelled()) {
          close();
          throw new DOMException('Export cancelled', 'AbortError');
        }
        if (failed) return undefined;
        const decoding = decode(sourceUs, requestToken);
        let onAbort: (() => void) | undefined;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const interrupted = new Promise<typeof decodeTimedOut | 'aborted'>((resolve) => {
          timer = setTimeout(() => resolve(decodeTimedOut), decodeTimeoutMs);
          onAbort = () => resolve('aborted');
          signal?.addEventListener('abort', onAbort, { once: true });
        });
        try {
          const outcome = await Promise.race([decoding, interrupted]);
          // A frame that arrived just as the export was cancelled is not returned: the cancel wins.
          if (outcome === 'aborted' || isCancelled()) {
            // The decoder may be stuck mid-frame, so stop it now instead of waiting for cleanup.
            close();
            void decoding.catch(() => undefined);
            throw new DOMException('Export cancelled', 'AbortError');
          }
          if (outcome === decodeTimedOut) {
            failed = true;
            close();
            void decoding.catch(() => undefined);
            console.warn(
              `Export: decoding ${assetId} stalled for ${decodeTimeoutMs} ms; seeking a video element instead.`,
            );
            return undefined;
          }
          return outcome;
        } catch (error) {
          if (isCancelled()) {
            close();
            throw new DOMException('Export cancelled', 'AbortError');
          }
          if (error instanceof DOMException && error.name === 'AbortError') throw error;
          // The decoder can fail after it opened (a stream WebCodecs rejects half way, a codec
          // `canDecode` promised but the hardware refused). The export carries on by seeking.
          if (!closed) {
            failed = true;
            console.warn(
              `Export: forward decoding of ${assetId} failed; seeking a video element instead.`,
              error,
            );
          }
          return undefined;
        } finally {
          clearTimeout(timer);
          if (onAbort !== undefined) signal?.removeEventListener('abort', onAbort);
        }
      },
      seekTiming,
      size: () => ({ width: canvas.width, height: canvas.height }),
      release: () => cursor.release(),
      close,
    };
  } catch (error) {
    input.dispose();
    // A cancelled export must not carry on with a source it no longer needs, whatever the error.
    if (signal !== undefined) abortIfCancelled(signal);
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    return undefined;
  }
}
