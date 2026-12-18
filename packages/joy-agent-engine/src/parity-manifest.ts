import { z } from 'zod';
import { CANONICAL_PARITY_TRACES, JOY_PARITY_DOMAINS, type JoyParityDomain } from './parity.js';

export const JOY_PARITY_MANIFEST_SCHEMA_VERSION = 1 as const;

const domainSchema = z.enum(JOY_PARITY_DOMAINS);
const shaSchema = z.string().regex(/^[0-9a-f]{7,64}$/);
const nonEmptyPath = z.string().min(1).max(256);

export const joyParityManifestSchema = z
  .strictObject({
    schemaVersion: z.literal(JOY_PARITY_MANIFEST_SCHEMA_VERSION),
    candidate: z
      .strictObject({
        commitSha: shaSchema,
        branch: z.string().min(1).max(128),
        recordedAt: z.string().min(1).max(64),
      })
      .readonly(),
    /**
     * Source presence strictly records which files exist in the repository.
     * It NEVER proves observed host parity or accepted gates.
     */
    sourcePresence: z
      .strictObject({
        provesParity: z.literal(false),
        commonEngine: nonEmptyPath,
        compactionModule: nonEmptyPath,
        parityHarness: nonEmptyPath,
        desktopParityHarness: nonEmptyPath,
        currentDesktopLoop: nonEmptyPath,
        currentCliHarness: nonEmptyPath,
      })
      .readonly(),
    /**
     * Observed parity separates synthetic offline replay from live native
     * Desktop and CLI verification so offline tests are never confused with
     * live acceptance evidence.
     */
    observedHostParity: z
      .strictObject({
        syntheticReplay: z
          .strictObject({
            executed: z.boolean(),
            traceIds: z.array(z.string().min(1).max(128)).min(1).readonly(),
            domainsCovered: z.array(domainSchema).min(1).readonly(),
            desktopMatched: z.boolean(),
            cliMatched: z.boolean(),
            sideEffectsPerformed: z.literal(0),
          })
          .readonly(),
        liveDesktopReplay: z
          .strictObject({
            executed: z.boolean(),
            evidenceRefs: z.array(nonEmptyPath).readonly(),
            note: z.string().min(1).max(512),
          })
          .readonly(),
        liveCliReplay: z
          .strictObject({
            executed: z.boolean(),
            evidenceRefs: z.array(nonEmptyPath).readonly(),
            note: z.string().min(1).max(512),
          })
          .readonly(),
      })
      .readonly(),
    /**
     * Accepted gates are separate from source presence and synthetic replay.
     * Writing this manifest NEVER grants acceptance credit or authorizes
     * deleting the obsolete engine.
     */
    acceptedGates: z
      .strictObject({
        syntheticParityPassed: z.boolean(),
        liveDesktopGateAccepted: z.boolean(),
        liveCliGateAccepted: z.boolean(),
        hostSwitchApproved: z.boolean(),
        grantsAcceptanceCredit: z.literal(false),
      })
      .readonly(),
    authoritativeWriter: z
      .strictObject({
        active: z.enum(['current-host', 'common-engine']),
        maxConcurrentWriters: z.literal(1),
        dualWriteForbidden: z.literal(true),
        switchState: z.enum(['held-pending-live-parity', 'qualified-switch-active', 'rolled-back']),
      })
      .readonly(),
    retainedOldPathFixtures: z
      .strictObject({
        obsoleteEngineDeleted: z.literal(false),
        deletionBlockedUntil: z.string().min(1).max(128),
        paths: z.array(nonEmptyPath).min(1).readonly(),
      })
      .readonly(),
    rollbackContract: z
      .strictObject({
        reversibleSwitchAdapterPath: nonEmptyPath,
        preserveOldLoopFixtures: z.literal(true),
        reconcilePendingReceiptsBeforeSwitch: z.literal(true),
        maxRollbackDurationMs: z.number().int().positive().max(60_000),
        prerequisites: z.array(z.string().min(1).max(256)).min(1).readonly(),
        steps: z.array(z.string().min(1).max(256)).min(1).readonly(),
      })
      .readonly(),
    unresolvedMismatches: z
      .array(
        z
          .strictObject({
            traceId: z.string().min(1).max(128),
            domain: domainSchema,
            host: z.enum(['desktop', 'cli']),
            field: z.string().min(1).max(128),
            summary: z.string().min(1).max(512),
          })
          .readonly(),
      )
      .readonly(),
    blockingLiveGatesFor6B2: z.array(z.string().min(1).max(256)).readonly(),
  })
  .readonly();

export type JoyParityManifest = z.infer<typeof joyParityManifestSchema>;

export function parseJoyParityManifest(input: unknown): JoyParityManifest {
  return joyParityManifestSchema.parse(input);
}

export interface HostSwitchEligibilityResult {
  readonly allowed: boolean;
  readonly reasons: readonly string[];
}

/**
 * Fail-closed gate determining whether `6B.2` host switching from `current-host`
 * to `common-engine` is eligible. Writing the manifest alone never satisfies
 * live gates or unlocks old-engine deletion.
 */
export function validateHostSwitchEligibility(
  manifest: JoyParityManifest,
): HostSwitchEligibilityResult {
  const reasons: string[] = [];
  const requiredDomains = new Set<JoyParityDomain>(JOY_PARITY_DOMAINS);
  for (const domain of manifest.observedHostParity.syntheticReplay.domainsCovered) {
    requiredDomains.delete(domain);
  }
  if (requiredDomains.size > 0) {
    reasons.push(`Missing synthetic parity domains: ${[...requiredDomains].join(', ')}`);
  }
  const canonicalIds = new Set(CANONICAL_PARITY_TRACES.map((t) => t.traceId));
  for (const id of canonicalIds) {
    if (!manifest.observedHostParity.syntheticReplay.traceIds.includes(id)) {
      reasons.push(`Missing canonical trace ID: ${id}`);
    }
  }
  if (
    !manifest.observedHostParity.syntheticReplay.executed ||
    !manifest.observedHostParity.syntheticReplay.desktopMatched ||
    !manifest.observedHostParity.syntheticReplay.cliMatched
  ) {
    reasons.push('Synthetic Desktop and CLI replay must both match cleanly');
  }
  if (
    !manifest.observedHostParity.liveDesktopReplay.executed ||
    !manifest.acceptedGates.liveDesktopGateAccepted
  ) {
    reasons.push('Live native Desktop parity gate has not been executed and accepted');
  }
  if (
    !manifest.observedHostParity.liveCliReplay.executed ||
    !manifest.acceptedGates.liveCliGateAccepted
  ) {
    reasons.push('Live CLI parity gate has not been executed and accepted');
  }
  if (!manifest.acceptedGates.hostSwitchApproved) {
    reasons.push('Host switch approval gate is still open');
  }
  if (manifest.unresolvedMismatches.length > 0) {
    reasons.push(`${manifest.unresolvedMismatches.length} unresolved parity mismatch(es) remain`);
  }
  if (manifest.blockingLiveGatesFor6B2.length > 0) {
    reasons.push(`Blocking 6B.2 gates remain: ${manifest.blockingLiveGatesFor6B2.join('; ')}`);
  }
  return Object.freeze({
    allowed: reasons.length === 0,
    reasons: Object.freeze(reasons),
  });
}
