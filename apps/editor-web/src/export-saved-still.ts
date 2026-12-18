import {
  createIsolatedCompositionCapture,
  type IsolatedCompositionCaptureInput,
} from './media-observation/isolated-composition-capture.js';
import {
  resolveExportDeliveryOutcome,
  type ExportDeliveryOutcome,
  type FrozenExportApproval,
} from './export-draft.js';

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

/**
 * Runs Still PNG export through a frozen approval with explicit save-picker cancellation,
 * abort, and failure outcomes so no duplicate artifact or unintended write can occur (7B.1-04).
 */
export async function exportSavedStillPngWithOutcome(
  input: IsolatedCompositionCaptureInput & {
    readonly approval: FrozenExportApproval;
    readonly assertCurrent: (signal: AbortSignal) => Promise<void>;
    readonly pickOutputFilename?:
      ((suggested: string, signal: AbortSignal) => Promise<string | null>) | undefined;
    readonly download: (blob: Blob, filename: string) => void;
    readonly signal: AbortSignal;
  },
): Promise<ExportDeliveryOutcome> {
  const { approval, signal } = input;
  if (signal.aborted) {
    return resolveExportDeliveryOutcome(approval, { kind: 'aborted' });
  }
  let targetFilename = approval.filename;
  if (input.pickOutputFilename !== undefined) {
    const chosen = await input.pickOutputFilename(approval.filename, signal);
    if (signal.aborted) {
      return resolveExportDeliveryOutcome(approval, { kind: 'aborted' });
    }
    if (chosen === null || chosen.trim().length === 0) {
      return resolveExportDeliveryOutcome(approval, { kind: 'picker-cancelled' });
    }
    targetFilename = chosen;
  }
  let published = false;
  try {
    await exportSavedStillPng({
      ...input,
      timeUs: approval.playheadTimeUs ?? 0,
      filename: targetFilename,
      download(blob, filename) {
        if (published) return;
        published = true;
        input.download(blob, filename);
      },
    });
    return resolveExportDeliveryOutcome(approval, {
      kind: 'completed',
      filename: targetFilename,
    });
  } catch (error) {
    if (signal.aborted) {
      return resolveExportDeliveryOutcome(approval, { kind: 'aborted' });
    }
    return resolveExportDeliveryOutcome(approval, {
      kind: 'worker-failed',
      reason: error instanceof Error ? error.message : 'Still PNG export failed.',
    });
  }
}
