import { describe, expect, it, vi } from 'vitest';
import {
  QUALIFIED_EXPORT_CAPABILITIES,
  assertPresetChangePreservesRetryManifest,
  assertQualifiedDeliveryOptions,
  buildQualifiedCodecOptions,
  buildQualifiedFrameRateOptions,
  buildQualifiedPresetOptions,
  isQualifiedAudioNormalization,
  isQualifiedExportTarget,
  probeExportCodecCapabilities,
  resolvePresetDeliveryFieldsOnly,
  verifyPresetChangeLeavesApprovalUnchanged,
} from './export-delivery-capabilities.js';
import { approveExportDraft, createExportDraft, updateExportDraft } from './export-draft.js';

describe('export-delivery-capabilities (7B.1-03 qualified codec, FPS, and audio contract)', () => {
  it('excludes unimplemented wireframe promises (JPEG, alternate LUFS, quality tiers) and fails pre-schedule on unavailable codecs', () => {
    expect(QUALIFIED_EXPORT_CAPABILITIES.supportsJpegStill).toBe(false);
    expect(QUALIFIED_EXPORT_CAPABILITIES.supportsAlternateLufsTargets).toBe(false);
    expect(QUALIFIED_EXPORT_CAPABILITIES.supportsQualityTiers).toBe(false);
    expect(QUALIFIED_EXPORT_CAPABILITIES.ebuR128TargetLufs).toBe(-23);

    expect(isQualifiedExportTarget('mp4')).toBe(true);
    expect(isQualifiedExportTarget('still-png')).toBe(true);
    expect(isQualifiedExportTarget('jpeg')).toBe(false);

    expect(isQualifiedAudioNormalization('off')).toBe(true);
    expect(isQualifiedAudioNormalization('ebu-r128')).toBe(true);
    expect(isQualifiedAudioNormalization('youtube-14-lufs')).toBe(false);

    const h264Only = { codecVerifierAvailable: { hevc: false, vp9: false } };
    const canvas = { width: 1920, height: 1080 };

    expect(
      assertQualifiedDeliveryOptions({
        targetKind: 'mp4',
        videoCodec: 'hevc',
        canvas,
        capabilities: h264Only,
      }),
    ).toMatchObject({ ok: false, code: 'unavailable-codec' });

    expect(
      assertQualifiedDeliveryOptions({
        targetKind: 'jpeg',
        canvas,
        capabilities: h264Only,
      }),
    ).toMatchObject({ ok: false, code: 'unqualified-target' });

    expect(
      assertQualifiedDeliveryOptions({
        targetKind: 'mp4',
        videoCodec: 'h264',
        audioNormalization: '-14-lufs',
        canvas,
        capabilities: h264Only,
      }),
    ).toMatchObject({ ok: false, code: 'unqualified-audio-normalization' });

    expect(
      assertQualifiedDeliveryOptions({
        targetKind: 'mp4',
        videoCodec: 'h264',
        qualityTier: 'high',
        canvas,
        capabilities: h264Only,
      }),
    ).toMatchObject({ ok: false, code: 'unqualified-quality-tier' });

    const codecOptions = buildQualifiedCodecOptions(h264Only, canvas);
    expect(codecOptions.find((o) => o.value === 'h264')?.disabled).toBe(false);
    expect(codecOptions.find((o) => o.value === 'hevc')).toMatchObject({
      disabled: true,
      disabledReason: expect.stringMatching(/1920×1080/),
    });
    expect(codecOptions.find((o) => o.value === 'vp9')).toMatchObject({
      disabled: true,
      disabledReason: expect.stringMatching(/1920×1080/),
    });
  });

  it('keeps delivery FPS explicitly distinct from sequence FPS and fails closed when probing throws', async () => {
    const fpsOptions = buildQualifiedFrameRateOptions('youtube-1080', { num: 24, den: 1 });
    expect(fpsOptions.find((o) => o.value === 'project')).toMatchObject({
      disabled: false,
      deliveryFps: 24,
      overridesSequenceFps: false,
    });
    expect(fpsOptions.find((o) => o.value === 'preset')).toMatchObject({
      disabled: false,
      deliveryFps: 30,
      overridesSequenceFps: true,
    });
    expect(fpsOptions.find((o) => o.value === 'ntsc')).toMatchObject({
      disabled: false,
      overridesSequenceFps: true,
    });

    const probe = vi.fn(async (codec: 'hevc' | 'vp9') => {
      if (codec === 'hevc') return true;
      throw new Error('decoder unavailable');
    });
    const caps = await probeExportCodecCapabilities(1920, 1080, probe);
    expect(caps.codecVerifierAvailable).toEqual({ hevc: true, vp9: false });
  });

  it('resolves only delivery fields on preset change without reframing canvas or mutating approved retry settings', () => {
    const canvas = { width: 1920, height: 1080 };
    const presets = buildQualifiedPresetOptions();
    expect(presets.length).toBeGreaterThan(0);

    // Selecting a vertical preset resolves bitrate/FPS/audio while preserving the 1920x1080 canvas
    const delivery = resolvePresetDeliveryFieldsOnly('tiktok-1080', canvas);
    expect(delivery.preservedCanvas).toEqual({ width: 1920, height: 1080 });
    expect(delivery.videoBitrate).toBeGreaterThan(0);

    const stage = {
      projectId: 'proj-cap',
      projectTitle: 'Cap Test',
      rootCompositionId: 'comp-root',
      projectRevision: 'rev-1',
      historyCursorSequence: 1,
      canvas,
      sequenceFrameRate: { num: 24, den: 1 },
      sequenceDurationUs: 5_000_000,
      defaultPresetId: 'youtube-1080' as const,
      playheadTimeUs: 1_000_000,
    };
    const approved = approveExportDraft(
      updateExportDraft(createExportDraft(stage), {
        presetId: 'high-bitrate',
        audioNormalization: 'ebu-r128',
      }),
      stage,
      { codecVerifierAvailable: { hevc: true, vp9: true } },
    );
    expect(approved.ok).toBe(true);
    if (!approved.ok) throw new Error('expected approval');

    const check = verifyPresetChangeLeavesApprovalUnchanged(approved.approval, 'tiktok-1080');
    expect(check.approvalPresetUnchanged).toBe(true);
    expect(check.approvalFingerprintUnchanged).toBe(true);
    expect(check.nextDelivery.preservedCanvas).toEqual({ width: 1920, height: 1080 });

    const manifestCheck = assertPresetChangePreservesRetryManifest(
      approved.approval,
      'youtube-1080',
    );
    expect(manifestCheck.canvasPreserved).toBe(true);
    expect(manifestCheck.retryManifestUnchanged).toBe(true);
    expect(manifestCheck.approvalUnchanged).toBe(true);
  });
});
