import {
  createIsolatedCompositionCapture,
  type IsolatedCompositionCaptureInput,
} from './media-observation/isolated-composition-capture.js';

/** Render one isolated saved composition frame and hand it to the existing download boundary. */
export async function exportSavedStillPng(
  input: IsolatedCompositionCaptureInput & {
    readonly timeUs: number;
    readonly assertCurrent: (signal: AbortSignal) => Promise<void>;
    readonly download: (blob: Blob, filename: string) => void;
    readonly filename: string;
    readonly signal: AbortSignal;
  },
): Promise<void> {
  const { signal } = input;
  await input.assertCurrent(signal);
  // HTML scenes may load their own resources outside the saved-original resolver.
  if (
    Object.values(input.visualProject.visualObjects).some((object) => object.kind === 'html-scene')
  )
    throw new Error('Still export does not support HTML scenes with unverified resources.');
  const capture = createIsolatedCompositionCapture({ ...input, requireCustomLuts: true });
  try {
    const { composition } = capture;
    const readiness = await composition.readiness.check(composition.snapshot, signal);
    if (Object.values(readiness).some((state) => state !== 'ready'))
      throw new Error('Still export dependencies are missing or unavailable.');
    const canvas = await capture.paintFrame(input.timeUs, signal);
    signal.throwIfAborted();
    const blob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((value) => {
        if (value === null || value.type !== 'image/png' || value.size === 0)
          reject(new Error('PNG encoding failed.'));
        else resolve(value);
      }, 'image/png');
    });
    await input.assertCurrent(signal);
    signal.throwIfAborted();
    input.download(blob, input.filename);
  } finally {
    capture.release();
  }
}
