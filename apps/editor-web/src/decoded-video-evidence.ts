interface DecodedVideoFrame {
  readonly timestamp: number;
  readonly displayWidth: number;
  readonly displayHeight: number;
  close(): void;
}

export async function collectDecodedVideoEvidence(
  frames: AsyncIterable<DecodedVideoFrame>,
  signal: AbortSignal,
  expectedFrameRate?: number,
): Promise<{
  decodedFrames: number;
  firstDecodedFrame?: { width: number; height: number };
}> {
  let decodedFrames = 0;
  let firstDecodedFrame: { width: number; height: number } | undefined;
  for await (const frame of frames) {
    try {
      signal.throwIfAborted();
      if (
        expectedFrameRate !== undefined &&
        Math.abs(frame.timestamp - decodedFrames / expectedFrameRate) > 0.002
      )
        throw new Error('Decoded video cadence did not match the planned output.');
      firstDecodedFrame ??= { width: frame.displayWidth, height: frame.displayHeight };
      decodedFrames += 1;
    } finally {
      frame.close();
    }
  }
  return { decodedFrames, ...(firstDecodedFrame !== undefined && { firstDecodedFrame }) };
}
