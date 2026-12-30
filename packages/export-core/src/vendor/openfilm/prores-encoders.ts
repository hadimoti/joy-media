/*
 * Adapted from OpenFilm (commit da6c2f0, v0.5.7) — packages/openfilm/src/encoders.mjs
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

export type ChipCodec = 'h264' | 'hevc' | 'av1' | 'prores';

export type VaapiEncoder = 'h264_vaapi' | 'hevc_vaapi' | 'av1_vaapi';

/** Default Linux DRM render node for VAAPI encoding. */
export const DEFAULT_VAAPI_DEVICE = '/dev/dri/renderD128';

/** Required software-to-VAAPI frame upload filter for Linux VAAPI encoders. */
export const VAAPI_UPLOAD_FILTER = 'format=nv12,hwupload';

export interface VaapiOptionsInput {
  readonly device?: string | undefined;
  readonly baseFilter?: string | undefined;
}

export interface VaapiEncoderArgs {
  readonly encoder: VaapiEncoder;
  readonly device: string;
  readonly inputArgs: readonly string[];
  readonly filter: string;
  readonly video: readonly string[];
}

export interface ProresOptionsInput {
  readonly alpha?: boolean | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly encoder?: 'prores_videotoolbox' | 'prores_ks' | undefined;
}

export interface ProresEncoderArgs {
  readonly encoder: 'prores_videotoolbox' | 'prores_ks';
  readonly video: readonly string[];
  readonly pix: string;
  readonly pixFmt: string;
}

/**
 * Hardware encoder preference order per platform and codec:
 * - macOS: VideoToolbox media engine (including ProRes)
 * - Windows: NVIDIA NVENC -> Intel QSV -> AMD AMF -> Media Foundation
 * - Linux: NVIDIA NVENC -> VAAPI
 */
export const HARDWARE_ENCODERS: Readonly<
  Record<string, Readonly<Partial<Record<ChipCodec, readonly string[]>>>>
> = {
  darwin: {
    h264: ['h264_videotoolbox'],
    hevc: ['hevc_videotoolbox'],
    prores: ['prores_videotoolbox'],
  },
  win32: {
    h264: ['h264_nvenc', 'h264_qsv', 'h264_amf', 'h264_mf'],
    hevc: ['hevc_nvenc', 'hevc_qsv', 'hevc_amf', 'hevc_mf'],
    av1: ['av1_nvenc', 'av1_qsv', 'av1_amf'],
  },
  linux: {
    h264: ['h264_nvenc', 'h264_vaapi'],
    hevc: ['hevc_nvenc', 'hevc_vaapi'],
    av1: ['av1_nvenc', 'av1_vaapi'],
  },
};

/**
 * ProRes 4444 with alpha, or 422 HQ:
 * - macOS (`prores_videotoolbox`): `-c:v prores_videotoolbox -profile:v 4444 -pix_fmt ayuv64le`
 * - Windows / Linux (`prores_ks`): `-c:v prores_ks -profile:v 4 -pix_fmt yuva444p10le -alpha_bits 16 -vendor apl0`
 */
export function proresOptions(options: ProresOptionsInput): ProresEncoderArgs;
export function proresOptions(encoder: string, alpha: boolean): ProresEncoderArgs;
export function proresOptions(
  encoderOrOptions: string | ProresOptionsInput,
  alphaArg?: boolean,
): ProresEncoderArgs {
  let encoder: 'prores_videotoolbox' | 'prores_ks';
  let alpha: boolean;
  if (typeof encoderOrOptions === 'string') {
    encoder = encoderOrOptions === 'prores_videotoolbox' ? 'prores_videotoolbox' : 'prores_ks';
    alpha = Boolean(alphaArg);
  } else {
    alpha = encoderOrOptions.alpha ?? true;
    const platform = encoderOrOptions.platform ?? process.platform;
    encoder =
      encoderOrOptions.encoder ?? (platform === 'darwin' ? 'prores_videotoolbox' : 'prores_ks');
  }

  if (encoder === 'prores_videotoolbox') {
    const pixFmt = alpha ? 'ayuv64le' : 'p210le';
    return {
      encoder,
      video: [
        '-c:v',
        'prores_videotoolbox',
        '-profile:v',
        alpha ? '4444' : 'hq',
        '-pix_fmt',
        pixFmt,
      ],
      pix: alpha ? 'format=bgra' : 'format=p210le',
      pixFmt,
    };
  }

  const pixFmt = alpha ? 'yuva444p10le' : 'yuv422p10le';
  return {
    encoder: 'prores_ks',
    video: [
      '-c:v',
      'prores_ks',
      '-profile:v',
      alpha ? '4' : '3',
      '-pix_fmt',
      pixFmt,
      ...(alpha ? ['-alpha_bits', '16'] : []),
      '-vendor',
      'apl0',
    ],
    pix: alpha ? 'format=yuva444p10le' : 'format=yuv422p10le',
    pixFmt,
  };
}

/**
 * BT.709 color parameters stamped onto frames: encoders that ignore stream-level options
 * inherit primaries, transfer, and matrix directly from the frame metadata.
 */
export const FRAMES_709 = 'setparams=colorspace=bt709:color_primaries=bt709:color_trc=bt709';

/**
 * Mix or resize transparent frames in associated (premultiplied) 16-bit color, then restore
 * straight alpha for the encoder so nearly-transparent pixels never bleed luminous fringes.
 */
export const alphaCompositeFilter = (filters: string): string =>
  `format=gbrap16le,premultiply=inplace=1,${filters},unpremultiply=inplace=1`;

/**
 * ProRes with explicit BT.709 limited-range tags on both frame filtergraph and encoder options.
 */
export function prores709(options: ProresOptionsInput): ProresEncoderArgs;
export function prores709(encoder: string, alpha: boolean): ProresEncoderArgs;
export function prores709(
  encoderOrOptions: string | ProresOptionsInput,
  alphaArg?: boolean,
): ProresEncoderArgs {
  const base =
    typeof encoderOrOptions === 'string'
      ? proresOptions(encoderOrOptions, Boolean(alphaArg))
      : proresOptions(encoderOrOptions);
  return {
    encoder: base.encoder,
    pixFmt: base.pixFmt,
    video: [
      ...base.video,
      '-colorspace',
      'bt709',
      '-color_primaries',
      'bt709',
      '-color_trc',
      'bt709',
      '-color_range',
      'tv',
    ],
    pix:
      base.pix === 'format=bgra'
        ? `${base.pix},${FRAMES_709}`
        : `scale=out_color_matrix=bt709:out_range=tv,${base.pix},${FRAMES_709}`,
  };
}

/**
 * Specific NVENC session-limit / transient VRAM allocation errors that should fall back for the
 * current clip without permanently disabling NVENC for the rest of this launch.
 */
export const TRANSIENT_NVENC_ENCODE =
  /OpenEncodeSessionEx failed: incompatible client key|maximum number of concurrent sessions|out of memory \(10\)|EncodeAPI Internal Error/i;

/** Returns true when `encoder` is an NVENC encoder and `error` matches a transient busy/session failure. */
export function nvencBusy(encoder: string | null | undefined, error: unknown): boolean {
  return (
    Boolean(encoder?.endsWith('_nvenc')) &&
    TRANSIENT_NVENC_ENCODE.test(error instanceof Error ? error.message : String(error ?? ''))
  );
}

/**
 * With only a D3D11 decoder device on Windows, FFmpeg can hand the integrated GPU to NVENC.
 * Initialize a dedicated CUDA device once so NVENC targets NVIDIA while D3D11 keeps decoding.
 */
export function nvencDevice(
  args: readonly string[],
  encoder?: string | null,
  platform: NodeJS.Platform = process.platform,
): string[] {
  if (platform !== 'win32') return [];
  const decode = args.indexOf('-hwaccel');
  if (decode < 0 || args[decode + 1] !== 'd3d11va' || args.includes('cuda')) return [];
  let resolved = encoder;
  if (resolved === undefined) {
    const codec = args.lastIndexOf('-c:v');
    resolved = codec < 0 ? null : (args[codec + 1] ?? null);
  }
  return resolved?.endsWith('_nvenc') ? ['-init_hw_device', 'cuda=dedicated'] : [];
}

/**
 * Linux VAAPI encoders require an explicit DRM render node (`-vaapi_device`) before inputs.
 * Returns `['-vaapi_device', device]` on Linux when `encoder` is a `*_vaapi` encoder and
 * `-vaapi_device` is not already present in `args`.
 */
export function vaapiDevice(
  args: readonly string[],
  encoder?: string | null,
  platform: NodeJS.Platform = process.platform,
  device: string = DEFAULT_VAAPI_DEVICE,
): string[] {
  if (platform !== 'linux') return [];
  if (args.includes('-vaapi_device')) return [];
  let resolved = encoder;
  if (resolved === undefined) {
    const codec = args.lastIndexOf('-c:v');
    resolved = codec < 0 ? null : (args[codec + 1] ?? null);
  }
  if (!resolved?.endsWith('_vaapi')) return [];
  const resolvedDevice = device.trim() || DEFAULT_VAAPI_DEVICE;
  if (resolvedDevice.includes('\0')) {
    throw new RangeError('VAAPI device path must not contain null bytes.');
  }
  return ['-vaapi_device', resolvedDevice];
}

/**
 * Return the FFmpeg `-vf` filtergraph with `format=nv12,hwupload` wired in for Linux VAAPI
 * encoders (avoiding duplicate `hwupload` stages). Non-VAAPI or non-Linux calls return
 * `baseFilter` unchanged.
 */
export function vaapiVideoFilter(
  baseFilter: string | undefined,
  encoder?: string | null,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (platform !== 'linux' || !encoder?.endsWith('_vaapi')) return baseFilter;
  const trimmed = baseFilter?.trim().replace(/,+$/, '');
  if (!trimmed) return VAAPI_UPLOAD_FILTER;
  if (/\bhwupload\b/.test(trimmed)) return trimmed;
  return `${trimmed},${VAAPI_UPLOAD_FILTER}`;
}

/**
 * Build complete Linux VAAPI device, upload filter, and codec arguments so callers never emit
 * broken `h264_vaapi` / `hevc_vaapi` / `av1_vaapi` FFmpeg invocations.
 */
export function vaapiOptions(
  encoder: VaapiEncoder,
  options: VaapiOptionsInput = {},
): VaapiEncoderArgs {
  const device = options.device?.trim() || DEFAULT_VAAPI_DEVICE;
  if (device.includes('\0')) {
    throw new RangeError('VAAPI device path must not contain null bytes.');
  }
  const filter = vaapiVideoFilter(options.baseFilter, encoder, 'linux') ?? VAAPI_UPLOAD_FILTER;
  return {
    encoder,
    device,
    inputArgs: ['-vaapi_device', device],
    filter,
    video: ['-c:v', encoder],
  };
}

/**
 * Deterministic hardware encoder fallback chain per platform:
 * - Windows: `nvenc` -> `qsv` -> `amf` -> software (`libx264` / `libx265`)
 * - macOS: `videotoolbox` -> software
 * - Linux: `nvenc` -> `vaapi` -> software
 */
export function resolveNvencFallbackChain(
  codec: 'h264' | 'hevc' = 'h264',
  platform: NodeJS.Platform = process.platform,
  availableEncoders?: ReadonlySet<string>,
): readonly string[] {
  const software = codec === 'hevc' ? 'libx265' : 'libx264';
  const hardware: readonly string[] =
    platform === 'win32'
      ? [`${codec}_nvenc`, `${codec}_qsv`, `${codec}_amf`]
      : platform === 'darwin'
        ? [`${codec}_videotoolbox`]
        : [`${codec}_nvenc`, `${codec}_vaapi`];
  const filteredHardware =
    availableEncoders === undefined
      ? hardware
      : hardware.filter((name) => availableEncoders.has(name));
  return [...filteredHardware, software];
}

/**
 * Maximum concurrent NVENC ffmpeg encodes across this Node process. Consumer NVIDIA drivers
 * cap concurrent NVENC sessions (5 on older drivers, 8 on 551+).
 */
export const NVENC_LIMIT = 5;
let nvencActive = 0;
const nvencWaiters: Array<{
  readonly sessions: number;
  readonly limit: number;
  readonly grant: () => void;
}> = [];

function wakeNvencWaiters(): void {
  while (nvencWaiters.length > 0) {
    const next = nvencWaiters[0];
    if (!next || nvencActive + next.sessions > next.limit) return;
    nvencWaiters.shift();
    nvencActive += next.sessions;
    next.grant();
  }
}

function nvencSessions(encoder: string | readonly string[] | null | undefined): number {
  if (!Array.isArray(encoder)) {
    return typeof encoder === 'string' && encoder.endsWith('_nvenc') ? 1 : 0;
  }
  return encoder.filter(
    (name: string, index: number) =>
      (index === 0 || encoder[index - 1] === '-c:v') && name.endsWith('_nvenc'),
  ).length;
}

/**
 * Acquire process-wide NVENC session slots in FIFO order and return a release callback.
 * Non-NVENC encoders return a no-op immediately.
 */
export async function acquireNvencSlot(
  encoder: string | readonly string[] | null | undefined,
  signal?: AbortSignal,
  limit = NVENC_LIMIT,
): Promise<() => void> {
  const sessions = nvencSessions(encoder);
  if (sessions === 0) return () => undefined;
  if (signal?.aborted) throw new Error('cancelled');
  if (sessions > limit) {
    throw new Error('ffmpeg: too many NVENC outputs for the session limit');
  }
  if (nvencWaiters.length > 0 || nvencActive + sessions > limit) {
    await new Promise<void>((resolve, reject) => {
      const waiter = {
        sessions,
        limit,
        grant() {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        },
      };
      const onAbort = () => {
        const idx = nvencWaiters.indexOf(waiter);
        if (idx >= 0) nvencWaiters.splice(idx, 1);
        reject(new Error('cancelled'));
        wakeNvencWaiters();
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      nvencWaiters.push(waiter);
    });
  } else {
    nvencActive += sessions;
  }
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    nvencActive -= sessions;
    wakeNvencWaiters();
  };
  if (signal?.aborted) {
    release();
    throw new Error('cancelled');
  }
  return release;
}

/** Run `work` while holding process-wide NVENC session slots. */
export async function withNvencSlot<T>(
  encoder: string | readonly string[] | null | undefined,
  work: () => Promise<T>,
  signal?: AbortSignal,
  limit = NVENC_LIMIT,
): Promise<T> {
  const release = await acquireNvencSlot(encoder, signal, limit);
  try {
    if (signal?.aborted && nvencSessions(encoder) > 0) throw new Error('cancelled');
    return await work();
  } finally {
    release();
  }
}
