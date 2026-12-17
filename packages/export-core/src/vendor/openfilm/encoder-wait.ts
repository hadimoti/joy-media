/*
 * Adapted from OpenFilm (commit da6c2f0, v0.5.7) — plugins/film/lib/encoder-wait.mjs
 *
 * MIT License
 *
 * Copyright (c) 2026 OpenFilm contributors
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

import { nvencBusy } from './prores-encoders.js';

export interface EncoderAliveState {
  at: number;
}

export interface EncoderWaitOptions {
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs?: number | undefined;
  readonly stallMs?: number | undefined;
  readonly alive?: EncoderAliveState | undefined;
}

export interface EncoderStallError extends Error {
  readonly code: 'ENCODER_STALLED';
}

export class RepeatedEncoderStall extends Error {
  readonly code = 'ENCODER_STALLED' as const;
}

/** The input decoder could not deliver the requested source pictures. */
export class FootageDecodeError extends Error {
  readonly code = 'FOOTAGE_DECODE' as const;
}

/**
 * Progress-tied inactivity deadline for an encoder operation (never a total wall-clock limit).
 *
 * When `alive` is provided, the deadline runs from `Math.max(start, alive.at)`: an encoder that
 * continues writing frames is waited for however long its work takes, while one that stops
 * advancing rejects with `code: 'ENCODER_STALLED'`.
 */
export function encoderWait<T>(
  pending: Promise<T> | T,
  opts: EncoderWaitOptions = {},
): Promise<T> {
  const { signal, alive } = opts;
  const timeoutMs = opts.stallMs ?? opts.timeoutMs ?? 60_000;
  return new Promise<T>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const start = Date.now();
    const clear = () => {
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    };
    const abort = () => {
      clear();
      reject(new Error('cancelled'));
    };
    Promise.resolve(pending).then(
      (value) => {
        clear();
        resolve(value);
      },
      (error: unknown) => {
        clear();
        reject(error);
      },
    );
    if (signal?.aborted) {
      abort();
      return;
    }
    signal?.addEventListener('abort', abort, { once: true });
    const check = () => {
      const quiet = alive ? Date.now() - Math.max(start, alive.at) : timeoutMs;
      if (quiet < timeoutMs) {
        timer = setTimeout(check, Math.max(1, timeoutMs - quiet));
        timer.unref?.();
        return;
      }
      clear();
      const stallError = Object.assign(
        new Error(`ffmpeg: encoder stopped responding for ${Math.round(timeoutMs / 1000)} s`),
        { code: 'ENCODER_STALLED' as const },
      );
      reject(stallError);
    };
    timer = setTimeout(check, timeoutMs);
    timer.unref?.();
  });
}

/** Returns true if `value` is an `ENCODER_STALLED` timeout or `RepeatedEncoderStall`. */
export function isEncoderStallError(value: unknown): value is EncoderStallError {
  return (
    value instanceof Error &&
    'code' in value &&
    (value as { readonly code?: unknown }).code === 'ENCODER_STALLED'
  );
}

/**
 * Raw and file encodes share the same failure boundary. A hardware decoder can retry on CPU,
 * while a corrupt packet rejected under `-xerror` on macOS/Windows must not silently hold frames.
 */
export function decodeFailure(
  error: unknown,
  args: readonly string[],
  platform: NodeJS.Platform = process.platform,
): unknown {
  if (
    (platform === 'darwin' || platform === 'win32') &&
    !args.includes('-hwaccel') &&
    error instanceof Error &&
    /(?:error (?:submitting packet to decoder|while decoding stream|during decoding)|corrupt input packet|invalid NAL unit size|packet corrupt)/i.test(
      error.message,
    )
  ) {
    return new FootageDecodeError(error.message, { cause: error });
  }
  return error;
}

/**
 * Both decoders were tried with the same hardware encoder. Preserve the watchdog stall signal
 * as `RepeatedEncoderStall` so callers retry on the next hardware maker or software encoder.
 */
export function graphFailure(
  previous: unknown,
  error: unknown,
  video: readonly string[],
  platform: NodeJS.Platform = process.platform,
): unknown {
  const codec = video.indexOf('-c:v');
  const encoder = codec < 0 ? null : (video[codec + 1] ?? null);
  // Changing the decoder or re-drawing cannot free an exhausted NVENC session.
  if (platform === 'win32' && nvencBusy(encoder, error)) throw error;
  if (!isEncoderStallError(previous) || !isEncoderStallError(error)) return error;
  const ordinaryHevc =
    platform === 'darwin' &&
    encoder === 'hevc_videotoolbox' &&
    !video.some((arg) =>
      ['-alpha_quality', '-require_sw', '-allow_sw', '-require_hw', '-profile:v'].includes(arg),
    );
  const windows = platform === 'win32' && /^(h264|hevc)_(nvenc|qsv|amf)$/.test(encoder ?? '');
  if (!windows && encoder !== 'h264_videotoolbox' && !ordinaryHevc) return error;
  return new RepeatedEncoderStall(error.message, { cause: error });
}

/**
 * Extract the latest reported frame index from FFmpeg stderr (`frame= 123`) or `-progress`
 * (`frame=123`) chunks so callers can keep `alive.at` advancing while frames are produced.
 */
export function parseFfmpegProgressFrame(chunk: string): number | undefined {
  let latest: number | undefined;
  for (const match of chunk.matchAll(/\bframe=\s*(\d+)\b/g)) {
    const parsed = Number.parseInt(match[1] ?? '', 10);
    if (Number.isSafeInteger(parsed) && parsed >= 0) {
      latest = latest === undefined ? parsed : Math.max(latest, parsed);
    }
  }
  return latest;
}
