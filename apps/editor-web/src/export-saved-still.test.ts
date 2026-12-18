import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IsolatedCompositionCaptureInput } from './media-observation/isolated-composition-capture.js';

const mocks = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock('./media-observation/isolated-composition-capture.js', () => ({
  createIsolatedCompositionCapture: mocks.create,
}));
import { exportSavedStillPng, exportSavedStillPngWithOutcome } from './export-saved-still.js';
import {
  approveExportDraft,
  createExportDraft,
  formatDeterministicExportFilename,
  updateExportDraft,
  verifyDecodedStillPngArtifact,
} from './export-draft.js';

describe('saved still export handoff', () => {
  const signal = new AbortController().signal;
  let release: ReturnType<typeof vi.fn>;
  let download: ReturnType<typeof vi.fn>;
  let assertCurrent: ReturnType<typeof vi.fn>;
  let paintFrame: ReturnType<typeof vi.fn>;
  let check: ReturnType<typeof vi.fn>;
  const png = new Blob(['synthetic png'], { type: 'image/png' });
  beforeEach(() => {
    release = vi.fn();
    download = vi.fn();
    assertCurrent = vi.fn(async () => undefined);
    paintFrame = vi.fn(async () => ({
      toBlob: (callback: (blob: Blob | null) => void, type: string) => {
        expect(type).toBe('image/png');
        callback(png);
      },
    }));
    check = vi.fn(async () => ({ asset: 'ready', font: 'ready', scene: 'ready', shader: 'ready' }));
    mocks.create.mockReturnValue({
      composition: { snapshot: {}, readiness: { check } },
      paintFrame,
      release,
    });
  });
  function run(visualObjects: Record<string, unknown> = {}) {
    return exportSavedStillPng({
      visualProject: { visualObjects } as IsolatedCompositionCaptureInput['visualProject'],
      timelineProject: {} as IsolatedCompositionCaptureInput['timelineProject'],
      loadProjectAssetBlob: async () => undefined,
      timeUs: 123,
      signal,
      assertCurrent,
      download,
      filename: 'still.png',
    });
  }
  it('renders the requested frame and downloads the encoded PNG after revalidation', async () => {
    await run();
    expect(mocks.create).toHaveBeenLastCalledWith(
      expect.objectContaining({ requireCustomLuts: true }),
    );
    expect(paintFrame).toHaveBeenCalledWith(123, signal);
    expect(assertCurrent).toHaveBeenCalledTimes(2);
    expect(download).toHaveBeenCalledWith(png, 'still.png');
    expect(release).toHaveBeenCalledOnce();
  });
  it('refuses missing readiness and releases capture', async () => {
    check.mockResolvedValue({ asset: 'missing', font: 'ready', scene: 'ready', shader: 'ready' });
    await expect(run()).rejects.toThrow(/dependencies/);
    expect(paintFrame).not.toHaveBeenCalled();
    expect(download).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledOnce();
  });
  it('does not publish if the saved revision becomes stale', async () => {
    assertCurrent.mockRejectedValueOnce(undefined).mockRejectedValueOnce(new Error('stale'));
    assertCurrent
      .mockReset()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('stale'));
    await expect(run()).rejects.toThrow('stale');
    expect(download).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledOnce();
  });
  it('refuses HTML scenes whose resources bypass original provenance', async () => {
    await expect(run({ scene: { kind: 'html-scene' } })).rejects.toThrow(/HTML scenes/);
    expect(download).not.toHaveBeenCalled();
  });
  it('does not publish when capture cannot resolve a required original', async () => {
    paintFrame.mockRejectedValue(new Error('Required project media is unavailable'));
    await expect(run()).rejects.toThrow('Required project media is unavailable');
    expect(download).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledOnce();
  });
  it('fails if PNG encoding returns no data', async () => {
    paintFrame.mockResolvedValue({
      toBlob: (callback: (blob: Blob | null) => void) => callback(null),
    });
    await expect(run()).rejects.toThrow('PNG encoding failed');
    expect(download).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledOnce();
  });

  it('preserves deterministic naming, picker cancellation, failure retryability, and PNG IHDR verification (7B.1-04)', async () => {
    const stage = {
      projectId: 'proj-still',
      projectTitle: 'Launch Film',
      rootCompositionId: 'root',
      projectRevision: 'rev-9',
      historyCursorSequence: 4,
      canvas: { width: 1920, height: 1080 },
      sequenceFrameRate: { num: 30, den: 1 },
      sequenceDurationUs: 10_000_000,
      playheadTimeUs: 2_500_000,
    };
    const draft = updateExportDraft(createExportDraft(stage), { targetKind: 'still-png' });
    const approved = approveExportDraft(draft, stage, {
      codecVerifierAvailable: { hevc: false, vp9: false },
    });
    expect(approved.ok).toBe(true);
    if (!approved.ok) return;

    expect(formatDeterministicExportFilename(approved.approval)).toBe('Launch Film.png');
    expect(
      formatDeterministicExportFilename(
        { filenameStem: 'launch-film', targetKind: 'mp4' },
        { batchIndex: 1, batchTotal: 3 },
      ),
    ).toBe('launch-film-part-02.mp4');

    // Picker cancellation produces truthful terminal state and writes zero files.
    const cancelled = await exportSavedStillPngWithOutcome({
      approval: approved.approval,
      visualProject: { visualObjects: {} } as IsolatedCompositionCaptureInput['visualProject'],
      timelineProject: {} as IsolatedCompositionCaptureInput['timelineProject'],
      loadProjectAssetBlob: async () => undefined,
      signal,
      assertCurrent,
      pickOutputFilename: async () => null,
      download,
    });
    expect(cancelled).toMatchObject({
      status: 'picker-cancelled',
      wroteOutput: false,
      duplicateArtifact: false,
      originalsUntouched: true,
      preservesDraft: true,
    });
    expect(download).not.toHaveBeenCalled();

    // Worker/capture failure returns truthful retryable worker-failed outcome without writing.
    paintFrame.mockRejectedValueOnce(new Error('GPU readback failed'));
    const failed = await exportSavedStillPngWithOutcome({
      approval: approved.approval,
      visualProject: { visualObjects: {} } as IsolatedCompositionCaptureInput['visualProject'],
      timelineProject: {} as IsolatedCompositionCaptureInput['timelineProject'],
      loadProjectAssetBlob: async () => undefined,
      signal,
      assertCurrent,
      download,
    });
    expect(failed).toMatchObject({
      status: 'worker-failed',
      wroteOutput: false,
      retryable: true,
      originalsUntouched: true,
    });
    expect(download).not.toHaveBeenCalled();

    // Retry succeeds cleanly with single write and verified PNG IHDR header matching authored 1920x1080.
    const validPngBytes = new Uint8Array(24);
    validPngBytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    const hdrView = new DataView(validPngBytes.buffer);
    hdrView.setUint32(16, 1920, false);
    hdrView.setUint32(20, 1080, false);
    const validPngBlob = new Blob([validPngBytes], { type: 'image/png' });
    paintFrame.mockResolvedValueOnce({
      toBlob: (cb: (blob: Blob | null) => void) => cb(validPngBlob),
    });
    const completed = await exportSavedStillPngWithOutcome({
      approval: approved.approval,
      visualProject: { visualObjects: {} } as IsolatedCompositionCaptureInput['visualProject'],
      timelineProject: {} as IsolatedCompositionCaptureInput['timelineProject'],
      loadProjectAssetBlob: async () => undefined,
      signal,
      assertCurrent,
      download,
    });
    expect(completed).toMatchObject({
      status: 'completed',
      wroteOutput: true,
      filename: 'Launch Film.png',
      fingerprint: approved.approval.fingerprint,
      originalsUntouched: true,
    });
    expect(download).toHaveBeenCalledTimes(1);
    expect(
      await verifyDecodedStillPngArtifact(validPngBlob, { width: 1920, height: 1080 }),
    ).toEqual({ ok: true, width: 1920, height: 1080, bytes: 24 });
    expect(
      await verifyDecodedStillPngArtifact(validPngBlob, { width: 1280, height: 720 }),
    ).toMatchObject({ ok: false });
  });
});
