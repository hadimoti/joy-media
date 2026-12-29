import { EXPORT_BT709_COLOR_SPACE } from '@joy-media/renderer-pixi/browser-export';

const CHECK_TIMEOUT_MS = 2_000;
const CACHE_LIMIT = 12;
const colorErrors = new Map<string, number>();

// Limited-range BT.709 swatches. Sample each patch away from the subsampling boundaries.
const SWATCHES = [
  [86, 113, 194],
  [126, 128, 128],
  [113, 90, 81],
  [65, 194, 115],
] as const;

function colorPattern(width: number, height: number) {
  const lumaSize = width * height;
  const chromaSize = lumaSize / 4;
  const data = new Uint8Array(lumaSize + chromaSize * 2);
  const x = [0, Math.floor(width / 4), width / 2];
  const y = [0, Math.floor(height / 4), height / 2];
  const offsets = [0, lumaSize, lumaSize + chromaSize];
  const samples = SWATCHES.flatMap((components, index) => {
    const column = index % 2;
    const row = Math.floor(index / 2);
    return components.map((value, plane) => {
      const scale = plane === 0 ? 2 : 1;
      const rowWidth = (width / 2) * scale;
      const startX = x[column]! * scale;
      const endX = x[column + 1]! * scale;
      const startY = y[row]! * scale;
      const endY = y[row + 1]! * scale;
      for (let sourceY = startY; sourceY < endY; sourceY++) {
        const rowStart = offsets[plane]! + sourceY * rowWidth;
        data.fill(value, rowStart + startX, rowStart + endX);
      }
      return {
        plane,
        value,
        x: Math.floor((startX + endX) / 2),
        y: Math.floor((startY + endY) / 2),
      };
    });
  });
  return { data, samples };
}

/** Measures chroma and luma changes on a real WebCodecs round trip, before rendering a project. */
export async function measureOfflineColorError(
  config: VideoEncoderConfig,
  signal?: AbortSignal,
): Promise<number | undefined> {
  if (
    signal?.aborted ||
    config.width < 4 ||
    config.height < 4 ||
    typeof VideoEncoder === 'undefined' ||
    typeof VideoDecoder === 'undefined' ||
    typeof VideoFrame === 'undefined'
  )
    return undefined;

  const key = JSON.stringify(config);
  const cached = colorErrors.get(key);
  if (cached !== undefined) return cached;

  let encoder: VideoEncoder | undefined;
  let decoder: VideoDecoder | undefined;
  let decoded: VideoFrame | undefined;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stop: () => void = () => undefined;
  let codecError: (reason: unknown) => void = () => undefined;
  const failure = new Promise<never>((_, reject) => {
    codecError = reject;
  });
  const interrupted = new Promise<undefined>((resolve) => {
    stop = () => {
      stopped = true;
      resolve(undefined);
    };
    timer = setTimeout(stop, CHECK_TIMEOUT_MS);
    signal?.addEventListener('abort', stop, { once: true });
  });

  const run = async (): Promise<number | undefined> => {
    const { width, height } = config;
    const { data, samples } = colorPattern(width, height);
    const packets: EncodedVideoChunk[] = [];
    let decoderConfig: VideoDecoderConfig | undefined;
    encoder = new VideoEncoder({
      output(chunk, metadata) {
        packets.push(chunk);
        decoderConfig = metadata?.decoderConfig ?? decoderConfig;
      },
      error: codecError,
    });
    encoder.configure(config);
    const frame = new VideoFrame(data, {
      format: 'I420',
      codedWidth: width,
      codedHeight: height,
      timestamp: 0,
      colorSpace: EXPORT_BT709_COLOR_SPACE,
    });
    try {
      encoder.encode(frame, { keyFrame: true });
    } finally {
      frame.close();
    }
    await encoder.flush();
    if (stopped || decoderConfig === undefined || packets.length === 0) return undefined;
    decoder = new VideoDecoder({
      output(frame) {
        if (stopped || decoded !== undefined) frame.close();
        else decoded = frame;
      },
      error: codecError,
    });
    decoder.configure({ ...decoderConfig, hardwareAcceleration: 'prefer-software' });
    packets.forEach((chunk) => decoder!.decode(chunk));
    await decoder.flush();
    if (stopped || decoded?.format !== 'I420') return undefined;
    const pixels = new Uint8Array(decoded.allocationSize());
    const planes = await decoded.copyTo(pixels);
    if (stopped || planes.length !== 3) return undefined;
    return samples.reduce((error, { plane, value, x, y }) => {
      const { offset, stride } = planes[plane]!;
      return error + Math.abs(value - pixels[offset + y * stride + x]!);
    }, 0);
  };

  try {
    const runPromise = run();
    // Suppress unhandled rejections from losing promises when timeout/abort wins the race.
    void runPromise.catch(() => undefined);
    void failure.catch(() => undefined);
    const error = await Promise.race([runPromise, failure, interrupted]);
    if (error !== undefined && Number.isFinite(error)) {
      if (colorErrors.size >= CACHE_LIMIT) colorErrors.delete(colorErrors.keys().next().value!);
      colorErrors.set(key, error);
      return error;
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    stopped = true;
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
    if (encoder !== undefined && encoder.state !== 'closed') encoder.close();
    if (decoder !== undefined && decoder.state !== 'closed') decoder.close();
    decoded?.close();
  }
}
