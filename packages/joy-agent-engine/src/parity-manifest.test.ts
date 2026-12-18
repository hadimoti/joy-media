import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { CANONICAL_PARITY_TRACES, JOY_PARITY_DOMAINS } from './parity.js';
import {
  JOY_PARITY_MANIFEST_SCHEMA_VERSION,
  parseJoyParityManifest,
  validateHostSwitchEligibility,
} from './parity-manifest.js';

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO_ROOT = path.resolve(PACKAGE_ROOT, '..', '..');
const MANIFEST_PATH = path.join(PACKAGE_ROOT, 'parity-manifest.v1.json');

describe('6B.1-06 parity manifest and reversible host-switch contract', () => {
  it('validates parity-manifest.v1.json and separates source presence from observed host parity and accepted gates', () => {
    const raw = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8')) as unknown;
    const manifest = parseJoyParityManifest(raw);

    expect(manifest.schemaVersion).toBe(JOY_PARITY_MANIFEST_SCHEMA_VERSION);
    expect(manifest.sourcePresence.provesParity).toBe(false);
    expect(manifest.acceptedGates.grantsAcceptanceCredit).toBe(false);
    expect(manifest.acceptedGates.liveDesktopGateAccepted).toBe(false);
    expect(manifest.acceptedGates.liveCliGateAccepted).toBe(false);
    expect(manifest.acceptedGates.hostSwitchApproved).toBe(false);

    // Every canonical trace ID and domain is indexed cleanly.
    expect(manifest.observedHostParity.syntheticReplay.traceIds).toEqual(
      CANONICAL_PARITY_TRACES.map((t) => t.traceId),
    );
    expect(manifest.observedHostParity.syntheticReplay.domainsCovered).toEqual([
      ...JOY_PARITY_DOMAINS,
    ]);
    expect(manifest.observedHostParity.syntheticReplay.sideEffectsPerformed).toBe(0);

    // Authoritative writer and rollback prerequisites are explicit.
    expect(manifest.authoritativeWriter.active).toBe('current-host');
    expect(manifest.authoritativeWriter.maxConcurrentWriters).toBe(1);
    expect(manifest.authoritativeWriter.dualWriteForbidden).toBe(true);
    expect(manifest.retainedOldPathFixtures.obsoleteEngineDeleted).toBe(false);
    expect(manifest.rollbackContract.preserveOldLoopFixtures).toBe(true);
    expect(manifest.rollbackContract.reconcilePendingReceiptsBeforeSwitch).toBe(true);
    expect(manifest.rollbackContract.prerequisites.length).toBeGreaterThanOrEqual(3);
    expect(manifest.rollbackContract.steps.length).toBeGreaterThanOrEqual(3);
  });

  it('proves every retained old-path fixture and declared source file still exists on disk (no obsolete engine deletion)', () => {
    const raw = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8')) as unknown;
    const manifest = parseJoyParityManifest(raw);

    const declaredPaths = [
      manifest.sourcePresence.commonEngine,
      manifest.sourcePresence.compactionModule,
      manifest.sourcePresence.parityHarness,
      manifest.sourcePresence.desktopParityHarness,
      manifest.sourcePresence.currentDesktopLoop,
      manifest.sourcePresence.currentCliHarness,
      manifest.rollbackContract.reversibleSwitchAdapterPath,
      ...manifest.retainedOldPathFixtures.paths,
    ];
    for (const relPath of declaredPaths) {
      const absPath = path.join(REPO_ROOT, relPath);
      expect(fs.existsSync(absPath), `Expected retained file to exist: ${relPath}`).toBe(true);
    }
  });

  it('keeps 6B.2 host-switch eligibility fail-closed until live Desktop and CLI gates are accepted', () => {
    const raw = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8')) as unknown;
    const manifest = parseJoyParityManifest(raw);

    const eligibility = validateHostSwitchEligibility(manifest);
    expect(eligibility.allowed).toBe(false);
    expect(eligibility.reasons.some((r) => /Live native Desktop/i.test(r))).toBe(true);
    expect(eligibility.reasons.some((r) => /Live CLI/i.test(r))).toBe(true);

    // Only when live gates + approval + zero blocking gates are explicitly satisfied does switch become eligible.
    const fullyAccepted = parseJoyParityManifest({
      ...manifest,
      observedHostParity: {
        ...manifest.observedHostParity,
        liveDesktopReplay: {
          executed: true,
          evidenceRefs: ['evidence/c109/live-desktop-parity.json'],
          note: 'Verified live native Desktop parity.',
        },
        liveCliReplay: {
          executed: true,
          evidenceRefs: ['evidence/c109/live-cli-parity.json'],
          note: 'Verified live CLI parity.',
        },
      },
      acceptedGates: {
        ...manifest.acceptedGates,
        liveDesktopGateAccepted: true,
        liveCliGateAccepted: true,
        hostSwitchApproved: true,
      },
      blockingLiveGatesFor6B2: [],
    });
    expect(validateHostSwitchEligibility(fullyAccepted)).toEqual({
      allowed: true,
      reasons: [],
    });
  });
});
