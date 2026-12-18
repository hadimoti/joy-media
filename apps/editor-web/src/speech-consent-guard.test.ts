import { describe, expect, it, vi } from 'vitest';
import {
  createSpeechConsentGuardController,
  type VerifiedSpeechAssetResult,
} from './speech-consent-guard.js';

const VALID_RESULT: VerifiedSpeechAssetResult = {
  projectId: 'proj-voice',
  assetId: 'speech-asset-1',
  sha256: 'a'.repeat(64),
  bytes: 24_000,
  durationUs: 2_500_000,
  waveformReady: true,
};

describe('1C.2-07: Connect speech references/results with consent and stale-result guards', () => {
  it('enforces explicit consent, witnessed reference identity, and unavailable-engine Settings routing', async () => {
    const controller = createSpeechConsentGuardController('proj-voice', 1);
    const addOnceToProjectBin = vi.fn();
    const runLocalSynthesis = vi.fn(async () => VALID_RESULT);

    // Unavailable engine routes directly to Settings without running synthesis.
    const unavailable = await controller.submit(
      {
        projectId: 'proj-voice',
        draftVersion: 1,
        text: 'Hello',
        language: 'en-US',
        voiceId: 'kokoro-en',
        consentAcknowledged: true,
      },
      { engineAvailable: false, runLocalSynthesis, addOnceToProjectBin },
    );
    expect(unavailable).toMatchObject({
      status: 'route-settings',
      settingsSection: 'settings.local-runtimes',
      projectBinEntriesCreated: 0,
    });
    expect(runLocalSynthesis).not.toHaveBeenCalled();

    // Missing explicit consent refuses cleanly.
    const noConsent = await controller.submit(
      {
        projectId: 'proj-voice',
        draftVersion: 1,
        text: 'Hello',
        language: 'en-US',
        voiceId: 'kokoro-en',
        consentAcknowledged: false,
      },
      { engineAvailable: true, runLocalSynthesis, addOnceToProjectBin },
    );
    expect(noConsent.status).toBe('refused-consent');
    expect(runLocalSynthesis).not.toHaveBeenCalled();

    // Cross-project or invalid witness reference refuses cleanly.
    const badRef = await controller.submit(
      {
        projectId: 'proj-voice',
        draftVersion: 1,
        text: 'سلام',
        language: 'fa-IR',
        voiceId: 'chatterbox-fa',
        consentAcknowledged: true,
        reference: {
          projectId: 'wrong-project',
          assetId: 'ref-1',
          sha256: 'b'.repeat(64),
          bytes: 5_000,
          displayName: 'Wrong Project Ref',
        },
      },
      { engineAvailable: true, runLocalSynthesis, addOnceToProjectBin },
    );
    expect(badRef.status).toBe('refused-reference-mismatch');
    expect(addOnceToProjectBin).not.toHaveBeenCalled();

    // Valid witnessed reference + consent publishes exactly 1 project-bin entry with real duration/waveform.
    const ok = await controller.submit(
      {
        projectId: 'proj-voice',
        draftVersion: 1,
        text: 'سلام به همه',
        language: 'fa-IR',
        voiceId: 'chatterbox-fa',
        consentAcknowledged: true,
        reference: {
          projectId: 'proj-voice',
          assetId: 'ref-1',
          sha256: 'b'.repeat(64),
          bytes: 5_000,
          displayName: 'Host Voice',
        },
      },
      { engineAvailable: true, runLocalSynthesis, addOnceToProjectBin },
    );
    expect(ok).toMatchObject({
      status: 'published',
      projectBinEntriesCreated: 1,
      result: { waveformReady: true, durationUs: 2_500_000 },
    });
    expect(addOnceToProjectBin).toHaveBeenCalledTimes(1);
  });

  it('drops late completions after draft change or project switch so results never attach to the wrong project or overwrite newer drafts', async () => {
    const controller = createSpeechConsentGuardController('proj-voice', 1);
    const addOnceToProjectBin = vi.fn();

    let resolveSynthesis!: (value: VerifiedSpeechAssetResult) => void;
    const pending = controller.submit(
      {
        projectId: 'proj-voice',
        draftVersion: 1,
        text: 'Draft v1',
        language: 'en-US',
        voiceId: 'kokoro-en',
        consentAcknowledged: true,
      },
      {
        engineAvailable: true,
        runLocalSynthesis: () =>
          new Promise<VerifiedSpeechAssetResult>((resolve) => {
            resolveSynthesis = resolve;
          }),
        addOnceToProjectBin,
      },
    );

    // User edits draft to v2 before synthesis resolves.
    controller.setDraftVersion(2);
    resolveSynthesis(VALID_RESULT);
    const staleDraft = await pending;
    expect(staleDraft.status).toBe('stale-dropped');
    expect(staleDraft.projectBinEntriesCreated).toBe(0);
    expect(addOnceToProjectBin).not.toHaveBeenCalled();

    // Project switch cancels active synthesis and never attaches to the new project.
    let resolveSwitch!: (value: VerifiedSpeechAssetResult) => void;
    const switchedPending = controller.submit(
      {
        projectId: 'proj-voice',
        draftVersion: 2,
        text: 'Draft v2',
        language: 'en-US',
        voiceId: 'kokoro-en',
        consentAcknowledged: true,
      },
      {
        engineAvailable: true,
        runLocalSynthesis: () =>
          new Promise<VerifiedSpeechAssetResult>((resolve) => {
            resolveSwitch = resolve;
          }),
        addOnceToProjectBin,
      },
    );
    controller.setActiveProject('proj-other');
    resolveSwitch(VALID_RESULT);
    const switchedResult = await switchedPending;
    expect(['cancelled', 'stale-dropped']).toContain(switchedResult.status);
    expect(switchedResult.projectBinEntriesCreated).toBe(0);
    expect(addOnceToProjectBin).not.toHaveBeenCalled();
  });
});
