import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { registerBuiltins, effectRegistry } from '@joy-media/visual-effects';
import { effectEffectIds, filterEffectIds } from '../../../../apps/editor-web/src/library-homes.js';
import {
  parseCliArgs,
  parseLibraryAuditMarkdown,
  planParameterVariations,
  selectKeyframePlan,
} from './audit-metadata.mjs';
import {
  buildLibraryMarkdownReport,
  buildTransitionsMarkdownReport,
  computeRgbaDiffMetrics,
  computeRgbaSpread,
} from './report.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '../../../..');
const AUDIT_PATH = resolve(REPO_ROOT, 'docs/qa/v1.1.1/LIBRARY-AUDIT.md');

describe('library test harness metadata and reporting', () => {
  it('parses CLI options and rejects invalid values', () => {
    const parsed = parseCliArgs([
      '--kind',
      'effects',
      '--items',
      'brightness-contrast, halftone ,crt',
      '--limit',
      '3',
      '--out',
      './tmp-out',
      '--face',
      './face.png',
    ]);
    expect(parsed.kind).toBe('effects');
    expect(parsed.items).toEqual(['brightness-contrast', 'halftone', 'crt']);
    expect(parsed.limit).toBe(3);
    expect(parsed.outDir).toBe('./tmp-out');
    expect(parsed.facePath).toBe('./face.png');

    expect(parseCliArgs(['--kind', 'transitions']).kind).toBe('transitions');
    expect(() => parseCliArgs(['--kind', 'unknown-kind'])).toThrow(/Invalid --kind/);
    expect(() => parseCliArgs(['--limit', '0'])).toThrow(/Invalid --limit/);
    expect(() => parseCliArgs(['--items'])).toThrow(/Missing value/);
    expect(() => parseCliArgs(['--bogus'])).toThrow(/Unknown CLI argument/);
  });

  it('parses all 37 rows of LIBRARY-AUDIT.md matching library-homes and descriptors', () => {
    registerBuiltins();
    const auditMap = parseLibraryAuditMarkdown(readFileSync(AUDIT_PATH, 'utf8'));
    const filters = filterEffectIds();
    const effects = effectEffectIds();

    expect(filters).toHaveLength(15);
    expect(effects).toHaveLength(22);
    expect(auditMap.size).toBe(37);

    for (const id of filters) {
      const row = auditMap.get(id);
      expect(row?.home).toBe('filters');
      expect(effectRegistry.getEffect(id)).toBeDefined();
    }
    for (const id of effects) {
      const row = auditMap.get(id);
      expect(row?.home).toBe('effects');
      expect(effectRegistry.getEffect(id)).toBeDefined();
    }

    expect(auditMap.get('crt')?.keyframesPolicy).toBe('no');
    expect(auditMap.get('log100-input')?.keyframesPolicy).toBe('no');
    expect(auditMap.get('noise')?.keyframesPolicy).toBe('amount-only');
    expect(auditMap.get('unsharp-mask')?.keyframesPolicy).toBe('amount-only');
    expect(auditMap.get('chroma-key')?.keyframesPolicy).toBe('partly');
    expect(auditMap.get('sepia')?.exportFlag).toBe('yes');
    expect(auditMap.get('brightness-contrast')?.exportFlag).toBe('yes');
    expect(auditMap.get('chroma-key')?.exportFlag).toBe('yes');
    expect(auditMap.get('halftone')?.exportFlag).toBe('no');
    expect(auditMap.get('log100-input')?.exportFlag).toBe('no');
    expect(auditMap.get('rectangle-mask')?.exportFlag).toBe('no');
    expect(auditMap.get('bezier-mask')?.exportFlag).toBe('no');
  });

  it('plans low/default/high parameter variations and keyframe plans for all 37 library items', () => {
    registerBuiltins();
    const auditMap = parseLibraryAuditMarkdown(readFileSync(AUDIT_PATH, 'utf8'));
    const allIds = [...filterEffectIds(), ...effectEffectIds()];

    for (const id of allIds) {
      const descriptor = effectRegistry.getEffect(id)!;
      const variations = planParameterVariations(descriptor);
      expect(variations.length).toBe(descriptor.params.length);

      for (const paramPlan of variations) {
        expect(paramPlan.cases.map((c) => c.tag)).toEqual(['low', 'default', 'high']);
        expect(paramPlan.resetSeed).not.toEqual(paramPlan.defaultValue);
      }

      const kfPlan = selectKeyframePlan(descriptor, auditMap.get(id));
      if (id === 'crt' || id === 'log100-input') {
        expect(kfPlan.skip).toBe(true);
      } else {
        expect(kfPlan.skip).toBe(false);
        expect(kfPlan.paramKey).toBeTypeOf('string');
        if (id === 'noise' || id === 'unsharp-mask') {
          expect(kfPlan.paramKey).toBe('amount');
        }
      }
    }
  });

  it('chooses visible parameter contexts and asymmetric angle samples for effect probes', () => {
    registerBuiltins();
    const planFor = (id: string, key: string) =>
      planParameterVariations(effectRegistry.getEffect(id)!).find((plan) => plan.key === key)!;

    expect(planFor('bulge', 'radius').contextParams).toEqual({ amount: 0.65 });
    expect(planFor('twist', 'radius').contextParams).toEqual({ angle: 1.25 });

    const toneAngle = planFor('tone-geometry', 'angle');
    expect(toneAngle.contextParams).toEqual({ shape: 3 });
    expect(toneAngle.cases.map((testCase) => testCase.value)).toEqual([-47, 0, 47]);

    const halftoneAngle = planFor('halftone', 'angle');
    expect(halftoneAngle.cases.map((testCase) => testCase.value)).toEqual([-24.5, 22.5, 69.5]);

    const twistKeyframes = selectKeyframePlan(effectRegistry.getEffect('twist')!, {
      keyframesPolicy: 'partly',
    });
    expect(twistKeyframes).toMatchObject({ paramKey: 'radius', contextParams: { angle: 1.25 } });

    const toneKeyframes = selectKeyframePlan(effectRegistry.getEffect('tone-geometry')!, {
      keyframesPolicy: 'partly',
    });
    expect(toneKeyframes).toMatchObject({
      paramKey: 'angle',
      contextParams: { shape: 3 },
      startValue: -68,
      endValue: 50,
      expectedMidValue: -9,
    });

    const halftoneKeyframes = selectKeyframePlan(effectRegistry.getEffect('halftone')!, {
      keyframesPolicy: 'partly',
    });
    expect(halftoneKeyframes).toMatchObject({
      paramKey: 'angle',
      startValue: -68.5,
      endValue: 50.5,
      expectedMidValue: -9,
    });
  });

  it('computes RGBA diffs, spread, and formats clean Markdown reports', () => {
    const black = new Uint8ClampedArray([0, 0, 0, 255, 0, 0, 0, 255]);
    const gray = new Uint8ClampedArray([30, 60, 90, 255, 0, 0, 0, 255]);
    const metrics = computeRgbaDiffMetrics(black, gray);
    expect(metrics.meanAbsDiff).toBeCloseTo(30, 5);
    expect(metrics.maxDiff).toBe(90);
    expect(metrics.changedPixels).toBe(1);
    expect(metrics.totalPixels).toBe(2);

    const spread = computeRgbaSpread(gray);
    expect(spread.maxChannelRange).toBe(90);

    const markdown = buildLibraryMarkdownReport({
      kind: 'filters',
      generatedAt: '2026-11-14T00:00:00.000Z',
      gitCommit: 'deadbeef',
      previewResolution: { width: 960, height: 540 },
      benchmarkResolution: { width: 1920, height: 1080 },
      exportDurationSec: 2,
      exportFps: 30,
      knownTestFramePath: 'known-test-frame-1080p.png',
      items: [
        {
          id: 'sepia',
          label: 'Sepia',
          passed: true,
          failureReasons: [],
          preview: { passed: true, vsBeforeMeanDiff: 18.4 },
          exportComparison: {
            ok: true,
            exportMode: 'offline-mp4',
            ffmpegBackendNative: true,
            meanAbsoluteChannelDelta: 1.25,
            maxChannelDelta: 9,
          },
          paramChecks: [{ key: 'amount', passed: true }],
          resetUndoRedo: { passed: true },
          keyframes: {
            skipped: false,
            policy: 'yes',
            paramKey: 'amount',
            midVsStartMeanDiff: 9.1,
            midVsEndMeanDiff: 9.4,
            passed: true,
          },
          perf1080p: { meanMsPerFrame: 2.34 },
          consoleErrors: [],
          pageErrors: [],
        },
      ],
    });

    expect(markdown).toContain('# Library Test Harness Report — filters');
    expect(markdown).toContain('`sepia`');
    expect(markdown).toContain('PASS Δ=1.25');
    expect(markdown).toContain('ffmpeg:native');
    expect(markdown).toContain('**PASS**');
  });

  it('puts each failure reason in the results table', () => {
    const markdown = buildLibraryMarkdownReport({
      kind: 'effects',
      generatedAt: '2026-11-14T00:00:00.000Z',
      gitCommit: 'deadbeef',
      previewResolution: { width: 960, height: 540 },
      benchmarkResolution: { width: 1920, height: 1080 },
      exportDurationSec: 2,
      exportFps: 30,
      knownTestFramePath: 'known-test-frame-1080p.png',
      items: [
        {
          id: 'crt',
          label: 'CRT',
          passed: false,
          failureReasons: ['Export frame delta 14.46 exceeds 12.00'],
          preview: { passed: true, vsBeforeMeanDiff: 29.7 },
          exportComparison: { ok: false, error: 'Export delta 14.46 exceeds 12.00' },
          paramChecks: [],
          resetUndoRedo: { passed: true },
          keyframes: { skipped: true, policy: 'no', reason: 'fixed', passed: true },
          perf1080p: { meanMsPerFrame: 10 },
          consoleErrors: [],
          pageErrors: [],
        },
      ],
    });

    expect(markdown).toContain('| Status | Failure reason |');
    expect(markdown).toContain('**FAIL** | Export frame delta 14.46 exceeds 12.00 |');
  });

  it('reports the transition progress check from real values and keeps the known limits', () => {
    const transitionItem = (progressPassed: boolean) => ({
      id: 'gl:fade',
      label: 'Dissolve',
      category: 'basic-fades',
      passed: progressPassed,
      failureReasons: progressPassed ? [] : ['Transition progress is not the linear curve'],
      preview: {
        passed: true,
        diffVsA: [0, 4, 8, 4, 0.5],
        diffVsB: [8, 6, 4, 2, 0.4],
        midFrameDiff: 8,
      },
      exportComparison: {
        ok: true,
        exportMode: 'offline-mp4',
        points: [{ ok: true }, { ok: true }, { ok: true }, { ok: true }, { ok: true }],
        meanDelta: 1.5,
      },
      optionsResults: {
        duration: { passed: true },
        progress: { passed: progressPassed },
        uniformParams: [{ name: 'intensity', passed: false }],
      },
      audioCrossfade: { passed: true },
      perf1080p: { meanMsPerFrame: 10 },
    });
    const report = (progressPassed: boolean) =>
      buildTransitionsMarkdownReport({
        kind: 'transitions',
        generatedAt: '2026-11-14T00:00:00.000Z',
        gitCommit: 'deadbeef',
        previewResolution: { width: 960, height: 540 },
        benchmarkResolution: { width: 1920, height: 1080 },
        items: [transitionItem(progressPassed)],
      });

    expect(report(true)).toContain('prog:PASS');
    expect(report(true)).toContain('params:0/1');
    expect(report(false)).toContain('prog:FAIL');
    expect(report(true)).not.toContain('ease:');
    expect(report(true)).toContain('Encoded MP4 vs Preview');
    expect(report(true)).toContain('## Known limits of this audit');
    expect(report(true)).toContain('encoded MP4');
  });
});
