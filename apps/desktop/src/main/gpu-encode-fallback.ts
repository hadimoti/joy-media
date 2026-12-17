/**
 * Crash-triggered, per-launch fallback for the Media Foundation video encoder.
 *
 * On an NVIDIA RTX 50-series host with driver 617.42, the GPU process fast-fails with
 * STATUS_STACK_BUFFER_OVERRUN (0xC0000409) during media setup, and WebGL is lost for the session.
 * Measured on the packaged build: turning off the Media Foundation video encoder feature stops the
 * crash, while turning off the video decoder or stubbing the encode-support probe does not. Hardware
 * encoding is unchanged for every launch that does not crash. The fallback applies only to a
 * relaunch that follows a crash, and nothing is persisted. A relaunched session that crashes again
 * is not relaunched again. GPU sandboxing is never touched.
 */

/** Relaunch argument that marks the session as the fallback session. */
export const GPU_ENCODE_FALLBACK_ARGUMENT = '--joy-media-gpu-encode-fallback';

/** Chromium feature that turns off the Media Foundation video encoder. */
export const GPU_ENCODE_FALLBACK_FEATURE = 'MediaFoundationVideoEncodeAccelerator';

/** Exit code of a GPU process fast-fail (0xC0000409), as Electron reports it on Windows. */
export const GPU_FAST_FAIL_EXIT_CODE = -1073740791;

export interface GpuChildProcessGone {
  readonly type: string;
  readonly reason: string;
  readonly exitCode: number;
}

export interface GpuEncodeFallbackHost {
  readonly commandLine: { appendSwitch(name: string, value?: string): void };
  shutdown(): Promise<void>;
  isQuitting(): boolean;
  quit(): void;
  relaunch(options: { readonly args: string[] }): void;
  exit(code: number): void;
  onChildProcessGone(listener: (details: GpuChildProcessGone) => void): void;
  log(message: string): void;
}

export function isGpuFastFail(details: GpuChildProcessGone): boolean {
  return details.type === 'GPU' && details.exitCode === GPU_FAST_FAIL_EXIT_CODE;
}

export function isFallbackSession(argv: readonly string[]): boolean {
  return argv.includes(GPU_ENCODE_FALLBACK_ARGUMENT);
}

/** A crash relaunches once. A session that is already the fallback never relaunches again. */
export function shouldRelaunchForGpuEncodeFallback(
  details: GpuChildProcessGone,
  argv: readonly string[],
): boolean {
  return isGpuFastFail(details) && !isFallbackSession(argv);
}

/** Applies the feature switch, and only to a fallback session. Returns whether it applied. */
export function applyGpuEncodeFallback(
  commandLine: GpuEncodeFallbackHost['commandLine'],
  argv: readonly string[],
): boolean {
  if (!isFallbackSession(argv)) return false;
  commandLine.appendSwitch('disable-features', GPU_ENCODE_FALLBACK_FEATURE);
  return true;
}

/**
 * Call before the app is ready, because Chromium reads switches at startup. Wires the crash
 * relaunch to the GPU child-process event.
 */
export function installGpuEncodeFallback(
  host: GpuEncodeFallbackHost,
  argv: readonly string[],
): void {
  applyGpuEncodeFallback(host.commandLine, argv);
  let restarting = false;
  host.onChildProcessGone((details) => {
    if (!shouldRelaunchForGpuEncodeFallback(details, argv)) {
      if (isGpuFastFail(details) && isFallbackSession(argv))
        host.log('GPU fast-fail in the encode-fallback session; not relaunching again.');
      return;
    }
    if (restarting || host.isQuitting()) return;
    restarting = true;
    host.log(
      'GPU process fast-failed during media setup; relaunching once with the Media Foundation video encoder off.',
    );
    void host.shutdown().then(
      () => {
        if (host.isQuitting()) return;
        host.relaunch({ args: [...argv.slice(1), GPU_ENCODE_FALLBACK_ARGUMENT] });
        host.exit(0);
      },
      (error: unknown) => {
        host.log(`GPU fallback shutdown failed; not relaunching: ${String(error)}`);
        if (!host.isQuitting()) host.quit();
      },
    );
  });
}

/**
 * Deterministic Windows/cross-platform FFmpeg H.264 hardware encoder fallback chain:
 * `h264_nvenc` -> `h264_qsv` -> `h264_amf` -> `libx264`.
 */
export const DESKTOP_HARDWARE_ENCODER_CHAIN: readonly string[] = [
  'h264_nvenc',
  'h264_qsv',
  'h264_amf',
  'libx264',
];

const TRANSIENT_NVENC_ERROR_RE =
  /OpenEncodeSessionEx failed: incompatible client key|maximum number of concurrent sessions|out of memory \(10\)|EncodeAPI Internal Error/i;

const NON_RETRYABLE_ENCODE_ERROR_RE =
  /no space left on device|permission denied|input\/output error|error writing|invalid data found|enospc/i;

const HARDWARE_STARTUP_FAILURE_RE =
  /Unknown encoder|Cannot load (?:nvcuda|libcuda|nvEncodeAPI|libnvidia-encode)|No (?:NVENC capable|capable) devices found|Driver does not support|Cannot init CUDA|CUDA_ERROR_NO_DEVICE|Error creating a MFX session|CreateComponent.*AMF|amf.*failed/i;

export type DesktopEncoderFallbackReason =
  | 'nvenc-busy'
  | 'encoder-stalled'
  | 'hardware-unavailable';

export interface DesktopEncoderFallbackRecord {
  readonly from: string;
  readonly to: string;
  readonly reason: DesktopEncoderFallbackReason;
  readonly detail: string;
}

export interface DesktopEncoderAliveState {
  at: number;
}

export interface DesktopEncoderWaitOptions {
  readonly signal?: AbortSignal | undefined;
  readonly stallMs?: number | undefined;
  readonly alive?: DesktopEncoderAliveState | undefined;
}

/** Detect transient NVENC session exhaustion / VRAM errors on an NVENC encoder. */
export function isDesktopNvencBusy(encoder: string | null | undefined, error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return Boolean(encoder?.endsWith('_nvenc')) && TRANSIENT_NVENC_ERROR_RE.test(message);
}

/** Detect progress-watchdog stall errors (`ENCODER_STALLED`). */
export function isDesktopEncoderStall(error: unknown): boolean {
  return (
    error instanceof Error &&
    'code' in error &&
    (error as { readonly code?: unknown }).code === 'ENCODER_STALLED'
  );
}

/**
 * Progress-tied inactivity deadline for Desktop FFmpeg encodes (ported from OpenFilm encoderWait).
 * Advances the deadline whenever `alive.at` is updated by frame progress; rejects with
 * `code: 'ENCODER_STALLED'` when the encoder stops producing frames.
 */
export function desktopEncoderWait<T>(
  pending: Promise<T> | T,
  opts: DesktopEncoderWaitOptions = {},
): Promise<T> {
  const { signal, alive } = opts;
  const timeoutMs = opts.stallMs ?? 45_000;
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
      reject(
        Object.assign(
          new Error(`ffmpeg: encoder stopped responding for ${Math.round(timeoutMs / 1000)} s`),
          { code: 'ENCODER_STALLED' as const },
        ),
      );
    };
    timer = setTimeout(check, timeoutMs);
    timer.unref?.();
  });
}

function classifyHardwareFallbackReason(
  encoder: string,
  error: unknown,
): DesktopEncoderFallbackReason | undefined {
  const message = error instanceof Error ? error.message : String(error ?? '');
  if (NON_RETRYABLE_ENCODE_ERROR_RE.test(message)) return undefined;
  if (isDesktopEncoderStall(error)) return 'encoder-stalled';
  if (isDesktopNvencBusy(encoder, error)) return 'nvenc-busy';
  if (HARDWARE_STARTUP_FAILURE_RE.test(message)) return 'hardware-unavailable';
  return undefined;
}

/**
 * Execute an FFmpeg hardware encode across the deterministic fallback chain
 * (`h264_nvenc` -> `h264_qsv` -> `h264_amf` -> `libx264`), guarding each attempt with
 * `desktopEncoderWait` and falling back automatically on `ENCODER_STALLED`, `nvencBusy`,
 * or unavailable hardware encoders while never retrying cancellation or disk/permission errors.
 */
export async function runDesktopEncodeWithFallback<T>(
  attempt: (encoder: string, alive: DesktopEncoderAliveState, signal?: AbortSignal) => Promise<T>,
  options: {
    readonly candidates?: readonly string[] | undefined;
    readonly stallMs?: number | undefined;
    readonly signal?: AbortSignal | undefined;
    readonly onFallback?: ((record: DesktopEncoderFallbackRecord) => void) | undefined;
  } = {},
): Promise<{
  readonly value: T;
  readonly encoder: string;
  readonly fallbacks: readonly DesktopEncoderFallbackRecord[];
}> {
  const candidates =
    options.candidates && options.candidates.length > 0
      ? options.candidates
      : DESKTOP_HARDWARE_ENCODER_CHAIN;
  const fallbacks: DesktopEncoderFallbackRecord[] = [];

  for (let i = 0; i < candidates.length; i++) {
    const encoder = candidates[i]!;
    if (options.signal?.aborted) throw new Error('cancelled');
    const alive: DesktopEncoderAliveState = { at: Date.now() };
    try {
      const value = await desktopEncoderWait(attempt(encoder, alive, options.signal), {
        signal: options.signal,
        stallMs: options.stallMs,
        alive,
      });
      return { value, encoder, fallbacks };
    } catch (error) {
      if (options.signal?.aborted || i === candidates.length - 1) throw error;
      const reason = classifyHardwareFallbackReason(encoder, error);
      if (reason === undefined) throw error;
      const next = candidates[i + 1]!;
      const record: DesktopEncoderFallbackRecord = {
        from: encoder,
        to: next,
        reason,
        detail: error instanceof Error ? error.message : String(error),
      };
      fallbacks.push(record);
      options.onFallback?.(record);
    }
  }
  throw new Error('No encoder candidates were provided.');
}
