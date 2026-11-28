import { spawn, spawnSync } from 'node:child_process';
import { existsSync, renameSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { validateH264ExportDimensions } from '@joy-media/job-protocol';

/** CRF 16 with slow is near-transparent for 1080p delivery; yuv420p keeps broad H.264 compatibility. */
export const EXPORT_FINAL_ENCODE = Object.freeze({
  crf: 16,
  preset: 'slow',
  audioBitrate: '256k',
});

function finalEncodeArgs(): string[] {
  return [
    '-c:v',
    'libx264',
    '-crf',
    String(EXPORT_FINAL_ENCODE.crf),
    '-preset',
    EXPORT_FINAL_ENCODE.preset,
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
): readonly string[] {
  const normalizeTimeline =
    frameCount === undefined
      ? []
      : [
          '-vf',
          // Keep the authored cadence and clone a missing terminal frame before applying the exact frame count.
          `setpts=N/(${frameRate}*TB),tpad=stop_mode=clone:stop=-1`,
          '-af',
          'asetpts=PTS-STARTPTS,apad',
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
    ...normalizeTimeline,
    ...finalEncodeArgs(),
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
    String(frameRate),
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
  readonly durationUs: number;
  readonly preset: ExportPresetId;
  readonly videoBitrate?: number;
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
  return Object.freeze({ ...manifest });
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
  readonly videoCodec: string;
  readonly audioCodec: string;
  readonly width: number;
  readonly height: number;
  readonly durationUs: number;
  readonly frameRate: number;
  readonly videoStreamCount: number;
  readonly audioStreamCount: number;
}
export function verifyExport(outputPath: string): ExportProbe {
  const result = spawnSync(
    'ffprobe',
    [
      '-v',
      'error',
      '-show_entries',
      'stream=codec_type,codec_name,width,height,r_frame_rate:format=duration',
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
      width?: number;
      height?: number;
      r_frame_rate?: string;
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
    throw new Error('export is missing required H.264/AAC streams');
  if (video.codec_name !== 'h264' || audio.codec_name !== 'aac')
    throw new Error(`export codecs must be h264/aac, got ${video.codec_name}/${audio.codec_name}`);
  const durationSeconds = Number(parsed.format?.duration);
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0)
    throw new Error('export duration is missing or invalid');
  const frameRate = parseFrameRate(video.r_frame_rate);
  return {
    videoCodec: video.codec_name,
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
  const probe = verifyExport(outputPath);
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
    );
    const result = spawnSync('ffmpeg', args, { shell: false, encoding: 'utf8' });
    if (result.error !== undefined)
      throw new Error(`ffmpeg remux failed: ${result.error.message}`, { cause: result.error });
    if (result.status !== 0) throw new Error(`ffmpeg remux failed: ${result.stderr}`);
    renameSync(temporaryPath, outputPath);
    return verifyExport(outputPath);
  } catch (error) {
    if (existsSync(temporaryPath)) rmSync(temporaryPath, { force: true });
    throw error;
  }
}

/** Async Worker path: keep the event loop available for lease heartbeats while FFmpeg runs. */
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
  try {
    if (options.signal?.aborted || options.cancelled?.()) throw new Error('canceled');
    const args = browserRemuxArgs(
      inputPath,
      temporaryPath,
      frameRate,
      frameCount,
      probeBrowserVideoColor(inputPath),
    );
    const child = spawn(
      options.ffmpegPath ?? 'ffmpeg',
      [...(options.ffmpegArgsPrefix ?? []), ...args],
      {
        shell: false,
        stdio: ['ignore', 'ignore', 'pipe'],
      },
    );
    let stderr = '';
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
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
    try {
      const outcome = await closed;
      if (abort || options.signal?.aborted || options.cancelled?.()) throw new Error('canceled');
      // A child that never started (missing binary, denied execute permission, bad path) has no stderr.
      if (outcome.error !== undefined)
        throw new Error(`ffmpeg remux failed: ${outcome.error.message}`, { cause: outcome.error });
      if (outcome.code !== 0) throw new Error(`ffmpeg remux failed: ${stderr}`);
    } finally {
      clearInterval(cancellationTimer);
      options.signal?.removeEventListener('abort', terminate);
    }
    renameSync(temporaryPath, outputPath);
    return verifyExport(outputPath);
  } catch (error) {
    if (existsSync(temporaryPath)) rmSync(temporaryPath, { force: true });
    throw error;
  }
}
