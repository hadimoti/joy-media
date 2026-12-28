import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, renameSync, rmSync, statfsSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { encoderWait, parseFfmpegProgressFrame } from './vendor/openfilm/encoder-wait.js';
import { FRAMES_709, proresOptions } from './vendor/openfilm/prores-encoders.js';

export const PRORES_MAX_WIDTH = 3840;
export const PRORES_MAX_HEIGHT = 2160;
export const PRORES_MAX_PIXELS = PRORES_MAX_WIDTH * PRORES_MAX_HEIGHT;
export const PRORES_FILE_LIMIT_BYTES = 32 * 1024 ** 3;
export const PRORES_DISK_RESERVE_BYTES = 1024n ** 3n;
export const PRORES_CLEANUP_UNCONFIRMED =
  'The ProRes 4444 alpha process cleanup could not be confirmed.';

const MAX_PCM_DECODE_BYTES = 600 * 48_000 * 2 * 2;
const DEFAULT_STALL_MS = 45_000;
const ALPHA_PRORES_PIX_FMTS = new Set(['yuva444p12le', 'yuva444p10le', 'ayuv64le']);

export interface ProRes4444AlphaBakeRequest {
  readonly clipId: string;
  readonly visualObjectId: string;
  readonly kind: 'html-scene' | 'agent-html-scene' | 'scene3d';
  /** Up to 3840 (4K UHD). */
  readonly width: number;
  /** Up to 2160 (4K UHD). */
  readonly height: number;
  readonly fpsRational: { readonly num: number; readonly den: number };
  readonly durationUs: number;
  /** Target path, e.g. `<exportDir>/rendered/<slug>-<clipId>.mov`. */
  readonly outputMovPath: string;
  /** Default false for video-only overlay MOVs. */
  readonly includeSilentAudioTrack?: boolean | undefined;
}

export interface ProRes4444Plan {
  readonly width: number;
  readonly height: number;
  readonly frameCount: number;
  readonly durationUs: number;
  readonly rate: { readonly num: number; readonly den: number };
  /** Omit or set to 0 for video-only alpha overlay MOVs. */
  readonly audioFrames?: number | undefined;
  readonly includeSilentAudioTrack?: boolean | undefined;
}

export interface ProRes4444Artifact {
  readonly container: 'mov';
  readonly videoCodec: 'prores';
  readonly codecTag: 'ap4h';
  readonly pixelFormat: string;
  readonly alpha: true;
  readonly width: number;
  readonly height: number;
  readonly frameRate: number;
  readonly decodedFrames: number;
  readonly hasAudio: boolean;
  readonly audioCodec?: 'pcm_s24le' | undefined;
  readonly decodedAudioFrames?: number | undefined;
  readonly sampleRate?: number | undefined;
  readonly channels?: number | undefined;
}

export interface ProRes4444Verification {
  readonly artifact: ProRes4444Artifact;
  readonly report: Readonly<Record<string, unknown>>;
}

export interface ProRes4444EncodeOptions {
  readonly pcmPath?: string | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly encoder?: 'prores_videotoolbox' | 'prores_ks' | undefined;
  readonly stallMs?: number | undefined;
  readonly verify?: boolean | undefined;
  readonly ffmpegPath?: string | undefined;
  readonly ffprobePath?: string | undefined;
}

/** Require at least 1 GiB free space (plus `pendingBytes`) on the ProRes staging volume. */
export function assertProresAlphaDiskHeadroom(directory: string, pendingBytes = 0): void {
  if (!Number.isSafeInteger(pendingBytes) || pendingBytes < 0) {
    throw new Error('Invalid ProRes staging size.');
  }
  let free: bigint;
  try {
    const info = statfsSync(directory, { bigint: true });
    if (info.bsize <= 0n || info.bavail < 0n) throw new Error('Invalid filesystem statistics.');
    free = info.bsize * info.bavail;
  } catch (error) {
    throw new Error('Unable to check free space on the ProRes staging volume.', { cause: error });
  }
  if (free < PRORES_DISK_RESERVE_BYTES + BigInt(pendingBytes)) {
    throw new Error(
      'Not enough free space on the ProRes staging volume; keep at least 1 GiB free.',
    );
  }
}

export function validateProRes4444Plan(plan: ProRes4444Plan): void {
  const { width, height, frameCount, rate, durationUs, audioFrames } = plan;
  const hasPositiveAudio = audioFrames !== undefined && audioFrames > 0;
  if (
    ![width, height, frameCount, rate.num, rate.den, durationUs].every(
      (n) => Number.isSafeInteger(n) && n > 0,
    ) ||
    width > PRORES_MAX_WIDTH ||
    height > PRORES_MAX_HEIGHT ||
    width * height > PRORES_MAX_PIXELS ||
    frameCount > 72_000 ||
    rate.num / rate.den > 120 ||
    Math.abs(durationUs - (frameCount * rate.den * 1_000_000) / rate.num) >
      Math.ceil((rate.den * 1_000_000) / rate.num) ||
    (audioFrames !== undefined &&
      (!Number.isSafeInteger(audioFrames) || audioFrames < 0 || audioFrames > 600 * 48_000)) ||
    (hasPositiveAudio && Math.abs(audioFrames - Math.round((durationUs * 48_000) / 1_000_000)) > 1)
  ) {
    throw new Error('Invalid ProRes 4444 render plan.');
  }
}

/**
 * Build deterministic FFmpeg arguments for 4K-capable Apple ProRes 4444 with straight alpha:
 * - macOS: `prores_videotoolbox -profile:v 4444 -pix_fmt ayuv64le`
 * - Windows / Linux: `prores_ks -profile:v 4 -pix_fmt yuva444p10le -alpha_bits 16 -vendor apl0`
 */
export function buildProRes4444EncodeArgs(
  input:
    | { readonly kind: 'image2pipe-png'; readonly framesPath: string }
    | { readonly kind: 'raw-rgba-stdin' },
  outputMovPath: string,
  plan: ProRes4444Plan,
  options: {
    readonly pcmPath?: string | undefined;
    readonly platform?: NodeJS.Platform | undefined;
    readonly encoder?: 'prores_videotoolbox' | 'prores_ks' | undefined;
    readonly overwrite?: boolean | undefined;
  } = {},
): readonly string[] {
  validateProRes4444Plan(plan);
  const prores = proresOptions({
    alpha: true,
    platform: options.platform ?? process.platform,
    encoder: options.encoder,
  });
  const rateExpr = `${plan.rate.num}/${plan.rate.den}`;
  const videoInputArgs =
    input.kind === 'image2pipe-png'
      ? ['-f', 'image2pipe', '-framerate', rateExpr, '-c:v', 'png', '-i', input.framesPath]
      : [
          '-f',
          'rawvideo',
          '-pixel_format',
          'rgba',
          '-video_size',
          `${plan.width}x${plan.height}`,
          '-framerate',
          rateExpr,
          '-i',
          'pipe:0',
        ];

  const hasPcm = typeof options.pcmPath === 'string' && options.pcmPath.length > 0;
  const synthesizeSilentAudio = !hasPcm && plan.includeSilentAudioTrack === true;
  const audioInputArgs = hasPcm
    ? ['-f', 'f32le', '-ar', '48000', '-ac', '2', '-i', options.pcmPath!]
    : synthesizeSilentAudio
      ? ['-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo']
      : [];

  const mapArgs =
    hasPcm || synthesizeSilentAudio ? ['-map', '0:v:0', '-map', '1:a:0'] : ['-map', '0:v:0', '-an'];

  const isVideoToolbox = prores.encoder === 'prores_videotoolbox';
  const vf = isVideoToolbox
    ? `${prores.pix},${FRAMES_709}`
    : 'scale=in_range=full:out_range=tv:out_color_matrix=bt709,setparams=range=limited:color_primaries=bt709:color_trc=iec61966-2-1:colorspace=bt709';
  const colorArgs = isVideoToolbox
    ? [
        '-color_range',
        'tv',
        '-colorspace',
        'bt709',
        '-color_primaries',
        'bt709',
        '-color_trc',
        'bt709',
      ]
    : [
        '-color_range',
        'tv',
        '-colorspace',
        'bt709',
        '-color_primaries',
        'bt709',
        '-color_trc',
        'iec61966-2-1',
        '-movflags',
        '+write_colr',
      ];

  const audioCodecArgs = hasPcm
    ? ['-c:a', 'pcm_s24le']
    : synthesizeSilentAudio
      ? ['-c:a', 'pcm_s24le', '-shortest']
      : [];

  const frameLimitArgs =
    input.kind === 'raw-rgba-stdin' || synthesizeSilentAudio
      ? ['-frames:v', String(plan.frameCount)]
      : [];

  return [
    ...(input.kind === 'image2pipe-png' ? ['-nostdin'] : []),
    '-v',
    'error',
    options.overwrite ? '-y' : '-n',
    ...videoInputArgs,
    ...audioInputArgs,
    ...mapArgs,
    ...frameLimitArgs,
    '-vf',
    vf,
    ...colorArgs,
    ...prores.video,
    ...audioCodecArgs,
    '-fs',
    String(PRORES_FILE_LIMIT_BYTES),
    '-f',
    'mov',
    outputMovPath,
  ];
}

async function runProcess(
  command: string,
  args: readonly string[],
  options: {
    readonly signal?: AbortSignal | undefined;
    readonly checkSpace?: (() => void) | undefined;
    readonly stallMs?: number | undefined;
  } = {},
): Promise<string> {
  const { signal, checkSpace, stallMs = DEFAULT_STALL_MS } = options;
  if (signal?.aborted) throw new Error('The ProRes 4444 alpha export was stopped.');
  checkSpace?.();
  const child = spawn(command, args, {
    shell: false,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  const alive = { at: Date.now() };
  let lastFrame = -1;
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    alive.at = Date.now();
    stdout = (stdout + chunk).slice(-1_000_000);
  });
  child.stderr.on('data', (chunk: string) => {
    const frame = parseFfmpegProgressFrame(chunk);
    if (frame !== undefined && frame > lastFrame) {
      lastFrame = frame;
      alive.at = Date.now();
    }
    stderr = (stderr + chunk).slice(-8000);
  });
  let cleanupTimer: ReturnType<typeof setTimeout> | undefined;
  let rejectUnconfirmed: (error: Error) => void = () => undefined;
  const unconfirmed = new Promise<never>((_resolve, reject) => {
    rejectUnconfirmed = reject;
  });
  const stop = () => {
    child.kill();
    cleanupTimer ??= setTimeout(
      () => rejectUnconfirmed(new Error(PRORES_CLEANUP_UNCONFIRMED)),
      3000,
    );
  };
  let spaceError: unknown;
  const spaceTimer =
    checkSpace === undefined
      ? undefined
      : setInterval(() => {
          try {
            checkSpace();
          } catch (error) {
            spaceError = error;
            stop();
          }
        }, 250);
  signal?.addEventListener('abort', stop, { once: true });
  if (signal?.aborted) stop();
  let spawnError: Error | undefined;
  try {
    const closed = new Promise<number | null>((resolve) => {
      child.once('error', (error) => {
        spawnError = error;
      });
      child.once('close', resolve);
    });
    const code = await encoderWait(Promise.race([closed, unconfirmed]), {
      signal,
      stallMs,
      alive,
    }).catch((error: unknown) => {
      stop();
      throw error;
    });
    if (signal?.aborted) throw new Error('The ProRes 4444 alpha export was stopped.');
    if (spaceError !== undefined) throw spaceError;
    if (spawnError) throw new Error(`${command} could not start`, { cause: spawnError });
    if (code !== 0) throw new Error(`${command} failed: ${stderr}`);
    return stdout;
  } finally {
    if (cleanupTimer) clearTimeout(cleanupTimer);
    if (spaceTimer) clearInterval(spaceTimer);
    signal?.removeEventListener('abort', stop);
  }
}

async function runDecodedPcmBytes(
  command: string,
  args: readonly string[],
  signal?: AbortSignal,
): Promise<number> {
  if (signal?.aborted) throw new Error('The ProRes 4444 alpha export was stopped.');
  const child = spawn(command, args, {
    shell: false,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let pcmBytes = 0;
  let stderr = '';
  let outputError: Error | undefined;
  let spawnError: Error | undefined;
  let cleanupTimer: ReturnType<typeof setTimeout> | undefined;
  let rejectUnconfirmed: (error: Error) => void = () => undefined;
  const unconfirmed = new Promise<never>((_resolve, reject) => {
    rejectUnconfirmed = reject;
  });
  const stop = () => {
    child.kill();
    cleanupTimer ??= setTimeout(
      () => rejectUnconfirmed(new Error(PRORES_CLEANUP_UNCONFIRMED)),
      3000,
    );
  };
  child.stdout.on('data', (chunk: Buffer) => {
    pcmBytes += chunk.byteLength;
    if (pcmBytes > MAX_PCM_DECODE_BYTES) {
      outputError = new Error('The ProRes MOV PCM decode exceeded the ten-minute limit.');
      stop();
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    stderr = (stderr + chunk).slice(-8000);
  });
  signal?.addEventListener('abort', stop, { once: true });
  if (signal?.aborted) stop();
  try {
    const closed = new Promise<number | null>((resolve) => {
      child.once('error', (error) => {
        spawnError = error;
      });
      child.once('close', resolve);
    });
    const code = await Promise.race([closed, unconfirmed]);
    if (signal?.aborted) throw new Error('The ProRes 4444 alpha export was stopped.');
    if (outputError) throw outputError;
    if (spawnError) throw new Error(`${command} could not start`, { cause: spawnError });
    if (code !== 0) throw new Error(`${command} failed while decoding ProRes MOV: ${stderr}`);
    return pcmBytes;
  } finally {
    if (cleanupTimer) clearTimeout(cleanupTimer);
    signal?.removeEventListener('abort', stop);
  }
}

/**
 * Encode an image2pipe PNG stream (with optional stereo float32 PCM) into a 4K-capable
 * ProRes 4444 straight-alpha MOV and verify `ap4h` + `alphaextract`.
 */
export async function encodeProRes4444AlphaFromPngStream(
  framesPath: string,
  outputMovPath: string,
  plan: ProRes4444Plan,
  options: ProRes4444EncodeOptions = {},
): Promise<ProRes4444Artifact> {
  validateProRes4444Plan(plan);
  const outDir = dirname(outputMovPath);
  mkdirSync(outDir, { recursive: true });
  assertProresAlphaDiskHeadroom(outDir);

  const ffmpegBin = options.ffmpegPath ?? 'ffmpeg';
  const sizeLimitError = 'The ProRes MOV exceeded its 32 GiB output limit.';
  const args = buildProRes4444EncodeArgs(
    { kind: 'image2pipe-png', framesPath },
    outputMovPath,
    plan,
    {
      pcmPath: options.pcmPath,
      platform: options.platform,
      encoder: options.encoder,
      overwrite: false,
    },
  );

  try {
    await runProcess(ffmpegBin, args, {
      signal: options.signal,
      stallMs: options.stallMs,
      checkSpace: () => assertProresAlphaDiskHeadroom(outDir),
    });
  } catch (error) {
    if (
      error instanceof Error &&
      (error.message === PRORES_CLEANUP_UNCONFIRMED ||
        error.message === 'The ProRes 4444 alpha export was stopped.')
    ) {
      throw error;
    }
    let outputBytes = 0;
    try {
      outputBytes = statSync(outputMovPath, { throwIfNoEntry: false })?.size ?? 0;
    } catch {
      /* preserve encoder error */
    }
    if (outputBytes >= PRORES_FILE_LIMIT_BYTES) throw new Error(sizeLimitError, { cause: error });
    if (
      error instanceof Error &&
      /no space left on device|disk full|enospc/iu.test(error.message)
    ) {
      throw new Error('The ProRes staging volume ran out of disk space.', { cause: error });
    }
    throw error;
  }

  const outputBytes = statSync(outputMovPath).size;
  if (outputBytes > PRORES_FILE_LIMIT_BYTES) throw new Error(sizeLimitError);
  if (options.verify === false) {
    const hasAudio = Boolean(options.pcmPath) || plan.includeSilentAudioTrack === true;
    return {
      container: 'mov',
      videoCodec: 'prores',
      codecTag: 'ap4h',
      pixelFormat: options.platform === 'darwin' ? 'ayuv64le' : 'yuva444p10le',
      alpha: true,
      width: plan.width,
      height: plan.height,
      frameRate: plan.rate.num / plan.rate.den,
      decodedFrames: plan.frameCount,
      hasAudio,
      ...(hasAudio ? { audioCodec: 'pcm_s24le' as const, sampleRate: 48_000, channels: 2 } : {}),
    };
  }
  return (
    await verifyProRes4444Alpha(outputMovPath, options.signal, plan, {
      ffmpegPath: options.ffmpegPath,
      ffprobePath: options.ffprobePath,
      expectAudio: Boolean(options.pcmPath) || plan.includeSilentAudioTrack === true,
    })
  ).artifact;
}

/**
 * Encode raw RGBA frames (sync array or async stream) directly into a 4K-capable ProRes 4444
 * alpha MOV via stdin, using atomic temp-file rename and `ap4h` + `alphaextract` verification.
 */
export async function encodeProRes4444AlphaFromRgbaFrames(
  frames: readonly Uint8Array[] | AsyncIterable<Uint8Array>,
  outputMovPath: string,
  plan: ProRes4444Plan,
  options: ProRes4444EncodeOptions = {},
): Promise<ProRes4444Artifact> {
  validateProRes4444Plan(plan);
  const outDir = dirname(outputMovPath);
  mkdirSync(outDir, { recursive: true });
  assertProresAlphaDiskHeadroom(outDir);

  const bytesPerFrame = plan.width * plan.height * 4;
  const temporaryPath = join(outDir, `.${basename(outputMovPath)}.${randomUUID()}.partial.mov`);
  const ffmpegBin = options.ffmpegPath ?? 'ffmpeg';
  const args = buildProRes4444EncodeArgs({ kind: 'raw-rgba-stdin' }, temporaryPath, plan, {
    pcmPath: options.pcmPath,
    platform: options.platform,
    encoder: options.encoder,
    overwrite: true,
  });

  const alive = { at: Date.now() };
  let stderr = '';
  let spawnError: Error | undefined;
  let spaceError: unknown;
  const child = spawn(ffmpegBin, args, {
    shell: false,
    windowsHide: true,
    stdio: ['pipe', 'ignore', 'pipe'],
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    const frame = parseFfmpegProgressFrame(chunk);
    if (frame !== undefined) alive.at = Date.now();
    stderr = (stderr + chunk).slice(-8000);
  });
  child.stdin.on('error', () => undefined);

  const closed = new Promise<number | null>((resolve) => {
    child.once('error', (error) => {
      spawnError = error;
    });
    child.once('close', resolve);
  });

  const stop = () => {
    child.kill();
  };
  const spaceTimer = setInterval(() => {
    try {
      assertProresAlphaDiskHeadroom(outDir);
    } catch (error) {
      spaceError = error;
      stop();
    }
  }, 250);
  options.signal?.addEventListener('abort', stop, { once: true });

  const writeFrame = async (frame: Uint8Array): Promise<void> => {
    if (frame.byteLength !== bytesPerFrame) {
      throw new RangeError(`Every RGBA frame must contain exactly ${bytesPerFrame} bytes.`);
    }
    alive.at = Date.now();
    if (!child.stdin.write(Buffer.from(frame.buffer, frame.byteOffset, frame.byteLength))) {
      await encoderWait(
        new Promise<void>((resolve) => {
          child.stdin.once('drain', resolve);
        }),
        { signal: options.signal, stallMs: options.stallMs ?? DEFAULT_STALL_MS, alive },
      );
    }
  };

  try {
    let writtenFrames = 0;
    if (Array.isArray(frames)) {
      for (const frame of frames) {
        if (options.signal?.aborted) throw new Error('The ProRes 4444 alpha export was stopped.');
        await writeFrame(frame);
        writtenFrames += 1;
      }
    } else {
      for await (const frame of frames as AsyncIterable<Uint8Array>) {
        if (options.signal?.aborted) throw new Error('The ProRes 4444 alpha export was stopped.');
        await writeFrame(frame);
        writtenFrames += 1;
      }
    }
    if (writtenFrames !== plan.frameCount) {
      throw new RangeError(
        `Expected ${plan.frameCount} RGBA frames for ProRes 4444 encode, received ${writtenFrames}.`,
      );
    }
    child.stdin.end();

    const code = await encoderWait(closed, {
      signal: options.signal,
      stallMs: options.stallMs ?? DEFAULT_STALL_MS,
      alive,
    });
    if (options.signal?.aborted) throw new Error('The ProRes 4444 alpha export was stopped.');
    if (spaceError !== undefined) throw spaceError;
    if (spawnError) throw new Error(`${ffmpegBin} could not start`, { cause: spawnError });
    if (code !== 0) throw new Error(`${ffmpegBin} failed: ${stderr}`);

    const verified =
      options.verify === false
        ? {
            container: 'mov' as const,
            videoCodec: 'prores' as const,
            codecTag: 'ap4h' as const,
            pixelFormat: options.platform === 'darwin' ? 'ayuv64le' : 'yuva444p10le',
            alpha: true as const,
            width: plan.width,
            height: plan.height,
            frameRate: plan.rate.num / plan.rate.den,
            decodedFrames: plan.frameCount,
            hasAudio: Boolean(options.pcmPath) || plan.includeSilentAudioTrack === true,
          }
        : (
            await verifyProRes4444Alpha(temporaryPath, options.signal, plan, {
              ffmpegPath: options.ffmpegPath,
              ffprobePath: options.ffprobePath,
              expectAudio: Boolean(options.pcmPath) || plan.includeSilentAudioTrack === true,
            })
          ).artifact;

    renameSync(temporaryPath, outputMovPath);
    return verified;
  } catch (error) {
    stop();
    let closeTimer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      closed,
      new Promise<void>((resolve) => {
        closeTimer = setTimeout(resolve, 3_000);
        closeTimer.unref?.();
      }),
    ]);
    if (closeTimer !== undefined) clearTimeout(closeTimer);
    if (existsSync(temporaryPath)) {
      rmSync(temporaryPath, { force: true, maxRetries: 5, retryDelay: 50 });
    }
    throw error;
  } finally {
    clearInterval(spaceTimer);
    options.signal?.removeEventListener('abort', stop);
  }
}

/**
 * Probe and decode a 4K-capable ProRes 4444 alpha MOV (`ap4h` + `alphaextract`),
 * supporting both silent video-only overlays and muxed 48 kHz stereo PCM MOVs.
 */
export async function verifyProRes4444Alpha(
  inputMovPath: string,
  signal?: AbortSignal,
  expected?: ProRes4444Plan,
  options: {
    readonly ffmpegPath?: string | undefined;
    readonly ffprobePath?: string | undefined;
    readonly expectAudio?: boolean | undefined;
  } = {},
): Promise<ProRes4444Verification> {
  const ffmpegBin = options.ffmpegPath ?? 'ffmpeg';
  const ffprobeBin = options.ffprobePath ?? 'ffprobe';
  const safeInput = [
    '-protocol_whitelist',
    'file',
    '-f',
    'mov',
    '-enable_drefs',
    '0',
    '-use_absolute_path',
    '0',
  ];
  const json = await runProcess(
    ffprobeBin,
    [
      '-v',
      'error',
      '-count_frames',
      '-show_entries',
      'stream=codec_type,codec_name,codec_tag_string,pix_fmt,width,height,nb_read_frames,r_frame_rate,avg_frame_rate,sample_rate,channels,duration_ts,time_base,color_range,color_space,color_transfer,color_primaries',
      ...safeInput,
      '-of',
      'json',
      inputMovPath,
    ],
    { signal },
  );

  const data = JSON.parse(json) as { streams?: Record<string, unknown>[] };
  const videos = data.streams?.filter((s) => s.codec_type === 'video') ?? [];
  const audios = data.streams?.filter((s) => s.codec_type === 'audio') ?? [];
  const video = videos[0];
  const audio = audios[0];

  const matchesRate = (value: unknown, rate: { readonly num: number; readonly den: number }) => {
    if (typeof value !== 'string' || !/^\d+\/\d+$/.test(value)) return false;
    const [num, den] = value.split('/').map(BigInt);
    return den !== 0n && num! * BigInt(rate.den) === den! * BigInt(rate.num);
  };

  const width = video?.width;
  const height = video?.height;
  const frameCount = Number(video?.nb_read_frames);
  const frameRateRaw = video?.r_frame_rate;
  const rateParts =
    typeof frameRateRaw === 'string' && /^\d+\/\d+$/.test(frameRateRaw)
      ? frameRateRaw.split('/').map(Number)
      : [];
  const rate = { num: rateParts[0] ?? 0, den: rateParts[1] ?? 0 };
  const pixFmt = typeof video?.pix_fmt === 'string' ? video.pix_fmt : '';

  const expectedAudio =
    options.expectAudio ??
    (expected !== undefined
      ? (expected.audioFrames !== undefined && expected.audioFrames > 0) ||
        expected.includeSilentAudioTrack === true
      : audios.length > 0);

  const audioCountValid = expectedAudio ? audios.length === 1 : audios.length === 0;
  if (
    videos.length !== 1 ||
    !audioCountValid ||
    video?.codec_name !== 'prores' ||
    video.codec_tag_string !== 'ap4h' ||
    !ALPHA_PRORES_PIX_FMTS.has(pixFmt) ||
    typeof width !== 'number' ||
    !Number.isSafeInteger(width) ||
    width < 1 ||
    width > PRORES_MAX_WIDTH ||
    typeof height !== 'number' ||
    !Number.isSafeInteger(height) ||
    height < 1 ||
    height > PRORES_MAX_HEIGHT ||
    width * height > PRORES_MAX_PIXELS ||
    !Number.isSafeInteger(frameCount) ||
    frameCount < 1 ||
    frameCount > 72_000 ||
    !Number.isSafeInteger(rate.num) ||
    rate.num < 1 ||
    !Number.isSafeInteger(rate.den) ||
    rate.den < 1 ||
    rate.num / rate.den > 120 ||
    !matchesRate(video.r_frame_rate, rate) ||
    !matchesRate(video.avg_frame_rate, rate) ||
    (expected !== undefined &&
      (width !== expected.width ||
        height !== expected.height ||
        frameCount !== expected.frameCount ||
        !matchesRate(video.r_frame_rate, expected.rate) ||
        !matchesRate(video.avg_frame_rate, expected.rate)))
  ) {
    throw new Error('The ProRes 4444 output did not match the expected alpha video stream.');
  }

  let decodedAudioSamples: number | undefined;
  if (expectedAudio && audio !== undefined) {
    const audioSamples = Number(audio.duration_ts);
    if (
      audio.codec_name !== 'pcm_s24le' ||
      Number(audio.sample_rate) !== 48_000 ||
      audio.channels !== 2 ||
      audio.time_base !== '1/48000' ||
      !Number.isSafeInteger(audioSamples) ||
      audioSamples < 1 ||
      audioSamples > 600 * 48_000 ||
      (expected?.audioFrames !== undefined &&
        expected.audioFrames > 0 &&
        Math.abs(audioSamples - expected.audioFrames) > 1)
    ) {
      throw new Error('The ProRes 4444 output audio stream did not match 48 kHz stereo pcm_s24le.');
    }
    const pcmBytes = await runDecodedPcmBytes(
      ffmpegBin,
      [
        '-v',
        'error',
        '-xerror',
        ...safeInput,
        '-i',
        inputMovPath,
        '-map',
        '0:v:0',
        '-f',
        'null',
        '-',
        '-map',
        '0:a:0',
        '-ar',
        '48000',
        '-ac',
        '2',
        '-c:a',
        'pcm_s16le',
        '-f',
        's16le',
        'pipe:1',
      ],
      signal,
    );
    if (pcmBytes === 0 || pcmBytes % 4 !== 0) {
      throw new Error('The ProRes MOV did not decode any complete stereo PCM samples.');
    }
    decodedAudioSamples = pcmBytes / 4;
    if (Math.abs(decodedAudioSamples - audioSamples) > 1) {
      throw new Error('The decoded PCM sample count did not match the ProRes MOV audio stream.');
    }
  }

  // Decode the full alpha plane strictly with -xerror.
  await runProcess(
    ffmpegBin,
    [
      '-v',
      'error',
      '-xerror',
      ...safeInput,
      '-i',
      inputMovPath,
      '-map',
      '0:v:0',
      '-vf',
      'alphaextract',
      '-f',
      'null',
      '-',
    ],
    { signal },
  );

  const normalizedRate = rate.num / rate.den;
  const durationUs = Math.round((frameCount * rate.den * 1_000_000) / rate.num);
  const artifact: ProRes4444Artifact = {
    container: 'mov',
    videoCodec: 'prores',
    codecTag: 'ap4h',
    pixelFormat: pixFmt,
    alpha: true,
    width,
    height,
    frameRate: normalizedRate,
    decodedFrames: frameCount,
    hasAudio: expectedAudio,
    ...(expectedAudio && decodedAudioSamples !== undefined
      ? {
          audioCodec: 'pcm_s24le' as const,
          decodedAudioFrames: decodedAudioSamples,
          sampleRate: 48_000,
          channels: 2,
        }
      : {}),
  };
  const report = {
    container: 'mov',
    durationUs,
    videoTrackCount: 1,
    decodedVideoFrames: frameCount,
    videoTracks: [
      {
        codec: 'prores',
        codecTag: 'ap4h',
        pixelFormat: pixFmt,
        alphaDecoded: true,
        width,
        height,
        decodedFrames: frameCount,
        frameRate: normalizedRate,
      },
    ],
    audioTrackCount: expectedAudio ? 1 : 0,
    ...(expectedAudio && decodedAudioSamples !== undefined
      ? {
          decodedAudioFrames: decodedAudioSamples,
          audioTracks: [
            {
              codec: 'pcm_s24le',
              sampleRate: 48_000,
              channels: 2,
              decodedFrames: decodedAudioSamples,
            },
          ],
        }
      : { audioTracks: [] }),
  };
  return { artifact, report };
}
