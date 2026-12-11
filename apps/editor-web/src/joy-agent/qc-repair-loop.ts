/**
 * The fix, re-check loop of the quality check (card T-B06, ADR-0045 section 7).
 *
 * One round is: build one repair plan from the open findings, ask the owner to
 * approve it, apply it as one transaction, then check ONLY the ranges the plan
 * changed. The loop stops when the configured number of rounds is used, when
 * no finding of a repaired type is left, when nothing repairable is left, or
 * when the owner declines. Every round needs its own approval: a QC fix is
 * always previewed (section 7), whatever execution mode the agent runs in.
 *
 * The driver owns no editor state. The check, the plan, the approval and the
 * apply step are ports, so the same driver runs in the panel and in tests.
 */

import type { QcRepairFinding, QcRepairPlan, QcRepairRange } from './qc-repair-plan.js';

export type QcRecheckScope = 'all' | readonly QcRepairRange[];

export type QcCheckOutcome =
  | { readonly ok: true; readonly findings: readonly QcRepairFinding[] }
  | { readonly ok: false; readonly message: string };

export type QcApplyOutcome =
  { readonly ok: true } | { readonly ok: false; readonly message: string };

export interface QcRepairLoopDeps {
  /** Layer 1 over the whole cut (`'all'`) or over the given ranges only. */
  check(scope: QcRecheckScope, signal: AbortSignal): Promise<QcCheckOutcome>;
  /** Builds one plan from the open findings, against the project as it is now. */
  propose(findings: readonly QcRepairFinding[]): QcRepairPlan;
  /** The owner's answer to the plan card. Resolves true only on an explicit approve. */
  approve(plan: QcRepairPlan, round: number, signal: AbortSignal): Promise<boolean>;
  /** Commits the approved plan as one transaction. */
  apply(plan: QcRepairPlan): QcApplyOutcome;
  /** From the Joy Code settings (`fixRounds`, 1 to 3). */
  readonly maxRounds: number;
  /** Findings from a check the host already ran; skips the first full check. */
  readonly initialFindings?: readonly QcRepairFinding[];
  /**
   * When true, stops the loop immediately if a re-check reproduces an open
   * finding whose canonical evidence digest matches a pre-repair finding.
   */
  readonly stopOnSameEvidenceHash?: boolean;
}

export type QcRepairLoopStop =
  | 'clean'
  | 'rounds-used'
  | 'same-evidence-hash'
  | 'nothing-repairable'
  | 'declined'
  | 'apply-failed'
  | 'check-failed'
  | 'cancelled';

export interface QcRepairOpenFindingReceipt {
  readonly id: string;
  readonly type: string;
  readonly startUs: number;
  readonly endUs: number;
  readonly evidenceDigest: string;
  readonly reason: string;
}

export type QcRepairDisposition =
  | 'clean'
  | 'open-findings-after-budget'
  | 'circuit-broken-same-evidence'
  | 'unsupported-open-findings'
  | 'blocked-or-declined';

export interface QcRepairRound {
  readonly round: number;
  readonly plan: QcRepairPlan;
  readonly approved: boolean;
  readonly applied: boolean;
  /** Findings after this round's re-check (all open findings, times after the plan). */
  readonly findingsAfter: readonly QcRepairFinding[];
}

export interface QcRepairLoopResult {
  readonly stop: QcRepairLoopStop;
  readonly terminationReason: QcRepairLoopStop;
  readonly repairDisposition: QcRepairDisposition;
  readonly rounds: readonly QcRepairRound[];
  readonly initialFindings: readonly QcRepairFinding[];
  readonly remainingFindings: readonly QcRepairFinding[];
  readonly openFindings: readonly QcRepairOpenFindingReceipt[];
  /** The terminal plan when nothing is repairable, so unsupported reasons are still reported. */
  readonly proposedPlan?: QcRepairPlan;
  /** Plain reason when the loop stopped on a failure. */
  readonly message?: string;
}

export const MAX_QC_FIX_ROUNDS = 3;

function fnv1a32(seed: number, text: string): number {
  let hash = seed >>> 0;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

function canonicalMeasuredValue(value: unknown): string {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return 'nan';
    return String(Math.round(value * 1_000) / 1_000);
  }
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (Array.isArray(value)) return `[${value.map(canonicalMeasuredValue).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    const entries = Object.keys(rec)
      .sort()
      .map((k) => `${k}:${canonicalMeasuredValue(rec[k])}`);
    return `{${entries.join(',')}}`;
  }
  return '';
}

/**
 * Deterministic canonical digest combining finding type, target/frame locator,
 * and quantized metrics or crop hash for same-evidence circuit breaking.
 */
export function computeQcFindingEvidenceDigest(finding: QcRepairFinding): string {
  const m = finding.measured;
  const targetId =
    m === undefined
      ? ''
      : typeof m.targetId === 'string'
        ? m.targetId
        : typeof m.objectId === 'string'
          ? m.objectId
          : typeof m.clipId === 'string'
            ? m.clipId
            : typeof m.trackId === 'string'
              ? m.trackId
              : '';
  const frameLocator =
    m !== undefined && typeof m.frameIndex === 'number' && Number.isFinite(m.frameIndex)
      ? `f:${Math.round(m.frameIndex)}`
      : `us:${Math.round(finding.startUs)}-${Math.round(finding.endUs)}`;
  const cropOrMetric =
    m === undefined
      ? ''
      : typeof m.cropHash === 'string'
        ? `crop:${m.cropHash}`
        : typeof m.evidenceHash === 'string'
          ? `ev:${m.evidenceHash}`
          : canonicalMeasuredValue(m);
  const payload = `${finding.type}|${targetId}|${frameLocator}|${cropOrMetric}`;
  const hi = fnv1a32(0x811c9dc5, payload).toString(16).padStart(8, '0');
  const lo = fnv1a32(0x9e3779b9, `${payload.length}:${payload}`).toString(16).padStart(8, '0');
  return `qcev1-${hi}${lo}`;
}

export async function runQcRepairLoop(
  deps: QcRepairLoopDeps,
  signal: AbortSignal,
): Promise<QcRepairLoopResult> {
  const maxRounds = Math.min(
    MAX_QC_FIX_ROUNDS,
    Math.max(1, Number.isFinite(deps.maxRounds) ? Math.floor(deps.maxRounds) : 1),
  );
  const rounds: QcRepairRound[] = [];
  let initial: readonly QcRepairFinding[];
  if (deps.initialFindings !== undefined) initial = deps.initialFindings;
  else {
    const first = await deps.check('all', signal);
    if (signal.aborted) return done('cancelled', rounds, [], []);
    if (!first.ok) return done('check-failed', rounds, [], [], first.message);
    initial = first.findings;
  }
  let open = initial;

  if (open.length === 0) return done('clean', rounds, initial, open);

  for (let round = 1; round <= maxRounds; round += 1) {
    if (signal.aborted) return done('cancelled', rounds, initial, open);
    const plan = deps.propose(open);
    if (plan.edits.length === 0)
      return done('nothing-repairable', rounds, initial, open, undefined, plan);
    const repaired = new Set(plan.repairedTypes);
    const preRepairDigests = new Set(
      open.filter((finding) => repaired.has(finding.type)).map(computeQcFindingEvidenceDigest),
    );
    const approved = await deps.approve(plan, round, signal);
    if (signal.aborted) return done('cancelled', rounds, initial, open);
    if (!approved) {
      rounds.push({ round, plan, approved: false, applied: false, findingsAfter: open });
      return done('declined', rounds, initial, open, undefined, plan);
    }
    const applied = deps.apply(plan);
    if (!applied.ok) {
      rounds.push({ round, plan, approved: true, applied: false, findingsAfter: open });
      return done('apply-failed', rounds, initial, open, applied.message, plan);
    }
    const rechecked = await deps.check(plan.changedRanges, signal);
    if (signal.aborted) return done('cancelled', rounds, initial, open);
    if (!rechecked.ok) {
      rounds.push({ round, plan, approved: true, applied: true, findingsAfter: open });
      return done('check-failed', rounds, initial, open, rechecked.message, plan);
    }
    open = mergeAfterRecheck(open, plan, rechecked.findings);
    rounds.push({ round, plan, approved: true, applied: true, findingsAfter: open });
    const remainingRepaired = open.filter((finding) => repaired.has(finding.type));
    if (remainingRepaired.length === 0)
      return done('clean', rounds, initial, open, undefined, plan);
    if (
      deps.stopOnSameEvidenceHash === true &&
      remainingRepaired.some((finding) =>
        preRepairDigests.has(computeQcFindingEvidenceDigest(finding)),
      )
    ) {
      return done(
        'same-evidence-hash',
        rounds,
        initial,
        open,
        'Recheck reproduced the identical evidence digest; circuit breaker stopped further repair.',
        plan,
      );
    }
  }
  return done('rounds-used', rounds, initial, open);
}

/**
 * The open findings after a round. A finding the plan repaired is dropped; it
 * comes back only if the re-check finds it again. A finding the plan did not
 * touch keeps its place, moved to the time it has after the plan's cuts,
 * unless it overlaps a re-checked range, where the re-check's answer replaces it.
 */
export function mergeAfterRecheck(
  before: readonly QcRepairFinding[],
  plan: QcRepairPlan,
  rechecked: readonly QcRepairFinding[],
): QcRepairFinding[] {
  const repairedIds = new Set(plan.edits.flatMap((edit) => edit.findingIds));
  const kept: QcRepairFinding[] = [];
  for (const finding of before) {
    if (repairedIds.has(finding.id)) continue;
    const moved = {
      ...finding,
      startUs: plan.mapTimeUs(finding.startUs),
      endUs: plan.mapTimeUs(finding.endUs),
    };
    if (plan.changedRanges.some((range) => overlaps(range, moved))) continue;
    kept.push(moved);
  }
  return [...kept, ...rechecked];
}

function overlaps(range: QcRepairRange, finding: QcRepairRange): boolean {
  if (finding.startUs === finding.endUs)
    return finding.startUs >= range.startUs && finding.startUs < range.endUs;
  return finding.startUs < range.endUs && finding.endUs > range.startUs;
}

function buildOpenFindingReceipts(
  remainingFindings: readonly QcRepairFinding[],
  stop: QcRepairLoopStop,
  proposedPlan?: QcRepairPlan,
): readonly QcRepairOpenFindingReceipt[] {
  const notRepairableReasons = new Map(
    (proposedPlan?.notRepairable ?? []).map((entry) => [entry.findingId, entry.reason]),
  );
  return Object.freeze(
    remainingFindings.map((finding) => {
      const explicitReason = notRepairableReasons.get(finding.id);
      const fallbackReason =
        stop === 'same-evidence-hash'
          ? 'Circuit breaker stopped repair after recheck matched the same evidence digest.'
          : stop === 'rounds-used'
            ? 'Repair budget reached; finding remains open.'
            : 'Finding remains open in receipt.';
      return Object.freeze({
        id: finding.id,
        type: finding.type,
        startUs: finding.startUs,
        endUs: finding.endUs,
        evidenceDigest: computeQcFindingEvidenceDigest(finding),
        reason: explicitReason ?? fallbackReason,
      });
    }),
  );
}

function classifyDisposition(
  stop: QcRepairLoopStop,
  remainingFindings: readonly QcRepairFinding[],
): QcRepairDisposition {
  if (stop === 'same-evidence-hash') return 'circuit-broken-same-evidence';
  if (stop === 'nothing-repairable') return 'unsupported-open-findings';
  if (
    stop === 'declined' ||
    stop === 'apply-failed' ||
    stop === 'check-failed' ||
    stop === 'cancelled'
  ) {
    return 'blocked-or-declined';
  }
  return remainingFindings.length > 0 ? 'open-findings-after-budget' : 'clean';
}

function done(
  stop: QcRepairLoopStop,
  rounds: readonly QcRepairRound[],
  initialFindings: readonly QcRepairFinding[],
  remainingFindings: readonly QcRepairFinding[],
  message?: string,
  proposedPlan?: QcRepairPlan,
): QcRepairLoopResult {
  return {
    stop,
    terminationReason: stop,
    repairDisposition: classifyDisposition(stop, remainingFindings),
    rounds,
    initialFindings,
    remainingFindings,
    openFindings: buildOpenFindingReceipts(remainingFindings, stop, proposedPlan),
    ...(proposedPlan === undefined ? {} : { proposedPlan }),
    ...(message === undefined ? {} : { message }),
  };
}
