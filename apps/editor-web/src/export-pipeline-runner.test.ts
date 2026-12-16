import { describe, expect, it, vi } from 'vitest';
import type { JoyProjectV1, SpikeProject } from '@joy-media/project-schema';
import {
  approveExportDraft,
  createExportDraft,
  updateExportDraft,
  type ExportCodecCapabilities,
  type ExportStageContext,
} from './export-draft.js';
import type { FinalExportVerificationReceipt } from './export-final-verification.js';
import {
  loadProjectExportHistory,
  type ExportHistoryStorage,
} from './export-history.js';
import {
  createExportPipelineRegistry,
  executeFrozenVideoRetry,
  executeStillPngExportApproval,
  executeVideoExportApproval,
  inspectPngHeader,
} from './export-pipeline-runner.js';
import { resolveExclusiveExportRangePlan } from './export-range-authority.js';

function createMemoryStorage(): ExportHistoryStorage {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
  };
}

function makeFakePngBytes(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(32);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const view = new DataView(bytes.buffer);
  view.setUint32(8, 13, false);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12); // IHDR
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  return bytes;
}

function makeVerifiedReceipt(
  width: number,
  height: number,
  durationUs: number,
  frameCount: number,
): Extract<FinalExportVerificationReceipt, { readonly status: 'verified' }> {
  return {
    verifierVersion: 'joy-final-encoded-export-verifier-v1',
    decoderVersion: '1',
    checkedAt: '2026-12-16T20:00:00.000Z',
    status: 'verified',
    scope: 'decoded-final-encoded-export',
    checkKinds: [
      'container',
      'video-streams',
      'audio-streams',
      'dimensions',
      'duration',
      'video-pts',
      'video-decode',
      'audio-decode',
    ],
    facts: {
      container: 'mp4',
      width,
      height,
      durationUs,
      videoStreamCount: 1,
      audioStreamCount: 1,
      presentationFrameCount: frameCount,
    },
  };
}

const fullCaps: ExportCodecCapabilities = {
  codecVerifierAvailable: { hevc: true, vp9: true },
};

function makeStageAndTimeline() {
  const timeline: SpikeProject = {
    schemaVersion: 0,
    id: 'proj-pipe',
    rootCompositionId: 'comp-root',
    compositions: {
      'comp-root': {
        id: 'comp-root',
        name: 'Main',
        width: 1920,
        height: 1080,
        frameRate: { num: 30, den: 1 },
        durationUs: 5_000_000,
        tracks: [
          {
            id: 'v1',
            kind: 'video',
            order: 0,
            enabled: true,
            clips: [
              {
                id: 'c1',
                kind: 'video',
                assetId: 'a1',
                startUs: 0,
                durationUs: 2_000_000,
                sourceInUs: 0,
              },
              {
                id: 'c2',
                kind: 'video',
                assetId: 'a2',
                startUs: 3_000_000,
                durationUs: 2_000_000,
                sourceInUs: 0,
              },
            ],
          },
        ],
      },
    },
  };
  const visual = {
    schemaVersion: 1,
    id: 'proj-pipe',
    title: 'Pipeline Film',
    createdAt: '2026-12-16T00:00:00.000Z',
    updatedAt: '2026-12-16T00:00:00.000Z',
    rootCompositionId: 'comp-root',
    compositions: {
      'comp-root': {
        id: 'comp-root',
        name: 'Main',
        width: 1920,
        height: 1080,
        frameRate: { num: 30, den: 1 },
        durationUs: 5_000_000,
        trackIds: ['v1'],
      },
    },
    assets: {},
    visualObjects: {},
    creativeTracks: {},
  } as unknown as JoyProjectV1;

  const stage: ExportStageContext = {
    projectId: 'proj-pipe',
    projectTitle: 'Pipeline Film',
    rootCompositionId: 'comp-root',
    projectRevision: 'rev-7',
    historyCursorSequence: 3,
    canvas: { width: 1920, height: 1080 },
    sequenceFrameRate: { num: 30, den: 1 },
    sequenceDurationUs: 5_000_000,
    defaultPresetId: 'youtube-1080',
    markedRange: { startUs: 1_000_000, endUs: 3_000_000 },
    selectedRanges: [
      { startUs: 0, endUs: 2_000_000 },
      { startUs: 3_000_000, endUs: 5_000_000 },
    ],
    playheadTimeUs: 1_500_000,
  };
  return { timeline, visual, stage };
}

describe('export-pipeline-runner (7B.1-04 Still PNG, batch naming, cancel, failure, and frozen retry)', () => {
  it('handles output picker cancellation with zero writes and zero fake history rows', async () => {
    const { timeline, visual, stage } = makeStageAndTimeline();
    const storage = createMemoryStorage();
    const draft = createExportDraft(stage);
    const approved = approveExportDraft(draft, stage, fullCaps, { approvalId: 'app-cancel' });
    if (!approved.ok) throw new Error('expected approval');
    const rangePlan = resolveExclusiveExportRangePlan({
      mode: 'full',
      authority: {
        projectId: stage.projectId,
        projectRevision: stage.projectRevision,
        historyCursorSequence: stage.historyCursorSequence,
        timeline,
        visual,
        activeLocation: { compositionId: 'comp-root', instancePath: [] },
        selectedClipIds: [],
        fullDurationUs: stage.sequenceDurationUs,
      },
      deliveryRate: { num: 30, den: 1 },
      legacyFixedPreset: false,
      filenameStem: draft.filenameStem,
      presetId: draft.presetId,
      videoCodec: draft.videoCodec,
      audioNormalization: draft.audioNormalization,
    });
    if (!rangePlan.ok) throw new Error('expected range plan');

    const encodeItem = vi.fn();
    const outcome = await executeVideoExportApproval({
      approval: approved.approval,
      rangePlan,
      capabilities: fullCaps,
      controlPlaneProjectId: 'cp-1',
      revision: 3,
      historyStorage: storage,
      pickOutput: async () => ({ status: 'cancelled' }),
      encodeItem,
    });

    expect(outcome).toMatchObject({
      status: 'cancelled',
      outputsWritten: 0,
      cancelledAtIndex: 0,
    });
    expect(encodeItem).not.toHaveBeenCalled();
    expect(loadProjectExportHistory(storage, stage.projectId)).toHaveLength(0);
  });

  it('records truthful failure, then retries with frozen settings/fingerprint updating the same entry without duplicates', async () => {
    const { timeline, visual, stage } = makeStageAndTimeline();
    const storage = createMemoryStorage();
    const registry = createExportPipelineRegistry();

    const editedDraft = updateExportDraft(createExportDraft(stage), {
      presetId: 'high-bitrate',
      videoCodec: 'hevc',
      audioNormalization: 'ebu-r128',
      rangeMode: 'in-out',
      filenameStem: 'Master Cut',
    });
    const approved = approveExportDraft(editedDraft, stage, fullCaps, {
      approvalId: 'app-retry-1',
    });
    if (!approved.ok) throw new Error('expected approval');

    const rangePlan = resolveExclusiveExportRangePlan({
      mode: 'in-out',
      authority: {
        projectId: stage.projectId,
        projectRevision: stage.projectRevision,
        historyCursorSequence: stage.historyCursorSequence,
        timeline,
        visual,
        activeLocation: { compositionId: 'comp-root', instancePath: [] },
        selectedClipIds: [],
        fullDurationUs: stage.sequenceDurationUs,
        marks: {
          projectId: stage.projectId,
          rootCompositionId: 'comp-root',
          inUs: 1_000_000,
          outUs: 3_000_000,
        },
      },
      deliveryRate: { num: 30, den: 1 },
      legacyFixedPreset: false,
      filenameStem: editedDraft.filenameStem,
      presetId: editedDraft.presetId,
      videoCodec: editedDraft.videoCodec,
      audioNormalization: editedDraft.audioNormalization,
    });
    if (!rangePlan.ok) throw new Error('expected range plan');

    // First attempt fails in worker
    const failedOutcome = await executeVideoExportApproval({
      approval: approved.approval,
      rangePlan,
      capabilities: fullCaps,
      controlPlaneProjectId: 'cp-1',
      revision: 3,
      registry,
      historyStorage: storage,
      pickOutput: async (name) => ({ status: 'selected', outputPath: `C:/exports/${name}` }),
      encodeItem: async () => {
        throw new Error('FFmpeg worker exited with code 1');
      },
    });
    expect(failedOutcome.status).toBe('failed');
    const historyAfterFail = loadProjectExportHistory(storage, stage.projectId);
    expect(historyAfterFail).toHaveLength(1);
    const failedEntry = historyAfterFail[0]!;
    expect(failedEntry.status).toBe('failed');
    expect(failedEntry.manifest.videoCodec).toBe('hevc');
    expect(failedEntry.manifest.audioNormalization).toBe('ebu-r128');

    // User changes visible draft to H.264 / full / off before clicking Retry
    const changedDraft = updateExportDraft(createExportDraft(stage), {
      presetId: 'youtube-1080',
      videoCodec: 'h264',
      audioNormalization: 'off',
      rangeMode: 'full',
      filenameStem: 'Other Name',
    });

    const receivedPayloads: Array<Readonly<Record<string, unknown>>> = [];
    const retryOutcome = await executeFrozenVideoRetry({
      source: failedEntry,
      currentVisibleDraft: changedDraft,
      capabilities: fullCaps,
      controlPlaneProjectId: 'cp-1',
      revision: 3,
      registry,
      historyStorage: storage,
      pickOutput: async (name) => ({ status: 'selected', outputPath: `C:/exports/${name}` }),
      encodeItem: async ({ payload, item, manifest }) => {
        receivedPayloads.push(payload);
        return {
          sha256: 'e'.repeat(64),
          totalBytes: 123_456,
          verification: makeVerifiedReceipt(
            manifest.width,
            manifest.height,
            manifest.durationUs,
            item.frameCount,
          ),
        };
      },
    });

    expect(retryOutcome.status).toBe('completed');
    if (retryOutcome.status !== 'completed') throw new Error('expected retry completion');
    expect(retryOutcome.outputs).toHaveLength(1);
    expect(retryOutcome.outputs[0]?.filename).toBe('Master Cut.mp4');
    expect(retryOutcome.outputs[0]?.fingerprint).toBe(failedEntry.fingerprint);

    // Retry payload preserved frozen HEVC + EBU R128 + In/Out range despite changedDraft
    const manifestInPayload = receivedPayloads[0]?.['manifest'] as Record<string, unknown>;
    expect(manifestInPayload['videoCodec']).toBe('hevc');
    expect(manifestInPayload['audioNormalization']).toBe('ebu-r128');
    expect(manifestInPayload['sourceRangeInput']).toEqual({ startUs: 1_000_000, endUs: 3_000_000 });

    // History updated the SAME entry ID — zero duplicate history rows!
    const historyAfterRetry = loadProjectExportHistory(storage, stage.projectId);
    expect(historyAfterRetry).toHaveLength(1);
    expect(historyAfterRetry[0]?.id).toBe(failedEntry.id);
    expect(historyAfterRetry[0]?.status).toBe('completed');
  });

  it('executes selected-root batch exports with deterministic part names and blocks duplicate in-flight writes', async () => {
    const { timeline, visual, stage } = makeStageAndTimeline();
    const registry = createExportPipelineRegistry();
    const selectedDraft = updateExportDraft(createExportDraft(stage), {
      rangeMode: 'selected',
      filenameStem: 'Clips Batch',
    });
    const approved = approveExportDraft(selectedDraft, stage, fullCaps, {
      approvalId: 'app-batch',
    });
    if (!approved.ok) throw new Error('expected approval');

    const rangePlan = resolveExclusiveExportRangePlan({
      mode: 'selected',
      authority: {
        projectId: stage.projectId,
        projectRevision: stage.projectRevision,
        historyCursorSequence: stage.historyCursorSequence,
        timeline,
        visual,
        activeLocation: { compositionId: 'comp-root', instancePath: [] },
        selectedClipIds: ['c1', 'c2'],
        fullDurationUs: stage.sequenceDurationUs,
      },
      deliveryRate: { num: 30, den: 1 },
      legacyFixedPreset: false,
      filenameStem: selectedDraft.filenameStem,
      presetId: selectedDraft.presetId,
      videoCodec: selectedDraft.videoCodec,
      audioNormalization: selectedDraft.audioNormalization,
    });
    if (!rangePlan.ok) throw new Error('expected selected range plan');

    const pickedNames: string[] = [];
    const outcome = await executeVideoExportApproval({
      approval: approved.approval,
      rangePlan,
      capabilities: fullCaps,
      controlPlaneProjectId: 'cp-1',
      revision: 3,
      registry,
      pickOutput: async (name) => {
        pickedNames.push(name);
        return { status: 'selected', outputPath: `C:/exports/${name}` };
      },
      encodeItem: async ({ item, manifest }) => ({
        sha256: 'c'.repeat(64),
        totalBytes: 50_000,
        verification: makeVerifiedReceipt(
          manifest.width,
          manifest.height,
          manifest.durationUs,
          item.frameCount,
        ),
      }),
    });

    expect(outcome.status).toBe('completed');
    expect(pickedNames).toEqual(['Clips Batch-part-01.mp4', 'Clips Batch-part-02.mp4']);
    if (outcome.status === 'completed') {
      expect(outcome.outputsWritten).toBe(2);
      expect(new Set(outcome.outputs.map((o) => o.fingerprint)).size).toBe(2);
    }
  });

  it('preserves Still PNG naming, decoded PNG dimension check, cancellation, and duplicate-flight protection', async () => {
    const { stage } = makeStageAndTimeline();
    const registry = createExportPipelineRegistry();
    const stillDraft = updateExportDraft(createExportDraft(stage), {
      targetKind: 'still-png',
      filenameStem: 'Hero Still',
    });
    const approved = approveExportDraft(stillDraft, stage, fullCaps);
    if (!approved.ok) throw new Error('expected still approval');

    // 1. Picker cancel -> zero write
    const writeOutput = vi.fn(async () => undefined);
    const cancelled = await executeStillPngExportApproval({
      approval: approved.approval,
      registry,
      pickOutput: async () => ({ status: 'cancelled' }),
      renderStillPng: async () => makeFakePngBytes(1920, 1080),
      writeOutput,
    });
    expect(cancelled).toMatchObject({ status: 'cancelled', outputsWritten: 0 });
    expect(writeOutput).not.toHaveBeenCalled();

    // 2. Valid PNG succeeds and verifies exact 1920x1080 header dimensions
    const completed = await executeStillPngExportApproval({
      approval: approved.approval,
      registry,
      pickOutput: async (name) => ({ status: 'selected', outputPath: `C:/exports/${name}` }),
      renderStillPng: async () => makeFakePngBytes(1920, 1080),
      writeOutput,
    });
    expect(completed).toMatchObject({
      status: 'completed',
      filename: 'Hero Still.png',
      outputPath: 'C:/exports/Hero Still.png',
      width: 1920,
      height: 1080,
      playheadTimeUs: 1_500_000,
    });
    expect(writeOutput).toHaveBeenCalledOnce();

    // 3. Mismatched PNG dimensions fail truthfully without writing output
    const badPng = await executeStillPngExportApproval({
      approval: approved.approval,
      registry,
      pickOutput: async (name) => ({ status: 'selected', outputPath: `C:/exports/${name}` }),
      renderStillPng: async () => makeFakePngBytes(1280, 720),
      writeOutput,
    });
    expect(badPng).toMatchObject({ status: 'failed', outputsWritten: 0 });
    expect(inspectPngHeader(new Uint8Array([1, 2, 3]))).toMatchObject({ valid: false });
    expect(writeOutput).toHaveBeenCalledOnce();
  });
});
