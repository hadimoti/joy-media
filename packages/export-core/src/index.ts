import { spawn, spawnSync } from 'node:child_process';
import { closeSync, existsSync, fstatSync, lstatSync, openSync, renameSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { exportFrameRate, validateH264ExportDimensions } from '@joy-media/job-protocol';
import {
  encoderWait,
  isEncoderStallError,
  parseFfmpegProgressFrame,
  RepeatedEncoderStall,
} from './vendor/openfilm/encoder-wait.js';
import { nvencBusy, resolveNvencFallbackChain } from './vendor/openfilm/prores-encoders.js';

/** CRF 16 with slow is near-transparent for 1080p delivery; yuv420p keeps broad H.264 compatibility. */
export const EXPORT_FINAL_ENCODE = Object.freeze({
  crf: 16,
  preset: 'slow',
  audioBitrate: '256k',
});

export type DeliveryVideoCodec = 'h264' | 'hevc' | 'vp9';
export type H264EncoderBackend = 'software' | 'nvenc' | 'qsv' | 'amf';
// Conservative VP9 constant-quality setting; this is not equivalent to x264 CRF.
const VP9_CONSTANT_QUALITY_CRF = 16;

function h264EncoderFfmpegName(backend: H264EncoderBackend): string {
  switch (backend) {
    case 'nvenc':
      return 'h264_nvenc';
    case 'qsv':
      return 'h264_qsv';
    case 'amf':
      return 'h264_amf';
    default:
      return 'libx264';
  }
}

function finalEncodeArgs(
  videoBitrate?: number,
  videoCodec: DeliveryVideoCodec = 'h264',
  h264Encoder: H264EncoderBackend = 'software',
  crf?: number,
): string[] {
  const bitrateIsValid =
    typeof videoBitrate === 'number' &&
    Number.isSafeInteger(videoBitrate) &&
    videoBitrate > 0 &&
    videoBitrate <= 300_000_000;
  const crfIsValid = typeof crf === 'number' && Number.isFinite(crf) && crf >= 0 && crf <= 51;
  const resolvedCrf = crfIsValid ? Math.round(crf) : undefined;
  if (videoCodec === 'h264' && h264Encoder === 'nvenc')
    return [
      '-c:v',
      'h264_nvenc',
      '-preset',
      'p6',
      '-rc',
      'vbr',
      ...(bitrateIsValid
        ? ['-b:v', String(videoBitrate)]
        : ['-b:v', '0', '-cq', String(resolvedCrf ?? 16)]),
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-b:a',
      EXPORT_FINAL_ENCODE.audioBitrate,
    ];
  if (videoCodec === 'h264' && h264Encoder === 'qsv')
    return [
      '-c:v',
      'h264_qsv',
      '-preset',
      'medium',
      ...(bitrateIsValid
        ? ['-b:v', String(videoBitrate)]
        : ['-global_quality', String(resolvedCrf ?? 18)]),
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-b:a',
      EXPORT_FINAL_ENCODE.audioBitrate,
    ];
  if (videoCodec === 'h264' && h264Encoder === 'amf')
    return [
      '-c:v',
      'h264_amf',
      '-quality',
      'quality',
      '-rc',
      'qvbr',
      ...(bitrateIsValid
        ? ['-b:v', String(videoBitrate)]
        : ['-qvbr_quality_level', String(resolvedCrf ?? 18)]),
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-b:a',
      EXPORT_FINAL_ENCODE.audioBitrate,
    ];
  return [
    '-c:v',
    videoCodec === 'hevc' ? 'libx265' : videoCodec === 'vp9' ? 'libvpx-vp9' : 'libx264',
    ...(videoCodec === 'hevc'
      ? [
          '-tag:v',
          'hvc1',
          '-profile:v',
          'main',
          '-x265-params',
          'pools=1:frame-threads=1:log-level=error',
        ]
      : []),
    ...(videoCodec === 'vp9' ? ['-tag:v', 'vp09', '-profile:v', '0'] : []),
    ...(bitrateIsValid
      ? ['-b:v', String(videoBitrate)]
      : [
          ...(videoCodec === 'vp9' ? ['-b:v', '0'] : []),
          '-crf',
          String(
            resolvedCrf ??
              (videoCodec === 'vp9' ? VP9_CONSTANT_QUALITY_CRF : EXPORT_FINAL_ENCODE.crf),
          ),
        ]),
    ...(videoCodec === 'vp9'
      ? ['-deadline', 'good', '-cpu-used', '2']
      : ['-preset', EXPORT_FINAL_ENCODE.preset]),
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    '-b:a',
    EXPORT_FINAL_ENCODE.audioBitrate,
  ];
}

export function browserRemuxArgs(
  inputPath: string,
  outputPath: string,
  frameRate: number,
  frameCount: number | undefined,
  hasBt709LimitedRange: boolean,
  videoBitrate?: number,
  audioNormalization?: 'ebu-r128',
  audioSampleRate = 48_000,
  videoCodec: DeliveryVideoCodec = 'h264',
  h264Encoder: H264EncoderBackend = 'software',
  frameRateRational?: { readonly num: number; readonly den: number },
  crf?: number,
): readonly string[] {
  const rate =
    frameRateRational === undefined ? undefined : exportFrameRate(frameRateRational, frameRate);
  const rateExpr = rate === undefined ? String(frameRate) : `${rate.num}/${rate.den}`;
  // EBU R128 programme target; AAC encoding may shift the final true peak.
  const loudnessFilter = `loudnorm=I=-23:TP=-1:LRA=7,aresample=${audioSampleRate}`;
  const normalizeTimeline =
    frameCount === undefined
      ? []
      : [
          '-vf',
          // Keep the authored cadence and clone a missing terminal frame before applying the exact frame count.
          `setpts=N/(${rateExpr}*TB),tpad=stop_mode=clone:stop=-1`,
          '-af',
          audioNormalization === 'ebu-r128'
            ? `asetpts=PTS-STARTPTS,atrim=duration=${(frameCount / frameRate).toFixed(6)},${loudnessFilter},apad`
            : 'asetpts=PTS-STARTPTS,apad',
          '-frames:v',
          String(frameCount),
          '-t',
          (frameCount / frameRate).toFixed(6),
        ];
  return [
    '-y',
    // Bound the staged software re-encode while the editor still owns export resources.
    '-filter_threads',
    '1',
    '-threads:v',
    '4',
    '-i',
    inputPath,
    // Match the first video inspected by probeBrowserVideoColor and avoid FFmpeg's
    // automatic preference for a different default or higher-resolution stream.
    '-map',
    '0:v:0',
    '-map',
    '0:a:0?',
    ...normalizeTimeline,
    ...(frameCount === undefined && audioNormalization === 'ebu-r128'
      ? ['-af', loudnessFilter]
      : []),
    ...finalEncodeArgs(videoBitrate, videoCodec, h264Encoder, crf),
    '-threads:v',
    '4',
    ...(hasBt709LimitedRange
      ? [
          '-color_primaries',
          'bt709',
          '-color_trc',
          'bt709',
          '-colorspace',
          'bt709',
          '-color_range',
          'tv',
        ]
      : []),
    '-r',
    rateExpr,
    '-movflags',
    '+faststart',
    outputPath,
  ];
}

export function probeBrowserVideoColor(inputPath: string): boolean {
  const result = spawnSync(
    'ffprobe',
    [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-show_entries',
      'stream=color_primaries,color_transfer,color_space,color_range',
      '-of',
      'json',
      inputPath,
    ],
    { shell: false, encoding: 'utf8' },
  );
  if (result.status !== 0) throw new Error(`ffprobe input color probe failed: ${result.stderr}`);
  const parsed = JSON.parse(result.stdout) as {
    streams?: {
      color_primaries?: string;
      color_transfer?: string;
      color_space?: string;
      color_range?: string;
    }[];
  };
  const video = parsed.streams?.[0];
  return (
    video?.color_primaries === 'bt709' &&
    video.color_transfer === 'bt709' &&
    video.color_space === 'bt709' &&
    video.color_range === 'tv'
  );
}
export type ExportPresetId =
  | 'social-h264-aac'
  | 'reels-1080'
  | 'shorts-1080'
  | 'youtube-1080'
  | 'high-bitrate'
  | 'tiktok-1080'
  | 'instagram-feed-4x5'
  | 'square-1080'
  | 'landscape-4k'
  | 'custom';

export interface RenderManifest {
  readonly projectId: string;
  readonly revision: number;
  readonly width: number;
  readonly height: number;
  readonly frameRate: number;
  readonly frameRateRational?: { readonly num: number; readonly den: number };
  readonly sourceRange?: { readonly startUs: number; readonly endUs: number };
  readonly sourceRangeInput?: { readonly startUs: number; readonly endUs: number };
  readonly durationUs: number;
  readonly preset: ExportPresetId;
  readonly videoBitrate?: number;
  readonly videoCodec?: DeliveryVideoCodec;
  readonly audioNormalization?: 'ebu-r128';
  readonly audio?: {
    readonly codec: 'aac';
    readonly sampleRate: number;
    readonly channels: number;
    readonly bitrate: number;
  };
}

export function dimensionsForPreset(
  _preset: ExportPresetId,
  fallback: { readonly width: number; readonly height: number },
): { readonly width: number; readonly height: number } {
  return fallback;
}
export function freezeManifest(manifest: RenderManifest): RenderManifest {
  const rate =
    manifest.frameRateRational === undefined
      ? undefined
      : exportFrameRate(manifest.frameRateRational, manifest.frameRate);
  const range = manifest.sourceRange;
  const rangeInput = manifest.sourceRangeInput;
  for (const value of [range, rangeInput])
    if (
      value !== undefined &&
      (value === null ||
        typeof value !== 'object' ||
        !Number.isSafeInteger(value.startUs) ||
        !Number.isSafeInteger(value.endUs) ||
        value.startUs < 0 ||
        value.endUs <= value.startUs)
    )
      throw new RangeError('render manifest source range is invalid');
  if (
    rangeInput !== undefined &&
    (range === undefined || range.endUs - range.startUs !== manifest.durationUs)
  )
    throw new RangeError('render manifest source range differs from its duration');
  if (
    manifest.videoCodec !== undefined &&
    manifest.videoCodec !== 'h264' &&
    manifest.videoCodec !== 'hevc' &&
    manifest.videoCodec !== 'vp9'
  )
    throw new RangeError('render manifest video codec is invalid');
  if (manifest.audioNormalization !== undefined && manifest.audioNormalization !== 'ebu-r128')
    throw new RangeError('render manifest audio normalization is invalid');
  if (
    manifest.audioNormalization === 'ebu-r128' &&
    (manifest.audio == null ||
      ![8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000, 64000, 88200, 96000].includes(
        manifest.audio.sampleRate,
      ))
  )
    throw new RangeError('render manifest audio sample rate is invalid');
  if (
    !Number.isSafeInteger(manifest.revision) ||
    manifest.revision < 0 ||
    !Number.isSafeInteger(manifest.width) ||
    !Number.isSafeInteger(manifest.height) ||
    manifest.width < 1 ||
    manifest.height < 1 ||
    !Number.isFinite(manifest.frameRate) ||
    manifest.frameRate <= 0 ||
    !Number.isSafeInteger(manifest.durationUs) ||
    manifest.durationUs < 1
  )
    throw new RangeError('render manifest is invalid');
  const dimensions = validateH264ExportDimensions(manifest.width, manifest.height);
  if (!dimensions.ok)
    throw new RangeError(`render manifest dimensions are invalid: ${dimensions.reason}`);
  return Object.freeze({
    ...manifest,
    ...(rate === undefined ? {} : { frameRateRational: rate }),
    ...(range === undefined
      ? {}
      : { sourceRange: Object.freeze({ startUs: range.startUs, endUs: range.endUs }) }),
    ...(rangeInput === undefined
      ? {}
      : {
          sourceRangeInput: Object.freeze({ startUs: rangeInput.startUs, endUs: rangeInput.endUs }),
        }),
  });
}
/** Arguments only: no shell interpolation or project-controlled executable paths. */
export function ffmpegArgs(manifest: RenderManifest, outputPath: string): readonly string[] {
  const frozen = freezeManifest(manifest);
  const durationSeconds = (frozen.durationUs / 1_000_000).toFixed(6);
  return [
    '-y',
    '-f',
    'lavfi',
    '-i',
    `color=c=black:s=${frozen.width}x${frozen.height}:r=${frozen.frameRate}`,
    '-f',
    'lavfi',
    '-i',
    'anullsrc=r=48000:cl=stereo',
    '-t',
    durationSeconds,
    ...finalEncodeArgs(),
    '-movflags',
    '+faststart',
    outputPath,
  ];
}
export function renderFixture(manifest: RenderManifest, outputPath: string): void {
  const temporaryPath = join(
    dirname(outputPath),
    `.${basename(outputPath)}.${randomUUID()}.partial.mp4`,
  );
  try {
    const result = spawnSync('ffmpeg', ffmpegArgs(manifest, temporaryPath), {
      shell: false,
      encoding: 'utf8',
    });
    if (result.status !== 0) throw new Error(`ffmpeg export failed: ${result.stderr}`);
    renameSync(temporaryPath, outputPath);
  } catch (error) {
    if (existsSync(temporaryPath)) rmSync(temporaryPath, { force: true });
    throw error;
  }
}

/**
 * Encodes already-evaluated RGBA frames through the same verified FFmpeg path
 * used by exports. It is the scene/reel boundary: callers provide pixels, not
 * DOM or project objects, and FFmpeg receives raw video over stdin.
 */
export function renderRgbaFrames(
  manifest: RenderManifest,
  frames: readonly Uint8Array[],
  outputPath: string,
): void {
  const frozen = freezeManifest(manifest);
  if (frames.length === 0) throw new RangeError('at least one RGBA frame is required for export');
  const bytesPerFrame = frozen.width * frozen.height * 4;
  if (frames.some((frame) => frame.length !== bytesPerFrame)) {
    throw new RangeError(`every RGBA frame must contain exactly ${bytesPerFrame} bytes`);
  }
  const temporaryPath = join(
    dirname(outputPath),
    `.${basename(outputPath)}.${randomUUID()}.partial.mp4`,
  );
  try {
    const result = spawnSync(
      'ffmpeg',
      [
        '-y',
        '-f',
        'rawvideo',
        '-pixel_format',
        'rgba',
        '-video_size',
        `${frozen.width}x${frozen.height}`,
        '-framerate',
        String(frozen.frameRate),
        '-i',
        'pipe:0',
        '-f',
        'lavfi',
        '-i',
        'anullsrc=r=48000:cl=stereo',
        '-frames:v',
        String(frames.length),
        ...finalEncodeArgs(),
        '-movflags',
        '+faststart',
        temporaryPath,
      ],
      { shell: false, input: Buffer.concat(frames.map((frame) => Buffer.from(frame))) },
    );
    if (result.status !== 0)
      throw new Error(`ffmpeg RGBA export failed: ${result.stderr.toString()}`);
    renameSync(temporaryPath, outputPath);
  } catch (error) {
    if (existsSync(temporaryPath)) rmSync(temporaryPath, { force: true });
    throw error;
  }
}
export interface ExportProbe {
  readonly videoCodec: DeliveryVideoCodec;
  readonly audioCodec: string;
  readonly width: number;
  readonly height: number;
  readonly durationUs: number;
  readonly frameRate: number;
  readonly videoStreamCount: number;
  readonly audioStreamCount: number;
}
export function verifyExport(
  outputPath: string,
  expectedVideoCodec: DeliveryVideoCodec = 'h264',
  expectedRate?: { readonly num: number; readonly den: number },
): ExportProbe {
  const result = spawnSync(
    'ffprobe',
    [
      '-v',
      'error',
      '-show_entries',
      'stream=codec_type,codec_name,codec_tag_string,profile,pix_fmt,width,height,r_frame_rate,avg_frame_rate:format=duration',
      '-of',
      'json',
      outputPath,
    ],
    { shell: false, encoding: 'utf8' },
  );
  if (result.status !== 0) throw new Error(`ffprobe verification failed: ${result.stderr}`);
  const parsed = JSON.parse(result.stdout) as {
    streams: {
      codec_type: string;
      codec_name: string;
      codec_tag_string?: string;
      profile?: string;
      pix_fmt?: string;
      width?: number;
      height?: number;
      r_frame_rate?: string;
      avg_frame_rate?: string;
    }[];
    format?: { duration?: string };
  };
  const video = parsed.streams.find((stream) => stream.codec_type === 'video');
  const audio = parsed.streams.find((stream) => stream.codec_type === 'audio');
  if (
    video === undefined ||
    audio === undefined ||
    video.width === undefined ||
    video.height === undefined
  )
    throw new Error('export is missing required video/AAC streams');
  if (video.codec_name !== expectedVideoCodec || audio.codec_name !== 'aac')
    throw new Error(
      `export codecs must be ${expectedVideoCodec}/aac, got ${video.codec_name}/${audio.codec_name}`,
    );
  if (
    expectedVideoCodec === 'hevc' &&
    (video.codec_tag_string !== 'hvc1' || video.profile !== 'Main' || video.pix_fmt !== 'yuv420p')
  )
    throw new Error('HEVC export must use hvc1, Main profile and yuv420p');
  if (
    expectedVideoCodec === 'vp9' &&
    (video.codec_tag_string !== 'vp09' ||
      video.profile !== 'Profile 0' ||
      video.pix_fmt !== 'yuv420p')
  )
    throw new Error('VP9 export must use vp09, Profile 0 and yuv420p');
  const durationSeconds = Number(parsed.format?.duration);
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0)
    throw new Error('export duration is missing or invalid');
  const frameRate = parseFrameRate(video.r_frame_rate);
  if (expectedRate !== undefined) {
    const matches = (value: string | undefined) => {
      const parts = /^(\d+)\/(\d+)$/.exec(value ?? '');
      return (
        parts !== null &&
        BigInt(parts[1]!) * BigInt(expectedRate.den) ===
          BigInt(parts[2]!) * BigInt(expectedRate.num)
      );
    };
    if (!matches(video.r_frame_rate) || !matches(video.avg_frame_rate))
      throw new Error('export frame rate differs from exact manifest cadence');
  }
  return {
    videoCodec: expectedVideoCodec,
    audioCodec: audio.codec_name,
    width: video.width,
    height: video.height,
    durationUs: Math.round(durationSeconds * 1_000_000),
    frameRate,
    videoStreamCount: parsed.streams.filter((stream) => stream.codec_type === 'video').length,
    audioStreamCount: parsed.streams.filter((stream) => stream.codec_type === 'audio').length,
  };
}

/** Validate a completed export against the immutable render manifest. */
export function verifyExportAgainstManifest(
  outputPath: string,
  manifest: RenderManifest,
  durationToleranceUs = Math.ceil(1_000_000 / manifest.frameRate),
): ExportProbe {
  const expected = freezeManifest(manifest);
  const probe = verifyExport(outputPath, expected.videoCodec, expected.frameRateRational);
  if (probe.width !== expected.width || probe.height !== expected.height)
    throw new Error(`export dimensions differ from manifest: ${probe.width}x${probe.height}`);
  if (Math.abs(probe.durationUs - expected.durationUs) > durationToleranceUs)
    throw new Error(
      `export duration differs from manifest by ${Math.abs(probe.durationUs - expected.durationUs)} µs`,
    );
  if (Math.abs(probe.frameRate - expected.frameRate) > 0.01)
    throw new Error(`export frame rate differs from manifest: ${probe.frameRate}`);
  if (probe.videoStreamCount !== 1 || probe.audioStreamCount !== 1)
    throw new Error('export must contain exactly one video and one audio stream');
  return probe;
}

function parseFrameRate(value: string | undefined): number {
  if (value === undefined) throw new Error('export frame rate is missing');
  const parts = value.split('/').map(Number);
  const numerator = parts[0] ?? Number.NaN;
  const denominator = parts[1] ?? 1;
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator <= 0)
    throw new Error(`export frame rate is invalid: ${value}`);
  return numerator / denominator;
}

export function remuxBrowserMp4(
  inputPath: string,
  outputPath: string,
  frameRate = 30,
  frameCount?: number,
  videoBitrate?: number,
  audioNormalization?: 'ebu-r128',
  audioSampleRate?: number,
  videoCodec: DeliveryVideoCodec = 'h264',
  frameRateRational?: { readonly num: number; readonly den: number },
): ExportProbe {
  if (!Number.isFinite(frameRate) || frameRate <= 0 || frameRate > 120)
    throw new RangeError('browser remux frame rate is invalid');
  if (
    frameCount !== undefined &&
    (!Number.isSafeInteger(frameCount) || frameCount < 1 || frameCount / frameRate > 86_400)
  )
    throw new RangeError('browser remux frame count is invalid');
  const temporaryPath = join(
    dirname(outputPath),
    `.${basename(outputPath)}.${randomUUID()}.partial.mp4`,
  );
  try {
    const args = browserRemuxArgs(
      inputPath,
      temporaryPath,
      frameRate,
      frameCount,
      probeBrowserVideoColor(inputPath),
      videoBitrate,
      audioNormalization,
      audioSampleRate,
      videoCodec,
      'software',
      frameRateRational,
    );
    const result = spawnSync('ffmpeg', args, { shell: false, encoding: 'utf8' });
    if (result.error !== undefined)
      throw new Error(`ffmpeg remux failed: ${result.error.message}`, { cause: result.error });
    if (result.status !== 0) throw new Error(`ffmpeg remux failed: ${result.stderr}`);
    const probe = verifyExport(temporaryPath, videoCodec);
    renameSync(temporaryPath, outputPath);
    return probe;
  } catch (error) {
    if (existsSync(temporaryPath)) rmSync(temporaryPath, { force: true });
    throw error;
  }
}

/** Async Worker path: keep the event loop available for lease heartbeats while FFmpeg runs. */
function isNonRetryableEncodeStderr(stderr: string): boolean {
  return /no space left on device|permission denied|input\/output error|error writing|invalid data found/iu.test(
    stderr,
  );
}

function isNvencStartupFailure(stderr: string): boolean {
  if (isNonRetryableEncodeStderr(stderr)) return false;
  return /(?:^|\n)(?:(?:\[[^\]\r\n]+ @ [^\]\r\n]+\]\s*)?Unknown encoder ['"]h264_nvenc['"]\s*$|\[h264_nvenc @ [^\]]+\] (?:Cannot load (?:nvcuda|libcuda|nvEncodeAPI|libnvidia-encode)[^\r\n]*|No (?:NVENC capable|capable) devices found[^\r\n]*|Driver does not support the required nvenc API version[^\r\n]*|Cannot init CUDA[^\r\n]*|dl_fn->cuda_dl->cuInit\(0\) failed -> CUDA_ERROR_NO_DEVICE[^\r\n]*))/imu.test(
    stderr,
  );
}

function isHardwareFallbackFailure(
  backend: H264EncoderBackend,
  stderr: string,
  stalled: boolean,
): boolean {
  if (backend === 'software') return false;
  if (isNonRetryableEncodeStderr(stderr)) return false;
  if (stalled) return true;
  const encoderName = h264EncoderFfmpegName(backend);
  if (nvencBusy(encoderName, stderr)) return true;
  if (backend === 'nvenc') return isNvencStartupFailure(stderr);
  return /(?:Unknown encoder|Error creating a MFX session|CreateComponent|Cannot init|No capable devices|hw_device|Failed to initiali[sz]e VAAPI|No VA display found|Cannot open \/dev\/dri\/|vaInitialize failed|Device creation failed|Impossible to convert between the formats supported by the filter)/iu.test(
    stderr,
  );
}

export interface HardwareEncoderFallbackRecord {
  readonly from: string;
  readonly to: string;
  readonly reason: 'nvenc-busy' | 'encoder-stalled' | 'hardware-startup';
  readonly detail: string;
}

/**
 * Run an async encoding attempt across a deterministic hardware encoder fallback chain
 * (`h264_nvenc` -> `h264_qsv` -> `h264_amf` -> `libx264`), guarding each attempt with OpenFilm's
 * progress-tied `encoderWait` watchdog and recording every fallback transition for job receipts.
 */
export async function runWithHardwareEncoderFallback<T>(
  run: (encoder: string, alive: { at: number }, signal?: AbortSignal) => Promise<T>,
  options: {
    readonly codec?: 'h264' | 'hevc' | undefined;
    readonly platform?: NodeJS.Platform | undefined;
    readonly candidates?: readonly string[] | undefined;
    readonly availableEncoders?: ReadonlySet<string> | undefined;
    readonly stallMs?: number | undefined;
    readonly signal?: AbortSignal | undefined;
    readonly onFallback?: ((record: HardwareEncoderFallbackRecord) => void) | undefined;
  } = {},
): Promise<{
  readonly result: T;
  readonly encoderUsed: string;
  readonly fallbacks: readonly HardwareEncoderFallbackRecord[];
}> {
  const chain =
    options.candidates && options.candidates.length > 0
      ? options.candidates
      : resolveNvencFallbackChain(
          options.codec ?? 'h264',
          options.platform ?? process.platform,
          options.availableEncoders,
        );
  const fallbacks: HardwareEncoderFallbackRecord[] = [];
  for (let i = 0; i < chain.length; i++) {
    const encoder = chain[i]!;
    if (options.signal?.aborted) throw new Error('cancelled');
    const alive = { at: Date.now() };
    try {
      const result = await encoderWait(run(encoder, alive, options.signal), {
        signal: options.signal,
        stallMs: options.stallMs ?? 45_000,
        alive,
      });
      return { result, encoderUsed: encoder, fallbacks };
    } catch (error) {
      if (options.signal?.aborted || i === chain.length - 1) throw error;
      const msg = error instanceof Error ? error.message : String(error ?? '');
      if (isNonRetryableEncodeStderr(msg)) throw error;
      let reason: HardwareEncoderFallbackRecord['reason'] | undefined;
      if (isEncoderStallError(error) || error instanceof RepeatedEncoderStall) {
        reason = 'encoder-stalled';
      } else if (nvencBusy(encoder, error)) {
        reason = 'nvenc-busy';
      } else if (
        /(?:Unknown encoder|Cannot load (?:nvcuda|libcuda|nvEncodeAPI|libnvidia-encode)|No (?:NVENC capable|capable) devices|Error creating a MFX session|CreateComponent|Cannot init CUDA|CUDA_ERROR_NO_DEVICE|Failed to initiali[sz]e VAAPI|No VA display found|Cannot open \/dev\/dri\/|vaInitialize failed|Device creation failed|Impossible to convert between the formats supported by the filter)/iu.test(
          msg,
        )
      ) {
        reason = 'hardware-startup';
      }
      if (reason === undefined) throw error;
      const next = chain[i + 1]!;
      const record: HardwareEncoderFallbackRecord = {
        from: encoder,
        to: next,
        reason,
        detail: msg,
      };
      fallbacks.push(record);
      options.onFallback?.(record);
    }
  }
  throw new Error('No encoder candidates available.');
}

export async function remuxBrowserMp4Async(
  inputPath: string,
  outputPath: string,
  frameRate = 30,
  frameCount?: number,
  options: {
    readonly signal?: AbortSignal;
    readonly cancelled?: () => boolean;
    readonly ffmpegPath?: string;
    readonly ffmpegArgsPrefix?: readonly string[];
    readonly videoBitrate?: number;
    readonly crf?: number;
    readonly audioNormalization?: 'ebu-r128';
    readonly audioSampleRate?: number;
    readonly videoCodec?: DeliveryVideoCodec;
    readonly h264Encoder?: H264EncoderBackend;
    readonly hardwareFallbackEncoders?: readonly ('qsv' | 'amf')[];
    readonly encoderStallTimeoutMs?: number;
    readonly onEncoderFallback?: (record: HardwareEncoderFallbackRecord) => void;
    readonly frameRateRational?: { readonly num: number; readonly den: number };
  } = {},
): Promise<ExportProbe> {
  if (!Number.isFinite(frameRate) || frameRate <= 0 || frameRate > 120)
    throw new RangeError('browser remux frame rate is invalid');
  if (
    frameCount !== undefined &&
    (!Number.isSafeInteger(frameCount) || frameCount < 1 || frameCount / frameRate > 86_400)
  )
    throw new RangeError('browser remux frame count is invalid');
  const temporaryPath = join(
    dirname(outputPath),
    `.${basename(outputPath)}.${randomUUID()}.partial.mp4`,
  );
  const initialBackend: H264EncoderBackend =
    options.h264Encoder !== undefined &&
    options.h264Encoder !== 'software' &&
    (options.videoCodec === undefined || options.videoCodec === 'h264')
      ? options.h264Encoder
      : 'software';
  const useHardware = initialBackend !== 'software';
  const backendChain: H264EncoderBackend[] = useHardware
    ? [
        initialBackend,
        ...(options.hardwareFallbackEncoders ?? []).filter((b) => b !== initialBackend),
        'software',
      ]
    : ['software'];
  let ownedFile: { dev: number; ino: number } | undefined;
  const reserveTemporary = () => {
    const descriptor = openSync(temporaryPath, 'wx');
    try {
      const stat = fstatSync(descriptor);
      ownedFile = { dev: stat.dev, ino: stat.ino };
    } finally {
      closeSync(descriptor);
    }
  };
  const removeOwnedTemporary = () => {
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(temporaryPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    if (
      ownedFile === undefined ||
      !stat.isFile() ||
      stat.dev !== ownedFile.dev ||
      stat.ino !== ownedFile.ino
    )
      throw new Error('The temporary render file changed ownership.');
    rmSync(temporaryPath);
    ownedFile = undefined;
  };
  const retainCleanupFailure = (primary: unknown, cleanup: unknown) => {
    if (
      primary instanceof Error &&
      Object.isExtensible(primary) &&
      !Object.hasOwn(primary, 'cleanupFailure')
    )
      Object.defineProperty(primary, 'cleanupFailure', { value: cleanup });
  };
  try {
    if (options.signal?.aborted || options.cancelled?.()) throw new Error('canceled');
    const tagged = probeBrowserVideoColor(inputPath);
    if (useHardware) reserveTemporary();
    const runAttempt = async (encoder: H264EncoderBackend) => {
      if (options.signal?.aborted || options.cancelled?.()) throw new Error('canceled');
      const args = browserRemuxArgs(
        inputPath,
        temporaryPath,
        frameRate,
        frameCount,
        tagged,
        options.videoBitrate,
        options.audioNormalization,
        options.audioSampleRate,
        options.videoCodec,
        encoder,
        options.frameRateRational,
        options.crf,
      );
      const child = spawn(
        options.ffmpegPath ?? 'ffmpeg',
        [...(options.ffmpegArgsPrefix ?? []), ...args],
        { shell: false, stdio: ['ignore', 'ignore', 'pipe'] },
      );
      let stderr = '';
      const alive = { at: Date.now() };
      let lastFrame = -1;
      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', (chunk: string) => {
        const frame = parseFfmpegProgressFrame(chunk);
        if (frame !== undefined && frame > lastFrame) {
          lastFrame = frame;
          alive.at = Date.now();
        }
        stderr += chunk;
      });
      const closed = new Promise<{ readonly code: number | null; readonly error?: Error }>(
        (resolve) => {
          child.once('error', (error: Error) => resolve({ code: null, error }));
          child.once('close', (code: number | null) => resolve({ code }));
        },
      );
      let abort = false;
      const terminate = (): void => {
        abort = true;
        child.kill();
      };
      options.signal?.addEventListener('abort', terminate, { once: true });
      const cancellationTimer = setInterval(() => {
        if (options.cancelled?.()) terminate();
      }, 20);
      const stallMs =
        options.encoderStallTimeoutMs ?? (encoder !== 'software' ? 45_000 : undefined);
      try {
        let outcome: { readonly code: number | null; readonly error?: Error };
        if (stallMs !== undefined) {
          try {
            outcome = await encoderWait(closed, { stallMs, alive });
          } catch (waitError) {
            if (isEncoderStallError(waitError)) {
              child.kill();
              await closed;
              if (abort || options.signal?.aborted || options.cancelled?.()) {
                throw new Error('canceled');
              }
              return {
                code: null as number | null,
                stderr: stderr || waitError.message,
                stalled: true,
              };
            }
            throw waitError;
          }
        } else {
          outcome = await closed;
        }
        if (abort || options.signal?.aborted || options.cancelled?.()) throw new Error('canceled');
        // A child that never started has no useful encoder failure evidence.
        if (outcome.error !== undefined)
          throw new Error(`ffmpeg remux failed: ${outcome.error.message}`, {
            cause: outcome.error,
          });
        return { code: outcome.code, stderr, stalled: false };
      } finally {
        clearInterval(cancellationTimer);
        options.signal?.removeEventListener('abort', terminate);
      }
    };
    let attempt = await runAttempt(backendChain[0]!);
    for (let idx = 0; idx < backendChain.length - 1; idx++) {
      const currentBackend = backendChain[idx]!;
      const nextBackend = backendChain[idx + 1]!;
      if (attempt.code === 0 && !attempt.stalled) break;
      if (!isHardwareFallbackFailure(currentBackend, attempt.stderr, attempt.stalled)) break;
      if (options.signal?.aborted || options.cancelled?.()) throw new Error('canceled');
      try {
        removeOwnedTemporary();
      } catch (cleanup) {
        const failure = new Error(`ffmpeg remux failed: ${attempt.stderr}`);
        retainCleanupFailure(failure, cleanup);
        throw failure;
      }
      if (options.signal?.aborted || options.cancelled?.()) throw new Error('canceled');
      const encoderName = h264EncoderFfmpegName(currentBackend);
      options.onEncoderFallback?.({
        from: encoderName,
        to: h264EncoderFfmpegName(nextBackend),
        reason: attempt.stalled
          ? 'encoder-stalled'
          : nvencBusy(encoderName, attempt.stderr)
            ? 'nvenc-busy'
            : 'hardware-startup',
        detail: attempt.stderr,
      });
      reserveTemporary();
      attempt = await runAttempt(nextBackend);
    }
    if (attempt.stalled) {
      throw new RepeatedEncoderStall(`ffmpeg remux stalled: ${attempt.stderr}`);
    }
    if (attempt.code !== 0) throw new Error(`ffmpeg remux failed: ${attempt.stderr}`);
    if (useHardware) {
      const stat = lstatSync(temporaryPath);
      if (
        ownedFile === undefined ||
        !stat.isFile() ||
        stat.dev !== ownedFile.dev ||
        stat.ino !== ownedFile.ino
      )
        throw new Error('The temporary render file changed ownership.');
    }
    const probe = verifyExport(temporaryPath, options.videoCodec);
    if (options.signal?.aborted || options.cancelled?.()) throw new Error('canceled');
    renameSync(temporaryPath, outputPath);
    return probe;
  } catch (error) {
    if (useHardware) {
      try {
        removeOwnedTemporary();
      } catch (cleanup) {
        retainCleanupFailure(error, cleanup);
      }
    } else if (existsSync(temporaryPath)) rmSync(temporaryPath, { force: true });
    throw error;
  }
}

export { exportFcpxmlCutList, exportResolvedFcpxmlCutList } from './fcpxml.js';
export type { FcpxmlCutList, FcpxmlResolvedCutList, FcpxmlIssue, FcpxmlResult } from './fcpxml.js';
export {
  buildFidelityReport,
  dbToLinearGain,
  escapeXml,
  escapeXmlBody,
  exactFrameIndex,
  framesToUs,
  gcdBig,
  isValidRationalRate,
  isValidXmlText,
  linearGainToDb,
  normalizeBundledMediaPath,
  parseFcpxmlTime,
  parseXmlDocument,
  rationalToUs,
  reduceRational,
  resolveEffectiveGain,
  usToFcpxmlTime,
  usToFrames,
  xmlChild,
  xmlChildren,
} from './interchange-model.js';
export type {
  InterchangeFidelityCounts,
  InterchangeFidelityReport,
  InterchangeFormatId,
  InterchangeIssue,
  InterchangeIssueSeverity,
  InterchangeMarker,
  InterchangeMediaAsset,
  InterchangeRational,
  InterchangeTimelineClip,
  InterchangeTimelineDocument,
  InterchangeTimelineTrack,
  InterchangeTitleStyle,
  InterchangeTransform,
  InterchangeUnsupportedEffect,
  XmlElement,
} from './interchange-model.js';
export { exportFcpxmlTimeline, importFcpxmlTimeline } from './fcpxml-interchange.js';
export type {
  FcpxmlTimelineExportResult,
  FcpxmlTimelineImportResult,
} from './fcpxml-interchange.js';
export {
  exportXmemlTimeline,
  importXmemlTimeline,
  rationalToXmemlRate,
  xmemlRateToRational,
} from './xmeml.js';
export type { XmemlExportResult, XmemlImportResult } from './xmeml.js';
export {
  decodeFailure,
  encoderWait,
  FootageDecodeError,
  graphFailure,
  isEncoderStallError,
  parseFfmpegProgressFrame,
  RepeatedEncoderStall,
} from './vendor/openfilm/encoder-wait.js';
export type {
  EncoderAliveState,
  EncoderStallError,
  EncoderWaitOptions,
} from './vendor/openfilm/encoder-wait.js';
export {
  acquireNvencSlot,
  alphaCompositeFilter,
  DEFAULT_VAAPI_DEVICE,
  FRAMES_709,
  HARDWARE_ENCODERS,
  NVENC_LIMIT,
  nvencBusy,
  nvencDevice,
  prores709,
  proresOptions,
  resolveNvencFallbackChain,
  TRANSIENT_NVENC_ENCODE,
  VAAPI_UPLOAD_FILTER,
  vaapiDevice,
  vaapiOptions,
  vaapiVideoFilter,
  withNvencSlot,
} from './vendor/openfilm/prores-encoders.js';
export type {
  ChipCodec,
  ProresEncoderArgs,
  ProresOptionsInput,
  VaapiEncoder,
  VaapiEncoderArgs,
  VaapiOptionsInput,
} from './vendor/openfilm/prores-encoders.js';
export {
  allocateLanes,
  containMotion,
  exportNameKey,
  exportStem,
  frameSpan,
  NLE_FPS,
  nleFps,
  nleRate,
  pageMotion,
  pictureRect,
  toFrame,
} from './vendor/openfilm/nle-bake-plan.js';
export type {
  BasicMotion,
  FilmBox,
  MotionPlanResult,
  NleRate,
  NleStage,
} from './vendor/openfilm/nle-bake-plan.js';
export {
  assertProresAlphaDiskHeadroom,
  buildProRes4444EncodeArgs,
  encodeProRes4444AlphaFromPngStream,
  encodeProRes4444AlphaFromRgbaFrames,
  PRORES_CLEANUP_UNCONFIRMED,
  PRORES_DISK_RESERVE_BYTES,
  PRORES_FILE_LIMIT_BYTES,
  PRORES_MAX_HEIGHT,
  PRORES_MAX_PIXELS,
  PRORES_MAX_WIDTH,
  validateProRes4444Plan,
  verifyProRes4444Alpha,
} from './prores-alpha.js';
export type {
  ProRes4444AlphaBakeRequest,
  ProRes4444Artifact,
  ProRes4444EncodeOptions,
  ProRes4444Plan,
  ProRes4444Verification,
} from './prores-alpha.js';
export {
  applyBakedOverlayAssetsToDocument,
  bakeDynamicOverlays,
  planDynamicOverlayBakes,
} from './nle-dynamic-baker.js';
export type {
  BakedOverlayAssetRef,
  DisabledSourcePlateClip,
  DisabledSourcePlateTrackPlan,
  DynamicClipBakeDescriptor,
  DynamicClipFrameRenderer,
  DynamicOverlayBakePlan,
  DynamicOverlayBakeResult,
  NleInterchangeBakeOptions,
  PlannedDynamicBakeJob,
} from './nle-dynamic-baker.js';
