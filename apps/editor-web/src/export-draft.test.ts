import { describe, expect, it } from 'vitest';
import {
  DEFAULT_EXPORT_DELIVERY_DEFAULTS,
  approveExportDraft,
  cancelExportDraftSession,
  createExportDraft,
  createExportDraftSession,
  describeExportDraftTimingAndGeometry,
  editExportDraftSession,
  openExportDraftSession,
  resolveFrozenExportRetry,
  submitExportDraftSession,
  updateExportDraft,
  validateExportDraft,
  type ExportCodecCapabilities,
  type ExportStageContext,
} from './export-draft.js';
import type { ProjectExportProcessEntry } from './export-history.js';

function makeStage(overrides?: Partial<ExportStageContext>): ExportStageContext {
  return Object.freeze({
    projectId: 'proj-winter-trip',
    projectTitle: 'Winter Trip',
    rootCompositionId: 'comp-root',
    projectRevision: 'rev-42',
    historyCursorSequence: 17,
    canvas: Object.freeze({ width: 1920, height: 1080 }),
    sequenceFrameRate: Object.freeze({ num: 24, den: 1 }),
    monitorGuide: Object.freeze({ aspectLabel: '9:16 Safe', aspectRatio: 9 / 16, safeTitle: true }),
    sequenceDurationUs: 21_300_000,
    defaultPresetId: 'youtube-1080',
    markedRange: Object.freeze({ startUs: 2_000_000, endUs: 10_000_000 }),
    selectedRanges: Object.freeze([
      Object.freeze({ startUs: 1_000_000, endUs: 4_000_000 }),
      Object.freeze({ startUs: 8_000_000, endUs: 12_000_000 }),
    ]),
    playheadTimeUs: 5_000_000,
    ...overrides,
  });
}

const fullCaps: ExportCodecCapabilities = Object.freeze({
  codecVerifierAvailable: Object.freeze({ hevc: true, vp9: true }),
});

const h264OnlyCaps: ExportCodecCapabilities = Object.freeze({
  codecVerifierAvailable: Object.freeze({ hevc: false, vp9: false }),
});

describe('export-draft (7B.1-01 independent export draft & frozen retry settings)', () => {
  it('distinguishes sequence FPS, delivery FPS, monitor guide, and canvas aspect without reframing or mutating defaults', () => {
    const stage = makeStage();
    const stageBefore = structuredClone(stage);

    let session = createExportDraftSession();
    session = openExportDraftSession(session, stage, { draftId: 'draft-1' });
    expect(session.activeDraft).toBeDefined();

    // Initial readout: 16:9 1920x1080 canvas, 24fps sequence, 30fps preset delivery, 9:16 Safe monitor guide
    const initialView = describeExportDraftTimingAndGeometry(session.activeDraft!, stage);
    expect(initialView.canvasWidth).toBe(1920);
    expect(initialView.canvasHeight).toBe(1080);
    expect(initialView.canvasAspectLabel).toBe('16:9');
    expect(initialView.sequenceFps).toBe(24);
    expect(initialView.deliveryFps).toBe(30);
    expect(initialView.deliveryOverridesSequenceFps).toBe(true);
    expect(initialView.monitorGuideLabel).toBe('9:16 Safe');

    // Editing delivery preset to vertical TikTok + NTSC 29.97 fps + HEVC + normalize MUST NOT reframe canvas or change defaults
    session = editExportDraftSession(session, {
      presetId: 'tiktok-1080',
      frameRateChoice: 'ntsc',
      videoCodec: 'hevc',
      rangeMode: 'in-out',
      audioNormalization: 'ebu-r128',
    });

    const editedView = describeExportDraftTimingAndGeometry(session.activeDraft!, stage);
    expect(editedView.canvasWidth).toBe(1920);
    expect(editedView.canvasHeight).toBe(1080);
    expect(editedView.canvasAspectLabel).toBe('16:9');
    expect(editedView.sequenceFps).toBe(24);
    expect(editedView.deliveryFrameRateRational).toEqual({ num: 30000, den: 1001 });
    expect(editedView.deliveryFps).toBeCloseTo(30000 / 1001, 6);
    expect(editedView.monitorGuideLabel).toBe('9:16 Safe');

    // Switching delivery FPS to 'project' matches sequence FPS explicitly
    const projectFpsDraft = updateExportDraft(session.activeDraft!, { frameRateChoice: 'project' });
    const projectFpsView = describeExportDraftTimingAndGeometry(projectFpsDraft, stage);
    expect(projectFpsView.deliveryFps).toBe(24);
    expect(projectFpsView.deliveryOverridesSequenceFps).toBe(false);

    // Stage geometry, defaults, and history boundary are completely untouched
    expect(stage).toEqual(stageBefore);
    expect(session.committedDefaults).toEqual(DEFAULT_EXPORT_DELIVERY_DEFAULTS);
  });

  it('cancelling an edited draft restores untouched defaults on reopen with zero document/history edits', () => {
    const stage = makeStage();
    let session = createExportDraftSession();
    session = openExportDraftSession(session, stage, { draftId: 'draft-edit' });
    session = editExportDraftSession(session, {
      presetId: 'high-bitrate',
      videoCodec: 'vp9',
      frameRateChoice: 'ntsc',
      rangeMode: 'selected',
      audioNormalization: 'ebu-r128',
      filenameStem: 'temporary-override',
    });
    expect(session.activeDraft?.dirty).toBe(true);

    // Cancel discards uncommitted edits and keeps defaults/stage/history untouched
    session = cancelExportDraftSession(session);
    expect(session.activeDraft).toBeUndefined();
    expect(session.committedDefaults).toEqual(DEFAULT_EXPORT_DELIVERY_DEFAULTS);
    expect(session.frozenApprovals).toHaveLength(0);

    // Reopening starts cleanly from committed defaults, NOT the cancelled edits
    session = openExportDraftSession(session, stage, { draftId: 'draft-reopen' });
    expect(session.activeDraft?.presetId).toBe('youtube-1080');
    expect(session.activeDraft?.videoCodec).toBe('h264');
    expect(session.activeDraft?.frameRateChoice).toBe('preset');
    expect(session.activeDraft?.rangeMode).toBe('full');
    expect(session.activeDraft?.audioNormalization).toBe('off');
    expect(session.activeDraft?.filenameStem).toBe('Winter Trip');
    expect(session.activeDraft?.openedAtRevision).toBe(stage.projectRevision);
    expect(session.activeDraft?.openedAtHistoryCursor).toBe(stage.historyCursorSequence);
  });

  it('freezes effective settings and fingerprint on approval and retries identically even after visible settings change', () => {
    const stage = makeStage();
    let session = createExportDraftSession();
    session = openExportDraftSession(session, stage, { draftId: 'draft-approve' });
    session = editExportDraftSession(session, {
      presetId: 'high-bitrate',
      videoCodec: 'hevc',
      frameRateChoice: 'ntsc',
      rangeMode: 'in-out',
      audioNormalization: 'ebu-r128',
      filenameStem: 'Winter Cut Master',
    });

    const submitted = submitExportDraftSession(session, stage, fullCaps, {
      approvalId: 'approval-1',
      approvedAt: '2026-12-16T20:00:00.000Z',
    });
    expect(submitted.result.ok).toBe(true);
    if (!submitted.result.ok) throw new Error('Expected approval');
    const frozen = submitted.result.approval;

    expect(Object.isFrozen(frozen)).toBe(true);
    expect(Object.isFrozen(frozen.manifest)).toBe(true);
    expect(frozen.fingerprint).toMatch(/^[a-f0-9]{64}$/u);
    expect(frozen.presetId).toBe('high-bitrate');
    expect(frozen.filename).toBe('Winter Cut Master.mp4');
    expect(frozen.manifest).toEqual({
      width: 1920,
      height: 1080,
      durationUs: 8_000_000,
      frameRate: 30000 / 1001,
      frameRateRational: { num: 30000, den: 1001 },
      sourceRange: { startUs: 2_000_000, endUs: 10_000_000 },
      sourceRangeInput: { startUs: 2_000_000, endUs: 10_000_000 },
      audioNormalization: 'ebu-r128',
      videoCodec: 'hevc',
    });

    // Later the user opens a new draft and changes EVERY visible setting
    const changedVisibleDraft = updateExportDraft(createExportDraft(stage), {
      presetId: 'youtube-1080',
      videoCodec: 'h264',
      frameRateChoice: 'project',
      rangeMode: 'full',
      audioNormalization: 'off',
      filenameStem: 'Completely Different',
    });

    // Retrying the earlier approved export MUST preserve its exact frozen settings and fingerprint
    const retryResult = resolveFrozenExportRetry(frozen, changedVisibleDraft);
    expect(retryResult.ok).toBe(true);
    if (!retryResult.ok) throw new Error('Expected retry resolution');
    expect(retryResult.retry.fingerprint).toBe(frozen.fingerprint);
    expect(retryResult.retry.presetId).toBe('high-bitrate');
    expect(retryResult.retry.filename).toBe('Winter Cut Master.mp4');
    expect(retryResult.retry.videoCodec).toBe('hevc');
    expect(retryResult.retry.audioNormalization).toBe('ebu-r128');
    expect(retryResult.retry.manifest).toEqual(frozen.manifest);
    expect(retryResult.retry.sourceRangeInput).toEqual({ startUs: 2_000_000, endUs: 10_000_000 });
  });

  it('preserves the edited draft with error message on validation or downstream submission failure without mutating history', () => {
    const stage = makeStage();
    let session = createExportDraftSession();
    session = openExportDraftSession(session, stage, { draftId: 'draft-fail' });
    session = editExportDraftSession(session, {
      presetId: 'high-bitrate',
      videoCodec: 'hevc',
      rangeMode: 'in-out',
      audioNormalization: 'ebu-r128',
      filenameStem: 'Retry Me',
    });

    // 1. Validation failure (HEVC unavailable on device): preserves edited draft and records zero approval
    const codecRejected = submitExportDraftSession(session, stage, h264OnlyCaps);
    expect(codecRejected.result.ok).toBe(false);
    expect(codecRejected.state.frozenApprovals).toHaveLength(0);
    expect(codecRejected.state.activeDraft?.videoCodec).toBe('hevc');
    expect(codecRejected.state.activeDraft?.presetId).toBe('high-bitrate');
    expect(codecRejected.state.activeDraft?.rangeMode).toBe('in-out');
    expect(codecRejected.state.activeDraft?.audioNormalization).toBe('ebu-r128');
    expect(codecRejected.state.activeDraft?.filenameStem).toBe('Retry Me');
    expect(codecRejected.state.activeDraft?.lastError).toMatch(/HEVC is unavailable/i);
    expect(codecRejected.state.activeDraft?.openedAtRevision).toBe('rev-42');
    expect(codecRejected.state.activeDraft?.openedAtHistoryCursor).toBe(17);

    // 2. User switches to H.264, downstream submit fails (e.g., disk full / save failed): draft preserved intact
    const fixedCodecSession = editExportDraftSession(codecRejected.state, { videoCodec: 'h264' });
    expect(fixedCodecSession.activeDraft?.lastError).toBeUndefined();
    const downstreamFailed = submitExportDraftSession(fixedCodecSession, stage, h264OnlyCaps, {
      submit: () => ({ ok: false, error: 'Output folder is read-only.' }),
    });
    expect(downstreamFailed.result).toEqual({ ok: false, reason: 'Output folder is read-only.' });
    expect(downstreamFailed.state.frozenApprovals).toHaveLength(0);
    expect(downstreamFailed.state.activeDraft?.lastError).toBe('Output folder is read-only.');
    expect(downstreamFailed.state.activeDraft?.filenameStem).toBe('Retry Me');
    expect(downstreamFailed.state.activeDraft?.rangeMode).toBe('in-out');
    expect(downstreamFailed.state.committedDefaults).toEqual(DEFAULT_EXPORT_DELIVERY_DEFAULTS);
  });

  it('rejects stale/missing In-Out marks, empty selected clips, and unsafe legacy retry entries', () => {
    const baseStage = makeStage();
    const { markedRange: _omittedMarks, ...withoutMarks } = baseStage;
    const stageWithoutMarks: ExportStageContext = Object.freeze({
      ...withoutMarks,
      selectedRanges: [],
    });
    const inOutDraft = updateExportDraft(createExportDraft(stageWithoutMarks), {
      rangeMode: 'in-out',
    });
    expect(validateExportDraft(inOutDraft, stageWithoutMarks, fullCaps)).toMatchObject({
      ok: false,
      code: 'missing-in-out-range',
    });

    const selectedDraft = updateExportDraft(createExportDraft(stageWithoutMarks), {
      rangeMode: 'selected',
    });
    expect(validateExportDraft(selectedDraft, stageWithoutMarks, fullCaps)).toMatchObject({
      ok: false,
      code: 'missing-selected-ranges',
    });

    // Still PNG approval succeeds cleanly without MP4 codec checks
    const stillDraft = updateExportDraft(createExportDraft(stageWithoutMarks), {
      targetKind: 'still-png',
      filenameStem: 'Hero Frame',
    });
    const stillApproved = approveExportDraft(stillDraft, stageWithoutMarks, h264OnlyCaps);
    expect(stillApproved.ok).toBe(true);
    if (stillApproved.ok) {
      expect(stillApproved.approval.filename).toBe('Hero Frame.png');
      expect(stillApproved.approval.frameCount).toBe(1);
      expect(stillApproved.approval.playheadTimeUs).toBe(5_000_000);
    }

    // Persisted legacy retry entry with sourceRange but missing sourceRangeInput is refused safely
    const legacyRangeEntry: ProjectExportProcessEntry = {
      id: 'exp-legacy',
      projectId: 'proj-winter-trip',
      fingerprint: 'f'.repeat(64),
      revision: 3,
      presetId: 'youtube-1080',
      filename: 'old.mp4',
      status: 'failed',
      cacheState: 'none',
      startedAt: '2026-12-16T00:00:00.000Z',
      manifest: {
        width: 1920,
        height: 1080,
        durationUs: 5_000_000,
        frameRate: 30,
        sourceRange: { startUs: 1_000_000, endUs: 6_000_000 },
      },
    };
    expect(resolveFrozenExportRetry(legacyRangeEntry)).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/cannot be safely retried/i),
    });
  });
});
