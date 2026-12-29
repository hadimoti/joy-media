import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ATTENDED_RECEIPT_SCHEMA,
  JOY_KEY_EXPECTED_SHA256,
  REQUIRED_ATTENDED_CHECKS,
} from './attended-receipt.ts';
import type { LOCAL_ONLY_ATTENDED_SCENARIOS } from './gate.ts';
import {
  CHATTERBOX_MIT_DIGEST,
  evaluateReleaseGate,
  ISOLATED_LIFECYCLE_RECEIPT_SCHEMA,
  KIT01_BINDING_SCHEMA,
  LOCAL_RC_EVIDENCE_SCHEMA,
  readAttendedEvidence,
  SANDBOX_WAIVER_SCHEMA,
  type ReleaseAttendedEvidence,
  type ReleaseGateInput,
} from './gate.ts';
import {
  REQUIRED_LIFECYCLE_STEPS,
  requiredUpgradeSteps,
  SANDBOX_LIFECYCLE_SCHEMA,
  SANDBOX_UPGRADE_SCHEMA,
} from './sandbox-lifecycle-receipt.ts';

const CANDIDATE = 'a'.repeat(40);
const SETUP = 'c'.repeat(64);
const V112_SETUP = '5d7264d543376c89c9eeaa6842003574ca7b110a060d13c6b16c7e8851cba00b';
const CANDIDATE_VERSION = '1.1.3';

function attendedReceipt(scenarioId: keyof typeof LOCAL_ONLY_ATTENDED_SCENARIOS) {
  return {
    schema: ATTENDED_RECEIPT_SCHEMA,
    scenario: { id: scenarioId, status: 'passed', firstAttemptPassed: true, retries: 0 },
    candidateSha: CANDIDATE,
    app: { exeSha256: 'e'.repeat(64), unpackedDir: 'C:\\scratch\\app' },
    run: {
      id: 'run-1',
      attempt: 1,
      startedAt: '2026-11-12T10:00:00.000Z',
      finishedAt: '2026-11-12T10:05:00.000Z',
      operator: 'owner-at-pc',
      mode: 'scripted',
      manual: false,
    },
    guards: {
      joyKeyBefore: JOY_KEY_EXPECTED_SHA256,
      joyKeyAfter: JOY_KEY_EXPECTED_SHA256,
      ownerLibraryFilesBefore: 3221,
      ownerLibraryFilesAfter: 3221,
      installedFolderTouched: false,
    },
    checks: REQUIRED_ATTENDED_CHECKS[scenarioId].map((name) => ({
      name,
      status: 'passed',
      detail: 'ok',
    })),
    artifacts: [{ name: 'export.mp4', path: 'export.mp4', sha256: 'f'.repeat(64), bytes: 10 }],
  };
}

function lifecycleReceipt() {
  return {
    schema: SANDBOX_LIFECYCLE_SCHEMA,
    startedAt: '2026-11-12T10:00:00.000Z',
    finishedAt: '2026-11-12T10:01:00.000Z',
    identity: { user: 'WDAGUtilityAccount' },
    steps: REQUIRED_LIFECYCLE_STEPS.map((id) => ({
      id,
      result: 'pass',
      detail: id === 'setup-digest' ? SETUP : 'ok',
    })),
    beforeInstall: { installFolderExists: false },
    afterInstall: { installFolderExists: true, installFileCount: 10, uninstallKey: true },
    afterUninstall: {
      installFolderExists: false,
      uninstallKey: false,
      pathHasJoy: false,
      joyKey: null,
      desktopShortcut: false,
      startMenuShortcut: false,
    },
  };
}

/** A fake upgrade receipt from `from` to the candidate version. */
function upgradeReceipt(from: '1.0.2' | '1.1.0' | '1.1.2', to = CANDIDATE_VERSION) {
  const fromTag = from === '1.0.2' ? 'v102' : from === '1.1.0' ? 'v110' : 'v112';
  const toTag = `v${to.replaceAll('.', '')}`;
  return {
    schema: SANDBOX_UPGRADE_SCHEMA,
    startedAt: '2026-11-12T10:00:00.000Z',
    finishedAt: '2026-11-12T10:02:00.000Z',
    identity: { user: 'WDAGUtilityAccount' },
    fromVersion: from,
    fromMode: from === '1.0.2' ? 'zip' : 'setup',
    steps: requiredUpgradeSteps(from, to, from === '1.0.2' ? 'zip' : 'setup').map((id) => ({
      id,
      result: 'pass',
      detail: id === 'new-setup-digest' ? SETUP : id === 'v112-setup-digest' ? V112_SETUP : 'ok',
    })),
    [`S1-${fromTag}-installed`]: { appPackageVersion: from },
    'S3-upgraded': {
      appPackageVersion: to,
      uninstallDisplayVersion: to,
    },
    [`S4-${toTag}-after-run`]: { dataFolderExists: true },
    'S5-uninstalled': {
      installFolderExists: false,
      dataFolderExists: true,
      pathEntries: 0,
      joyKey: null,
    },
  };
}

function evidence(overrides: Partial<ReleaseAttendedEvidence> = {}): ReleaseAttendedEvidence {
  return {
    candidateSha: CANDIDATE,
    setupSha256: SETUP,
    receipts: {
      'desktop.app.restart-save-export': attendedReceipt('desktop.app.restart-save-export'),
      'project.persistence.fresh-process': attendedReceipt('project.persistence.fresh-process'),
    },
    sandboxLifecycle: lifecycleReceipt(),
    sandboxUpgrade: upgradeReceipt('1.0.2'),
    sandboxUpgradeFrom110: upgradeReceipt('1.1.0'),
    sandboxUpgradeFrom112: upgradeReceipt('1.1.2'),
    candidateVersion: CANDIDATE_VERSION,
    ...overrides,
  };
}

function input(overrides: Partial<ReleaseGateInput> = {}): ReleaseGateInput {
  return {
    testSummary: { collected: 10, failed: 0 },
    dirtyGeneratedArtifacts: [],
    fixtureHandlers: [],
    deploymentManifests: [],
    builds: { editor: true, worker: true },
    staticAssetPackaging: [],
    manifestGenerated: true,
    sbomGenerated: true,
    browserJourneys: [],
    featureStatus: { auditedOn: new Date().toISOString().slice(0, 10), statuses: ['production'] },
    ...overrides,
  };
}

const NOW = new Date();
const status = (overrides: Partial<ReleaseGateInput>, id: string): string | undefined =>
  evaluateReleaseGate(input(overrides), NOW).checks.find((item) => item.id === id)?.status;
const ids = (overrides: Partial<ReleaseGateInput>): string[] =>
  evaluateReleaseGate(input(overrides), NOW).checks.map((item) => item.id);

const WAIVER = {
  schema: 'joy-media.sandbox-waiver/1',
  candidateSha: CANDIDATE,
  owner: 'Hadi',
  decidedAt: '2026-11-18T11:00:00.000Z',
  ownerWords: 'GO ON WITHOUT SANDBOX',
  reason: 'Windows Sandbox blocks every unsigned installer on this host',
};

describe('owner waiver of the Sandbox receipts', () => {
  const noSandbox = (extra: Record<string, unknown> = {}) =>
    evidence({
      sandboxLifecycle: undefined,
      sandboxUpgrade: undefined,
      sandboxUpgradeFrom110: undefined,
      sandboxUpgradeFrom112: undefined,
      ...extra,
    });
  const run = (attendedEvidence: ReleaseAttendedEvidence) =>
    evaluateReleaseGate(input({ profile: 'local-only', attendedEvidence }), NOW);
  /** The checks that fail for a reason other than the Sandbox, with complete receipts: the baseline. */
  const failedIds = (result: ReturnType<typeof run>): string[] =>
    result.checks.filter((entry) => entry.status === 'failed').map((entry) => entry.id);
  const baseline = failedIds(run(evidence()));

  it('fails without a waiver', () => {
    expect(failedIds(run(noSandbox()))).toEqual([...baseline, 'lifecycle-evidence']);
  });

  it('shows waived, never passed, with the owner words and the blockers, when the owner waived this candidate', () => {
    const result = run(noSandbox({ sandboxWaiver: WAIVER }));
    const item = result.checks.find((entry) => entry.id === 'lifecycle-evidence');
    expect(item?.status).toBe('waived');
    expect(item?.message).toContain('GO ON WITHOUT SANDBOX');
    expect(item?.message).toContain('lifecycle: the receipt is missing');
    expect(failedIds(result)).toEqual(baseline);
  });

  it('ignores a waiver for another candidate or an incomplete one', () => {
    for (const bad of [
      { candidateSha: 'b'.repeat(40) },
      { ownerWords: ' ' },
      { schema: 'other' },
      { decidedAt: 'soon' },
    ]) {
      expect(failedIds(run(noSandbox({ sandboxWaiver: { ...WAIVER, ...bad } })))).toContain(
        'lifecycle-evidence',
      );
    }
  });

  it('does not touch the attended journey check', () => {
    const result = run(noSandbox({ sandboxWaiver: WAIVER, receipts: {} }));
    expect(result.checks.find((entry) => entry.id === 'attended-journey')?.status).toBe('failed');
  });

  it('reads sandbox-waiver.json from the candidate folder', () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-waiver-'));
    try {
      const folder = join(root, 'docs', 'release', 'attended', CANDIDATE);
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, 'sandbox-waiver.json'), JSON.stringify(WAIVER));
      expect(readAttendedEvidence(root, CANDIDATE)?.sandboxWaiver).toEqual(WAIVER);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('local-only gate profile', () => {
  it('keeps the standard checks and leaves out the two the local build cannot have', () => {
    const standard = ids({});
    expect(standard).toContain('browser-journey');
    expect(standard).toContain('operational-evidence');
    const local = ids({ profile: 'local-only', attendedEvidence: evidence() });
    expect(local).not.toContain('browser-journey');
    expect(local).not.toContain('operational-evidence');
    expect(local).toContain('attended-journey');
    expect(local).toContain('lifecycle-evidence');
    expect(local).toHaveLength(standard.length);
  });

  it('passes the two replacement checks on complete receipts for the candidate', () => {
    const overrides = { profile: 'local-only', attendedEvidence: evidence() } as const;
    expect(status(overrides, 'attended-journey')).toBe('passed');
    expect(status(overrides, 'lifecycle-evidence')).toBe('passed');
  });

  it('fails both when no receipts exist, and they can not be waived', () => {
    const none = { profile: 'local-only', attendedEvidence: null } as const;
    expect(status(none, 'attended-journey')).toBe('failed');
    expect(status(none, 'lifecycle-evidence')).toBe('failed');
    const waived = evaluateReleaseGate(
      input({
        ...none,
        waivers: [
          {
            checkId: 'lifecycle-evidence',
            owner: 'owner',
            reason: 'try',
            expiresAt: new Date(NOW.getTime() + 86_400_000).toISOString(),
          },
        ],
      }),
      NOW,
    );
    expect(waived.checks.find((item) => item.id === 'lifecycle-evidence')?.status).toBe('failed');
  });

  it('fails the journey when a receipt is missing, for another commit, or failed', () => {
    const missing = evidence({
      receipts: {
        'desktop.app.restart-save-export': attendedReceipt('desktop.app.restart-save-export'),
      },
    });
    expect(status({ profile: 'local-only', attendedEvidence: missing }, 'attended-journey')).toBe(
      'failed',
    );
    const other = evidence({ candidateSha: 'b'.repeat(40) });
    expect(status({ profile: 'local-only', attendedEvidence: other }, 'attended-journey')).toBe(
      'failed',
    );
    const failed = attendedReceipt('project.persistence.fresh-process');
    failed.scenario.status = 'failed';
    const broken = evidence({
      receipts: {
        'desktop.app.restart-save-export': attendedReceipt('desktop.app.restart-save-export'),
        'project.persistence.fresh-process': failed,
      },
    });
    expect(status({ profile: 'local-only', attendedEvidence: broken }, 'attended-journey')).toBe(
      'failed',
    );
  });

  it('fails the lifecycle check for a setup that is not the candidate setup, or a missing upgrade', () => {
    const wrongSetup = evidence({ setupSha256: 'd'.repeat(64) });
    expect(
      status({ profile: 'local-only', attendedEvidence: wrongSetup }, 'lifecycle-evidence'),
    ).toBe('failed');
    const noUpgrade = evidence({ sandboxUpgrade: undefined });
    expect(
      status({ profile: 'local-only', attendedEvidence: noUpgrade }, 'lifecycle-evidence'),
    ).toBe('failed');
  });

  it('fails the lifecycle check when the upgrade from v1.1.0 is missing or ends on another version', () => {
    const noFrom110 = evidence({ sandboxUpgradeFrom110: undefined });
    expect(
      status({ profile: 'local-only', attendedEvidence: noFrom110 }, 'lifecycle-evidence'),
    ).toBe('failed');
    const noCandidateVersion = evidence({ candidateVersion: undefined });
    expect(
      status({ profile: 'local-only', attendedEvidence: noCandidateVersion }, 'lifecycle-evidence'),
    ).toBe('failed');
    // A v1.0.2 receipt filed as the v1.1.0 receipt is refused: the receipt names its start version.
    const swapped = evidence({
      sandboxUpgradeFrom110: upgradeReceipt('1.0.2'),
    });
    expect(status({ profile: 'local-only', attendedEvidence: swapped }, 'lifecycle-evidence')).toBe(
      'failed',
    );
  });

  it('requires the exact v1.1.2 baseline upgrade receipt', () => {
    const missing = evidence({ sandboxUpgradeFrom112: undefined });
    expect(status({ profile: 'local-only', attendedEvidence: missing }, 'lifecycle-evidence')).toBe(
      'failed',
    );
    const swapped = evidence({ sandboxUpgradeFrom112: upgradeReceipt('1.1.0') });
    const result = evaluateReleaseGate(
      input({ profile: 'local-only', attendedEvidence: swapped }),
      NOW,
    );
    expect(result.checks.find((item) => item.id === 'lifecycle-evidence')?.message).toContain(
      'upgrade-from-1.1.2: the receipt is for an upgrade from 1.1.0, not 1.1.2',
    );
  });

  it('keeps the shipped v1.1.2 gate compatible with its historical receipts', () => {
    const historical = evidence({
      candidateVersion: '1.1.2',
      sandboxUpgrade: upgradeReceipt('1.0.2', '1.1.2'),
      sandboxUpgradeFrom110: upgradeReceipt('1.1.0', '1.1.2'),
      sandboxUpgradeFrom112: undefined,
    });
    expect(
      status({ profile: 'local-only', attendedEvidence: historical }, 'lifecycle-evidence'),
    ).toBe('passed');
    const message = evaluateReleaseGate(
      input({ profile: 'local-only', attendedEvidence: historical }),
      NOW,
    ).checks.find((item) => item.id === 'lifecycle-evidence')?.message;
    expect(message).toContain('upgrades over v1.0.2 and v1.1.0');
    expect(message).not.toContain('v1.1.2');
  });

  it('judges the source as a clean tree and marks the hosted performance check not applicable', () => {
    const source = {
      commitSha: 'a'.repeat(40),
      treeHash: 'b'.repeat(40),
      lockfileSha256: 'c'.repeat(64),
      worktreeClean: true,
    };
    const base = {
      profile: 'local-only',
      attendedEvidence: evidence(),
      sourceProvenance: source,
    } as const;
    expect(status(base, 'source-provenance')).toBe('passed');
    expect(status(base, 'performance-evidence')).toBe('passed');
    const dirty = { ...base, sourceProvenance: { ...source, worktreeClean: false } };
    expect(status(dirty, 'source-provenance')).toBe('failed');
    const malformed = { ...base, sourceProvenance: { ...source, treeHash: 'zz' } };
    expect(status(malformed, 'source-provenance')).toBe('failed');
    // The standard profile still wants browser evidence and a measured performance run.
    expect(status({ sourceProvenance: source }, 'source-provenance')).toBe('failed');
    expect(status({ sourceProvenance: source }, 'performance-evidence')).toBe('failed');
  });

  it('treats evidence the pure evaluator was not given like the other evidence fields', () => {
    expect(status({ profile: 'local-only' }, 'attended-journey')).toBe('passed');
    expect(status({ profile: 'local-only' }, 'lifecycle-evidence')).toBe('passed');
  });
});

describe('readAttendedEvidence', () => {
  it('reads the receipts under docs/release/attended/<sha> and the setup digest from SHA256SUMS.txt', () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-attended-'));
    try {
      const folder = join(root, 'docs', 'release', 'attended', CANDIDATE);
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, 'restart-save-export.json'), JSON.stringify({ a: 1 }));
      // Windows PowerShell 5 writes a byte-order mark; the reader must accept it.
      writeFileSync(
        join(folder, 'sandbox-lifecycle.json'),
        String.fromCharCode(0xfeff) + JSON.stringify({ b: 2 }),
      );
      writeFileSync(join(folder, 'sandbox-upgrade.json'), '{not json');
      writeFileSync(join(folder, 'sandbox-upgrade-from-1.1.0.json'), JSON.stringify({ x: 3 }));
      writeFileSync(join(folder, 'sandbox-upgrade-from-1.1.2.json'), JSON.stringify({ y: 4 }));
      mkdirSync(join(root, 'apps', 'desktop'), { recursive: true });
      writeFileSync(
        join(root, 'apps', 'desktop', 'package.json'),
        JSON.stringify({ version: CANDIDATE_VERSION }),
      );
      const releases = join(root, 'apps', 'desktop', 'dist', 'releases');
      mkdirSync(releases, { recursive: true });
      writeFileSync(
        join(releases, 'SHA256SUMS.txt'),
        `${'1'.repeat(64)}  joy-media.exe\n${SETUP.toUpperCase()}  joy-media-setup.exe\n`,
      );
      const found = readAttendedEvidence(root, CANDIDATE);
      expect(found?.setupSha256).toBe(SETUP);
      expect(found?.receipts['desktop.app.restart-save-export']).toEqual({ a: 1 });
      expect(found?.receipts['project.persistence.fresh-process']).toBeUndefined();
      expect(found?.sandboxLifecycle).toEqual({ b: 2 });
      expect(found?.sandboxUpgrade).toBeNull();
      expect(found?.sandboxUpgradeFrom110).toEqual({ x: 3 });
      expect(found?.sandboxUpgradeFrom112).toEqual({ y: 4 });
      expect(found?.candidateVersion).toBe(CANDIDATE_VERSION);
      expect(readAttendedEvidence(root, 'b'.repeat(40))).toBeNull();
      // The digest in SHA256SUMS.txt must describe the installer that is really there.
      expect(found?.bindingProblems?.join(';')).toMatch(/missing from the releases folder/u);
      writeFileSync(join(releases, 'joy-media-setup.exe'), 'not the tested installer');
      expect(readAttendedEvidence(root, CANDIDATE)?.bindingProblems?.join(';')).toMatch(
        /does not match its digest/u,
      );
      const bytes = 'the tested installer';
      writeFileSync(join(releases, 'joy-media-setup.exe'), bytes);
      writeFileSync(
        join(releases, 'SHA256SUMS.txt'),
        `${createHash('sha256').update(bytes).digest('hex')}  joy-media-setup.exe\n`,
      );
      expect(readAttendedEvidence(root, CANDIDATE)?.bindingProblems).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('supports fail-closed local-rc evidence with KIT-01 and isolated-lifecycle binding while rejecting tampered/mismatched receipts', () => {
    const lockHash = 'd'.repeat(64);
    const pluginHash = 'e'.repeat(64);
    const mcpHash = 'f'.repeat(64);
    const source = {
      commitSha: CANDIDATE,
      treeHash: 'b'.repeat(40),
      lockfileSha256: lockHash,
      worktreeClean: false,
    };
    const validLocalRc = {
      schema: LOCAL_RC_EVIDENCE_SCHEMA,
      candidateSha: CANDIDATE,
      headSha: CANDIDATE,
      lockfileSha256: lockHash,
      candidateVersion: '1.1.4',
      releaseProfile: 'local-only' as const,
      layeredWorktreeAllowed: true,
      sandboxHypervisorUsed: false as const,
      commandProfile: 'local-rc' as const,
      kit01Binding: {
        schema: KIT01_BINDING_SCHEMA,
        version: '1.1.4',
        mcpServerName: 'joy-media',
        toolsCount: 15,
        pluginJsonSha256: pluginHash,
        mcpJsonSha256: mcpHash,
      },
      of121LowDiskRecovery: {
        verified: true as const,
        stagedCleanupVerified: true as const,
        sourcePreservedVerified: true as const,
      },
      of122RightsSbom: {
        verified: true as const,
        chatterboxMitSha256: CHATTERBOX_MIT_DIGEST,
        separatedCategories: 4 as const,
      },
      recordedAt: '2026-12-10T20:40:00.000Z',
    };
    const validIsolated = {
      schema: ISOLATED_LIFECYCLE_RECEIPT_SCHEMA,
      candidateSha: CANDIDATE,
      candidateVersion: '1.1.4',
      fromVersions: ['1.1.2'],
      isolatedRootDisjoint: true,
      cleanInstallPassed: true,
      upgradeFrom112Passed: true,
      faultRollbackPassed: true,
      uninstallPassed: true,
      windowsCliMcpPassed: true,
      wsl2CliSmokePassed: true,
      unrelatedDriftCount: 0,
      beforeSha256: '1'.repeat(64),
      afterUpgradeSha256: '2'.repeat(64),
      recordedAt: '2026-12-10T20:40:00.000Z',
    };
    const waiver = {
      schema: SANDBOX_WAIVER_SCHEMA,
      candidateSha: CANDIDATE,
      owner: 'Hadi',
      decidedAt: '2026-12-10T20:40:00.000Z',
      ownerWords: 'Isolated host lifecycle tested without Windows Sandbox VM hypervisor.',
      reason:
        'Local RC workstation uses isolated directory install/upgrade instead of WDAGUtilityAccount.',
    };
    const localRcAttended: ReleaseAttendedEvidence = {
      candidateSha: CANDIDATE,
      setupSha256: '',
      receipts: {},
      sandboxLifecycle: undefined,
      sandboxUpgrade: undefined,
      sandboxWaiver: waiver,
      localRc: validLocalRc,
      isolatedLifecycle: validIsolated,
      candidateVersion: '1.1.4',
      bindingProblems: [],
    };
    const baseInput = (overrides: Partial<ReleaseAttendedEvidence>): ReleaseGateInput => ({
      ...input({
        profile: 'local-only',
        sourceProvenance: source,
        staticAssetInventory: {
          assets: [
            {
              path: 'assets/transition-preview-frame-a.svg',
              kind: 'required-transition-frame',
              mimeType: 'image/svg+xml',
              signature: '<svg',
              size: 100,
            },
          ],
          htmlEntryPoints: ['index.html'],
          htmlReferences: [],
          summary: {
            publicAssetCount: 35,
            copiedSourceAssetCount: 35,
            builtAssetCount: 1,
            requiredTransitionFrameCount: 2,
            effectPreviewCount: 33,
            effectMotionPreviewCount: 0,
          },
        },
        attendedEvidence: { ...localRcAttended, ...overrides },
      }),
    });

    const okResult = evaluateReleaseGate(baseInput({}), NOW);
    expect(okResult.passed).toBe(true);
    expect(okResult.checks.find((c) => c.id === 'source-provenance')?.status).toBe('passed');
    expect(okResult.checks.find((c) => c.id === 'attended-journey')?.status).toBe('passed');
    expect(okResult.checks.find((c) => c.id === 'lifecycle-evidence')?.status).toBe('waived');

    // Lockfile mismatch fails closed on source-provenance
    const staleLock = evaluateReleaseGate(
      baseInput({ localRc: { ...validLocalRc, lockfileSha256: '9'.repeat(64) } }),
      NOW,
    );
    expect(staleLock.passed).toBe(false);
    expect(staleLock.checks.find((c) => c.id === 'source-provenance')?.status).toBe('failed');

    // Missing or drifting isolated lifecycle fails closed on attended-journey
    const badDrift = evaluateReleaseGate(
      baseInput({ isolatedLifecycle: { ...validIsolated, unrelatedDriftCount: 1 } }),
      NOW,
    );
    expect(badDrift.passed).toBe(false);
    expect(badDrift.checks.find((c) => c.id === 'attended-journey')?.status).toBe('failed');

    // Tampered KIT-01 plugin or .mcp.json hash detected by readAttendedEvidence
    const root = mkdtempSync(join(tmpdir(), 'joy-localrc-read-'));
    try {
      const folder = join(root, 'docs', 'release', 'attended', CANDIDATE);
      mkdirSync(folder, { recursive: true });
      mkdirSync(join(root, 'apps', 'desktop'), { recursive: true });
      mkdirSync(join(root, '.codex-plugin'), { recursive: true });
      writeFileSync(
        join(root, 'apps', 'desktop', 'package.json'),
        JSON.stringify({ version: '1.1.4' }),
      );
      writeFileSync(
        join(root, '.codex-plugin', 'plugin.json'),
        JSON.stringify({ name: 'joy-media', version: '1.1.3' }),
      );
      writeFileSync(
        join(root, '.mcp.json'),
        JSON.stringify({ mcpServers: { 'joy-media': { command: 'node' } } }),
      );
      writeFileSync(join(folder, 'local-rc.json'), JSON.stringify(validLocalRc));
      writeFileSync(join(folder, 'isolated-lifecycle.json'), JSON.stringify(validIsolated));
      const read = readAttendedEvidence(root, CANDIDATE);
      expect(read?.bindingProblems?.join(';')).toMatch(/does not match desktop 1\.1\.4/u);
      expect(read?.bindingProblems?.join(';')).toMatch(/SHA-256 changed/u);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
