import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  SqliteProjectHeadStore,
  type ProjectHead,
} from '../../../packages/project-persistence/src/desktop.js';
import type { ProjectDocumentBundle } from '../../../packages/project-persistence/src/index.js';
import {
  handleEditCommand,
  compileTitleInsertion,
} from '../../../apps/cli/src/commands/edit-cmd.js';
import type { CliFlags } from '../../../apps/cli/src/cli.js';
import {
  HSL_BAND_IDS,
  canonicalBindingKey,
  colorPropertyBinding,
  createEmptyEditorProject,
  createIdentityColorGrade,
  emptyLookInstancesDocument,
  findColorPropertyDescriptor,
  type AnimationValueV2,
  type ColorGradeV2,
  type ColorPropertyScopeV2,
  type NormalizedPropertyAnimationsV2,
} from '../../../packages/project-schema/src/index.js';
import { evaluateColorGradeAtTime } from '../../../packages/evaluator/src/color-grade.js';
import { sampleAnimationValue } from '../../../packages/motion-core/src/index.js';
import { applyPropertyAnimationCommand } from '../../../packages/property-system/src/index.js';
import {
  applyColorGradeV2,
  normalizeColorGradeHslBands,
} from '../../../packages/renderer-pixi/src/color-grade-math.js';
import { HSL_CONTROLS } from '../../../apps/editor-web/src/color-hsl-math.js';
import { compileAppearanceKeyframe } from '../../../apps/cli/src/commands/appearance-edit.js';

const scopes = ['output', 'clip'] as const;
const key = (scope: ColorPropertyScopeV2, property: string) =>
  colorPropertyBinding(scope, property, scope === 'clip' ? 'clip-hsl' : undefined);
const visual = () =>
  createEmptyEditorProject({
    projectId: 'hsl-boundary',
    title: 'HSL boundary',
    now: '2026-11-28T00:00:00.000Z',
    width: 640,
    height: 360,
    fps: 30,
    durationUs: 1_000_000,
  }).visual;
const sample = (
  grade: ColorGradeV2,
  animations: NormalizedPropertyAnimationsV2,
  scope: ColorPropertyScopeV2,
  localTimeUs: number,
) =>
  evaluateColorGradeAtTime(
    grade,
    animations,
    scope === 'clip' ? { scope, clipId: 'clip-hsl' } : { scope },
    {
      compositionTimeUs: scope === 'clip' ? 2_000_000 + localTimeUs : 17,
      outputTimeUs: localTimeUs,
      clip: { startUs: 2_000_000, durationUs: 1_000_000 },
    },
  );
function curve(
  kind: 'hue' | 'scalar' | 'angle',
  left: number,
  right: number,
  interpolation: 'linear' | 'hold' | 'eased' = 'linear',
): AnimationValueV2 {
  return {
    kind,
    curve: {
      keyframes: [
        { timeUs: 0, value: left, interpolation },
        { timeUs: 1_000_000, value: right, interpolation: 'linear' },
      ],
    },
  };
}
function rgbAtHue(hue: number): readonly [number, number, number] {
  const unit = (((hue % 360) + 360) % 360) / 60;
  const sector = Math.floor(unit),
    fraction = unit - sector;
  return [
    [1, fraction, 0],
    [1 - fraction, 1, 0],
    [0, 1, fraction],
    [0, 1 - fraction, 1],
    [fraction, 0, 1],
    [1, 0, 1 - fraction],
  ][sector]! as [number, number, number];
}
function pixels(grade: ColorGradeV2, rgb: readonly [number, number, number]): readonly number[] {
  return applyColorGradeV2(...rgb, {
    ...grade,
    lift: grade.lift ?? 0,
    gamma: grade.gamma ?? 1,
    gain: grade.gain ?? 1,
    saturation: grade.saturation ?? 1,
  });
}
function samePixels(actual: readonly number[], expected: readonly number[]) {
  actual.forEach((value, index) => expect(value).toBeCloseTo(expected[index]!, 12));
}

// These are evaluator + CPU RGB checks, not captured Desktop/GPU/export evidence.
describe('Color HSL signed shift and non-circular width compatibility', () => {
  for (const scope of scopes)
    for (const [index, bandId] of HSL_BAND_IDS.entries()) {
      it(
        scope +
          ' ' +
          bandId +
          ': signed authored hue shifts match static RGB at endpoints and interiors',
        () => {
          const grade = createIdentityColorGrade(),
            binding = key(scope, 'hsl.' + bandId + '.hueShift');
          for (const [left, right, timeUs, expected, interpolation] of [
            [-30, 45, 0, -30, 'linear'],
            [-60, -20, 500_000, -40, 'linear'],
            [0, -180, 500_000, -90, 'linear'],
            [-30, 45, 1_000_000, 45, 'linear'],
            [-30, 45, 750_000, -30, 'hold'],
            [-180, -180, 0, -180, 'linear'],
            [180, 180, 1_000_000, 180, 'linear'],
            [-170, 170, 500_000, 0, 'linear'],
          ] as const) {
            const animations: NormalizedPropertyAnimationsV2 = {
              [canonicalBindingKey(binding)]: {
                binding,
                value: curve('hue', left, right, interpolation),
              },
            };
            const saved = JSON.stringify({ grade, animations });
            const result = sample(grade, animations, scope, timeUs);
            const staticGrade = {
              ...grade,
              hsl: grade.hsl!.map((band, i) =>
                i === index ? { ...band, hueShift: expected } : band,
              ),
            };
            // A feathered pixel distinguishes signed +180 from -180: the displacement is weighted.
            for (const offset of [0, 15]) {
              const rgb = rgbAtHue(grade.hsl![index]!.hue + offset);
              samePixels(pixels(result, rgb), pixels(staticGrade, rgb));
            }
            expect(result.hsl![index]!.hueShift).toBe(expected);
            expect(JSON.stringify({ grade, animations })).toBe(saved);
          }
        },
      );
    }
  for (const scope of scopes)
    for (const storedKind of ['hue', 'scalar'] as const) {
      it(scope + ' ' + storedKind + ': saved width 0 to 180 is linear, never circular', () => {
        const identity = createIdentityColorGrade();
        const grade = {
          ...identity,
          hsl: identity.hsl!.map((band, index) =>
            index === 0 ? { ...band, saturation: -0.8 } : band,
          ),
        };
        const binding = key(scope, 'hsl.red.hueWidth');
        const animations: NormalizedPropertyAnimationsV2 = {
          [canonicalBindingKey(binding)]: { binding, value: curve(storedKind, 0, 180) },
        };
        const saved = JSON.stringify({ grade, animations });
        // Zero is an existing saved-document boundary. Current CLI/UI controls accept width >= 1.
        for (const [timeUs, expected] of [
          [0, 0],
          [250_000, 45],
          [500_000, 90],
          [1_000_000, 180],
        ] as const) {
          const result = sample(grade, animations, scope, timeUs);
          const staticGrade = {
            ...grade,
            hsl: grade.hsl!.map((band, index) =>
              index === 0 ? { ...band, hueWidth: expected } : band,
            ),
          };
          samePixels(pixels(result, [1, 0.5, 0]), pixels(staticGrade, [1, 0.5, 0]));
          expect(result.hsl![0]!.hueWidth).toBe(expected);
        }
        expect(JSON.stringify({ grade, animations })).toBe(saved);
      });
      it(scope + ' ' + storedKind + ': width preserves hold and eased interpolation labels', () => {
        const grade = createIdentityColorGrade(),
          binding = key(scope, 'hsl.red.hueWidth');
        for (const [interpolation, expected] of [
          ['hold', 0],
          ['eased', 90],
        ] as const) {
          const animations: NormalizedPropertyAnimationsV2 = {
            [canonicalBindingKey(binding)]: {
              binding,
              value: curve(storedKind, 0, 180, interpolation),
            },
          };
          const actual = sample(grade, animations, scope, 500_000).hsl![0]!.hueWidth;
          if (interpolation === 'hold') expect(actual).toBe(expected);
          else expect(actual).toBeCloseTo(expected, 9);
        }
      });
    }
  it('uses scalar shift descriptors while preserving true hue and width authoring', () => {
    for (const property of ['hueShift'] as const) {
      for (const bandId of HSL_BAND_IDS)
        expect(findColorPropertyDescriptor('hsl.' + bandId + '.' + property)?.valueKind).toBe(
          'scalar',
        );
      expect(HSL_CONTROLS.find((control) => control.key === property)?.valueKind).toBe('scalar');
    }
    expect(findColorPropertyDescriptor('hsl.red.hue')?.valueKind).toBe('hue');
    expect(HSL_CONTROLS.find((control) => control.key === 'hue')?.valueKind).toBe('hue');
  });
  it('authors signed scalar shift keys and retains existing width behavior and public bounds', () => {
    for (const [property, left, right, midpoint] of [
      ['hueWidth', 1, 180, 90.5],
      ['hueShift', -180, 180, 0],
    ] as const) {
      const initial = visual(),
        binding = key('output', 'hsl.red.' + property);
      const first = compileAppearanceKeyframe(initial, binding, {
        kind: 'color.setOutputKeyframe',
        timeUs: 0,
        value: left,
      });
      const second = compileAppearanceKeyframe(first, binding, {
        kind: 'color.setOutputKeyframe',
        timeUs: 1_000_000,
        value: right,
      });
      const value = second.propertyAnimations![canonicalBindingKey(binding)]!.value;
      expect(value.kind).toBe(property === 'hueShift' ? 'scalar' : 'hue');
      expect(sampleAnimationValue(value, 500_000)).toBe(midpoint);
    }
    expect(() =>
      compileAppearanceKeyframe(visual(), key('output', 'hsl.red.hueWidth'), {
        kind: 'color.setOutputKeyframe',
        timeUs: 0,
        value: 0,
      }),
    ).toThrow();
  });
  for (const scope of scopes)
    for (const property of ['hueShift'] as const) {
      it(
        scope +
          ' ' +
          property +
          ': next scalar edit retains saved keys and Undo restores exact binding state',
        () => {
          const binding = key(scope, 'hsl.red.' + property),
            unchanged = key(scope, 'hsl.blue.hue');
          const project = {
            ...visual(),
            propertyAnimations: {
              [canonicalBindingKey(binding)]: { binding, value: curve('hue', 0, 180) },
              [canonicalBindingKey(unchanged)]: {
                binding: unchanged,
                value: curve('hue', 350, 10),
              },
            },
          };
          const serialized = JSON.stringify(project);
          const changed = applyPropertyAnimationCommand(project, {
            type: 'propertyAnimation.setKey',
            payload: {
              binding,
              key: {
                kind: 'scalar',
                keyframe: { timeUs: 250_000, value: 40, interpolation: 'linear' },
              },
            },
          });
          expect(changed.project.propertyAnimations![canonicalBindingKey(binding)]!.value).toEqual({
            kind: 'scalar',
            curve: {
              keyframes: [
                { timeUs: 0, value: 0, interpolation: 'linear' },
                { timeUs: 250_000, value: 40, interpolation: 'linear' },
                { timeUs: 1_000_000, value: 180, interpolation: 'linear' },
              ],
            },
          });
          expect(changed.project.propertyAnimations![canonicalBindingKey(unchanged)]).toEqual(
            project.propertyAnimations[canonicalBindingKey(unchanged)],
          );
          const restored = applyPropertyAnimationCommand(changed.project, changed.inverse).project;
          expect(restored).toEqual(project);
          expect(JSON.stringify(restored.propertyAnimations![canonicalBindingKey(binding)])).toBe(
            JSON.stringify(project.propertyAnimations[canonicalBindingKey(binding)]),
          );
          expect(JSON.stringify(project)).toBe(serialized);
        },
      );
    }
  it('retains circular hue/rotation and ordinary mismatched-key rejection', () => {
    for (const kind of ['hue', 'angle'] as const)
      expect(sampleAnimationValue(curve(kind, 350, 10), 500_000)).toBe(0);
    const binding = key('output', 'hsl.red.hue');
    const project = {
      ...visual(),
      propertyAnimations: {
        [canonicalBindingKey(binding)]: { binding, value: curve('hue', 350, 10) },
      },
    };
    expect(() =>
      applyPropertyAnimationCommand(project, {
        type: 'propertyAnimation.setKey',
        payload: {
          binding,
          key: { kind: 'scalar', keyframe: { timeUs: 500_000, value: 0, interpolation: 'linear' } },
        },
      }),
    ).toThrow(/does not match/);
  });
  it('keeps the existing static out-of-range shift clamp unchanged', () => {
    const grade = createIdentityColorGrade();
    const hsl = grade.hsl!.map((band, index) => (index === 0 ? { ...band, hueShift: 330 } : band));
    expect(
      normalizeColorGradeHslBands(sample({ ...grade, hsl }, {}, 'output', 0).hsl)[0]!.hueShift,
    ).toBe(180);
  });
});

it('native saved hue-shift prepare/apply/replay/Undo restores complete bundle JSON', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'joy-hsl-native-undo-'));
  const database = join(directory, 'project.sqlite3'),
    projectId = 'hsl-native-undo';
  for (const name of [
    'HOME',
    'USERPROFILE',
    'APPDATA',
    'LOCALAPPDATA',
    'TEMP',
    'TMP',
    'JOY_MEDIA_HOME',
  ])
    vi.stubEnv(name, directory);
  vi.stubEnv('JOY_MEDIA_SQLITE_PATH', database);
  const store = new SqliteProjectHeadStore(database);
  async function invoke(args: string[], extra: Partial<CliFlags> = {}) {
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    try {
      const code = await handleEditCommand(args, {
        project: projectId,
        sqlitePath: database,
        json: true,
        apply: args[0] === 'apply' || args[0] === 'undo',
        dryRun: false,
        ...extra,
      } as CliFlags);
      return { code, value: JSON.parse(String(stdout.mock.calls[0]?.[0])) };
    } finally {
      stdout.mockRestore();
    }
  }
  try {
    const empty = createEmptyEditorProject({
      projectId,
      title: 'Saved signed shift',
      now: '2026-11-28T00:00:00.000Z',
      width: 640,
      height: 360,
      fps: 30,
      durationUs: 1_000_000,
    });
    let bundle: ProjectDocumentBundle = {
      ...empty,
      lookInstances: emptyLookInstancesDocument(projectId),
    };
    bundle = compileTitleInsertion(
      { projectId, revision: 'fixture', bundle } as ProjectHead,
      {
        kind: 'text.insertTemplate',
        templateId: 'clean-title',
        content: 'HSL source',
        startUs: 0,
        durationUs: 1_000_000,
        placementPreset: 'center',
      },
      'hsl-title',
    );
    const binding = key('output', 'hsl.red.hueShift');
    const keyed = compileAppearanceKeyframe(bundle.visual, binding, {
      kind: 'color.setOutputKeyframe',
      timeUs: 0,
      value: -180,
    });
    bundle = {
      ...bundle,
      visual: {
        ...keyed,
        propertyAnimations: {
          ...keyed.propertyAnimations,
          [canonicalBindingKey(binding)]: {
            binding,
            value: {
              kind: 'hue',
              curve: { keyframes: [{ timeUs: 0, value: -180, interpolation: 'linear' }] },
            },
          },
        },
      },
    };
    store.commit({
      projectId,
      expectedRevision: null,
      requestKey: 'seed-hsl',
      policyDigest: 'fixture',
      operationDigest: 'seed',
      bundle,
    });
    const before = store.readHead(projectId)!;
    const originalJson = JSON.stringify(before.bundle);
    const prepared = await invoke(['prepare', 'color.setOutputKeyframe'], {
      property: 'hsl.red.hueShift',
      at: 1,
      paramValue: '180',
    });
    expect(prepared.code, JSON.stringify(prepared.value)).toBe(0);
    expect(JSON.stringify(store.readHead(projectId)!.bundle)).toBe(originalJson);
    const planPath = join(directory, 'plan.json');
    writeFileSync(planPath, JSON.stringify(prepared.value));
    expect((await invoke(['apply', planPath], { apply: false, dryRun: true })).code).toBe(0);
    expect(JSON.stringify(store.readHead(projectId)!.bundle)).toBe(originalJson);
    const applied = await invoke(['apply', planPath]);
    expect(applied.code, JSON.stringify(applied.value)).toBe(0);
    const after = store.readHead(projectId)!;
    const value = after.bundle.visual.propertyAnimations![canonicalBindingKey(binding)]!.value;
    expect(value.kind).toBe('scalar');
    expect(sampleAnimationValue(value, 500_000)).toBe(0);
    expect((await invoke(['apply', planPath])).value).toEqual(applied.value);
    expect(store.readHead(projectId)).toEqual(after);
    expect((await invoke(['undo', planPath])).code).toBe(0);
    expect(JSON.stringify(store.readHead(projectId)!.bundle)).toBe(originalJson);
  } finally {
    store.close();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  }
});
