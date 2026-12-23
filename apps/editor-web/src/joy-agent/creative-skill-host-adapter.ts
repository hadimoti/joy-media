import {
  validateCreativeBrief,
  type CreativeBriefV1,
  type CreativeSkillManifest,
  type JoyCodeOperationKind,
} from '@joy-media/agent-tools';
import type {
  CreativeSkillArtifact,
  CreativeSkillArtifactKind,
  CreativeSkillCheckpointInput,
  CreativeSkillRunAdapter,
  CreativeSkillRunScope,
  CreativeSkillStepResult,
} from './skill-runner.js';
import type { DirectorVerificationReport } from './director-verifier.js';

/**
 * The trusted host primitives a recipe checkpoint may use. Each delegates to
 * the SAME infrastructure the direct tool-loop uses -- one Worker, the
 * observation host bridge, the canonical compiler, the staged-preview path and
 * the director verifier. There is deliberately no commit primitive: a prepared
 * change leaves the run `ready-for-approval` and the existing approval envelope
 * remains the only write path.
 */
export interface CreativeSkillHostPrimitives {
  readProjectContext(input: {
    readonly skillId: CreativeSkillManifest['id'];
    readonly scope: CreativeSkillRunScope;
    readonly contextSelectors: readonly string[];
    readonly signal: AbortSignal;
  }): Promise<{ readonly summary: string }>;

  observeSources(input: {
    readonly skillId: CreativeSkillManifest['id'];
    readonly scope: CreativeSkillRunScope;
    readonly signal: AbortSignal;
    readonly privacyRequirement: CreativeSkillManifest['privacyRequirement'];
    readonly evidenceRequirements: readonly string[];
    /**
     * The manifest observation budget, forwarded for the implementation's
     * information. R1's editor implementation does not re-enforce a
     * per-checkpoint request/evidence cap here: recipe observation is already
     * bounded by the single scoped tool-loop's overall call budget, the O5
     * consent envelope, and the run-budget. A per-checkpoint cap is an R2
     * refinement.
     */
    readonly budget: {
      readonly maxObservationRequests: number;
      readonly maxEvidenceItems: number;
    };
  }): Promise<{
    readonly evidenceIds: readonly string[];
    readonly coverageSummary: string;
    readonly coverageComplete: boolean;
    readonly moment?: { readonly summary: string };
    readonly uncertainty?: string;
  }>;

  prepareChange(input: {
    readonly skillId: CreativeSkillManifest['id'];
    readonly scope: CreativeSkillRunScope;
    readonly signal: AbortSignal;
    readonly allowedOperationKinds: readonly JoyCodeOperationKind[];
    readonly maxRepairProposals: number;
    readonly priorSummaries: readonly string[];
  }): Promise<
    | {
        readonly kind: 'prepared';
        readonly changeSetId: string;
        readonly operationDigest: string;
        readonly operationCount: number;
        readonly repairAttempts: number;
        readonly summary: string;
      }
    | {
        readonly kind: 'brief';
        readonly brief: CreativeBriefV1;
        readonly summary: string;
        readonly uncertainty?: string;
      }
    | { readonly kind: 'unavailable'; readonly reason: string }
  >;

  stagePreview(input: {
    readonly skillId: CreativeSkillManifest['id'];
    readonly scope: CreativeSkillRunScope;
    readonly signal: AbortSignal;
    readonly changeSetId: string;
  }): Promise<{
    readonly previewId: string;
    readonly rendererAcknowledged: boolean;
    readonly summary: string;
  }>;

  verifyDeliverable(input: {
    readonly skillId: CreativeSkillManifest['id'];
    readonly scope: CreativeSkillRunScope;
    readonly signal: AbortSignal;
    readonly evidenceRequirements: readonly string[];
  }): Promise<{
    readonly report: DirectorVerificationReport;
    readonly summary: string;
    readonly filmDelivery?: {
      readonly preset?: string;
      readonly revision?: string;
      readonly excerptOnly?: boolean;
      readonly coveredRangeUs?: readonly [number, number];
      readonly requestedRangeUs?: readonly [number, number];
      readonly sha256?: string;
      readonly audioChannels?: number;
      readonly audioPeakDb?: number | null;
      readonly listened?: boolean;
      readonly openFindingsCount?: number;
    };
  }>;
}

const MAX_ARTIFACT_SUMMARY = 512;
const MAX_BRIEF_ARTIFACT_SUMMARY = 2048;

/**
 * Every failure code this adapter throws. `NO_PREPARED_CHANGE` carries the
 * primitive's reason after a colon; the reason is for the log, not the user.
 */
export const CREATIVE_SKILL_HOST_FAILURE_CODES = [
  'OBSERVATION_MISSING_EVIDENCE',
  'OBSERVATION_MISSING_COVERAGE',
  'OBSERVATION_INCOMPLETE_COVERAGE',
  'OBSERVATION_MISSING_MOMENT',
  'NO_PREPARED_CHANGE',
  'PREVIEW_WITHOUT_PREPARED_CHANGE',
  'PREVIEW_NOT_RENDERED',
] as const;

export type CreativeSkillHostFailureCode = (typeof CREATIVE_SKILL_HOST_FAILURE_CODES)[number];

class CreativeSkillHostAdapterFailure extends Error {
  /** The failure code the runner keeps, so the chat can show the message for this code. */
  readonly code: CreativeSkillHostFailureCode;

  constructor(code: CreativeSkillHostFailureCode, reason?: string) {
    super(`JOY_CREATIVE_SKILL_HOST_${code}${reason === undefined ? '' : `:${reason}`}`);
    this.name = 'CreativeSkillHostAdapterFailure';
    this.code = code;
  }
}

/**
 * Build a single-use adapter for one recipe run. It accumulates per-checkpoint
 * summaries so `propose` can carry the inspect/observe findings, and it never
 * holds authority: the runner re-checks `isAuthorityCurrent` around every call.
 */
export function createCreativeSkillHostAdapter(
  primitives: CreativeSkillHostPrimitives,
): CreativeSkillRunAdapter {
  const priorSummaries: string[] = [];
  let preparedChangeSetId: string | undefined;
  let lastCoverageSummary: string | undefined;
  let lastCoverageComplete = false;
  let lastEvidenceIds: readonly string[] = [];

  const remember = (summary: string): void => {
    priorSummaries.push(summary.slice(0, MAX_ARTIFACT_SUMMARY));
  };

  const artifact = (
    input: CreativeSkillCheckpointInput,
    suffix: string,
    kind: CreativeSkillArtifactKind,
    summary: string,
    uncertainty?: string,
    evidenceIds?: readonly string[],
    brief?: CreativeBriefV1,
  ): CreativeSkillArtifact => {
    const maxLen = kind === 'brief' ? MAX_BRIEF_ARTIFACT_SUMMARY : MAX_ARTIFACT_SUMMARY;
    return Object.freeze({
      id: `${kind}:${input.scope.runId}:${suffix}`,
      kind,
      summary: summary.slice(0, maxLen),
      ...(evidenceIds === undefined ? {} : { evidenceIds: Object.freeze([...evidenceIds]) }),
      ...(uncertainty === undefined ? {} : { uncertainty: uncertainty.slice(0, maxLen) }),
      ...(brief === undefined ? {} : { brief: Object.freeze({ ...brief }) }),
    });
  };

  const step = (artifacts: readonly CreativeSkillArtifact[]): CreativeSkillStepResult =>
    Object.freeze({ artifacts });

  return Object.freeze({
    async inspect(input: CreativeSkillCheckpointInput): Promise<CreativeSkillStepResult> {
      const result = await primitives.readProjectContext({
        skillId: input.skill.id,
        scope: input.scope,
        contextSelectors: input.skill.contextSelectors,
        signal: input.signal,
      });
      remember(result.summary);
      return step([artifact(input, input.checkpoint.id, 'context', result.summary)]);
    },

    async observe(input: CreativeSkillCheckpointInput): Promise<CreativeSkillStepResult> {
      const result = await primitives.observeSources({
        skillId: input.skill.id,
        scope: input.scope,
        signal: input.signal,
        privacyRequirement: input.skill.privacyRequirement,
        evidenceRequirements: input.skill.evidenceRequirements,
        budget: {
          maxObservationRequests: input.skill.budget.maxObservationRequests,
          maxEvidenceItems: input.skill.budget.maxEvidenceItems,
        },
      });
      if (requiresSourceEvidence(input.skill.evidenceRequirements)) {
        if (!hasBoundedEvidence(result.evidenceIds))
          throw new CreativeSkillHostAdapterFailure('OBSERVATION_MISSING_EVIDENCE');
        if (result.coverageSummary.trim().length === 0)
          throw new CreativeSkillHostAdapterFailure('OBSERVATION_MISSING_COVERAGE');
        if (input.skill.evidenceRequirements.includes('source-exhaustive')) {
          if (!result.coverageComplete)
            throw new CreativeSkillHostAdapterFailure('OBSERVATION_INCOMPLETE_COVERAGE');
          if (result.moment === undefined || result.moment.summary.trim().length === 0)
            throw new CreativeSkillHostAdapterFailure('OBSERVATION_MISSING_MOMENT');
        }
      }
      lastCoverageSummary = result.coverageSummary;
      lastCoverageComplete = result.coverageComplete;
      lastEvidenceIds = Object.freeze([...result.evidenceIds]);
      remember(result.coverageSummary);
      const artifacts: CreativeSkillArtifact[] =
        result.moment === undefined
          ? [
              artifact(
                input,
                input.checkpoint.id,
                'evidence',
                result.coverageSummary,
                result.uncertainty,
                result.evidenceIds,
              ),
            ]
          : [
              artifact(
                input,
                input.checkpoint.id,
                'moment',
                result.moment.summary,
                result.uncertainty,
                result.evidenceIds,
              ),
            ];
      return step(artifacts);
    },

    async propose(input: CreativeSkillCheckpointInput): Promise<CreativeSkillStepResult> {
      const result = await primitives.prepareChange({
        skillId: input.skill.id,
        scope: input.scope,
        signal: input.signal,
        allowedOperationKinds: input.skill.requiredOperationKinds,
        maxRepairProposals: input.skill.budget.maxRepairProposals,
        priorSummaries: Object.freeze([...priorSummaries]),
      });
      if (result.kind === 'unavailable')
        throw new CreativeSkillHostAdapterFailure('NO_PREPARED_CHANGE', result.reason);
      if (result.kind === 'brief') {
        if (!validateCreativeBrief(result.brief).valid)
          throw new CreativeSkillHostAdapterFailure('NO_PREPARED_CHANGE', 'invalid-creative-brief');
        return step([
          artifact(
            input,
            input.checkpoint.id,
            'brief',
            result.summary,
            result.uncertainty,
            undefined,
            result.brief,
          ),
        ]);
      }
      preparedChangeSetId = result.changeSetId;
      const summary =
        result.repairAttempts > 0
          ? `${result.summary} (after ${result.repairAttempts} bounded repair proposal${
              result.repairAttempts === 1 ? '' : 's'
            })`
          : result.summary;
      return step([artifact(input, input.checkpoint.id, 'prepared-change', summary)]);
    },

    async preview(input: CreativeSkillCheckpointInput): Promise<CreativeSkillStepResult> {
      if (preparedChangeSetId === undefined)
        throw new CreativeSkillHostAdapterFailure('PREVIEW_WITHOUT_PREPARED_CHANGE');
      const result = await primitives.stagePreview({
        skillId: input.skill.id,
        scope: input.scope,
        signal: input.signal,
        changeSetId: preparedChangeSetId,
      });
      if (!result.rendererAcknowledged)
        throw new CreativeSkillHostAdapterFailure('PREVIEW_NOT_RENDERED');
      return step([artifact(input, input.checkpoint.id, 'preview', result.summary)]);
    },

    async verify(input: CreativeSkillCheckpointInput): Promise<CreativeSkillStepResult> {
      if (input.skill.id === 'verify-deliverable' || input.skill.id === 'film-craft') {
        const result = await primitives.verifyDeliverable({
          skillId: input.skill.id,
          scope: input.scope,
          signal: input.signal,
          evidenceRequirements: input.skill.evidenceRequirements,
        });
        const failing = result.report.checks.filter((check) => check.status === 'failed');
        const fd = result.filmDelivery;
        const missingDeliveryEvidence = input.skill.id === 'film-craft' && fd === undefined;
        const staleRevision = fd?.revision !== undefined && fd.revision !== input.scope.revision;
        const excerptBlocked = fd?.preset === 'workprint' || fd?.excerptOnly === true;
        const partialRange =
          fd?.requestedRangeUs !== undefined &&
          (fd.coveredRangeUs === undefined ||
            fd.coveredRangeUs[0] > fd.requestedRangeUs[0] ||
            fd.coveredRangeUs[1] < fd.requestedRangeUs[1]);
        const missingClosedHash =
          fd !== undefined && (typeof fd.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(fd.sha256));
        const openFindingsRemain = (fd?.openFindingsCount ?? 0) > 0;
        const canCertifyVerifiedMaster =
          result.report.overall === 'verified' &&
          !missingDeliveryEvidence &&
          !staleRevision &&
          !excerptBlocked &&
          !partialRange &&
          !missingClosedHash &&
          !openFindingsRemain;
        const uncertaintyParts: string[] = [];
        if (missingDeliveryEvidence) {
          uncertaintyParts.push(
            'Film delivery evidence is missing; cannot certify verified-master.',
          );
        }
        if (staleRevision) {
          uncertaintyParts.push('Delivery evidence revision does not match current revision.');
        }
        if (excerptBlocked) {
          uncertaintyParts.push('Workprint or excerptOnly output cannot certify verified-master.');
        }
        if (partialRange) {
          uncertaintyParts.push('Decoded coverage does not span full requested range.');
        }
        if (missingClosedHash) {
          uncertaintyParts.push('Closed artifact SHA-256 is required before certifying master.');
        }
        if (openFindingsRemain) {
          uncertaintyParts.push('Open findings remain in the delivery receipt.');
        }
        if (fd !== undefined && (fd.audioChannels ?? 0) > 0 && fd.listened !== true) {
          uncertaintyParts.push(
            'Audio peak was measured from decoded PCM; human listening was not performed.',
          );
        }
        if (!canCertifyVerifiedMaster && uncertaintyParts.length === 0) {
          uncertaintyParts.push(
            'Not every deliverable method (structural, rendered, audio-measured, encoded-output) passed.',
          );
        }
        const summary =
          `Verification ${canCertifyVerifiedMaster ? result.report.overall : 'incomplete'}: ` +
          `${result.report.checks.length} check(s), ${failing.length} failed. ${result.summary}`;
        return step([
          artifact(
            input,
            input.checkpoint.id,
            'verification',
            summary,
            uncertaintyParts.length === 0 ? undefined : uncertaintyParts.join(' '),
          ),
        ]);
      }
      // find-moment / watch-and-map: report the coverage the observe step recorded.
      const coverage = lastCoverageSummary ?? 'No source observation was recorded for this run.';
      return step([
        artifact(
          input,
          input.checkpoint.id,
          'verification',
          coverage,
          lastCoverageComplete
            ? undefined
            : 'Coverage is a sampled subset; it is not exhaustive source understanding.',
          lastEvidenceIds,
        ),
      ]);
    },
  });
}

const SAFE_EVIDENCE_ID = /^[A-Za-z0-9][A-Za-z0-9._:@=-]{0,255}$/;

function requiresSourceEvidence(requirements: readonly string[]): boolean {
  return requirements.includes('source-sampled') || requirements.includes('source-exhaustive');
}

function hasBoundedEvidence(value: readonly string[]): boolean {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.length <= 512 &&
    value.every((id) => typeof id === 'string' && SAFE_EVIDENCE_ID.test(id)) &&
    new Set(value).size === value.length
  );
}
