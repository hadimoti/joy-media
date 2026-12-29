import { spawn } from 'node:child_process';
import { statfsSync, statSync } from 'node:fs';
import { dirname } from 'node:path';

const MAX_PCM_DECODE_BYTES = 600 * 48_000 * 2 * 2;
export const PRORES_MAX_WIDTH = 3840;
export const PRORES_MAX_HEIGHT = 2160;
export const PRORES_MAX_PIXELS = PRORES_MAX_WIDTH * PRORES_MAX_HEIGHT;
export const PRORES_FILE_LIMIT_BYTES = 32 * 1024 ** 3;
export const PRORES_CLEANUP_UNCONFIRMED =
  'The native ProRes process cleanup could not be confirmed.';
const PRORES_DISK_RESERVE_BYTES = 1024n ** 3n;
export const ALPHA_PRORES_PIX_FMTS = new Set(['yuva444p12le', 'yuva444p10le', 'ayuv64le']);

/** This is a free-space check, not a reservation against concurrent writers. */
export function assertProresDiskHeadroom(directory: string, pendingBytes = 0): void {
  if (!Number.isSafeInteger(pendingBytes) || pendingBytes < 0)
    throw new Error('Invalid ProRes staging size.');
  let free: bigint;
  try {
    const info = statfsSync(directory, { bigint: true });
    if (info.bsize <= 0n || info.bavail < 0n) throw new Error('Invalid filesystem statistics.');
    free = info.bsize * info.bavail;
  } catch (error) {
    throw new Error('Unable to check free space on the ProRes staging volume.', { cause: error });
  }
  if (free < PRORES_DISK_RESERVE_BYTES + BigInt(pendingBytes))
    throw new Error(
      'Not enough free space on the ProRes staging volume; keep at least 1 GiB free.',
    );
}

export interface ProresPlan {
  readonly width: number;
  readonly height: number;
  readonly frameCount: number;
  readonly durationUs: number;
  readonly rate: { readonly num: number; readonly den: number };
  /** Omit or set to 0 for silent video-only ProRes 4444 alpha overlay MOVs. */
  readonly audioFrames?: number | undefined;
}

/** The arguments are fixed; all paths are private renderer-owned staging paths. */
async function run(
  command: string,
  args: readonly string[],
  signal: AbortSignal,
  checkSpace?: () => void,
): Promise<string> {
  if (signal.aborted) throw new Error('The native ProRes export was stopped.');
  checkSpace?.();
  const child = spawn(command, args, {
    shell: false,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    stdout = (stdout + chunk).slice(-1_000_000);
  });
  child.stderr.on('data', (chunk: string) => {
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
  signal.addEventListener('abort', stop, { once: true });
  if (signal.aborted) stop();
  let spawnError: Error | undefined;
  try {
    const closed = new Promise<number | null>((resolve) => {
      child.once('error', (error) => {
        spawnError = error;
      });
      child.once('close', resolve);
    });
    const code = await Promise.race([closed, unconfirmed]);
    if (signal.aborted) throw new Error('The native ProRes export was stopped.');
    if (spaceError !== undefined) throw spaceError;
    if (spawnError) throw new Error(`${command} could not start`, { cause: spawnError });
    if (code !== 0) throw new Error(`${command} failed: ${stderr}`);
    return stdout;
  } finally {
    if (cleanupTimer) clearTimeout(cleanupTimer);
    if (spaceTimer) clearInterval(spaceTimer);
    signal.removeEventListener('abort', stop);
  }
}

/** Encode 4K-capable alpha-bearing PNG frames (with optional stereo float PCM) and verify the complete MOV. */
export async function encodeNativeProres(
  frames: string,
  pcm: string | null | undefined,
  output: string,
  plan: ProresPlan,
  signal: AbortSignal,
  options: { readonly platform?: NodeJS.Platform | undefined } = {},
): Promise<Record<string, unknown>> {
  const { width, height, frameCount, rate, audioFrames, durationUs } = plan;
  const hasAudio =
    typeof pcm === 'string' && pcm.length > 0 && audioFrames !== undefined && audioFrames > 0;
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
    (hasAudio && Math.abs(audioFrames - Math.round((durationUs * 48_000) / 1_000_000)) > 1) ||
    (typeof pcm === 'string' && pcm.length > 0 && !hasAudio) ||
    (!pcm && audioFrames !== undefined && audioFrames > 0)
  )
    throw new Error('Invalid ProRes render plan.');
  const sizeLimitError = 'The ProRes MOV exceeded its 32 GiB output limit.';
  const targetPlatform = options.platform ?? process.platform;
  const useVideoToolbox = targetPlatform === 'darwin';
  const encodeVideoArgs = useVideoToolbox
    ? [
        '-vf',
        'format=bgra,setparams=colorspace=bt709:color_primaries=bt709:color_trc=bt709',
        '-color_range',
        'tv',
        '-colorspace',
        'bt709',
        '-color_primaries',
        'bt709',
        '-color_trc',
        'bt709',
        '-c:v',
        'prores_videotoolbox',
        '-profile:v',
        '4444',
        '-pix_fmt',
        'ayuv64le',
      ]
    : [
        // Renderer PNGs contain sRGB values. Convert only the RGB-to-YUV matrix and
        // range; retain the sRGB transfer rather than relabeling it as BT.709.
        '-vf',
        'scale=in_range=full:out_range=tv:out_color_matrix=bt709,setparams=range=limited:color_primaries=bt709:color_trc=iec61966-2-1:colorspace=bt709',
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
        '-c:v',
        'prores_ks',
        '-profile:v',
        '4',
        '-pix_fmt',
        'yuva444p10le',
        '-alpha_bits',
        '16',
      ];
  try {
    await run(
      'ffmpeg',
      [
        '-nostdin',
        '-v',
        'error',
        '-n',
        '-f',
        'image2pipe',
        '-framerate',
        `${rate.num}/${rate.den}`,
        '-c:v',
        'png',
        '-i',
        frames,
        ...(hasAudio
          ? ['-f', 'f32le', '-ar', '48000', '-ac', '2', '-i', pcm, '-map', '0:v:0', '-map', '1:a:0']
          : ['-map', '0:v:0', '-an']),
        ...encodeVideoArgs,
        ...(hasAudio ? ['-c:a', 'pcm_s24le'] : []),
        '-fs',
        String(PRORES_FILE_LIMIT_BYTES),
        '-f',
        'mov',
        output,
      ],
      signal,
      () => assertProresDiskHeadroom(dirname(output)),
    );
  } catch (error) {
    if (
      error instanceof Error &&
      (error.message === PRORES_CLEANUP_UNCONFIRMED ||
        error.message === 'The native ProRes export was stopped.')
    )
      throw error;
    let outputBytes = 0;
    try {
      outputBytes = statSync(output, { throwIfNoEntry: false })?.size ?? 0;
    } catch {
      /* preserve the encoder error */
    }
    if (outputBytes >= PRORES_FILE_LIMIT_BYTES) throw new Error(sizeLimitError, { cause: error });
    if (error instanceof Error && /no space left on device|disk full|enospc/iu.test(error.message))
      throw new Error('The ProRes staging volume ran out of disk space.', { cause: error });
    throw error;
  }
  const outputBytes = statSync(output).size;
  if (outputBytes > PRORES_FILE_LIMIT_BYTES) throw new Error(sizeLimitError);
  try {
    return (await verifyNativeProres(output, signal, plan)).artifact;
  } catch (error) {
    if (
      error instanceof Error &&
      (error.message === PRORES_CLEANUP_UNCONFIRMED ||
        error.message === 'The native ProRes export was stopped.')
    )
      throw error;
    if (outputBytes >= PRORES_FILE_LIMIT_BYTES - 64 * 1024 * 1024)
      throw new Error('The ProRes MOV could not be verified near its 32 GiB output limit.', {
        cause: error,
      });
    throw error;
  }
}

export interface NativeProresVerification {
  readonly artifact: Readonly<Record<string, unknown>>;
  readonly report: Readonly<Record<string, unknown>>;
}

/** Probe and fully decode a private ProRes MOV, including its alpha plane and PCM samples. */
export async function verifyNativeProres(
  input: string,
  signal: AbortSignal,
  expected?: ProresPlan,
): Promise<NativeProresVerification> {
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
  const json = await run(
    'ffprobe',
    [
      '-v',
      'error',
      '-count_frames',
      '-show_entries',
      'stream=codec_type,codec_name,codec_tag_string,pix_fmt,width,height,nb_read_frames,r_frame_rate,avg_frame_rate,sample_rate,channels,duration_ts,time_base,color_range,color_space,color_transfer,color_primaries',
      ...safeInput,
      '-of',
      'json',
      input,
    ],
    signal,
  );
  const data = JSON.parse(json) as { streams?: Record<string, unknown>[] };
  const videos = data.streams?.filter((stream) => stream.codec_type === 'video') ?? [];
  const audios = data.streams?.filter((stream) => stream.codec_type === 'audio') ?? [];
  const video = videos[0];
  const audio = audios[0];
  const matchesRate = (value: unknown, rate: ProresPlan['rate']) => {
    if (typeof value !== 'string' || !/^\d+\/\d+$/.test(value)) return false;
    const [num, den] = value.split('/').map(BigInt);
    return den !== 0n && num! * BigInt(rate.den) === den! * BigInt(rate.num);
  };
  const width = video?.width;
  const height = video?.height;
  const frameCount = Number(video?.nb_read_frames);
  const frameRate = video?.r_frame_rate;
  const audioSamples = Number(audio?.duration_ts);
  const rateParts =
    typeof frameRate === 'string' && /^\d+\/\d+$/.test(frameRate)
      ? frameRate.split('/').map(Number)
      : [];
  const rate = { num: rateParts[0] ?? 0, den: rateParts[1] ?? 0 };
  let resolvedColorRange = video?.color_range;
  if (expected !== undefined && resolvedColorRange === undefined && video !== undefined) {
    // FFmpeg 6.x MOV demuxers omit stream-level color_range on ProRes colr atoms, while
    // the ProRes frame bitstream header preserves color_range. Probe frame 0 as fallback.
    const frameJson = await run(
      'ffprobe',
      [
        '-v',
        'error',
        '-select_streams',
        'v:0',
        '-read_intervals',
        '%+#1',
        '-show_entries',
        'frame=color_range',
        ...safeInput,
        '-of',
        'json',
        input,
      ],
      signal,
    );
    const frameData = JSON.parse(frameJson) as { frames?: { color_range?: unknown }[] };
    resolvedColorRange = frameData.frames?.[0]?.color_range;
  }
  const expectAudio =
    expected !== undefined
      ? expected.audioFrames !== undefined && expected.audioFrames > 0
      : audios.length > 0;
  const audioCountValid = expectAudio ? audios.length === 1 : audios.length === 0;
  const pixFmt = typeof video?.pix_fmt === 'string' ? video.pix_fmt : '';
  const validColorTransfer =
    video?.color_transfer === 'iec61966-2-1' || video?.color_transfer === 'bt709';
  if (
    videos.length !== 1 ||
    !audioCountValid ||
    video?.codec_name !== 'prores' ||
    video.codec_tag_string !== 'ap4h' ||
    !ALPHA_PRORES_PIX_FMTS.has(pixFmt) ||
    !Number.isSafeInteger(width) ||
    (width as number) < 1 ||
    (width as number) > PRORES_MAX_WIDTH ||
    !Number.isSafeInteger(height) ||
    (height as number) < 1 ||
    (height as number) > PRORES_MAX_HEIGHT ||
    (width as number) * (height as number) > PRORES_MAX_PIXELS ||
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
    (expectAudio &&
      (!Number.isSafeInteger(audioSamples) ||
        audioSamples < 1 ||
        audioSamples > 600 * 48_000 ||
        audio?.codec_name !== 'pcm_s24le' ||
        Number(audio.sample_rate) !== 48000 ||
        audio.channels !== 2 ||
        audio.time_base !== '1/48000' ||
        !Number.isSafeInteger(audio.duration_ts))) ||
    (expected !== undefined &&
      (resolvedColorRange !== 'tv' ||
        video.color_space !== 'bt709' ||
        !validColorTransfer ||
        video.color_primaries !== 'bt709' ||
        width !== expected.width ||
        height !== expected.height ||
        frameCount !== expected.frameCount ||
        !matchesRate(video.r_frame_rate, expected.rate) ||
        !matchesRate(video.avg_frame_rate, expected.rate) ||
        (expectAudio &&
          expected.audioFrames !== undefined &&
          Math.abs(audioSamples - expected.audioFrames) > 1)))
  )
    throw new Error('The ProRes output did not match the planned alpha and audio streams.');

  let decodedAudioSamples: number | undefined;
  if (expectAudio) {
    const pcmBytes = await runDecodedProresPcm(
      [
        '-v',
        'error',
        '-xerror',
        ...safeInput,
        '-i',
        input,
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
    if (pcmBytes === 0 || pcmBytes % 4 !== 0)
      throw new Error('The ProRes MOV did not decode any complete stereo PCM samples.');
    decodedAudioSamples = pcmBytes / 4;
    if (Math.abs(decodedAudioSamples - audioSamples) > 1)
      throw new Error('The decoded PCM sample count did not match the ProRes MOV audio stream.');
  }
  await run(
    'ffmpeg',
    [
      '-v',
      'error',
      '-xerror',
      ...safeInput,
      '-i',
      input,
      '-map',
      '0:v:0',
      '-vf',
      'alphaextract',
      '-f',
      'null',
      '-',
    ],
    signal,
  );

  const normalizedRate = rate.num / rate.den;
  const durationUs = Math.round((frameCount * rate.den * 1_000_000) / rate.num);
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
    audioTrackCount: expectAudio ? 1 : 0,
    ...(expectAudio && decodedAudioSamples !== undefined
      ? {
          decodedAudioFrames: decodedAudioSamples,
          audioTracks: [
            {
              codec: 'pcm_s24le',
              sampleRate: 48000,
              channels: 2,
              decodedFrames: decodedAudioSamples,
            },
          ],
        }
      : { audioTracks: [] }),
  };
  return {
    artifact: {
      container: 'mov',
      videoCodec: 'prores',
      ...(expectAudio && decodedAudioSamples !== undefined
        ? {
            audioCodec: 'pcm_s24le',
            decodedAudioFrames: decodedAudioSamples,
            sampleRate: 48000,
            channels: 2,
          }
        : {}),
      alpha: true,
      width,
      height,
      frameRate: normalizedRate,
      decodedFrames: frameCount,
    },
    report,
  };
}

async function runDecodedProresPcm(args: readonly string[], signal: AbortSignal): Promise<number> {
  if (signal.aborted) throw new Error('The native ProRes export was stopped.');
  const child = spawn('ffmpeg', args, {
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
  const stop = () => {
    child.kill();
    cleanupTimer ??= setTimeout(
      () => rejectUnconfirmed(new Error(PRORES_CLEANUP_UNCONFIRMED)),
      3000,
    );
  };
  signal.addEventListener('abort', stop, { once: true });
  if (signal.aborted) stop();
  try {
    const closed = new Promise<number | null>((resolve) => {
      child.once('error', (error) => {
        spawnError = error;
      });
      child.once('close', resolve);
    });
    const code = await Promise.race([closed, unconfirmed]);
    if (signal.aborted) throw new Error('The native ProRes export was stopped.');
    if (outputError) throw outputError;
    if (spawnError) throw new Error('ffmpeg could not start', { cause: spawnError });
    if (code !== 0) throw new Error(`ffmpeg failed while decoding ProRes MOV: ${stderr}`);
    return pcmBytes;
  } finally {
    if (cleanupTimer) clearTimeout(cleanupTimer);
    signal.removeEventListener('abort', stop);
  }
}
