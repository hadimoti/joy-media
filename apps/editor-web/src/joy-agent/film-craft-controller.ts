import type { JoyCodeOperationKind } from '@joy-media/agent-tools';
import { MAX_JOY_AGENT_RUN_BUDGET_V1, type JoyAgentRunBudgetV1 } from './run-budget.js';
import {
  computeQcFindingEvidenceDigest,
  runQcRepairLoop,
  type QcRepairDisposition,
  type QcRepairLoopDeps,
  type QcRepairLoopResult,
  type QcRepairLoopStop,
  type QcRepairOpenFindingReceipt,
} from './qc-repair-loop.js';
import type { QcRepairFinding } from './qc-repair-plan.js';

export const FILM_CRAFT_IN_APP_FAST_PATH_MAX_STEPS = 4;
export const FILM_CRAFT_IN_APP_MAX_REPAIR_ATTEMPTS = 1;
export const FILM_CRAFT_IN_APP_TOTAL_MAX_STEPS = 8;
export const FILM_CRAFT_EXTERNAL_FAST_PATH_MAX_TURNS = 3;
export const FILM_CRAFT_EXTERNAL_MAX_TOTAL_CALLS = 7;

export const FILM_CRAFT_RUN_BUDGET_V1: JoyAgentRunBudgetV1 = Object.freeze({
  version: 1,
  maxToolSteps: FILM_CRAFT_IN_APP_TOTAL_MAX_STEPS,
  maxOutputBytes: MAX_JOY_AGENT_RUN_BUDGET_V1.maxOutputBytes,
  maxWallTimeMs: MAX_JOY_AGENT_RUN_BUDGET_V1.maxWallTimeMs,
  maxRepairAttempts: FILM_CRAFT_IN_APP_MAX_REPAIR_ATTEMPTS,
});

export type FilmCraftMode = 'in-app' | 'external-mcp';

export type FilmCraftStageName =
  | 'inspect'
  | 'stage-prepare'
  | 'approve-commit'
  | 'workprint-qc'
  | 'repair-prepare'
  | 'repair-commit'
  | 'repair-recheck'
  | 'master-submit'
  | 'master-deliver';

export interface FilmCraftStepRecord {
  readonly index: number;
  readonly stage: FilmCraftStageName;
  readonly elapsedMs: number;
  readonly bytes: number;
  readonly revisionBefore?: string;
  readonly revisionAfter?: string;
}

export interface FilmCraftLedgerSnapshot {
  readonly mode: FilmCraftMode;
  readonly fastPathSteps: number;
  readonly totalCalls: number;
  readonly repairAttempts: number;
  readonly totalElapsedMs: number;
  readonly totalBytes: number;
  readonly steps: readonly FilmCraftStepRecord[];
}

export interface FilmCraftLedger {
  record(entry: Omit<FilmCraftStepRecord, 'index'>): FilmCraftStepRecord;
  snapshot(): FilmCraftLedgerSnapshot;
}

const FAST_PATH_STAGES: ReadonlySet<FilmCraftStageName> = new Set([
  'inspect',
  'stage-prepare',
  'approve-commit',
  'workprint-qc',
]);

/**
 * Enforces the film-craft turn, step, byte, wall-time, and 1-repair limits
 * without silent retries or polling loops.
 */
export function createFilmCraftLedger(mode: FilmCraftMode): FilmCraftLedger {
  const steps: FilmCraftStepRecord[] = [];
  let fastPathSteps = 0;
  let repairAttempts = 0;
  let totalElapsedMs = 0;
  let totalBytes = 0;

  return {
    record(entry) {
      if (!Number.isFinite(entry.elapsedMs) || entry.elapsedMs < 0) {
        throw new RangeError('FILM_CRAFT_INVALID_STEP_ELAPSED_MS');
      }
      if (!Number.isSafeInteger(entry.bytes) || entry.bytes < 0) {
        throw new RangeError('FILM_CRAFT_INVALID_STEP_BYTES');
      }
      const nextCalls = steps.length + 1;
      const nextElapsedMs = totalElapsedMs + entry.elapsedMs;
      const nextBytes = totalBytes + entry.bytes;
      const nextFastPath = FAST_PATH_STAGES.has(entry.stage) ? fastPathSteps + 1 : fastPathSteps;
      const nextRepairs = entry.stage === 'repair-prepare' ? repairAttempts + 1 : repairAttempts;

      if (nextRepairs > FILM_CRAFT_IN_APP_MAX_REPAIR_ATTEMPTS) {
        throw new RangeError('FILM_CRAFT_REPAIR_LIMIT_EXCEEDED');
      }
      if (nextElapsedMs > FILM_CRAFT_RUN_BUDGET_V1.maxWallTimeMs) {
        throw new RangeError('FILM_CRAFT_WALL_TIME_EXCEEDED');
      }
      if (nextBytes > FILM_CRAFT_RUN_BUDGET_V1.maxOutputBytes) {
        throw new RangeError('FILM_CRAFT_BYTE_BUDGET_EXCEEDED');
      }
      if (mode === 'in-app') {
        if (nextFastPath > FILM_CRAFT_IN_APP_FAST_PATH_MAX_STEPS) {
          throw new RangeError('FILM_CRAFT_FAST_PATH_STEP_LIMIT_EXCEEDED');
        }
        if (nextCalls > FILM_CRAFT_IN_APP_TOTAL_MAX_STEPS) {
          throw new RangeError('FILM_CRAFT_IN_APP_STEP_LIMIT_EXCEEDED');
        }
      } else {
        if (nextFastPath > FILM_CRAFT_EXTERNAL_FAST_PATH_MAX_TURNS) {
          throw new RangeError('FILM_CRAFT_EXTERNAL_FAST_PATH_TURN_LIMIT_EXCEEDED');
        }
        if (nextCalls > FILM_CRAFT_EXTERNAL_MAX_TOTAL_CALLS) {
          throw new RangeError('FILM_CRAFT_EXTERNAL_CALL_LIMIT_EXCEEDED');
        }
      }

      fastPathSteps = nextFastPath;
      repairAttempts = nextRepairs;
      totalElapsedMs = nextElapsedMs;
      totalBytes = nextBytes;
      const recorded: FilmCraftStepRecord = Object.freeze({
        index: nextCalls,
        ...entry,
      });
      steps.push(recorded);
      return recorded;
    },
    snapshot() {
      return Object.freeze({
        mode,
        fastPathSteps,
        totalCalls: steps.length,
        repairAttempts,
        totalElapsedMs,
        totalBytes,
        steps: Object.freeze([...steps]),
      });
    },
  };
}

export interface WorkprintSeamSample {
  readonly frameIndex: number;
  readonly timestampUs: number;
  readonly targetId?: string;
  readonly meanLuma?: number;
  readonly blackGapUs?: number;
  readonly cutDiscontinuity?: boolean;
  readonly cropHash?: string;
}

export interface WorkprintTextCropSample {
  readonly frameIndex: number;
  readonly timestampUs: number;
  readonly objectId: string;
  readonly text: string;
  readonly overflowPx?: number;
  readonly clipped?: boolean;
  readonly edge?: 'left' | 'right' | 'top' | 'bottom';
  readonly cropHash?: string;
  readonly expectedZwnj?: boolean;
}

export interface WorkprintQcBundleInput {
  readonly frameDurationUs?: number;
  readonly seamFrames?: readonly WorkprintSeamSample[];
  readonly textCrops?: readonly WorkprintTextCropSample[];
  readonly audioChannels?: number;
  readonly audioPeakDb?: number | null;
  readonly avSyncWithinOneFrame?: boolean;
}

export interface WorkprintDetectedFinding extends QcRepairFinding {
  readonly evidenceDigest: string;
}

/**
 * Extracts deterministic QC findings at exact frame/microsecond coordinates
 * from a synchronous workprint inspection bundle.
 */
export function detectWorkprintQcFindings(
  bundle: WorkprintQcBundleInput,
): readonly WorkprintDetectedFinding[] {
  const frameDurationUs = Math.max(1, Math.round(bundle.frameDurationUs ?? 41_667));
  const findings: WorkprintDetectedFinding[] = [];

  for (const seam of bundle.seamFrames ?? []) {
    const hasBlackGap =
      (typeof seam.blackGapUs === 'number' && seam.blackGapUs > 0) ||
      (typeof seam.meanLuma === 'number' && seam.meanLuma < 2);
    if (hasBlackGap || seam.cutDiscontinuity === true) {
      const base: QcRepairFinding = {
        id: `wp-seam-f${seam.frameIndex}`,
        type: 'black',
        startUs: seam.timestampUs,
        endUs:
          seam.timestampUs +
          (seam.blackGapUs && seam.blackGapUs > 0 ? seam.blackGapUs : frameDurationUs),
        measured: {
          targetId: seam.targetId ?? `seam-${seam.frameIndex}`,
          frameIndex: seam.frameIndex,
          ...(seam.meanLuma === undefined ? {} : { meanLuma: seam.meanLuma }),
          ...(seam.blackGapUs === undefined ? {} : { blackGapUs: seam.blackGapUs }),
          ...(seam.cropHash === undefined ? {} : { cropHash: seam.cropHash }),
        },
      };
      findings.push(
        Object.freeze({ ...base, evidenceDigest: computeQcFindingEvidenceDigest(base) }),
      );
    }
  }

  for (const crop of bundle.textCrops ?? []) {
    const overflow = crop.overflowPx ?? 0;
    if (crop.clipped === true || overflow > 0) {
      const base: QcRepairFinding = {
        id: `wp-text-${crop.objectId}-f${crop.frameIndex}`,
        type: 'safe-area',
        startUs: crop.timestampUs,
        endUs: crop.timestampUs + frameDurationUs,
        measured: {
          targetId: crop.objectId,
          objectId: crop.objectId,
          frameIndex: crop.frameIndex,
          overflowPx: overflow,
          ...(crop.edge === undefined ? {} : { edge: crop.edge }),
          ...(crop.cropHash === undefined ? {} : { cropHash: crop.cropHash }),
        },
      };
      findings.push(
        Object.freeze({ ...base, evidenceDigest: computeQcFindingEvidenceDigest(base) }),
      );
    }
    if (crop.expectedZwnj === true && !crop.text.includes('\u200C')) {
      const base: QcRepairFinding = {
        id: `wp-zwnj-${crop.objectId}-f${crop.frameIndex}`,
        type: 'rtl-zwnj-loss',
        startUs: crop.timestampUs,
        endUs: crop.timestampUs + frameDurationUs,
        measured: {
          targetId: crop.objectId,
          objectId: crop.objectId,
          frameIndex: crop.frameIndex,
          ...(crop.cropHash === undefined ? {} : { cropHash: crop.cropHash }),
        },
      };
      findings.push(
        Object.freeze({ ...base, evidenceDigest: computeQcFindingEvidenceDigest(base) }),
      );
    }
  }

  if (
    (bundle.audioChannels ?? 0) > 0 &&
    typeof bundle.audioPeakDb === 'number' &&
    Number.isFinite(bundle.audioPeakDb) &&
    bundle.audioPeakDb > -1
  ) {
    const base: QcRepairFinding = {
      id: 'wp-audio-clipping',
      type: 'clipping',
      startUs: 0,
      endUs: frameDurationUs,
      measured: {
        targetId: 'master-bus',
        frameIndex: 0,
        peakDb: bundle.audioPeakDb,
      },
    };
    findings.push(Object.freeze({ ...base, evidenceDigest: computeQcFindingEvidenceDigest(base) }));
  }

  return Object.freeze(findings);
}

export interface FilmCraftRepairResult {
  readonly loopResult: QcRepairLoopResult;
  readonly repairAttemptsUsed: number;
  readonly openFindings: readonly QcRepairOpenFindingReceipt[];
  readonly terminationReason: QcRepairLoopStop;
  readonly repairDisposition: QcRepairDisposition;
}

/**
 * Executes workprint QC repair with hard `maxRounds = 1` and the
 * same-evidence-hash circuit breaker active.
 */
export async function runFilmCraftWorkprintRepair(
  deps: Omit<QcRepairLoopDeps, 'maxRounds' | 'stopOnSameEvidenceHash'>,
  signal: AbortSignal,
): Promise<FilmCraftRepairResult> {
  const loopResult = await runQcRepairLoop(
    {
      ...deps,
      maxRounds: FILM_CRAFT_IN_APP_MAX_REPAIR_ATTEMPTS,
      stopOnSameEvidenceHash: true,
    },
    signal,
  );
  return Object.freeze({
    loopResult,
    repairAttemptsUsed: loopResult.rounds.length,
    openFindings: loopResult.openFindings,
    terminationReason: loopResult.terminationReason,
    repairDisposition: loopResult.repairDisposition,
  });
}

export interface FilmCraftDeliveryReceiptInput {
  readonly projectId: string;
  readonly currentRevision: string;
  readonly requestedRangeUs: readonly [number, number];
  readonly preset: 'workprint' | 'master' | (string & {});
  readonly revision: string;
  readonly status: 'completed' | 'failed' | 'cancelled' | 'running';
  readonly sha256?: string;
  readonly excerptOnly?: boolean;
  readonly coveredRangeUs?: readonly [number, number];
  readonly frameCount?: number;
  readonly rate?: string;
  readonly durationUs?: number;
  readonly audioChannels?: number;
  readonly audioPeakDb?: number | null;
  readonly avSyncWithinOneFrame?: boolean;
  readonly listenedByHuman?: boolean;
  readonly openFindings?: readonly QcRepairOpenFindingReceipt[];
  readonly terminationReason?: QcRepairLoopStop;
  readonly repairDisposition?: QcRepairDisposition;
  readonly errorCode?: string;
  readonly errorMessage?: string;
}

export interface FilmCraftDeliveryReceipt {
  readonly projectId: string;
  readonly revision: string;
  readonly currentRevision: string;
  readonly certified: boolean;
  readonly deliveryTier:
    'verified-master' | 'delivered-with-open-findings' | 'workprint-only' | 'rejected';
  readonly status: 'completed' | 'failed' | 'cancelled' | 'running';
  readonly reasonCode?: string;
  readonly reason?: string;
  readonly errorCode?: string;
  readonly errorMessage?: string;
  readonly sha256?: string;
  readonly frameCount?: number;
  readonly rate?: string;
  readonly durationUs?: number;
  readonly avSyncWithinOneFrame?: boolean;
  readonly audio: {
    readonly present: boolean;
    readonly measured: boolean;
    readonly listened: boolean;
    readonly peakDb: number | null;
    readonly hasHeadroom: boolean | null;
    readonly note: string;
  };
  readonly openFindings: readonly QcRepairOpenFindingReceipt[];
  readonly terminationReason?: QcRepairLoopStop;
  readonly repairDisposition?: QcRepairDisposition;
}

const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

/**
 * Evaluates a Film Craft render receipt fail-closed so excerpt-only workprints,
 * stale revisions, partial ranges, and unclosed hashes never certify as
 * `verified-master`, while persisting open findings and audio honesty.
 */
export function evaluateFilmCraftDeliveryReceipt(
  input: FilmCraftDeliveryReceiptInput,
): FilmCraftDeliveryReceipt {
  const openFindings = Object.freeze([...(input.openFindings ?? [])]);
  const hasAudio = typeof input.audioChannels === 'number' && input.audioChannels > 0;
  const peakDb =
    hasAudio && typeof input.audioPeakDb === 'number' && Number.isFinite(input.audioPeakDb)
      ? input.audioPeakDb
      : null;
  const listened = input.listenedByHuman === true;
  const audio = Object.freeze({
    present: hasAudio,
    measured: hasAudio && peakDb !== null,
    listened,
    peakDb,
    hasHeadroom: peakDb === null ? null : peakDb <= -1,
    note: !hasAudio
      ? 'No audio stream present; film delivery is silent.'
      : listened
        ? 'Audio peak measured from decoded PCM and listened by human operator.'
        : 'Audio peak and A/V sync measured from decoded PCM; human listening was not performed.',
  });

  const common = {
    projectId: input.projectId,
    revision: input.revision,
    currentRevision: input.currentRevision,
    status: input.status,
    ...(input.sha256 === undefined ? {} : { sha256: input.sha256 }),
    ...(input.frameCount === undefined ? {} : { frameCount: input.frameCount }),
    ...(input.rate === undefined ? {} : { rate: input.rate }),
    ...(input.durationUs === undefined ? {} : { durationUs: input.durationUs }),
    ...(input.avSyncWithinOneFrame === undefined
      ? {}
      : { avSyncWithinOneFrame: input.avSyncWithinOneFrame }),
    audio,
    openFindings,
    ...(input.terminationReason === undefined
      ? {}
      : { terminationReason: input.terminationReason }),
    ...(input.repairDisposition === undefined
      ? {}
      : { repairDisposition: input.repairDisposition }),
  };

  if (input.status === 'failed' || input.status === 'cancelled') {
    return Object.freeze({
      ...common,
      certified: false,
      deliveryTier: 'rejected',
      reasonCode: input.errorCode ?? 'RENDER_FAILED',
      reason: input.errorMessage ?? 'Encoder/render stopped before producing a verified file.',
      ...(input.errorCode === undefined ? {} : { errorCode: input.errorCode }),
      ...(input.errorMessage === undefined ? {} : { errorMessage: input.errorMessage }),
    });
  }
  if (input.preset === 'workprint' || input.excerptOnly === true) {
    return Object.freeze({
      ...common,
      certified: false,
      deliveryTier: 'workprint-only',
      reasonCode: 'EXCERPT_CANNOT_CERTIFY_MASTER',
      reason: 'Workprint or excerptOnly render cannot certify verified-master.',
    });
  }
  if (input.revision.trim().length === 0 || input.revision !== input.currentRevision) {
    return Object.freeze({
      ...common,
      certified: false,
      deliveryTier: 'rejected',
      reasonCode: 'STALE_REVISION',
      reason: `Rendered evidence revision "${input.revision}" differs from current revision "${input.currentRevision}".`,
    });
  }
  if (typeof input.sha256 !== 'string' || !SHA256_HEX_RE.test(input.sha256)) {
    return Object.freeze({
      ...common,
      certified: false,
      deliveryTier: 'rejected',
      reasonCode: 'MISSING_ARTIFACT_SHA256',
      reason: 'Closed artifact SHA-256 is required before certifying verified-master.',
    });
  }
  const cov = input.coveredRangeUs;
  const req = input.requestedRangeUs;
  if (cov === undefined || cov[0] > req[0] || cov[1] < req[1]) {
    return Object.freeze({
      ...common,
      certified: false,
      deliveryTier: 'rejected',
      reasonCode: 'INCOMPLETE_RANGE',
      reason: 'Delivered file coverage does not span the full requested range.',
    });
  }
  if (!Number.isSafeInteger(input.frameCount) || (input.frameCount ?? 0) <= 0) {
    return Object.freeze({
      ...common,
      certified: false,
      deliveryTier: 'rejected',
      reasonCode: 'MISSING_DECODED_FRAMES',
      reason: 'Positive decoded frame count is required before certifying verified-master.',
    });
  }
  if (openFindings.length > 0) {
    return Object.freeze({
      ...common,
      certified: false,
      deliveryTier: 'delivered-with-open-findings',
      reasonCode: 'OPEN_FINDINGS_REMAIN',
      reason: 'Master file decoded cleanly while keeping unresolved findings open in receipt.',
    });
  }
  return Object.freeze({
    ...common,
    certified: true,
    deliveryTier: 'verified-master',
  });
}

export interface FilmCraftShellCheckResult {
  readonly ok: boolean;
  readonly errors: readonly string[];
}

export function validateFilmCraftBilingualAndShellSafety(input: {
  readonly shellDirection: 'ltr' | 'rtl';
  readonly canvasHex: string;
  readonly panelHex: string;
  readonly bilingualTexts: readonly {
    readonly text: string;
    readonly requireZwnj?: boolean;
  }[];
}): FilmCraftShellCheckResult {
  const errors: string[] = [];
  if (input.shellDirection !== 'ltr') {
    errors.push('SHELL_MUST_REMAIN_LTR');
  }
  if (input.canvasHex.toLowerCase() !== '#000000') {
    errors.push('CANVAS_TOKEN_MISMATCH');
  }
  if (input.panelHex.toLowerCase() !== '#232324') {
    errors.push('PANEL_TOKEN_MISMATCH');
  }
  for (const item of input.bilingualTexts) {
    if (item.text.normalize('NFC') !== item.text) {
      errors.push('TEXT_NOT_NFC');
    }
    if (item.requireZwnj === true && !item.text.includes('\u200C')) {
      errors.push('ZWNJ_MISSING');
    }
  }
  return Object.freeze({ ok: errors.length === 0, errors: Object.freeze(errors) });
}

export interface OpenBriefFilmStagingPlan {
  readonly briefSlug: string;
  readonly causalPremise: string;
  readonly presetId:
    'wayfinder-beacon' | 'studio-pedestal' | 'product-stage' | 'miniature-stage-set';
  readonly sceneObjectId: string;
  readonly clipId: string;
  readonly clipLabel: string;
  readonly cameraPreset: 'fit' | 'full-body-three-quarter' | 'medium-reaction';
  readonly lightingPreset: 'three-point' | 'imported';
  readonly sceneVariableName: string;
  readonly titleText: string;
  readonly audioCueId: string;
  readonly operationKinds: readonly JoyCodeOperationKind[];
}

function normalizeBriefSlug(brief: string): string {
  const words = brief
    .toLowerCase()
    .replace(/[^a-z0-9\s]+/gu, ' ')
    .trim()
    .split(/\s+/u)
    .filter((w) => w.length >= 3)
    .slice(0, 4);
  if (words.length === 0) return 'subject-film';
  return words.join('-');
}

/**
 * Generates an open-brief staging plan strictly from brief tokens rather than
 * cloning any fixed example scene.
 */
export function buildOpenBriefFilmStagingPlan(input: {
  readonly brief: string;
  readonly titleText: string;
  readonly presetId?:
    'wayfinder-beacon' | 'studio-pedestal' | 'product-stage' | 'miniature-stage-set';
}): OpenBriefFilmStagingPlan {
  const slug = normalizeBriefSlug(input.brief);
  const seed = slug.split('').reduce((acc, ch) => (acc * 31 + ch.charCodeAt(0)) >>> 0, 7);
  const cameraOptions = ['fit', 'full-body-three-quarter', 'medium-reaction'] as const;
  const cameraPreset = cameraOptions[seed % cameraOptions.length]!;
  const presetId = input.presetId ?? (seed % 2 === 0 ? 'wayfinder-beacon' : 'studio-pedestal');
  return Object.freeze({
    briefSlug: slug,
    causalPremise: `${input.brief.trim()} -> visible change completes before final cut.`,
    presetId,
    sceneObjectId: `scene-${slug}`,
    clipId: `clip-${slug}`,
    clipLabel: `${slug}-lead`,
    cameraPreset,
    lightingPreset: seed % 3 === 0 ? 'imported' : 'three-point',
    sceneVariableName: `${slug.replace(/-/gu, '_')}_phase`,
    titleText: input.titleText.normalize('NFC'),
    audioCueId: `cue-${slug}`,
    operationKinds: [
      'scene.placePreset',
      'motion.setKeyframe',
      'text.insertTemplate',
      'caption.setSegmentText',
    ] as const,
  });
}

export function assertDistinctFilmPlans(
  left: OpenBriefFilmStagingPlan,
  right: OpenBriefFilmStagingPlan,
): void {
  if (left.briefSlug === right.briefSlug) {
    throw new Error('FILM_PLANS_SHARE_BRIEF_SLUG');
  }
  if (left.sceneObjectId === right.sceneObjectId || left.clipId === right.clipId) {
    throw new Error('FILM_PLANS_CLONE_IDS');
  }
  if (left.clipLabel === right.clipLabel || left.sceneVariableName === right.sceneVariableName) {
    throw new Error('FILM_PLANS_CLONE_LABELS');
  }
  if (left.titleText === right.titleText || left.audioCueId === right.audioCueId) {
    throw new Error('FILM_PLANS_CLONE_CONTENT');
  }
}
