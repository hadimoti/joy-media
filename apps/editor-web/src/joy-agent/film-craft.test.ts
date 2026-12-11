import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  CREATIVE_SKILLS,
  JOY_EDITOR_OPERATION_DEFINITIONS,
  getCreativeSkill,
  validateCreativeSkillManifest,
  type AgentEditPlan,
} from '@joy-media/agent-tools';
import {
  CREATIVE_SKILL_RECIPE_PROMPTS,
  buildCreativeSkillToolAllowList,
} from './creative-skill-editor-primitives.js';
import {
  createCreativeSkillHostAdapter,
  type CreativeSkillHostPrimitives,
} from './creative-skill-host-adapter.js';
import {
  R1_EDITOR_CREATIVE_SKILL_SEAMS,
  createEditorCreativeSkillRuntime,
} from './creative-skill-runtime.js';
import { createDirectorVerificationReport } from './director-verifier.js';
import { createCreativeSkillRunner } from './skill-runner.js';
import { computeQcFindingEvidenceDigest } from './qc-repair-loop.js';
import type { QcRepairFinding, QcRepairPlan } from './qc-repair-plan.js';
import {
  assertDistinctFilmPlans,
  buildOpenBriefFilmStagingPlan,
  createFilmCraftLedger,
  detectWorkprintQcFindings,
  evaluateFilmCraftDeliveryReceipt,
  runFilmCraftWorkprintRepair,
  validateFilmCraftBilingualAndShellSafety,
} from './film-craft-controller.js';

const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const S = 1_000_000;

function collectMarkdownFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) results.push(...collectMarkdownFiles(full));
    else if (entry.name.endsWith('.md')) results.push(full);
  }
  return results;
}

function makePlan(findings: readonly QcRepairFinding[]): QcRepairPlan {
  const repairable = findings.filter((f) => f.type === 'black' || f.type === 'safe-area');
  const unsupported = findings.filter((f) => f.type !== 'black' && f.type !== 'safe-area');
  return {
    edits:
      repairable.length === 0
        ? []
        : [
            {
              kind: 'move',
              findingIds: repairable.map((f) => f.id),
              objectId: 'title-overlay',
              dxPx: 0,
              dyPx: -24,
              startUs: repairable[0]!.startUs,
              endUs: repairable[0]!.endUs,
              commands: [],
            },
          ],
    notRepairable: unsupported.map((f) => ({
      findingId: f.id,
      type: f.type,
      reason: 'Unsupported automated repair; keep open in delivery receipt.',
    })),
    timelineCommands: [],
    audioCommands: [],
    visualCommands: [],
    changedRanges: repairable.map((f) => ({ startUs: f.startUs, endUs: f.endUs })),
    repairedTypes: [...new Set(repairable.map((f) => f.type))],
    mapTimeUs: (t) => t,
    agentPlan: {} as AgentEditPlan,
  };
}

describe('S7 joy-film-craft skill, packaging notices & anti-contamination', () => {
  it('ships <= 60-line template-free SKILL.md, Apache-2.0 NOTICE.md, and zero fixture contamination', () => {
    const skillText = readFileSync(join(REPO_ROOT, 'skills', 'joy-film-craft', 'SKILL.md'), 'utf8');
    const noticeText = readFileSync(
      join(REPO_ROOT, 'skills', 'joy-film-craft', 'NOTICE.md'),
      'utf8',
    );
    const thirdParty = readFileSync(join(REPO_ROOT, 'THIRD_PARTY_NOTICES.md'), 'utf8');

    const lines = skillText.replace(/\r?\n$/u, '').split(/\r?\n/u);
    expect(lines.length).toBeLessThanOrEqual(60);
    expect(skillText).toContain('name: joy-film-craft');
    expect(skillText).toContain('license: Apache-2.0');
    expect(skillText).toContain('U+200C');
    expect(noticeText).toContain('make-the-film');
    expect(noticeText).toContain('Apache-2.0');
    expect(thirdParty).toContain('make-the-film');
    expect(thirdParty).toContain('Apache-2.0');

    const forbidden = /\b(?:lamp|light\s+switch|flips?\s+switch|starter\s+scene)\b/iu;
    for (const mdPath of collectMarkdownFiles(join(REPO_ROOT, 'skills'))) {
      expect(readFileSync(mdPath, 'utf8'), mdPath).not.toMatch(forbidden);
    }
    for (const manifest of CREATIVE_SKILLS) {
      expect(JSON.stringify(manifest), manifest.id).not.toMatch(forbidden);
    }
    for (const [id, prompt] of Object.entries(CREATIVE_SKILL_RECIPE_PROMPTS)) {
      expect(prompt, id).not.toMatch(forbidden);
    }
    const controllerSrc = readFileSync(
      join(REPO_ROOT, 'apps', 'editor-web', 'src', 'joy-agent', 'film-craft-controller.ts'),
      'utf8',
    );
    expect(controllerSrc).not.toMatch(forbidden);
  });
});

describe('S7 trusted film-craft manifest & step/turn ledger', () => {
  it('registers film-craft as valid, available in R1 runtime, and capped at 1 repair proposal', async () => {
    const manifest = getCreativeSkill('film-craft');
    expect(manifest).toBeDefined();
    expect(validateCreativeSkillManifest(manifest)).toEqual({ valid: true, errors: [] });
    expect(manifest?.budget.maxRepairProposals).toBe(1);

    const allowList = buildCreativeSkillToolAllowList(manifest!);
    expect(allowList).toEqual(
      expect.arrayContaining([
        'read_project_context',
        'validate_proposal',
        'qc_report_read',
        'qc_repair_run',
      ]),
    );

    const runtime = createEditorCreativeSkillRuntime(R1_EDITOR_CREATIVE_SKILL_SEAMS);
    const primitives: CreativeSkillHostPrimitives = {
      readProjectContext: vi.fn(async () => ({
        summary: 'Revision rev-1, 2 tracks, Persian font ready.',
      })),
      observeSources: vi.fn(async () => ({
        evidenceIds: ['wp-frame-0'],
        coverageSummary: 'Workprint frames reviewed.',
        coverageComplete: true,
      })),
      prepareChange: vi.fn(async () => ({
        kind: 'prepared' as const,
        changeSetId: 'cs-film-1',
        operationDigest: 'b'.repeat(64),
        operationCount: 4,
        repairAttempts: 0,
        summary: 'Prepared scene placement, camera, motion, and bilingual captions.',
      })),
      stagePreview: vi.fn(async () => ({
        previewId: 'prev-1',
        rendererAcknowledged: true,
        summary: 'Workprint rendered and acknowledged.',
      })),
      verifyDeliverable: vi.fn(async () => ({
        report: createDirectorVerificationReport({
          projectId: 'proj-1',
          revision: 'rev-1',
          checks: [
            {
              id: 'structural',
              method: 'structural',
              status: 'passed',
              evidenceIds: ['wp-frame-0'],
              summary: 'ok',
            },
            {
              id: 'rendered',
              method: 'rendered',
              status: 'passed',
              evidenceIds: ['wp-frame-1'],
              summary: 'ok',
            },
            {
              id: 'audio-measured',
              method: 'audio-measured',
              status: 'passed',
              evidenceIds: ['wp-pcm-1'],
              summary: 'ok',
            },
            {
              id: 'encoded-output',
              method: 'encoded-output',
              status: 'passed',
              evidenceIds: ['wp-mp4-1'],
              summary: 'ok',
            },
          ],
        }),
        summary: 'Workprint checked.',
        filmDelivery: {
          preset: 'workprint',
          revision: 'rev-1',
          excerptOnly: true,
          sha256: 'c'.repeat(64),
          audioChannels: 2,
          audioPeakDb: -4.2,
          listened: false,
        },
      })),
    };

    const runner = createCreativeSkillRunner({
      runtime: { ...runtime, operationDefinitions: JOY_EDITOR_OPERATION_DEFINITIONS },
      adapter: createCreativeSkillHostAdapter(primitives),
      isAuthorityCurrent: () => true,
    });
    const res = await runner.run({
      skillId: 'film-craft',
      scope: { projectId: 'proj-1', runId: 'run-film-1', epoch: 1, revision: 'rev-1' },
    });
    expect(res.kind).toBe('ready-for-approval');
    if (res.kind === 'ready-for-approval') {
      const verifyArtifact = res.artifacts.find((a) => a.kind === 'verification');
      // excerptOnly workprint must NEVER certify verified-master
      expect(verifyArtifact?.summary).toContain('Verification incomplete:');
      expect(verifyArtifact?.uncertainty).toContain('cannot certify verified-master');
      expect(verifyArtifact?.uncertainty).toContain('human listening was not performed');
    }
  });

  it('enforces 4-step in-app fast path, 3-turn external fast path, and hard 1-repair cap', () => {
    const inApp = createFilmCraftLedger('in-app');
    inApp.record({
      stage: 'inspect',
      elapsedMs: 320,
      bytes: 4_096,
      revisionBefore: 'r1',
      revisionAfter: 'r1',
    });
    inApp.record({
      stage: 'stage-prepare',
      elapsedMs: 1_200,
      bytes: 16_384,
      revisionBefore: 'r1',
      revisionAfter: 'r1',
    });
    inApp.record({
      stage: 'approve-commit',
      elapsedMs: 410,
      bytes: 2_048,
      revisionBefore: 'r1',
      revisionAfter: 'r2',
    });
    inApp.record({
      stage: 'workprint-qc',
      elapsedMs: 3_900,
      bytes: 120_000,
      revisionBefore: 'r2',
      revisionAfter: 'r2',
    });
    expect(inApp.snapshot().fastPathSteps).toBe(4);

    // Optional single repair + recheck + async master submit fits <= 8 steps
    inApp.record({
      stage: 'repair-prepare',
      elapsedMs: 900,
      bytes: 8_192,
      revisionBefore: 'r2',
      revisionAfter: 'r2',
    });
    inApp.record({
      stage: 'repair-commit',
      elapsedMs: 350,
      bytes: 2_048,
      revisionBefore: 'r2',
      revisionAfter: 'r3',
    });
    inApp.record({
      stage: 'repair-recheck',
      elapsedMs: 2_100,
      bytes: 48_000,
      revisionBefore: 'r3',
      revisionAfter: 'r3',
    });
    expect(() => inApp.record({ stage: 'repair-prepare', elapsedMs: 100, bytes: 512 })).toThrow(
      /FILM_CRAFT_REPAIR_LIMIT_EXCEEDED/,
    );
    inApp.record({
      stage: 'master-submit',
      elapsedMs: 220,
      bytes: 1_024,
      revisionBefore: 'r3',
      revisionAfter: 'r3',
    });
    expect(inApp.snapshot().totalCalls).toBe(8);
    expect(inApp.snapshot().repairAttempts).toBe(1);

    const ext = createFilmCraftLedger('external-mcp');
    ext.record({ stage: 'inspect', elapsedMs: 180, bytes: 4_096 });
    ext.record({ stage: 'stage-prepare', elapsedMs: 450, bytes: 12_000 });
    ext.record({ stage: 'workprint-qc', elapsedMs: 2_800, bytes: 96_000 });
    expect(ext.snapshot().fastPathSteps).toBe(3);
    ext.record({ stage: 'repair-commit', elapsedMs: 300, bytes: 8_000 });
    ext.record({ stage: 'repair-recheck', elapsedMs: 1_800, bytes: 40_000 });
    ext.record({ stage: 'master-submit', elapsedMs: 150, bytes: 1_024 });
    ext.record({ stage: 'master-deliver', elapsedMs: 2_500, bytes: 64_000 });
    expect(ext.snapshot().totalCalls).toBe(7);
    expect(() => ext.record({ stage: 'master-deliver', elapsedMs: 100, bytes: 512 })).toThrow(
      /FILM_CRAFT_EXTERNAL_CALL_LIMIT_EXCEEDED/,
    );
  });
});

describe('S7 workprint defect detection, 1-repair breaker, and delivery receipts', () => {
  it('detects broken cut join and clipped title at exact frames and clears them in 1 batched repair', async () => {
    const detected = detectWorkprintQcFindings({
      frameDurationUs: 41_667,
      seamFrames: [
        {
          frameIndex: 24,
          timestampUs: S,
          targetId: 'seam-cut-1',
          meanLuma: 0.2,
          blackGapUs: 41_667,
          cropHash: 'gap24',
        },
      ],
      textCrops: [
        {
          frameIndex: 48,
          timestampUs: 2 * S,
          objectId: 'title-overlay',
          text: 'داستان کوتاه آغاز می‌شود',
          overflowPx: 14,
          clipped: true,
          edge: 'right',
          cropHash: 'clip48',
          expectedZwnj: true,
        },
      ],
      audioChannels: 2,
      audioPeakDb: -3.1,
      avSyncWithinOneFrame: true,
    });
    expect(detected.map((d) => [d.type, d.measured?.frameIndex])).toEqual([
      ['black', 24],
      ['safe-area', 48],
    ]);

    const apply = vi.fn(() => ({ ok: true as const }));
    const repair = await runFilmCraftWorkprintRepair(
      {
        initialFindings: detected,
        propose: makePlan,
        approve: async () => true,
        apply,
        check: async () => ({ ok: true, findings: [] }),
      },
      new AbortController().signal,
    );
    expect(apply).toHaveBeenCalledTimes(1);
    expect(repair.repairAttemptsUsed).toBe(1);
    expect(repair.terminationReason).toBe('clean');
    expect(repair.repairDisposition).toBe('clean');
    expect(repair.openFindings).toEqual([]);
  });

  it('trips same-evidence-hash circuit breaker immediately when recheck reproduces identical defect', async () => {
    const initial: QcRepairFinding = {
      id: 'gap-24',
      type: 'black',
      startUs: S,
      endUs: S + 41_667,
      measured: {
        targetId: 'seam-cut-1',
        frameIndex: 24,
        meanLuma: 0.1,
        cropHash: 'identical-crop',
      },
    };
    const approve = vi.fn(async () => true);
    const recheckedSame: QcRepairFinding = {
      id: 'gap-24-recheck',
      type: 'black',
      startUs: S,
      endUs: S + 41_667,
      measured: {
        targetId: 'seam-cut-1',
        frameIndex: 24,
        meanLuma: 0.1,
        cropHash: 'identical-crop',
      },
    };
    expect(computeQcFindingEvidenceDigest(initial)).toBe(
      computeQcFindingEvidenceDigest(recheckedSame),
    );

    const repair = await runFilmCraftWorkprintRepair(
      {
        initialFindings: [initial],
        propose: makePlan,
        approve,
        apply: () => ({ ok: true }),
        check: async () => ({ ok: true, findings: [recheckedSame] }),
      },
      new AbortController().signal,
    );
    expect(approve).toHaveBeenCalledTimes(1);
    expect(repair.terminationReason).toBe('same-evidence-hash');
    expect(repair.repairDisposition).toBe('circuit-broken-same-evidence');
    expect(repair.openFindings).toHaveLength(1);
    expect(repair.openFindings[0]?.evidenceDigest).toBe(computeQcFindingEvidenceDigest(initial));
  });

  it('leaves unsupported findings open without looping and persists them honestly in delivery receipt', async () => {
    const unsupported: QcRepairFinding = {
      id: 'legibility-1',
      type: 'text-legibility',
      startUs: 2 * S,
      endUs: 3 * S,
      measured: { targetId: 'subtitle-1', frameIndex: 48, contrastRatio: 2.1 },
    };
    const apply = vi.fn(() => ({ ok: true as const }));
    const repair = await runFilmCraftWorkprintRepair(
      {
        initialFindings: [unsupported],
        propose: makePlan,
        approve: async () => true,
        apply,
        check: async () => ({ ok: true, findings: [] }),
      },
      new AbortController().signal,
    );
    expect(apply).not.toHaveBeenCalled();
    expect(repair.terminationReason).toBe('nothing-repairable');
    expect(repair.repairDisposition).toBe('unsupported-open-findings');
    expect(repair.openFindings).toHaveLength(1);

    const receipt = evaluateFilmCraftDeliveryReceipt({
      projectId: 'proj-1',
      currentRevision: 'rev-3',
      requestedRangeUs: [0, 3 * S],
      preset: 'master',
      revision: 'rev-3',
      status: 'completed',
      sha256: 'd'.repeat(64),
      excerptOnly: false,
      coveredRangeUs: [0, 3 * S],
      frameCount: 72,
      rate: '24/1',
      durationUs: 3 * S,
      audioChannels: 0,
      audioPeakDb: null,
      openFindings: repair.openFindings,
      terminationReason: repair.terminationReason,
      repairDisposition: repair.repairDisposition,
    });
    expect(receipt.certified).toBe(false);
    expect(receipt.deliveryTier).toBe('delivered-with-open-findings');
    expect(receipt.openFindings).toHaveLength(1);
    expect(receipt.audio).toMatchObject({
      present: false,
      measured: false,
      listened: false,
      peakDb: null,
    });
  });

  it('handles missing encoder failures, stale revisions, excerptOnly workprints, and audio measured-vs-listened honestly', () => {
    const failed = evaluateFilmCraftDeliveryReceipt({
      projectId: 'proj-1',
      currentRevision: 'rev-2',
      requestedRangeUs: [0, 3 * S],
      preset: 'master',
      revision: 'rev-2',
      status: 'failed',
      errorCode: 'FFMPEG_UNAVAILABLE',
      errorMessage: 'FFmpeg executable is unavailable on this host.',
    });
    expect(failed.certified).toBe(false);
    expect(failed.deliveryTier).toBe('rejected');
    expect(failed.errorCode).toBe('FFMPEG_UNAVAILABLE');

    const stale = evaluateFilmCraftDeliveryReceipt({
      projectId: 'proj-1',
      currentRevision: 'rev-4',
      requestedRangeUs: [0, 3 * S],
      preset: 'master',
      revision: 'rev-3',
      status: 'completed',
      sha256: 'e'.repeat(64),
      excerptOnly: false,
      coveredRangeUs: [0, 3 * S],
      frameCount: 72,
    });
    expect(stale.certified).toBe(false);
    expect(stale.reasonCode).toBe('STALE_REVISION');

    const excerpt = evaluateFilmCraftDeliveryReceipt({
      projectId: 'proj-1',
      currentRevision: 'rev-4',
      requestedRangeUs: [0, 3 * S],
      preset: 'workprint',
      revision: 'rev-4',
      status: 'completed',
      sha256: 'f'.repeat(64),
      excerptOnly: true,
      coveredRangeUs: [0, 3 * S],
      frameCount: 72,
    });
    expect(excerpt.certified).toBe(false);
    expect(excerpt.deliveryTier).toBe('workprint-only');

    const valid = evaluateFilmCraftDeliveryReceipt({
      projectId: 'proj-1',
      currentRevision: 'rev-4',
      requestedRangeUs: [0, 3 * S],
      preset: 'master',
      revision: 'rev-4',
      status: 'completed',
      sha256: '1'.repeat(64),
      excerptOnly: false,
      coveredRangeUs: [0, 3 * S],
      frameCount: 72,
      audioChannels: 2,
      audioPeakDb: -2.4,
      avSyncWithinOneFrame: true,
      listenedByHuman: false,
    });
    expect(valid.certified).toBe(true);
    expect(valid.deliveryTier).toBe('verified-master');
    expect(valid.audio).toMatchObject({
      present: true,
      measured: true,
      listened: false,
      peakDb: -2.4,
      hasHeadroom: true,
    });
  });

  it('enforces LTR #000000/#232324 UI shell with literal U+200C ZWNJ and produces non-cloned scenes for distinct open briefs', () => {
    const faTitle = 'داستان کوتاه آغاز می‌شود';
    expect(faTitle).toContain('\u200C');
    const shellSafe = validateFilmCraftBilingualAndShellSafety({
      shellDirection: 'ltr',
      canvasHex: '#000000',
      panelHex: '#232324',
      bilingualTexts: [{ text: 'Coastal Signal Arrival' }, { text: faTitle, requireZwnj: true }],
    });
    expect(shellSafe).toEqual({ ok: true, errors: [] });

    const rtlShellFail = validateFilmCraftBilingualAndShellSafety({
      shellDirection: 'rtl',
      canvasHex: '#000000',
      panelHex: '#232324',
      bilingualTexts: [{ text: 'داستان کوتاه آغاز میشود', requireZwnj: true }],
    });
    expect(rtlShellFail.ok).toBe(false);
    expect(rtlShellFail.errors).toEqual(['SHELL_MUST_REMAIN_LTR', 'ZWNJ_MISSING']);

    const briefA = buildOpenBriefFilmStagingPlan({
      brief: 'Coastal beacon arrival through winter mist before dawn',
      titleText: 'Coastal Beacon — فانوس ساحلی',
    });
    const briefB = buildOpenBriefFilmStagingPlan({
      brief: 'Kinetic studio sculpture rotation under amber prism rim',
      titleText: 'Kinetic Prism — داستان کوتاه آغاز می‌شود',
    });
    expect(() => assertDistinctFilmPlans(briefA, briefB)).not.toThrow();
  });
});
