export interface WitnessedSpeechReference {
  readonly projectId: string;
  readonly assetId: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly displayName: string;
}

export interface SpeechGenerationSubmission {
  readonly projectId: string;
  readonly draftVersion: number;
  readonly text: string;
  readonly language: 'en-US' | 'fa-IR';
  readonly voiceId: string;
  readonly consentAcknowledged: boolean;
  readonly reference?: WitnessedSpeechReference;
}

export interface VerifiedSpeechAssetResult {
  readonly projectId: string;
  readonly assetId: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly durationUs: number;
  readonly waveformReady: true;
}

export type SpeechGenerationGuardOutcome =
  | {
      readonly status: 'published';
      readonly requestGeneration: number;
      readonly result: VerifiedSpeechAssetResult;
      readonly projectBinEntriesCreated: 1;
    }
  | {
      readonly status: 'refused-consent';
      readonly reason: string;
      readonly projectBinEntriesCreated: 0;
    }
  | {
      readonly status: 'refused-reference-mismatch';
      readonly reason: string;
      readonly projectBinEntriesCreated: 0;
    }
  | {
      readonly status: 'route-settings';
      readonly settingsSection: 'settings.local-runtimes';
      readonly reason: string;
      readonly projectBinEntriesCreated: 0;
    }
  | {
      readonly status: 'cancelled' | 'stale-dropped' | 'failed';
      readonly requestGeneration: number;
      readonly reason: string;
      readonly projectBinEntriesCreated: 0;
    };

export interface SpeechConsentGuardController {
  setActiveProject(projectId: string): void;
  setDraftVersion(version: number): void;
  cancelActive(): void;
  submit(
    submission: SpeechGenerationSubmission,
    options: {
      readonly engineAvailable: boolean;
      readonly runLocalSynthesis: (
        submission: SpeechGenerationSubmission,
        signal: AbortSignal,
      ) => Promise<VerifiedSpeechAssetResult>;
      readonly addOnceToProjectBin: (result: VerifiedSpeechAssetResult) => void;
    },
  ): Promise<SpeechGenerationGuardOutcome>;
}

function isValidWitness(ref: WitnessedSpeechReference, projectId: string): boolean {
  return (
    ref.projectId === projectId &&
    ref.assetId.trim().length > 0 &&
    /^[a-f0-9]{64}$/u.test(ref.sha256) &&
    Number.isSafeInteger(ref.bytes) &&
    ref.bytes > 0
  );
}

/**
 * Guards local speech reference selection & TTS generation in Voices (1C.2-07):
 * - Enforces witnessed media identity on references and explicit required voice consent.
 * - Routes unavailable local engines to Settings (`settings.local-runtimes`) with zero remote fallback.
 * - Fences cancellation, failure, late completion, draft edits, and project switch via monotonic
 *   `requestGeneration` + `projectId` + `draftVersion` checks so late results NEVER attach to the
 *   wrong project or overwrite a newer draft.
 * - Publishes verified results with real waveform/duration metadata as exactly 1 project-bin entry.
 */
export function createSpeechConsentGuardController(
  initialProjectId: string,
  initialDraftVersion = 1,
): SpeechConsentGuardController {
  let activeProjectId = initialProjectId;
  let activeDraftVersion = initialDraftVersion;
  let requestGeneration = 0;
  let activeController: AbortController | undefined;

  return {
    setActiveProject(projectId: string) {
      if (projectId !== activeProjectId) {
        activeProjectId = projectId;
        requestGeneration += 1;
        activeController?.abort(new DOMException('Project switched', 'AbortError'));
        activeController = undefined;
      }
    },
    setDraftVersion(version: number) {
      if (version !== activeDraftVersion) {
        activeDraftVersion = version;
        requestGeneration += 1;
      }
    },
    cancelActive() {
      requestGeneration += 1;
      activeController?.abort(new DOMException('Generation cancelled', 'AbortError'));
      activeController = undefined;
    },
    async submit(submission, options): Promise<SpeechGenerationGuardOutcome> {
      if (!options.engineAvailable) {
        return {
          status: 'route-settings',
          settingsSection: 'settings.local-runtimes',
          reason: 'Local voice runtime is not configured; open Settings -> Local Runtimes.',
          projectBinEntriesCreated: 0,
        };
      }
      if (!submission.consentAcknowledged) {
        return {
          status: 'refused-consent',
          reason: 'Explicit voice synthesis consent is required before generating audio.',
          projectBinEntriesCreated: 0,
        };
      }
      if (
        submission.reference !== undefined &&
        !isValidWitness(submission.reference, submission.projectId)
      ) {
        return {
          status: 'refused-reference-mismatch',
          reason: 'Voice reference does not match witnessed media identity for the active project.',
          projectBinEntriesCreated: 0,
        };
      }
      if (
        submission.projectId !== activeProjectId ||
        submission.draftVersion !== activeDraftVersion
      ) {
        return {
          status: 'stale-dropped',
          requestGeneration,
          reason: 'Submission superseded before launch.',
          projectBinEntriesCreated: 0,
        };
      }

      requestGeneration += 1;
      const myGeneration = requestGeneration;
      activeController?.abort(new DOMException('Superseded by newer generation', 'AbortError'));
      const controller = new AbortController();
      activeController = controller;

      try {
        const result = await options.runLocalSynthesis(submission, controller.signal);
        if (controller.signal.aborted) {
          return {
            status: 'cancelled',
            requestGeneration: myGeneration,
            reason: 'Speech generation was cancelled.',
            projectBinEntriesCreated: 0,
          };
        }
        // Re-check project, draft version, and generation IMMEDIATELY before publishing.
        if (
          myGeneration !== requestGeneration ||
          activeProjectId !== submission.projectId ||
          activeDraftVersion !== submission.draftVersion ||
          result.projectId !== submission.projectId
        ) {
          return {
            status: 'stale-dropped',
            requestGeneration: myGeneration,
            reason: 'Late speech result dropped after project switch or newer draft.',
            projectBinEntriesCreated: 0,
          };
        }
        if (
          !/^[a-f0-9]{64}$/u.test(result.sha256) ||
          result.bytes < 1 ||
          result.durationUs < 1
        ) {
          return {
            status: 'failed',
            requestGeneration: myGeneration,
            reason: 'Generated speech asset failed witness/duration verification.',
            projectBinEntriesCreated: 0,
          };
        }
        options.addOnceToProjectBin(result);
        return {
          status: 'published',
          requestGeneration: myGeneration,
          result,
          projectBinEntriesCreated: 1,
        };
      } catch (error) {
        if (
          controller.signal.aborted ||
          (error instanceof DOMException && error.name === 'AbortError')
        ) {
          return {
            status: 'cancelled',
            requestGeneration: myGeneration,
            reason: 'Speech generation cancelled.',
            projectBinEntriesCreated: 0,
          };
        }
        return {
          status: 'failed',
          requestGeneration: myGeneration,
          reason: error instanceof Error ? error.message : 'Local speech generation failed.',
          projectBinEntriesCreated: 0,
        };
      } finally {
        if (activeController === controller) {
          activeController = undefined;
        }
      }
    },
  };
}
