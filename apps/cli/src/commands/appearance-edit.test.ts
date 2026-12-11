import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough, Writable } from 'node:stream';
import { evaluateColorGradeAtTime } from '@joy-media/evaluator';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createJoyEditorOperationDescriptor } from '@joy-media/agent-tools';
import { sampleCurve } from '@joy-media/motion-core';
import { SqliteProjectHeadStore } from '@joy-media/project-persistence/desktop';
import type { ProjectDocumentBundle } from '@joy-media/project-persistence';
import {
  canonicalBindingKey,
  colorPropertyBinding,
  createEmptyEditorProject,
  createIdentityColorGrade,
  type ColorLutReference,
  type PropertyBindingV2,
} from '@joy-media/project-schema';
import { listBuiltinEffects } from '@joy-media/visual-effects';
import { runCli, parseStudioEditArguments, type CliFlags } from '../cli.js';
import { handleStudioCommand } from './studio.js';

function allLibraryEffectIds(): readonly string[] {
  const source = readFileSync(
    new URL('../../../editor-web/src/library-homes.ts', import.meta.url),
    'utf8',
  );
  return [...source.matchAll(/effectIds:\s*\[([\s\S]*?)\]/gu)].flatMap((list) =>
    [...list[1]!.matchAll(/'([^']+)'/gu)].map((item) => item[1]!),
  );
}

const projectId = 'appearance-conformance';
const objectId = 'media-controller-picture';
const target = ['--clip', 'picture', '--track', 'visual-main'];
const effectTarget = [...target, '--effect-instance', 'existing-effect'];
const curvePoints = [
  { x: 0, y: 0 },
  { x: 0.5, y: 0.8 },
  { x: 1, y: 1 },
];

function fixture(): ProjectDocumentBundle {
  const created = createEmptyEditorProject({
    projectId,
    title: 'Appearance conformance',
    now: '2026-11-28T00:00:00.000Z',
    width: 640,
    height: 360,
    fps: 30,
    durationUs: 5_000_000,
  });
  const clip = {
    id: 'picture',
    kind: 'video' as const,
    assetId: 'source',
    startUs: 2_000_000,
    durationUs: 3_000_000,
    sourceInUs: 0,
    playbackRate: 1,
  };
  const root = created.timeline.compositions.root!;
  const track = { ...root.tracks[0]!, id: 'visual-main', clips: [clip] };
  return {
    timeline: { ...created.timeline, compositions: { root: { ...root, tracks: [track] } } },
    visual: {
      ...created.visual,
      compositions: {
        root: {
          ...created.visual.compositions.root!,
          tracks: [
            {
              ...track,
              kind: 'video' as const,
              family: 'visual' as const,
              name: 'Picture',
              order: 0,
              enabled: true,
              locked: false,
            },
          ],
        },
      },
      assets: {
        source: {
          id: 'source',
          kind: 'image',
          displayName: 'Synthetic chart',
          descriptor: { mimeType: 'image/png', width: 640, height: 360 },
        },
      },
      visualObjects: {
        [objectId]: {
          id: objectId,
          kind: 'image',
          assetId: 'source',
          transform: {
            x: 0,
            y: 0,
            scaleX: 1,
            scaleY: 1,
            rotationDeg: 0,
            opacity: 1,
            crop: { left: 0, top: 0, right: 0, bottom: 0 },
          },
        },
      },
      pluginData: {
        'joy.clipObjects': { picture: objectId },
        'joy.clipMediaKinds': { picture: 'image' },
      },
      universalTimeline: {
        schemaVersion: 1,
        items: [
          {
            id: clip.id,
            compositionId: 'root',
            trackId: track.id,
            elementKind: 'image',
            startUs: clip.startUs,
            durationUs: clip.durationUs,
            sourceInUs: 0,
            source: { kind: 'asset', id: 'source' },
            withinTrackOrder: 0,
          },
        ],
      },
    },
    lookInstances: { id: projectId, schemaVersion: 1, instances: {} },
  };
}

describe('advertised appearance routes through saved plans', () => {
  let profile: string;
  let store: SqliteProjectHeadStore;
  let planIndex: number;
  beforeEach(() => {
    profile = mkdtempSync(join(tmpdir(), 'joy-appearance-evidence-'));
    planIndex = 0;
    const database = join(profile, 'appearance.sqlite3');
    vi.stubEnv('HOME', profile);
    vi.stubEnv('USERPROFILE', profile);
    vi.stubEnv('JOY_MEDIA_HOME', profile);
    vi.stubEnv('JOY_MEDIA_SQLITE_PATH', database);
    store = new SqliteProjectHeadStore(database);
    store.commit({
      projectId,
      expectedRevision: null,
      requestKey: 'seed',
      policyDigest: 'fixture',
      operationDigest: 'seed',
      bundle: fixture(),
    });
  });
  afterEach(() => {
    store?.close();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    // Retain every isolated database and plan for inspection; no recursive cleanup.
  });
  async function invoke(args: string[]) {
    const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    try {
      const code = await runCli([...args, '--project', projectId, '--json']);
      expect(output).toHaveBeenCalledTimes(1);
      return { code, value: JSON.parse(String(output.mock.calls[0]![0])) };
    } finally {
      output.mockRestore();
    }
  }
  async function prepare(args: string[]) {
    const before = store.readHead(projectId)!;
    const result = await invoke(['edit', 'prepare', ...args]);
    expect(result.code, JSON.stringify(result.value)).toBe(0);
    expect(store.readHead(projectId)).toEqual(before);
    const path = join(profile, 'plan-' + ++planIndex + '.json');
    writeFileSync(path, JSON.stringify(result.value));
    return { path, plan: result.value };
  }
  async function apply(path: string) {
    const result = await invoke(['edit', 'apply', path, '--apply']);
    expect(result.code, JSON.stringify(result.value)).toBe(0);
    return result;
  }
  async function undo(path: string, before: ProjectDocumentBundle) {
    const result = await invoke(['edit', 'undo', path, '--apply']);
    expect(result.code, JSON.stringify(result.value)).toBe(0);
    expect(store.readHead(projectId)!.bundle).toEqual(before);
  }
  function seed(bundle: ProjectDocumentBundle) {
    const current = store.readHead(projectId)!;
    store.commit({
      projectId,
      expectedRevision: current.revision,
      requestKey: 'seed-' + ++planIndex,
      policyDigest: 'fixture',
      operationDigest: 'seed-' + planIndex,
      bundle,
    });
  }
  function seedEffect(
    animations?: Record<
      string,
      { keyframes: { timeUs: number; value: number; interpolation: 'linear' }[] }
    >,
  ) {
    const bundle = store.readHead(projectId)!.bundle;
    seed({
      ...bundle,
      visual: {
        ...bundle.visual,
        visualObjects: {
          ...bundle.visual.visualObjects,
          [objectId]: {
            ...bundle.visual.visualObjects[objectId]!,
            effects: [
              {
                id: 'existing-effect',
                effectId: 'brightness-contrast',
                enabled: true,
                params: { brightness: 0.2, contrast: 0.3 },
                ...(animations === undefined ? {} : { animations }),
              },
            ],
          },
        },
      },
    });
  }

  it('discovers exactly the advertised 37 effect IDs, parameter/keyframe metadata and prepared routes', async () => {
    const list = await invoke(['catalog', 'list', 'effects']);
    expect(list.code).toBe(0);
    expect(list.value.entries.map((entry: { id: string }) => entry.id).sort()).toEqual(
      [...allLibraryEffectIds()].sort(),
    );
    expect(list.value.entries).toHaveLength(37);
    const shown = await invoke(['catalog', 'show', 'effects', 'monochrome']);
    expect(shown.value.entry.params).toContainEqual(
      expect.objectContaining({
        key: 'invert',
        type: 'enum',
        animatable: false,
      }),
    );
    expect(shown.value.entry.keyframes.parameters).not.toContain('invert');
    expect(shown.value.entry.backend).toEqual(
      listBuiltinEffects().find((effect) => effect.id === 'monochrome')!.backend,
    );
    const descriptors = createJoyEditorOperationDescriptor();
    for (const id of [
      'effect.setClipParam',
      'effect.setClipKeyframe',
      'effect.removeClipKeyframe',
      'color.setClipKeyframe',
      'color.removeClipKeyframe',
    ])
      expect(descriptors.nativeOnlyCli.some((entry) => entry.id === id)).toBe(true);
  });

  it.each(listBuiltinEffects())(
    'adds, sets and removes $id through real saved plans with exact Undo',
    async (descriptor) => {
      const parameter = descriptor.params.find((param) => param.type === 'number');
      const nonNeutral =
        parameter === undefined
          ? undefined
          : parameter.defaultValue === parameter.min
            ? parameter.max!
            : parameter.min!;
      const before = store.readHead(projectId)!.bundle;
      const added = await prepare([
        'effect.addClip',
        ...target,
        '--effect',
        descriptor.id,
        ...(parameter === undefined
          ? []
          : ['--params', JSON.stringify({ [parameter.key]: nonNeutral })]),
      ]);
      const applied = await apply(added.path);
      expect(await invoke(['edit', 'apply', added.path, '--apply'])).toEqual(applied);
      const afterAdd = store.readHead(projectId)!.bundle;
      const effects = afterAdd.visual.visualObjects[objectId]!.effects!;
      expect(effects).toHaveLength(1);
      expect(effects[0]).toMatchObject({
        id: added.plan.requestKey + '-effect',
        effectId: descriptor.id,
        enabled: true,
        params: parameter === undefined ? {} : { [parameter.key]: nonNeutral },
      });
      expect(afterAdd.timeline).toEqual(before.timeline);
      if (parameter !== undefined) {
        const changed = await prepare([
          'effect.setClipParam',
          ...target,
          '--effect-instance',
          effects[0]!.id,
          '--param',
          parameter.key,
          '--param-value',
          JSON.stringify(parameter.defaultValue),
        ]);
        await apply(changed.path);
        expect(
          store.readHead(projectId)!.bundle.visual.visualObjects[objectId]!.effects![0]!.params[
            parameter.key
          ],
        ).toEqual(parameter.defaultValue);
        await undo(changed.path, afterAdd);
      }
      const removed = await prepare([
        'effect.removeClip',
        ...target,
        '--effect-instance',
        effects[0]!.id,
      ]);
      await apply(removed.path);
      expect(
        store.readHead(projectId)!.bundle.visual.visualObjects[objectId]!.effects ?? [],
      ).toEqual([]);
      await undo(removed.path, afterAdd);
    },
  );

  it('preserves the old Sepia amount route and rejects unknown, invalid enum and out-of-range parameters', async () => {
    const legacy = await prepare([
      'effect.addClip',
      ...target,
      '--effect',
      'sepia',
      '--amount',
      '0.7',
    ]);
    await apply(legacy.path);
    expect(
      store.readHead(projectId)!.bundle.visual.visualObjects[objectId]!.effects![0]!.params,
    ).toEqual({ amount: 0.7 });
    const stable = store.readHead(projectId);
    for (const [effect, params] of [
      ['unknown-effect', '{}'],
      ['monochrome', '{"invert":2}'],
      ['brightness-contrast', '{"brightness":1.1}'],
      ['sepia', '{"unknown":0.2}'],
      ['sepia', '{"amount":"0.5"}'],
    ])
      expect(
        (
          await invoke([
            'edit',
            'prepare',
            'effect.addClip',
            ...target,
            '--effect',
            effect!,
            '--params',
            params!,
          ])
        ).code,
      ).toBe(2);
    expect(store.readHead(projectId)).toEqual(stable);
  });

  it('preserves unrelated stack fields and supports enable/reorder after generic addition', async () => {
    seedEffect();
    const added = await prepare([
      'effect.addClip',
      ...target,
      '--effect',
      'color-overlay',
      '--params',
      '{"r":32,"g":96,"b":240,"opacity":0.6}',
    ]);
    await apply(added.path);
    const before = store.readHead(projectId)!.bundle;
    const id = before.visual.visualObjects[objectId]!.effects![1]!.id;
    const reordered = await prepare([
      'effect.reorderClip',
      ...target,
      '--effect-instance',
      id,
      '--index',
      '0',
    ]);
    await apply(reordered.path);
    expect(
      store
        .readHead(projectId)!
        .bundle.visual.visualObjects[objectId]!.effects!.map((effect) => effect.id),
    ).toEqual([id, 'existing-effect']);
    await undo(reordered.path, before);
    const enabled = await prepare([
      'effect.setClipEnabled',
      ...target,
      '--effect-instance',
      id,
      '--enabled',
      'false',
    ]);
    await apply(enabled.path);
    expect(
      store.readHead(projectId)!.bundle.visual.visualObjects[objectId]!.effects![1]!.enabled,
    ).toBe(false);
    await undo(enabled.path, before);
  });

  it('writes strong Adjust/Wheels/Curves/HSL controls while preserving LUT and unrelated channels', async () => {
    const bundle = store.readHead(projectId)!.bundle;
    const prior = {
      ...createIdentityColorGrade(),
      lut: { builtIn: 'warm-cinema' as const, intensity: 0.7 },
    };
    seed({ ...bundle, visual: { ...bundle.visual, clipColorGrades: { picture: prior } } });
    const before = store.readHead(projectId)!.bundle;
    const plan = await prepare([
      'color.setClipGrade',
      ...target,
      '--adjust',
      '{"temperature":0.4,"exposure":1.5}',
      '--wheels',
      '{"lift":{"r":0.1,"g":-0.1,"master":-0.2}}',
      '--curves',
      JSON.stringify({ rgb: curvePoints }),
      '--hsl',
      '{"red":{"hueShift":45,"saturation":0.35,"luminance":-0.15}}',
    ]);
    await apply(plan.path);
    const grade = store.readHead(projectId)!.bundle.visual.clipColorGrades!.picture!;
    expect(grade).toMatchObject({
      adjust: { temperature: 0.4, exposure: 1.5, saturation: 1 },
      wheels: { lift: { r: 0.1, g: -0.1, b: 0, master: -0.2 } },
      curves: { rgb: curvePoints, red: prior.curves!.red },
      lut: prior.lut,
    });
    expect('hsl' in grade && grade.hsl![0]).toMatchObject({
      hue: 0,
      hueShift: 45,
      saturation: 0.35,
      luminance: -0.15,
    });
    await undo(plan.path, before);
    for (const [flag, json] of [
      ['--curves', '{"rgb":[{"x":0.5,"y":0.8},{"x":0.5,"y":1}]}'],
      ['--hsl', '{"red":{"hueShift":181}}'],
      ['--wheels', '{"gamma":{"unknown":1}}'],
      ['--adjust', '{"exposure":4.1}'],
    ])
      expect(
        (await invoke(['edit', 'prepare', 'color.setClipGrade', ...target, flag!, json!])).code,
      ).toBe(2);
  });

  it('migrates one legacy effect channel, lists composition-time keys, samples meaning, removes and undoes exactly', async () => {
    seedEffect({
      brightness: { keyframes: [{ timeUs: 2_000_000, value: 0.2, interpolation: 'linear' }] },
    });
    const before = store.readHead(projectId)!.bundle;
    const keyed = await prepare([
      'effect.setClipKeyframe',
      ...effectTarget,
      '--param',
      'brightness',
      '--at',
      '4',
      '--param-value',
      '0.8',
    ]);
    await apply(keyed.path);
    const list = await invoke([
      'edit',
      'appearance-keyframes',
      ...effectTarget,
      '--param',
      'brightness',
    ]);
    expect(list.value.binding.timeDomain).toBe('composition');
    expect(list.value.keyTimesUs).toEqual([2_000_000, 4_000_000]);
    expect(sampleCurve(list.value.value.curve, 3_000_000)).toBeCloseTo(0.5, 8);
    expect(
      store.readHead(projectId)!.bundle.visual.visualObjects[objectId]!.effects![0]!.animations,
    ).toBeUndefined();
    expect(
      (
        await invoke([
          'edit',
          'prepare',
          'effect.setClipParam',
          ...effectTarget,
          '--param',
          'brightness',
          '--param-value',
          '0.4',
        ])
      ).value.code,
    ).toBe('EDIT_EFFECT_ANIMATED');
    expect(
      (await invoke(['edit', 'prepare', 'effect.removeClip', ...effectTarget])).value.code,
    ).toBe('EDIT_EFFECT_ANIMATED');
    const afterKey = store.readHead(projectId)!.bundle;
    const remove = await prepare([
      'effect.removeClipKeyframe',
      ...effectTarget,
      '--param',
      'brightness',
      '--at',
      '4',
    ]);
    await apply(remove.path);
    expect(
      (await invoke(['edit', 'appearance-keyframes', ...effectTarget, '--param', 'brightness']))
        .value.keyTimesUs,
    ).toEqual([2_000_000]);
    await undo(remove.path, afterKey);
    // The original migration plan can be exercised independently in a fresh state via its own receipt.
    expect(before.visual.visualObjects[objectId]!.effects![0]!.animations).toBeDefined();
  });

  it('restores the exact pre-migration legacy state with one Undo', async () => {
    seedEffect({
      brightness: { keyframes: [{ timeUs: 2_000_000, value: 0.1, interpolation: 'linear' }] },
    });
    const before = store.readHead(projectId)!.bundle;
    const plan = await prepare([
      'effect.setClipKeyframe',
      ...effectTarget,
      '--param',
      'brightness',
      '--at',
      '3',
      '--param-value',
      '0.7',
    ]);
    await apply(plan.path);
    await undo(plan.path, before);
  });

  it.each([
    ['adjust.exposure', 1.5, 'scalar'],
    ['adjust.hue', 90, 'hue'],
    ['wheels.lift.master', -0.2, 'scalar'],
    ['wheels.lift.color', { r: 0.2, g: -0.1, b: 0.05 }, 'color'],
    ['hsl.red.hueShift', 45, 'scalar'],
    ['curves.rgb', curvePoints, 'curve-snapshot'],
    ['lut.intensity', 0.5, 'scalar'],
  ] as const)(
    'authors and removes Color %s keys in clip-local time with exact Undo',
    async (property, value, kind) => {
      const before = store.readHead(projectId)!.bundle;
      const set = await prepare([
        'color.setClipKeyframe',
        ...target,
        '--property',
        property,
        '--at',
        '0.5',
        '--param-value',
        JSON.stringify(value),
      ]);
      await apply(set.path);
      const list = await invoke([
        'edit',
        'appearance-keyframes',
        ...target,
        '--property',
        property,
      ]);
      expect(list.value.binding).toEqual(colorPropertyBinding('clip', property, 'picture'));
      expect(list.value.keyTimesUs).toEqual([500_000]);
      expect(list.value.value.kind).toBe(kind);
      const saved = store.readHead(projectId)!.bundle.visual;
      const grade = saved.clipColorGrades!.picture!;
      expect(grade.version).toBe(2);
      const evaluated = evaluateColorGradeAtTime(
        grade,
        saved.propertyAnimations,
        { scope: 'clip', clipId: 'picture' },
        {
          compositionTimeUs: 2_500_000,
          outputTimeUs: 2_500_000,
          clip: { startUs: 2_000_000, durationUs: 3_000_000 },
        },
      );
      if (property === 'adjust.exposure') expect(evaluated.adjust!.exposure).toBe(1.5);
      if (property === 'adjust.hue') expect(evaluated.adjust!.hue).toBe(90);
      if (property === 'wheels.lift.master') expect(evaluated.wheels!.lift.master).toBe(-0.2);
      if (property === 'wheels.lift.color')
        expect(evaluated.wheels!.lift).toMatchObject(value as object);
      if (property === 'hsl.red.hueShift') expect(evaluated.hsl![0]!.hueShift).toBe(45);
      if (property === 'lut.intensity') expect(evaluated.lut!.intensity).toBe(0.5);
      if (property === 'curves.rgb')
        expect(evaluated.curves!.rgb[128]!.y).toBeCloseTo(0.8 + 0.4 * (128 / 255 - 0.5), 8);
      if (kind === 'curve-snapshot') {
        expect(list.value.value.samples[0].channels.rgb).toHaveLength(256);
        expect(list.value.value.samples[0].channels.rgb[0]).toBe(0);
        expect(list.value.value.samples[0].channels.rgb[255]).toBe(1);
      }
      const after = store.readHead(projectId)!.bundle;
      const removed = await prepare([
        'color.removeClipKeyframe',
        ...target,
        '--property',
        property,
        '--at',
        '0.5',
      ]);
      await apply(removed.path);
      expect(
        (await invoke(['edit', 'appearance-keyframes', ...target, '--property', property])).value
          .keyTimesUs,
      ).toEqual([]);
      await undo(removed.path, after);
      expect(before.visual.propertyAnimations).toBeUndefined();
    },
  );

  it('rejects static edits to keyed color, unsupported effect keys, wrong time domains and dual animation authority', async () => {
    seedEffect();
    const keyed = await prepare([
      'color.setClipKeyframe',
      ...target,
      '--property',
      'hsl.red.hueShift',
      '--at',
      '0.5',
      '--param-value',
      '30',
    ]);
    await apply(keyed.path);
    expect(
      (
        await invoke([
          'edit',
          'prepare',
          'color.setClipGrade',
          ...target,
          '--hsl',
          '{"red":{"hueShift":40}}',
        ])
      ).value.code,
    ).toBe('EDIT_COLOR_GRADE_ANIMATED');
    expect(
      (
        await invoke([
          'edit',
          'prepare',
          'effect.setClipKeyframe',
          ...effectTarget,
          '--param',
          'brightness',
          '--at',
          '1',
          '--param-value',
          '0.5',
        ])
      ).value.code,
    ).toBe('EDIT_APPEARANCE_KEYFRAME_TIME_INVALID');
    expect(
      (
        await invoke([
          'edit',
          'prepare',
          'color.setClipKeyframe',
          ...target,
          '--property',
          'adjust.exposure',
          '--at',
          '4',
          '--param-value',
          '1',
        ])
      ).value.code,
    ).toBe('EDIT_APPEARANCE_KEYFRAME_TIME_INVALID');
    const binding: PropertyBindingV2 = {
      ownerKind: 'object-effect',
      ownerId: 'existing-effect',
      propertyId: 'brightness',
      timeDomain: 'composition',
    };
    const current = store.readHead(projectId)!.bundle;
    const curve = {
      keyframes: [{ timeUs: 2_000_000, value: 0.1, interpolation: 'linear' as const }],
    };
    seed({
      ...current,
      visual: {
        ...current.visual,
        propertyAnimations: {
          ...current.visual.propertyAnimations,
          [canonicalBindingKey(binding)]: {
            binding,
            value: { kind: 'scalar', curve },
          },
        },
        visualObjects: {
          ...current.visual.visualObjects,
          [objectId]: {
            ...current.visual.visualObjects[objectId]!,
            effects: [
              {
                ...current.visual.visualObjects[objectId]!.effects![0]!,
                animations: { brightness: curve },
              },
            ],
          },
        },
      },
    });
    const stable = store.readHead(projectId);
    expect(
      (
        await invoke([
          'edit',
          'prepare',
          'effect.setClipKeyframe',
          ...effectTarget,
          '--param',
          'brightness',
          '--at',
          '3',
          '--param-value',
          '0.5',
        ])
      ).value.code,
    ).toBe('EDIT_APPEARANCE_ANIMATION_AMBIGUOUS');
    expect(store.readHead(projectId)).toEqual(stable);
  });

  it('uses machine JSON envelopes for prepared appearance writes and saved keyframe reads', async () => {
    const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    try {
      const code = await runCli([
        'edit',
        'prepare',
        'effect.addClip',
        ...target,
        '--effect',
        'monochrome',
        '--params',
        '{"threshold":0.65,"invert":1}',
        '--project',
        projectId,
        '--format',
        'json',
      ]);
      expect(code).toBe(0);
      const envelope = JSON.parse(String(output.mock.calls[0]![0]));
      expect(envelope).toMatchObject({
        schemaVersion: 1,
        ok: true,
        command: 'edit prepare',
        result: {
          operation: {
            kind: 'effect.addClip',
            effectId: 'monochrome',
            params: { threshold: 0.65, invert: 1 },
          },
        },
      });
      const path = join(profile, 'machine-plan.json');
      writeFileSync(path, JSON.stringify(envelope));
      output.mockClear();
      expect(
        await runCli([
          'edit',
          'apply',
          '--input',
          path,
          '--apply',
          '--project',
          projectId,
          '--format',
          'json',
        ]),
      ).toBe(0);
      output.mockClear();
      expect(
        await runCli([
          'edit',
          'appearance-keyframes',
          ...target,
          '--property',
          'curves.rgb',
          '--project',
          projectId,
          '--format',
          'json',
        ]),
      ).toBe(0);
      expect(JSON.parse(String(output.mock.calls[0]![0]))).toMatchObject({
        ok: true,
        command: 'edit appearance-keyframes',
        result: { keyTimesUs: [] },
      });
    } finally {
      output.mockRestore();
    }
  });

  it('routes exact JSON arguments through a simulated Studio review/apply session and reads both keyframe domains', async () => {
    seedEffect();
    const input = new PassThrough() as PassThrough & { isTTY?: boolean };
    const chunks: string[] = [];
    const output = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(String(chunk));
        callback();
      },
    }) as Writable & { isTTY?: boolean; columns?: number };
    input.isTTY = true;
    output.isTTY = true;
    output.columns = 80;
    const lines = [
      'edit effect.setClipParam --clip picture --track visual-main --effect-instance existing-effect --param contrast --param-value 0.7',
      'apply',
      'apply',
      'edit color.setClipGrade --clip picture --track visual-main --curves ' +
        "'" +
        JSON.stringify({ rgb: curvePoints }) +
        "'",
      'apply',
      'apply',
      'edit color.setClipKeyframe --clip picture --track visual-main --property adjust.exposure --at 0.5 --param-value 1.5',
      'apply',
      'apply',
      'appearance-keyframes picture visual-main adjust.exposure',
      'edit effect.setClipKeyframe --clip picture --track visual-main --effect-instance existing-effect --param brightness --at 3 --param-value 0.8',
      'apply',
      'apply',
      'appearance-keyframes picture visual-main existing-effect brightness',
      'quit',
    ];
    input.end(lines.join('\n') + '\n');
    expect(
      await handleStudioCommand(
        [],
        {
          project: projectId,
          sqlitePath: join(profile, 'appearance.sqlite3'),
          json: false,
          apply: false,
          oauth: false,
        } as CliFlags,
        parseStudioEditArguments,
        { input, output },
      ),
    ).toBe(0);
    const text = chunks.join('');
    writeFileSync(join(profile, 'simulated-studio-transcript.txt'), text);
    expect(text).not.toContain('Could not prepare');
    expect(text).toContain('Saved appearance keys');
    expect(text).toContain('clip-local');
    expect(text).toContain('composition');
    const saved = store.readHead(projectId)!.bundle.visual;
    expect(saved.visualObjects[objectId]!.effects![0]!.params.contrast).toBe(0.7);
    expect(saved.clipColorGrades!.picture!.curves!.rgb).toEqual(curvePoints);
    const binding = colorPropertyBinding('clip', 'adjust.exposure', 'picture');
    expect(saved.propertyAnimations![canonicalBindingKey(binding)]!.value).toMatchObject({
      kind: 'scalar',
      curve: { keyframes: [{ timeUs: 500_000, value: 1.5, interpolation: 'linear' }] },
    });
  });

  it('refuses locks and stale plans without a write', async () => {
    const plan = await prepare([
      'effect.addClip',
      ...target,
      '--effect',
      'sepia',
      '--params',
      '{"amount":0.6}',
    ]);
    const head = store.readHead(projectId)!;
    seed({
      ...head.bundle,
      timeline: {
        ...head.bundle.timeline,
        compositions: {
          root: { ...head.bundle.timeline.compositions.root!, name: 'Concurrent edit' },
        },
      },
    });
    const stable = store.readHead(projectId);
    expect((await invoke(['edit', 'apply', plan.path, '--apply'])).code).not.toBe(0);
    expect(store.readHead(projectId)).toEqual(stable);
    const current = stable!.bundle;
    seed({
      ...current,
      timeline: {
        ...current.timeline,
        compositions: {
          root: {
            ...current.timeline.compositions.root!,
            tracks: current.timeline.compositions.root!.tracks.map((track) => ({
              ...track,
              locked: true,
            })),
          },
        },
      },
    });
    const locked = store.readHead(projectId);
    for (const args of [
      ['effect.addClip', ...target, '--effect', 'sepia'],
      ['color.setClipGrade', ...target, '--curves', JSON.stringify({ rgb: curvePoints })],
      [
        'color.setClipKeyframe',
        ...target,
        '--property',
        'adjust.exposure',
        '--at',
        '1',
        '--param-value',
        '1',
      ],
    ])
      expect((await invoke(['edit', 'prepare', ...args])).value.code).toBe('EDIT_TRACK_LOCKED');
    expect(store.readHead(projectId)).toEqual(locked);
  });
  function seedNonMedia(kind: 'shape' | 'text') {
    const bundle = store.readHead(projectId)!.bundle;
    const visual = bundle.visual;
    const object = visual.visualObjects[objectId]!;
    seed({
      ...bundle,
      timeline: {
        ...bundle.timeline,
        compositions: {
          root: {
            ...bundle.timeline.compositions.root!,
            tracks: bundle.timeline.compositions.root!.tracks.map((track) => ({
              ...track,
              clips: [],
            })),
          },
        },
      },
      visual: {
        ...visual,
        visualObjects: {
          [objectId]: {
            ...object,
            kind,
            ...(kind === 'shape' ? { shape: 'rectangle' as const } : { text: 'A real title' }),
          },
        },
        compositions: {
          root: {
            ...visual.compositions.root!,
            tracks: visual.compositions.root!.tracks.map((track) => ({ ...track, clips: [] })),
          },
        },
        pluginData: {},
        universalTimeline: {
          schemaVersion: 1,
          items: visual.universalTimeline!.items.map((item) => ({
            ...item,
            elementKind: kind,
            source: { kind: 'object' as const, id: objectId },
          })),
        },
      },
    });
  }
  const objectTarget = ['--object', objectId, '--composition', 'root'];
  it.each(['shape', 'text'] as const)(
    'authors, reorders, toggles and removes %s effects through reviewed plans and exact Undo',
    async (kind) => {
      seedNonMedia(kind);
      const before = store.readHead(projectId)!.bundle;
      const trial = await prepare([
        'effect.addObject',
        ...objectTarget,
        '--effect',
        'brightness-contrast',
        '--params',
        '{"brightness":0.2,"contrast":0.3}',
      ]);
      await apply(trial.path);
      await undo(trial.path, before);
      const add = await prepare([
        'effect.addObject',
        ...objectTarget,
        '--effect',
        'brightness-contrast',
        '--params',
        '{"brightness":0.2,"contrast":0.3}',
      ]);
      await apply(add.path);
      const instance =
        store.readHead(projectId)!.bundle.visual.visualObjects[objectId]!.effects![0]!.id;
      const selected = [...objectTarget, '--effect-instance', instance];
      const update = await prepare([
        'effect.setObjectParam',
        ...selected,
        '--param',
        'contrast',
        '--param-value',
        '0.7',
      ]);
      const old = store.readHead(projectId)!.bundle;
      await apply(update.path);
      expect(
        store.readHead(projectId)!.bundle.visual.visualObjects[objectId]!.effects![0]!.params,
      ).toEqual({ brightness: 0.2, contrast: 0.7 });
      await undo(update.path, old);
      const disable = await prepare(['effect.setObjectEnabled', ...selected, '--enabled', 'false']);
      await apply(disable.path);
      expect(
        store.readHead(projectId)!.bundle.visual.visualObjects[objectId]!.effects![0]!.enabled,
      ).toBe(false);
      await undo(disable.path, old);
      const second = await prepare([
        'effect.addObject',
        ...objectTarget,
        '--effect',
        'sepia',
        '--params',
        '{"amount":0.6}',
      ]);
      await apply(second.path);
      const two = store.readHead(projectId)!.bundle;
      const reorder = await prepare(['effect.reorderObject', ...selected, '--index', '1']);
      await apply(reorder.path);
      expect(
        store.readHead(projectId)!.bundle.visual.visualObjects[objectId]!.effects![1]!.id,
      ).toBe(instance);
      await undo(reorder.path, two);
      const removal = await prepare(['effect.removeObject', ...selected]);
      await apply(removal.path);
      expect(
        store.readHead(projectId)!.bundle.visual.visualObjects[objectId]!.effects ?? [],
      ).toEqual(
        two.visual.visualObjects[objectId]!.effects!.filter((effect) => effect.id !== instance),
      );
      await undo(removal.path, two);
    },
  );

  it('uses object composition-time keys, preserves animation ownership and enforces locks without blocking reads', async () => {
    seedNonMedia('shape');
    const add = await prepare([
      'effect.addObject',
      ...objectTarget,
      '--effect',
      'brightness-contrast',
    ]);
    await apply(add.path);
    const instance =
      store.readHead(projectId)!.bundle.visual.visualObjects[objectId]!.effects![0]!.id;
    const selected = [...objectTarget, '--effect-instance', instance, '--param', 'brightness'];
    for (const [at, value] of [
      ['2', '0.2'],
      ['4', '0.8'],
    ])
      await apply(
        (
          await prepare([
            'effect.setObjectKeyframe',
            ...selected,
            '--at',
            at!,
            '--param-value',
            value!,
          ])
        ).path,
      );
    const read = await invoke(['edit', 'appearance-keyframes', ...selected]);
    expect(read.value).toMatchObject({
      binding: { ownerKind: 'object-effect', ownerId: instance, timeDomain: 'composition' },
      keyTimesUs: [2_000_000, 4_000_000],
    });
    expect(sampleCurve(read.value.value.curve, 3_000_000)).toBeCloseTo(0.5);
    const stable = store.readHead(projectId)!;
    expect(
      (
        await invoke([
          'edit',
          'prepare',
          'effect.setObjectParam',
          ...selected,
          '--param-value',
          '0.1',
        ])
      ).value.code,
    ).toBe('EDIT_EFFECT_ANIMATED');
    expect(
      (
        await invoke([
          'edit',
          'prepare',
          'effect.removeObject',
          ...objectTarget,
          '--effect-instance',
          instance,
        ])
      ).value.code,
    ).toBe('EDIT_EFFECT_ANIMATED');
    expect(
      (
        await invoke([
          'edit',
          'prepare',
          'effect.setObjectKeyframe',
          ...selected,
          '--at',
          '1',
          '--param-value',
          '0.1',
        ])
      ).value.code,
    ).toBe('EDIT_APPEARANCE_KEYFRAME_TIME_INVALID');
    expect(store.readHead(projectId)).toEqual(stable);
    const remove = await prepare(['effect.removeObjectKeyframe', ...selected, '--at', '4']);
    await apply(remove.path);
    expect((await invoke(['edit', 'appearance-keyframes', ...selected])).value.keyTimesUs).toEqual([
      2_000_000,
    ]);
    await undo(remove.path, stable.bundle);
    const unlocked = store.readHead(projectId)!.bundle;
    const lockedBundle = structuredClone(unlocked);
    Object.assign(lockedBundle.visual.visualObjects[objectId]!, { locked: true });
    seed(lockedBundle);
    const locked = store.readHead(projectId)!;
    expect((await invoke(['edit', 'effects', ...objectTarget])).code).toBe(0);
    expect((await invoke(['edit', 'appearance-keyframes', ...selected])).code).toBe(0);
    expect(
      (
        await invoke([
          'edit',
          'prepare',
          'effect.setObjectKeyframe',
          ...selected,
          '--at',
          '3',
          '--param-value',
          '0.4',
        ])
      ).value.code,
    ).toBe('EDIT_TRACK_LOCKED');
    expect(store.readHead(projectId)).toEqual(locked);
  });

  it('converts legacy output Color exactly as Desktop and retains independent track locks through Undo', async () => {
    const bundle = store.readHead(projectId)!.bundle;
    seed({
      ...bundle,
      timeline: {
        ...bundle.timeline,
        compositions: {
          root: {
            ...bundle.timeline.compositions.root!,
            tracks: bundle.timeline.compositions.root!.tracks.map((track) => ({
              ...track,
              locked: true,
            })),
          },
        },
      },
      visual: {
        ...bundle.visual,
        colorGrade: { lift: 0.2, gamma: 1.4, gain: 1.2, saturation: 1.3, lutId: 'contrast' },
      },
    });
    const before = store.readHead(projectId)!.bundle;
    const plan = await prepare([
      'color.setOutputGrade',
      '--adjust',
      '{"exposure":1.2}',
      '--curves',
      JSON.stringify({ rgb: curvePoints }),
      '--hsl',
      '{"blue":{"hueShift":35,"luminance":0.2}}',
      '--lut',
      '{"builtIn":"warm-cinema","intensity":0.6}',
    ]);
    await apply(plan.path);
    const grade = store.readHead(projectId)!.bundle.visual.colorGrade;
    expect(grade).toMatchObject({
      version: 2,
      adjust: { exposure: 1.2, saturation: 1.3 },
      wheels: { lift: { master: 0.2 } },
      curves: { rgb: curvePoints },
      lut: { builtIn: 'warm-cinema', intensity: 0.6 },
    });
    if (grade === undefined || !('version' in grade) || grade.version !== 2)
      throw new Error('Expected V2');
    expect(grade.wheels!.gamma.master).toBeCloseTo(0.4);
    expect(grade.wheels!.gain.master).toBeCloseTo(0.2);
    expect(grade.hsl!.find((band) => band.id === 'blue')).toMatchObject({
      hueShift: 35,
      luminance: 0.2,
    });
    expect(store.readHead(projectId)!.bundle.timeline).toEqual(before.timeline);
    await undo(plan.path, before);
  });

  it.each([
    ['adjust.exposure', 1.5],
    ['wheels.gain.color', { r: 0.3, g: -0.2, b: 0.4 }],
    ['curves.rgb', curvePoints],
    ['hsl.blue.hueShift', 40],
    ['lut.reference', 'builtin:monochrome'],
  ] as const)(
    'authors real output Color channel %s, reads it and restores exact state',
    async (property, value) => {
      const before = store.readHead(projectId)!.bundle;
      const plan = await prepare([
        'color.setOutputKeyframe',
        '--property',
        property,
        '--at',
        '1.5',
        '--param-value',
        JSON.stringify(value),
      ]);
      await apply(plan.path);
      const read = await invoke([
        'edit',
        'appearance-keyframes',
        '--scope',
        'output',
        '--property',
        property,
      ]);
      expect(read.value).toMatchObject({
        binding: { ownerKind: 'color-output', ownerId: 'output', timeDomain: 'output' },
        keyTimesUs: [1_500_000],
      });
      const visual = store.readHead(projectId)!.bundle.visual;
      const grade = visual.colorGrade;
      if (grade === undefined || !('version' in grade) || grade.version !== 2)
        throw new Error('Missing output grade');
      const evaluated = evaluateColorGradeAtTime(
        grade,
        visual.propertyAnimations,
        { scope: 'output' },
        { compositionTimeUs: 1_500_000, outputTimeUs: 1_500_000 },
        { isLutReferenceAvailable: (reference) => reference?.builtIn !== undefined },
      );
      if (property === 'adjust.exposure') expect(evaluated.adjust!.exposure).toBe(1.5);
      if (property === 'wheels.gain.color')
        expect(evaluated.wheels!.gain).toMatchObject({ r: 0.3, g: -0.2, b: 0.4 });
      if (property === 'curves.rgb') expect(evaluated.curves!.rgb[128]!.y).toBeGreaterThan(0.79);
      if (property === 'hsl.blue.hueShift')
        expect(evaluated.hsl!.find((band) => band.id === 'blue')!.hueShift).toBe(40);
      if (property === 'lut.reference')
        expect(evaluated.lut).toMatchObject({ builtIn: 'monochrome', intensity: 1 });
      await undo(plan.path, before);
      const repeat = await prepare([
        'color.setOutputKeyframe',
        '--property',
        property,
        '--at',
        '1.5',
        '--param-value',
        JSON.stringify(value),
      ]);
      await apply(repeat.path);
      const keyed = store.readHead(projectId)!.bundle;
      const remove = await prepare([
        'color.removeOutputKeyframe',
        '--property',
        property,
        '--at',
        '1.5',
      ]);
      await apply(remove.path);
      expect(
        (
          await invoke([
            'edit',
            'appearance-keyframes',
            '--scope',
            'output',
            '--property',
            property,
          ])
        ).value.keyTimesUs,
      ).toEqual([]);
      await undo(remove.path, keyed);
    },
  );

  function registerLut(
    text = 'LUT_3D_SIZE 2\n0 0 0\n1 0 0\n0 1 0\n1 1 0\n0 0 1\n1 0 1\n0 1 1\n1 1 1\n',
  ) {
    const bytes = Buffer.from(text),
      sha256 = createHash('sha256').update(bytes).digest('hex');
    const directory = join(profile, 'media', 'originals');
    mkdirSync(directory, { recursive: true });
    const path = join(directory, sha256 + '.bin');
    writeFileSync(path, bytes);
    writeFileSync(join(profile, 'original-lut-evidence.cube'), bytes);
    const database = new DatabaseSync(join(profile, 'appearance.sqlite3'));
    try {
      database.exec(
        'CREATE TABLE IF NOT EXISTS local_assets (asset_id TEXT PRIMARY KEY, kind TEXT, sha256 TEXT, bytes INTEGER, stored_path TEXT)',
      );
      database
        .prepare('INSERT INTO local_assets VALUES (?, ?, ?, ?, ?)')
        .run('cube', 'lut', sha256, bytes.length, path);
    } finally {
      database.close();
    }
    const bundle = store.readHead(projectId)!.bundle;
    seed({
      ...bundle,
      visual: {
        ...bundle.visual,
        assets: {
          ...bundle.visual.assets,
          cube: { id: 'cube', kind: 'lut', displayName: 'Existing project.cube', sha256 },
        },
      },
    });
    return { path, bytes, sha256, patch: { assetId: 'cube', sha256, intensity: 0.65 } };
  }

  function seedLutGrade(scope: 'clip' | 'output', reference: ColorLutReference) {
    const bundle = store.readHead(projectId)!.bundle;
    const grade = { ...createIdentityColorGrade(), lut: reference };
    seed({
      ...bundle,
      visual:
        scope === 'clip'
          ? {
              ...bundle.visual,
              clipColorGrades: { ...bundle.visual.clipColorGrades, picture: grade },
            }
          : { ...bundle.visual, colorGrade: grade },
    });
  }

  it.each(['clip', 'output'] as const)(
    'rejects ambiguous inherited LUT identity in %s intensity-only writes without changing saved data',
    async (scope) => {
      const lut = registerLut();
      seedLutGrade(scope, { ...lut.patch, builtIn: 'none' });
      const stable = store.readHead(projectId);
      const selected = scope === 'clip' ? target : [];
      const gradeKind = scope === 'clip' ? 'color.setClipGrade' : 'color.setOutputGrade';
      const keyKind = scope === 'clip' ? 'color.setClipKeyframe' : 'color.setOutputKeyframe';
      for (const operation of [
        [gradeKind, ...selected, '--lut', JSON.stringify({ intensity: 0.35 })],
        [keyKind, ...selected, '--property', 'lut.intensity', '--at', '1', '--param-value', '0.35'],
      ]) {
        const result = await invoke(['edit', 'prepare', ...operation]);
        expect(result.value.code).toBe('EDIT_COLOR_LUT_INVALID');
        expect(store.readHead(projectId)).toEqual(stable);
        expect(readFileSync(lut.path)).toEqual(lut.bytes);
      }
    },
  );

  it.each(['clip', 'output'] as const)(
    'rechecks inherited custom LUT originals for %s intensity keys and preserves replay and Undo',
    async (scope) => {
      const lut = registerLut();
      seedLutGrade(scope, lut.patch);
      const before = store.readHead(projectId)!.bundle;
      const selected = scope === 'clip' ? target : [];
      const keyKind = scope === 'clip' ? 'color.setClipKeyframe' : 'color.setOutputKeyframe';
      const operation = [
        keyKind,
        ...selected,
        '--property',
        'lut.intensity',
        '--at',
        '1',
        '--param-value',
        '0.35',
      ];
      const plan = await prepare(operation);
      const stable = store.readHead(projectId);
      const changed = Buffer.from(lut.bytes);
      changed[0] = 35;
      writeFileSync(lut.path, changed);
      for (const command of [
        ['edit', 'prepare', ...operation],
        ['edit', 'apply', plan.path, '--apply'],
      ]) {
        const result = await invoke(command);
        expect(result.value.code).toBe('EDIT_COLOR_LUT_CHANGED');
        expect(store.readHead(projectId)).toEqual(stable);
        expect(readFileSync(lut.path)).toEqual(changed);
      }
      const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
      try {
        const code = await runCli([
          'edit',
          'apply',
          plan.path,
          '--dry-run',
          '--project',
          projectId,
          '--format',
          'json',
          '--non-interactive',
        ]);
        expect(code).not.toBe(0);
        expect(output).toHaveBeenCalledTimes(1);
        expect(JSON.parse(String(output.mock.calls[0]![0]))).toMatchObject({
          ok: false,
          error: { code: 'EDIT_COLOR_LUT_CHANGED' },
        });
      } finally {
        output.mockRestore();
      }
      expect(store.readHead(projectId)).toEqual(stable);
      expect(readFileSync(lut.path)).toEqual(changed);
      writeFileSync(lut.path, lut.bytes);
      const applied = await apply(plan.path);
      const keyed = store.readHead(projectId)!;
      const binding = colorPropertyBinding(
        scope,
        'lut.intensity',
        scope === 'clip' ? 'picture' : undefined,
      );
      expect(
        keyed.bundle.visual.propertyAnimations?.[canonicalBindingKey(binding)]?.value,
      ).toMatchObject({
        kind: 'scalar',
        curve: { keyframes: [{ timeUs: 1_000_000, value: 0.35 }] },
      });
      writeFileSync(lut.path, changed);
      expect(await apply(plan.path)).toEqual(applied);
      expect(store.readHead(projectId)).toEqual(keyed);
      await undo(plan.path, before);
      expect(readFileSync(lut.path)).toEqual(changed);
    },
  );

  it.each(['clip', 'output'] as const)(
    'rejects an integrity-valid malformed inherited custom LUT before %s intensity-key prepare',
    async (scope) => {
      const lut = registerLut('LUT_3D_SIZE 2\n0 0 0\n');
      seedLutGrade(scope, lut.patch);
      const stable = store.readHead(projectId);
      const selected = scope === 'clip' ? target : [];
      const keyKind = scope === 'clip' ? 'color.setClipKeyframe' : 'color.setOutputKeyframe';
      const result = await invoke([
        'edit',
        'prepare',
        keyKind,
        ...selected,
        '--property',
        'lut.intensity',
        '--at',
        '1',
        '--param-value',
        '0.35',
      ]);
      expect(result.value.code).toBe('EDIT_COLOR_LUT_INVALID');
      expect(store.readHead(projectId)).toEqual(stable);
      expect(readFileSync(lut.path)).toEqual(lut.bytes);
    },
  );

  it.each([
    {
      name: 'invalid LUT argument',
      code: 'EDIT_APPEARANCE_ARGUMENT_INVALID',
      operation: ['color.setOutputGrade', '--lut', JSON.stringify({ builtIn: 'invented' })],
    },
    {
      name: 'missing LUT',
      code: 'EDIT_COLOR_LUT_UNAVAILABLE',
      operation: [
        'color.setOutputGrade',
        '--lut',
        JSON.stringify({ assetId: 'missing', sha256: 'a'.repeat(64) }),
      ],
    },
    {
      name: 'unknown Color channel',
      code: 'EDIT_APPEARANCE_ARGUMENT_INVALID',
      operation: [
        'color.setOutputKeyframe',
        '--property',
        'unknown.channel',
        '--at',
        '1',
        '--param-value',
        '1',
      ],
    },
    {
      name: 'unbounded Color value',
      code: 'EDIT_APPEARANCE_PARAMETER_INVALID',
      operation: [
        'color.setOutputKeyframe',
        '--property',
        'adjust.exposure',
        '--at',
        '1',
        '--param-value',
        '100',
      ],
    },
  ])(
    'keeps the typed $name refusal in the actual machine envelope without writes',
    async ({ operation, code }) => {
      const stable = store.readHead(projectId);
      const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
      try {
        expect(
          await runCli([
            'edit',
            'prepare',
            ...operation,
            '--project',
            projectId,
            '--format',
            'json',
            '--non-interactive',
          ]),
        ).toBe(2);
        expect(output).toHaveBeenCalledTimes(1);
        const envelope = JSON.parse(String(output.mock.calls[0]![0]));
        expect(envelope).toMatchObject({ schemaVersion: 1, ok: false, error: { code } });
        expect(JSON.stringify(envelope)).not.toContain(profile);
        expect(store.readHead(projectId)).toEqual(stable);
      } finally {
        output.mockRestore();
      }
    },
  );

  it.each(['clip', 'output'] as const)(
    'rechecks held custom LUT references for %s intensity authoring without altering saved data',
    async (scope) => {
      const lut = registerLut();
      const bundle = store.readHead(projectId)!.bundle;
      const binding = colorPropertyBinding(
        scope,
        'lut.reference',
        scope === 'clip' ? 'picture' : undefined,
      );
      seed({
        ...bundle,
        visual: {
          ...bundle.visual,
          propertyAnimations: {
            ...bundle.visual.propertyAnimations,
            [canonicalBindingKey(binding)]: {
              binding,
              value: {
                kind: 'string',
                keys: [
                  { timeUs: 0, value: 'builtin:none' },
                  { timeUs: 1_000_000, value: 'asset:cube:' + lut.sha256 },
                  { timeUs: 2_000_000, value: 'asset:cube:' + lut.sha256 },
                ],
              },
            },
          },
        },
      });
      const selected = scope === 'clip' ? target : [];
      const gradeKind = scope === 'clip' ? 'color.setClipGrade' : 'color.setOutputGrade';
      const keyKind = scope === 'clip' ? 'color.setClipKeyframe' : 'color.setOutputKeyframe';
      const keyOperation = [
        keyKind,
        ...selected,
        '--property',
        'lut.intensity',
        '--at',
        '1',
        '--param-value',
        '0.35',
      ];
      const before = store.readHead(projectId)!.bundle;
      const key = await prepare(keyOperation);
      await apply(key.path);
      await undo(key.path, before);
      const stable = store.readHead(projectId);
      const changed = Buffer.from(lut.bytes);
      changed[0] = 35;
      writeFileSync(lut.path, changed);
      for (const operation of [
        [gradeKind, ...selected, '--lut', JSON.stringify({ intensity: 0.35 })],
        keyOperation,
      ]) {
        const result = await invoke(['edit', 'prepare', ...operation]);
        expect(result.value.code).toBe('EDIT_COLOR_LUT_CHANGED');
        expect(store.readHead(projectId)).toEqual(stable);
        expect(readFileSync(lut.path)).toEqual(changed);
      }
    },
  );

  it.each(['clip', 'output'] as const)(
    'authors a verified existing custom LUT in %s static and hold-key routes',
    async (scope) => {
      const lut = registerLut(),
        before = store.readHead(projectId)!.bundle;
      const gradeKind = scope === 'clip' ? 'color.setClipGrade' : 'color.setOutputGrade';
      const keyKind = scope === 'clip' ? 'color.setClipKeyframe' : 'color.setOutputKeyframe';
      const selected = scope === 'clip' ? target : [];
      const plan = await prepare([gradeKind, ...selected, '--lut', JSON.stringify(lut.patch)]);
      await apply(plan.path);
      await undo(plan.path, before);
      const repeat = await prepare([gradeKind, ...selected, '--lut', JSON.stringify(lut.patch)]);
      await apply(repeat.path);
      const staticState = store.readHead(projectId)!.bundle;
      const key = await prepare([
        keyKind,
        ...selected,
        '--property',
        'lut.reference',
        '--at',
        '1',
        '--param-value',
        JSON.stringify('asset:cube:' + lut.sha256),
      ]);
      await apply(key.path);
      const read = await invoke([
        'edit',
        'appearance-keyframes',
        ...(scope === 'clip' ? target : ['--scope', 'output']),
        '--property',
        'lut.reference',
      ]);
      expect(read.value.value).toMatchObject({
        kind: 'string',
        keys: [{ timeUs: 1_000_000, value: 'asset:cube:' + lut.sha256 }],
      });
      expect(readFileSync(lut.path)).toEqual(lut.bytes);
      await undo(key.path, staticState);
    },
  );

  it('rechecks LUT originals before commit and refuses invalid syntax or unavailable identity without writes', async () => {
    const lut = registerLut();
    const plan = await prepare(['color.setOutputGrade', '--lut', JSON.stringify(lut.patch)]);
    const stable = store.readHead(projectId);
    const changed = Buffer.from(lut.bytes);
    changed[changed.length - 3] = 48;
    writeFileSync(lut.path, changed);
    const result = await invoke(['edit', 'apply', plan.path, '--apply']);
    expect(result.value.code).toBe('EDIT_COLOR_LUT_CHANGED');
    expect(store.readHead(projectId)).toEqual(stable);
    for (const patch of [
      { builtIn: 'invented', intensity: 0.4 },
      { builtIn: 'none', assetId: 'cube', sha256: lut.sha256 },
      { assetId: 'missing', sha256: lut.sha256 },
      { builtIn: 'none', intensity: 2 },
    ]) {
      expect(
        (await invoke(['edit', 'prepare', 'color.setOutputGrade', '--lut', JSON.stringify(patch)]))
          .code,
      ).not.toBe(0);
      expect(store.readHead(projectId)).toEqual(stable);
    }
  });
  it('uses the shared parser to reject an integrity-valid but malformed cube before prepare', async () => {
    const lut = registerLut('LUT_3D_SIZE 2\n0 0 0\n'),
      stable = store.readHead(projectId);
    expect(
      (
        await invoke([
          'edit',
          'prepare',
          'color.setOutputGrade',
          '--lut',
          JSON.stringify(lut.patch),
        ])
      ).value.code,
    ).toBe('EDIT_COLOR_LUT_INVALID');
    expect(store.readHead(projectId)).toEqual(stable);
    expect(readFileSync(lut.path)).toEqual(lut.bytes);
  });

  it('creates and retargets a Desktop adjustment layer through saved CAS plans and exact Undo', async () => {
    const bundle = store.readHead(projectId)!.bundle;
    const source = bundle.timeline.compositions.root!.tracks[0]!;
    const other = {
      ...source,
      id: 'visual-other',
      order: 1,
      clips: [{ ...source.clips[0]!, id: 'other' }],
    };
    seed({
      ...bundle,
      timeline: {
        ...bundle.timeline,
        compositions: { root: { ...bundle.timeline.compositions.root!, tracks: [source, other] } },
      },
      visual: {
        ...bundle.visual,
        compositions: {
          root: {
            ...bundle.visual.compositions.root!,
            tracks: [
              bundle.visual.compositions.root!.tracks[0]!,
              { ...bundle.visual.compositions.root!.tracks[0]!, ...other },
            ],
          },
        },
        visualObjects: {
          ...bundle.visual.visualObjects,
          other: { ...bundle.visual.visualObjects[objectId]!, id: 'other' },
        },
        pluginData: {
          ...bundle.visual.pluginData,
          'joy.clipObjects': { picture: objectId, other: 'other' },
          'joy.timelineElementKinds': { picture: 'overlay', other: 'overlay' },
        },
        universalTimeline: {
          schemaVersion: 1,
          items: [
            ...bundle.visual.universalTimeline!.items,
            { ...bundle.visual.universalTimeline!.items[0]!, id: 'other', trackId: 'visual-other' },
          ],
        },
      },
    });
    const before = store.readHead(projectId)!.bundle;
    const trial = await prepare(['adjustment.addLayer', ...target, '--composition', 'root']);
    await apply(trial.path);
    await undo(trial.path, before);
    const layer = await prepare(['adjustment.addLayer', ...target, '--composition', 'root']);
    await apply(layer.path);
    const after = store.readHead(projectId)!.bundle;
    const routes = after.visual.pluginData['joy.effectLayerTargets'] as Record<string, string>;
    const layerId = Object.keys(routes)[0]!;
    expect(routes[layerId]).toBe('picture');
    const effects = (await invoke(['edit', 'effects', '--object', layerId])).value.effects;
    expect(effects.map((effect: { effectId: string }) => effect.effectId)).toEqual([
      'brightness-contrast',
      'hue-saturation',
      'vibrance',
    ]);
    const update = await prepare([
      'effect.setObjectParam',
      '--object',
      layerId,
      '--effect-instance',
      effects[0].id,
      '--param',
      'contrast',
      '--param-value',
      '0.4',
    ]);
    await apply(update.path);
    await undo(update.path, after);
    const retarget = await prepare([
      'adjustment.setTarget',
      '--object',
      layerId,
      '--clip',
      'other',
      '--track',
      'visual-other',
    ]);
    await apply(retarget.path);
    expect(store.readHead(projectId)!.bundle.visual.pluginData['joy.effectLayerTargets']).toEqual({
      [layerId]: 'other',
    });
    expect(store.readHead(projectId)!.bundle.timeline).toEqual(after.timeline);
    await undo(retarget.path, after);
  });

  it('refuses ambiguous scoped flags, unsupported controls, stale output plans and static writes to output keys', async () => {
    const before = store.readHead(projectId);
    for (const args of [
      ['color.setOutputGrade', '--clip', 'picture', '--adjust', '{"exposure":1}'],
      ['effect.addObject', ...objectTarget, '--effect', 'sepia', '--amount', '0.5'],
      ['adjustment.addLayer', ...target, '--start', '0'],
      [
        'color.setOutputKeyframe',
        '--property',
        'adjust.exposure',
        '--at',
        '6',
        '--param-value',
        '1',
      ],
    ])
      expect((await invoke(['edit', 'prepare', ...args])).code).not.toBe(0);
    expect(store.readHead(projectId)).toEqual(before);
    const stale = await prepare(['color.setOutputGrade', '--adjust', '{"exposure":0.5}']);
    const key = await prepare([
      'color.setOutputKeyframe',
      '--property',
      'adjust.exposure',
      '--at',
      '1',
      '--param-value',
      '1.5',
    ]);
    await apply(key.path);
    const keyed = store.readHead(projectId);
    expect((await invoke(['edit', 'apply', stale.path, '--apply'])).code).not.toBe(0);
    expect(
      (await invoke(['edit', 'prepare', 'color.setOutputGrade', '--adjust', '{"exposure":0.5}']))
        .value.code,
    ).toBe('EDIT_COLOR_GRADE_ANIMATED');
    expect(store.readHead(projectId)).toEqual(keyed);
  });

  it('runs object/output prepared descriptors through a simulated Studio session with exact JSON parsing', async () => {
    seedEffect();
    const input = new PassThrough() as PassThrough & { isTTY?: boolean };
    const chunks: string[] = [];
    const output = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(String(chunk));
        callback();
      },
    }) as Writable & { isTTY?: boolean; columns?: number };
    input.isTTY = true;
    output.isTTY = true;
    output.columns = 100;
    input.end(
      [
        'edit effect.setObjectParam --object ' +
          objectId +
          ' --composition root --effect-instance existing-effect --param contrast --param-value 0.75',
        'apply',
        'apply',
        'edit color.setOutputGrade --lut ' + "'" + '{"builtIn":"cool-fade","intensity":0.4}' + "'",
        'apply',
        'apply',
        'edit color.setOutputKeyframe --property lut.reference --at 1 --param-value ' +
          "'" +
          '"builtin:monochrome"' +
          "'",
        'apply',
        'apply',
        'appearance-keyframes output lut.reference',
        'effects --object ' + objectId,
        'appearance-keyframes --object ' + objectId + ' existing-effect contrast',
        'quit',
      ].join('\n') + '\n',
    );
    expect(
      await handleStudioCommand(
        [],
        {
          project: projectId,
          sqlitePath: join(profile, 'appearance.sqlite3'),
          json: false,
          apply: false,
          oauth: false,
        } as CliFlags,
        parseStudioEditArguments,
        { input, output },
      ),
    ).toBe(0);
    const transcript = chunks.join('');
    writeFileSync(join(profile, 'simulated-scoped-studio-transcript.txt'), transcript);
    expect(transcript).not.toContain('Could not prepare');
    expect(transcript).not.toContain('Could not inspect');
    expect(transcript).toContain('builtin:monochrome');
    expect(transcript).toContain('composition time');
    expect(
      store.readHead(projectId)!.bundle.visual.visualObjects[objectId]!.effects![0]!.params
        .contrast,
    ).toBe(0.75);
    expect(store.readHead(projectId)!.bundle.visual.colorGrade).toMatchObject({
      lut: { builtIn: 'cool-fade', intensity: 0.4 },
    });
  });
  it('exposes every scoped descriptor and accepts object composition through the actual machine envelope', async () => {
    const descriptors = createJoyEditorOperationDescriptor();
    for (const id of [
      'effect.addObject',
      'effect.setObjectParam',
      'effect.setObjectEnabled',
      'effect.reorderObject',
      'effect.removeObject',
      'effect.setObjectKeyframe',
      'effect.removeObjectKeyframe',
      'color.setOutputGrade',
      'color.setOutputKeyframe',
      'color.removeOutputKeyframe',
      'adjustment.addLayer',
      'adjustment.setTarget',
    ])
      expect(descriptors.nativeOnlyCli.some((operation) => operation.id === id)).toBe(true);
    seedNonMedia('shape');
    const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    try {
      expect(
        await runCli([
          'edit',
          'prepare',
          'effect.addObject',
          ...objectTarget,
          '--effect',
          'sepia',
          '--params',
          '{"amount":0.4}',
          '--project',
          projectId,
          '--format',
          'json',
        ]),
      ).toBe(0);
      const envelope = JSON.parse(String(output.mock.calls[0]![0]));
      expect(envelope).toMatchObject({
        ok: true,
        result: {
          operation: {
            kind: 'effect.addObject',
            objectId,
            compositionId: 'root',
            effectId: 'sepia',
            params: { amount: 0.4 },
          },
        },
      });
      const file = join(profile, 'scoped-machine-envelope.json');
      writeFileSync(file, JSON.stringify(envelope));
      output.mockClear();
      expect(
        await runCli([
          'edit',
          'apply',
          '--input',
          file,
          '--apply',
          '--project',
          projectId,
          '--format',
          'json',
        ]),
      ).toBe(0);
      output.mockClear();
      expect(
        await runCli([
          'edit',
          'effects',
          ...objectTarget,
          '--project',
          projectId,
          '--format',
          'json',
        ]),
      ).toBe(0);
      expect(JSON.parse(String(output.mock.calls[0]![0]))).toMatchObject({
        ok: true,
        result: {
          kind: 'object-effect-list',
          objectId,
          effects: [{ effectId: 'sepia', params: { amount: 0.4 } }],
        },
      });
    } finally {
      output.mockRestore();
    }
  });
  it.each(['legacy', 'canonical'] as const)(
    'preserves an existing %s object effect enabled animation',
    async (authority) => {
      seedEffect(
        authority === 'legacy'
          ? { enabled: { keyframes: [{ timeUs: 2_000_000, value: 1, interpolation: 'linear' }] } }
          : undefined,
      );
      if (authority === 'canonical') {
        const bundle = store.readHead(projectId)!.bundle;
        const binding: PropertyBindingV2 = {
          ownerKind: 'object-effect',
          ownerId: 'existing-effect',
          propertyId: 'enabled',
          timeDomain: 'composition',
        };
        seed({
          ...bundle,
          visual: {
            ...bundle.visual,
            propertyAnimations: {
              [canonicalBindingKey(binding)]: {
                binding,
                value: { kind: 'boolean', keys: [{ timeUs: 2_000_000, value: true }] },
              },
            },
          },
        });
      }
      const stable = store.readHead(projectId);
      expect(
        (
          await invoke([
            'edit',
            'prepare',
            'effect.setObjectEnabled',
            '--object',
            objectId,
            '--effect-instance',
            'existing-effect',
            '--enabled',
            'false',
          ])
        ).value.code,
      ).toBe('EDIT_EFFECT_ANIMATED');
      expect(store.readHead(projectId)).toEqual(stable);
    },
  );

  function trimAppearanceFixture(
    bundle: ProjectDocumentBundle,
    startUs: number,
    durationUs: number,
  ) {
    return {
      ...bundle,
      timeline: {
        ...bundle.timeline,
        compositions: {
          root: {
            ...bundle.timeline.compositions.root!,
            tracks: bundle.timeline.compositions.root!.tracks.map((track) => ({
              ...track,
              clips: track.clips.map((clip) =>
                clip.id === 'picture' ? { ...clip, startUs, durationUs } : clip,
              ),
            })),
          },
        },
      },
      visual: {
        ...bundle.visual,
        compositions: {
          root: {
            ...bundle.visual.compositions.root!,
            tracks: bundle.visual.compositions.root!.tracks.map((track) => ({
              ...track,
              clips: track.clips.map((clip) =>
                clip.id === 'picture' ? { ...clip, startUs, durationUs } : clip,
              ),
            })),
          },
        },
        universalTimeline: {
          ...bundle.visual.universalTimeline!,
          items: bundle.visual.universalTimeline!.items.map((item) =>
            item.id === 'picture' ? { ...item, startUs, durationUs } : item,
          ),
        },
      },
    };
  }

  it.each(['sticker', 'imported-still'] as const)(
    'Sol R3 accepts actual Desktop %s bindings for clip Color and effects with exact Undo',
    async (placement) => {
      const modulePath = '../../../editor-web/src/place-timeline-element.js';
      const { buildTimelineElementDocument, buildMediaPlacementDocument } = await import(
        modulePath
      );
      const bundle = store.readHead(projectId)!.bundle;
      const original = bundle.visual.visualObjects[objectId]!;
      const id = placement === 'sticker' ? 'sticker-source-saved' : objectId;
      const planned = {
        compositionId: 'root',
        trackId: 'visual-main',
        clip: bundle.timeline.compositions.root!.tracks[0]!.clips[0]!,
      };
      const baseProject = {
        ...bundle.visual,
        visualObjects: {},
        pluginData: {},
        universalTimeline: { schemaVersion: 1, items: [] },
      };
      const visual =
        placement === 'sticker'
          ? buildTimelineElementDocument({
              baseProject,
              clipId: 'picture',
              planned,
              elementKind: 'image',
              source: { kind: 'object', id },
              visualObject: { ...original, id },
            })
          : buildMediaPlacementDocument({
              baseProject,
              asset: bundle.visual.assets.source!,
              clipId: 'picture',
              planned,
            });
      seed({ ...bundle, visual });
      const before = store.readHead(projectId)!.bundle;
      expect(before.visual.universalTimeline!.items[0]!.source).toEqual({
        kind: 'object',
        id,
      });
      for (const operation of [
        ['color.setClipGrade', ...target, '--adjust', '{"exposure":0.5}'],
        [
          'color.setClipKeyframe',
          ...target,
          '--property',
          'adjust.exposure',
          '--at',
          '1',
          '--param-value',
          '0.5',
        ],
        ['effect.addClip', ...target, '--effect', 'sepia', '--amount', '0.6'],
      ]) {
        const plan = await prepare(operation);
        await apply(plan.path);
        if (operation[0] === 'effect.addClip')
          expect(
            store.readHead(projectId)!.bundle.visual.visualObjects[id]!.effects![0],
          ).toMatchObject({
            effectId: 'sepia',
            params: { amount: 0.6 },
          });
        await undo(plan.path, before);
      }
      const add = await prepare(['effect.addClip', ...target, '--effect', 'brightness-contrast']);
      await apply(add.path);
      const added = store.readHead(projectId)!.bundle;
      const effect = added.visual.visualObjects[id]!.effects![0]!;
      const key = await prepare([
        'effect.setClipKeyframe',
        ...target,
        '--effect-instance',
        effect.id,
        '--param',
        'brightness',
        '--at',
        '3',
        '--param-value',
        '0.7',
      ]);
      await apply(key.path);
      await undo(key.path, added);
    },
  );

  it.each(['clip', 'object'] as const)(
    'Sol R3 seeds missing numeric effect parameters so %s keys reach the renderer',
    async (scope) => {
      seedEffect();
      const seeded = store.readHead(projectId)!.bundle;
      const owner = seeded.visual.visualObjects[objectId]!;
      seed({
        ...seeded,
        visual: {
          ...seeded.visual,
          visualObjects: {
            ...seeded.visual.visualObjects,
            [objectId]: {
              ...owner,
              effects: [{ ...owner.effects![0]!, params: { contrast: 0.3 } }],
            },
          },
        },
      });
      const before = store.readHead(projectId)!.bundle;
      const key = await prepare([
        scope === 'clip' ? 'effect.setClipKeyframe' : 'effect.setObjectKeyframe',
        ...(scope === 'clip' ? target : ['--object', objectId]),
        '--effect-instance',
        'existing-effect',
        '--param',
        'brightness',
        '--at',
        '3',
        '--param-value',
        '0.7',
      ]);
      await apply(key.path);
      const visual = store.readHead(projectId)!.bundle.visual;
      const effect = visual.visualObjects[objectId]!.effects![0]!;
      const rendererPath = '../../../../packages/visual-object-renderer/src/index.js';
      const { sampleEffectParams } = await import(rendererPath);
      expect(sampleEffectParams(effect, 3_000_000, visual.propertyAnimations)).toMatchObject({
        brightness: 0.7,
        contrast: 0.3,
      });
      expect(effect.params).toEqual({ contrast: 0.3, brightness: 0 });
      await undo(key.path, before);
    },
  );

  it.each(['effect.setObjectEnabled', 'effect.reorderObject', 'effect.removeObject'] as const)(
    'Sol R3 preserves Desktop Glow legacy parameters during %s',
    async (kind) => {
      const modulePath = '../../../editor-web/src/adjustment-layer.js';
      const commandsPath = '../../../../packages/commands/src/index.js';
      const { buildTreatmentLayerInsertion } = await import(modulePath);
      const { applyTransaction } = await import(commandsPath);
      const bundle = store.readHead(projectId)!.bundle;
      const inserted = buildTreatmentLayerInsertion({
        timeline: bundle.timeline,
        project: bundle.visual,
        targetClipId: 'picture',
        token: 'sol-r3',
        kind: 'effect',
      });
      const timeline = applyTransaction(bundle.timeline, inserted.timeline).project;
      const added = inserted.project.visualObjects[inserted.objectId];
      const visual = {
        ...inserted.project,
        visualObjects: {
          ...inserted.project.visualObjects,
          [inserted.objectId]: {
            ...added,
            effects: [
              ...added.effects,
              {
                id: 'second-treatment-effect',
                effectId: 'sepia',
                enabled: true,
                params: { amount: 0.4 },
              },
            ],
          },
        },
      };
      seed({ ...bundle, timeline, visual });
      const before = store.readHead(projectId)!.bundle;
      const glow = before.visual.visualObjects[inserted.objectId]!.effects![0]!;
      expect(glow.params).toEqual({ strength: 0.25, radius: 8 });
      const plan = await prepare([
        kind,
        '--object',
        inserted.objectId,
        '--effect-instance',
        glow.id,
        ...(kind === 'effect.setObjectEnabled'
          ? ['--enabled', 'false']
          : kind === 'effect.reorderObject'
            ? ['--index', '1']
            : []),
      ]);
      await apply(plan.path);
      if (kind !== 'effect.removeObject') {
        const saved = store
          .readHead(projectId)!
          .bundle.visual.visualObjects[inserted.objectId]!.effects!.find(
            (effect) => effect.id === glow.id,
          )!;
        expect(saved.params).toEqual(glow.params);
      }
      await undo(plan.path, before);
    },
  );

  it('Sol R3 refuses a null media controller without the renderer mapping', async () => {
    const bundle = store.readHead(projectId)!.bundle;
    seed({
      ...bundle,
      visual: {
        ...bundle.visual,
        assets: { source: { ...bundle.visual.assets.source!, kind: 'video' } },
        visualObjects: { [objectId]: { ...bundle.visual.visualObjects[objectId]!, kind: 'null' } },
        pluginData: {},
        universalTimeline: {
          ...bundle.visual.universalTimeline!,
          items: bundle.visual.universalTimeline!.items.map((item) => ({
            ...item,
            elementKind: 'controller',
            source: { kind: 'controller', id: objectId },
          })),
        },
      },
    });
    const stable = store.readHead(projectId);
    const result = await invoke([
      'edit',
      'prepare',
      'effect.addObject',
      '--object',
      objectId,
      '--effect',
      'sepia',
      '--params',
      '{"amount":0.5}',
    ]);
    expect(result.code).toBe(2);
    expect(result.value.code).toBe('EDIT_APPEARANCE_SCOPE_MISMATCH');
    expect(store.readHead(projectId)).toEqual(stable);
  });

  it.each(['missing', 'dangling'] as const)(
    'Sol R3 refuses effect authoring on an adjustment controller with a %s parent',
    async (parent) => {
      const add = await prepare(['adjustment.addLayer', ...target]);
      await apply(add.path);
      const bundle = store.readHead(projectId)!.bundle;
      const targets = bundle.visual.pluginData['joy.effectLayerTargets'] as Record<string, string>;
      const id = Object.keys(targets)[0]!;
      seed({
        ...bundle,
        visual: {
          ...bundle.visual,
          pluginData: {
            ...bundle.visual.pluginData,
            'joy.effectLayerTargets': parent === 'missing' ? {} : { [id]: 'missing-parent' },
          },
        },
      });
      const stable = store.readHead(projectId);
      const result = await invoke([
        'edit',
        'prepare',
        'effect.addObject',
        '--object',
        id,
        '--effect',
        'sepia',
        '--params',
        '{"amount":0.5}',
      ]);
      expect(result.code).toBe(2);
      expect(result.value.code).toBe('EDIT_APPEARANCE_SCOPE_MISMATCH');
      expect(store.readHead(projectId)).toEqual(stable);
    },
  );

  it('Sol R3 enforces object locks through every clip effect mutation while keeping reads available', async () => {
    seedEffect();
    const bundle = store.readHead(projectId)!.bundle;
    seed({
      ...bundle,
      visual: {
        ...bundle.visual,
        visualObjects: {
          ...bundle.visual.visualObjects,
          [objectId]: Object.assign({}, bundle.visual.visualObjects[objectId]!, { locked: true }),
        },
      },
    });
    const stable = store.readHead(projectId);
    expect((await invoke(['edit', 'effects', ...target])).code).toBe(0);
    for (const operation of [
      ['effect.addClip', ...target, '--effect', 'sepia', '--amount', '0.5'],
      ['effect.setClipParam', ...effectTarget, '--param', 'brightness', '--param-value', '0.4'],
      ['effect.setClipEnabled', ...effectTarget, '--enabled', 'false'],
      ['effect.removeClip', ...effectTarget],
      [
        'effect.setClipKeyframe',
        ...effectTarget,
        '--param',
        'brightness',
        '--at',
        '3',
        '--param-value',
        '0.7',
      ],
    ]) {
      const result = await invoke(['edit', 'prepare', ...operation]);
      expect(result.value.code).toBe('EDIT_TRACK_LOCKED');
      expect(store.readHead(projectId)).toEqual(stable);
    }
  });

  it('Sol R3 accepts Output Color keys in authored content beyond nominal root duration', async () => {
    const bundle = trimAppearanceFixture(store.readHead(projectId)!.bundle, 12_000_000, 3_000_000);
    seed({
      ...bundle,
      timeline: {
        ...bundle.timeline,
        compositions: {
          root: { ...bundle.timeline.compositions.root!, durationUs: 10_000_000 },
        },
      },
      visual: {
        ...bundle.visual,
        compositions: {
          root: { ...bundle.visual.compositions.root!, durationUs: 10_000_000 },
        },
      },
    });
    const before = store.readHead(projectId)!.bundle;
    const plan = await prepare([
      'color.setOutputKeyframe',
      '--property',
      'adjust.exposure',
      '--at',
      '12',
      '--param-value',
      '0.5',
    ]);
    await apply(plan.path);
    await undo(plan.path, before);
    expect(
      (
        await invoke([
          'edit',
          'prepare',
          'color.setOutputKeyframe',
          '--property',
          'adjust.exposure',
          '--at',
          '16',
          '--param-value',
          '0.5',
        ])
      ).code,
    ).toBe(2);
  });

  it.each(['clip-effect', 'object-effect', 'clip-color', 'output-color'] as const)(
    'Sol R3 removes an existing %s key outside its current trimmed range and undoes exactly',
    async (scope) => {
      seedEffect();
      const effect = scope.endsWith('effect');
      const clip = scope === 'clip-effect' || scope === 'clip-color';
      const selected = effect
        ? [
            ...(clip ? target : ['--object', objectId]),
            '--effect-instance',
            'existing-effect',
            '--param',
            'brightness',
          ]
        : [...(clip ? target : []), '--property', 'adjust.exposure'];
      const prefix = effect ? (clip ? 'effect.' : 'effect.') : 'color.';
      const owner =
        scope === 'object-effect' ? 'Object' : scope === 'output-color' ? 'Output' : 'Clip';
      const at = scope === 'clip-color' ? '2.5' : '4';
      const added = await prepare([
        prefix + 'set' + owner + 'Keyframe',
        ...selected,
        '--at',
        at,
        '--param-value',
        '0.7',
      ]);
      await apply(added.path);
      let trimmed = trimAppearanceFixture(store.readHead(projectId)!.bundle, 2_000_000, 1_000_000);
      if (scope === 'output-color')
        trimmed = {
          ...trimmed,
          timeline: {
            ...trimmed.timeline,
            compositions: {
              root: { ...trimmed.timeline.compositions.root!, durationUs: 3_000_000 },
            },
          },
          visual: {
            ...trimmed.visual,
            compositions: {
              root: { ...trimmed.visual.compositions.root!, durationUs: 3_000_000 },
            },
          },
        };
      seed(trimmed);
      const before = store.readHead(projectId)!.bundle;
      const remove = await prepare([
        prefix + 'remove' + owner + 'Keyframe',
        ...selected,
        '--at',
        at,
      ]);
      await apply(remove.path);
      await undo(remove.path, before);
    },
  );

  function durableAppearanceState() {
    const database = new DatabaseSync(join(profile, 'appearance.sqlite3'), { readOnly: true });
    try {
      return {
        head: store.readHead(projectId),
        receipts: database
          .prepare('SELECT * FROM project_head_receipts ORDER BY request_key_digest')
          .all(),
        undo: database.prepare('SELECT * FROM project_head_undo').all(),
      };
    } finally {
      database.close();
    }
  }
  it.each([
    ['color.setClipGrade', ...target, '--adjust', '{"exposure":0.5}'],
    [
      'effect.setClipKeyframe',
      ...effectTarget,
      '--param',
      'brightness',
      '--at',
      '3',
      '--param-value',
      '0.7',
    ],
  ])(
    'Sol R3 rejects conflicting composition on %s through the actual machine envelope',
    async (...operation) => {
      seedEffect();
      const stable = durableAppearanceState();
      const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
      try {
        expect(
          await runCli([
            'edit',
            'prepare',
            ...operation,
            '--composition',
            'other',
            '--project',
            projectId,
            '--format',
            'json',
            '--non-interactive',
          ]),
        ).toBe(2);
        expect(output).toHaveBeenCalledTimes(1);
        expect(JSON.parse(String(output.mock.calls[0]![0]))).toMatchObject({
          schemaVersion: 1,
          ok: false,
          error: { code: 'EDIT_APPEARANCE_ARGUMENT_INVALID' },
        });
      } finally {
        output.mockRestore();
      }
      expect(durableAppearanceState()).toEqual(stable);
    },
  );

  it('Sol R3 rejects unsupported target and opposite-family controls across every clip appearance route', async () => {
    seedEffect();
    const stable = durableAppearanceState();
    const operations = [
      ['effect.addClip', ...target, '--effect', 'sepia', '--amount', '0.5'],
      ['effect.removeClip', ...effectTarget],
      ['effect.reorderClip', ...effectTarget, '--index', '1'],
      ['effect.setClipEnabled', ...effectTarget, '--enabled', 'false'],
      ['effect.setClipAmount', ...effectTarget, '--amount', '0.6'],
      ['effect.setClipParam', ...effectTarget, '--param', 'brightness', '--param-value', '0.6'],
      [
        'effect.setClipKeyframe',
        ...effectTarget,
        '--param',
        'brightness',
        '--at',
        '3',
        '--param-value',
        '0.6',
      ],
      ['effect.removeClipKeyframe', ...effectTarget, '--param', 'brightness', '--at', '3'],
      ['color.setClipGrade', ...target, '--adjust', '{"exposure":0.5}'],
      [
        'color.setClipKeyframe',
        ...target,
        '--property',
        'adjust.exposure',
        '--at',
        '1',
        '--param-value',
        '0.5',
      ],
      ['color.removeClipKeyframe', ...target, '--property', 'adjust.exposure', '--at', '1'],
    ];
    for (const operation of operations) {
      for (const ignored of [
        ['--object', 'other-object'],
        ['--scope', 'output'],
        ['--composition', 'root'],
        ...(operation[0]!.startsWith('effect.')
          ? [['--property', 'adjust.exposure']]
          : [['--effect-instance', 'unrelated-effect']]),
      ]) {
        const result = await invoke(['edit', 'prepare', ...operation, ...ignored]);
        expect(result, operation.join(' ') + ' ' + ignored.join(' ')).toMatchObject({
          code: 2,
          value: { code: 'EDIT_APPEARANCE_ARGUMENT_INVALID' },
        });
        expect(durableAppearanceState()).toEqual(stable);
      }
    }
    // Studio's descriptor-derived parser already rejects these ambiguous scopes.
    expect(() =>
      parseStudioEditArguments(
        ['color.setClipGrade', ...target, '--adjust', '{"exposure":0.5}', '--composition', 'other'],
        ['clip', 'track', 'adjust'],
      ),
    ).toThrow();
  });

  it('Sol R4 accepts clip appearance after the actual Desktop sticker start-trim update', async () => {
    const placementPath = '../../../editor-web/src/place-timeline-element.js';
    const universalPath = '../../../editor-web/src/universal-placement.js';
    const commandsPath = '../../../../packages/commands/src/index.js';
    const { buildTimelineElementDocument } = await import(placementPath);
    const { updateUniversalTimelineForTransaction } = await import(universalPath);
    const { applyTransaction } = await import(commandsPath);
    const base = store.readHead(projectId)!.bundle;
    const clip = base.timeline.compositions.root!.tracks[0]!.clips[0]!;
    const visual = buildTimelineElementDocument({
      baseProject: {
        ...base.visual,
        visualObjects: {},
        pluginData: {},
        compositions: { root: { ...base.visual.compositions.root!, tracks: [] } },
        universalTimeline: { schemaVersion: 1, items: [] },
      },
      clipId: 'picture',
      planned: { compositionId: 'root', trackId: 'visual-main', clip },
      elementKind: 'image',
      source: { kind: 'object', id: objectId },
      visualObject: base.visual.visualObjects[objectId]!,
    });
    const transaction = {
      label: 'Trim Desktop sticker start',
      commands: [
        {
          type: 'timeline.trimClipStart',
          payload: {
            compositionId: 'root',
            trackId: 'visual-main',
            clipId: 'picture',
            newStartUs: 3_000_000,
          },
        },
      ],
    };
    const timeline = applyTransaction(base.timeline, transaction).project;
    seed({
      ...base,
      timeline,
      visual: updateUniversalTimelineForTransaction(visual, transaction, base.timeline),
    });
    const before = store.readHead(projectId)!.bundle;
    expect(before.timeline.compositions.root!.tracks[0]!.clips[0]).toMatchObject({
      sourceInUs: 1_000_000,
    });
    expect(before.visual.universalTimeline!.items[0]!.sourceInUs).toBeUndefined();
    for (const operation of [
      ['color.setClipGrade', ...target, '--adjust', '{"exposure":0.5}'],
      [
        'color.setClipKeyframe',
        ...target,
        '--property',
        'adjust.exposure',
        '--at',
        '1',
        '--param-value',
        '0.5',
      ],
      ['effect.addClip', ...target, '--effect', 'sepia', '--amount', '0.6'],
    ]) {
      const plan = await prepare(operation);
      await apply(plan.path);
      await undo(plan.path, before);
    }
  });

  it('Sol R4 excludes a controller-only tail from new Output Color keys', async () => {
    const content = trimAppearanceFixture(store.readHead(projectId)!.bundle, 0, 10_000_000);
    seed({
      ...content,
      timeline: {
        ...content.timeline,
        compositions: { root: { ...content.timeline.compositions.root!, durationUs: 10_000_000 } },
      },
      visual: {
        ...content.visual,
        compositions: { root: { ...content.visual.compositions.root!, durationUs: 10_000_000 } },
      },
    });
    const layer = await prepare(['adjustment.addLayer', ...target]);
    await apply(layer.path);
    const bundle = store.readHead(projectId)!.bundle;
    const extend = <T extends { readonly id: string; readonly durationUs: number }>(clip: T): T =>
      clip.id.startsWith('adjust-') ? { ...clip, durationUs: 20_000_000 } : clip;
    seed({
      ...bundle,
      timeline: {
        ...bundle.timeline,
        compositions: {
          root: {
            ...bundle.timeline.compositions.root!,
            tracks: bundle.timeline.compositions.root!.tracks.map((track) => ({
              ...track,
              clips: track.clips.map(extend),
            })),
          },
        },
      },
      visual: {
        ...bundle.visual,
        compositions: {
          root: {
            ...bundle.visual.compositions.root!,
            tracks: bundle.visual.compositions.root!.tracks.map((track) => ({
              ...track,
              clips: track.clips.map(extend),
            })),
          },
        },
        universalTimeline: {
          ...bundle.visual.universalTimeline!,
          items: bundle.visual.universalTimeline!.items.map(extend),
        },
      },
    });
    const stable = durableAppearanceState();
    const refusal = await invoke([
      'edit',
      'prepare',
      'color.setOutputKeyframe',
      '--property',
      'adjust.exposure',
      '--at',
      '15',
      '--param-value',
      '0.5',
    ]);
    expect(refusal).toMatchObject({
      code: 2,
      value: { code: 'EDIT_APPEARANCE_KEYFRAME_TIME_INVALID' },
    });
    expect(durableAppearanceState()).toEqual(stable);
    const valid = await prepare([
      'color.setOutputKeyframe',
      '--property',
      'adjust.exposure',
      '--at',
      '9',
      '--param-value',
      '0.5',
    ]);
    await apply(valid.path);
    await undo(valid.path, stable.head!.bundle);
  });

  it.each([
    ['--asset', 'other'],
    ['--library', 'other-library'],
    ['--slot', 'other-slot'],
    ['--pan', '0.2'],
    ['--ripple'],
    ['--font-size', '24'],
  ])(
    'Sol R4 refuses unused command-specific flag %s in clip appearance prepare',
    async (...extra) => {
      const stable = durableAppearanceState();
      const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
      try {
        expect(
          await runCli([
            'edit',
            'prepare',
            'color.setClipGrade',
            ...target,
            '--adjust',
            '{"exposure":0.5}',
            ...extra,
            '--project',
            projectId,
            '--format',
            'json',
          ]),
        ).toBe(2);
        expect(JSON.parse(String(output.mock.calls[0]![0]))).toMatchObject({
          schemaVersion: 1,
          ok: false,
          error: { code: 'EDIT_APPEARANCE_ARGUMENT_INVALID' },
        });
      } finally {
        output.mockRestore();
      }
      expect(durableAppearanceState()).toEqual(stable);
    },
  );
  it.each(['disabled-track', 'compound-wrapper'])(
    'Sol R5 rejects Output keys beyond exported %s content without durable writes',
    async (mode) => {
      const bundle = trimAppearanceFixture(store.readHead(projectId)!.bundle, 0, 10_000_000);
      const root = bundle.timeline.compositions.root!;
      const tail = {
        ...root.tracks[0]!,
        id: 'tail-track',
        order: 1,
        clips: [
          {
            id: 'tail',
            kind: 'video' as const,
            assetId: 'source',
            startUs: 0,
            durationUs: 20_000_000,
            sourceInUs: 0,
          },
        ],
      };
      Object.assign(root, { durationUs: 10_000_000, tracks: [...root.tracks, tail] });
      if (mode === 'disabled-track') Object.assign(tail, { enabled: false });
      else {
        const child = {
          ...structuredClone(root),
          id: 'child',
          tracks: [
            {
              ...structuredClone(root.tracks[0]!),
              id: 'child-track',
              clips: [{ ...tail.clips[0]!, id: 'child-leaf', durationUs: 7_000_000 }],
            },
          ],
        };
        Object.assign(bundle.timeline.compositions, { child });
        Object.assign(bundle.visual.compositions, {
          child: {
            ...structuredClone(bundle.visual.compositions.root!),
            id: 'child',
            tracks: structuredClone(child.tracks),
          },
        });
        Object.assign(tail, {
          clips: [
            {
              id: 'wrapper',
              kind: 'composition',
              compositionId: 'child',
              startUs: 0,
              durationUs: 20_000_000,
              childOffsetUs: 0,
            },
          ],
        });
      }
      Object.assign(bundle.visual.compositions.root!, {
        durationUs: 10_000_000,
        tracks: structuredClone(root.tracks),
      });
      seed(bundle);
      const stable = durableAppearanceState();
      expect(
        await invoke([
          'edit',
          'prepare',
          'color.setOutputKeyframe',
          '--property',
          'adjust.exposure',
          '--at',
          '15',
          '--param-value',
          '0.5',
        ]),
      ).toMatchObject({ code: 2, value: { code: 'EDIT_APPEARANCE_KEYFRAME_TIME_INVALID' } });
      expect(durableAppearanceState()).toEqual(stable);
      const valid = await prepare([
        'color.setOutputKeyframe',
        '--property',
        'adjust.exposure',
        '--at',
        '9',
        '--param-value',
        '0.5',
      ]);
      await apply(valid.path);
      await undo(valid.path, stable.head!.bundle);
    },
  );
});
