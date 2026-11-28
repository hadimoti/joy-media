import { createHash } from 'node:crypto';
import { PassThrough, Writable } from 'node:stream';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteProjectHeadStore } from '@joy-media/project-persistence/desktop';
import type { ProjectDocumentBundle } from '@joy-media/project-persistence';
import {
  canonicalBindingKey,
  normalizeUniversalTimeline,
  createEmptyEditorProject,
  type TransitionV1,
} from '@joy-media/project-schema';
import {
  getTransitionShader,
  LEGACY_TRANSITION_ALIASES,
  listTransitionShaders,
  listTransitionUniformDescriptors,
} from '@joy-media/transition-shaders';
import { sampleTransitionParams } from '@joy-media/visual-object-renderer';
import { runCli, parseStudioEditArguments } from '../cli.js';
import { handleStudioCommand } from './studio.js';
import { readTransitionOperation, TRANSITION_EDIT_POLICY } from './transition-edit.js';

const projectId = 'transition-fixture';
const catalog = listTransitionShaders();
const controls = catalog.flatMap((preset) =>
  listTransitionUniformDescriptors(preset.id)
    .filter((control) => control.animatable && control.type === 'float')
    .map((control) => ({ presetId: preset.id, propertyId: control.propertyId })),
);
function fixture(): ProjectDocumentBundle {
  const pair = createEmptyEditorProject({
    projectId,
    title: 'Transition فارسی می‌شود',
    now: '2026-11-28T00:00:00.000Z',
    width: 640,
    height: 360,
    fps: 30,
    durationUs: 8_000_000,
  });
  const clips = [
    {
      id: 'left',
      kind: 'video' as const,
      assetId: 'left-source',
      startUs: 0,
      durationUs: 4_000_000,
      sourceInUs: 0,
    },
    {
      id: 'right',
      kind: 'video' as const,
      assetId: 'right-source',
      startUs: 4_000_000,
      durationUs: 4_000_000,
      sourceInUs: 0,
    },
  ];
  const track = {
    id: 'track-0',
    kind: 'video' as const,
    family: 'visual' as const,
    name: 'Visual 1',
    order: 1,
    enabled: true,
    locked: false,
    clips,
  };
  return {
    timeline: {
      ...pair.timeline,
      compositions: { root: { ...pair.timeline.compositions.root!, tracks: [track] } },
    },
    visual: {
      ...pair.visual,
      compositions: { root: { ...pair.visual.compositions.root!, tracks: [track] } },
      assets: Object.fromEntries(
        clips.map((clip) => [
          clip.assetId,
          {
            id: clip.assetId,
            kind: 'video' as const,
            displayName: clip.assetId,
            descriptor: { mimeType: 'video/mp4', durationUs: 8_000_000 },
          },
        ]),
      ),
      universalTimeline: {
        schemaVersion: 1,
        items: clips.map((clip, index) => ({
          id: clip.id,
          compositionId: 'root',
          trackId: track.id,
          elementKind: 'video' as const,
          startUs: clip.startUs,
          durationUs: clip.durationUs,
          sourceInUs: clip.sourceInUs,
          source: { kind: 'asset' as const, id: clip.assetId },
          withinTrackOrder: index,
        })),
      },
    },
    lookInstances: { id: projectId, schemaVersion: 1, instances: {} },
    graph: { schemaVersion: 1, nodes: [], edges: [] },
    artifacts: { artifacts: {}, versions: {} },
  };
}
function saved(type = 'gl:CrossZoom'): TransitionV1 {
  return {
    id: 'saved-transition',
    trackId: 'track-0',
    leftClipId: 'left',
    rightClipId: 'right',
    type,
    durationUs: 500_000,
  };
}
function pairTimes(
  bundle: ProjectDocumentBundle,
  leftStart: number,
  leftDuration: number,
  rightStart: number,
  rightDuration: number,
): ProjectDocumentBundle {
  const timing = {
    left: { startUs: leftStart, durationUs: leftDuration },
    right: { startUs: rightStart, durationUs: rightDuration },
  };
  return {
    ...bundle,
    timeline: {
      ...bundle.timeline,
      compositions: {
        root: {
          ...bundle.timeline.compositions.root!,
          tracks: bundle.timeline.compositions.root!.tracks.map((track) => ({
            ...track,
            clips: track.clips.map((clip) => ({
              ...clip,
              ...timing[clip.id as keyof typeof timing],
            })),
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
            clips: track.clips.map((clip) => ({
              ...clip,
              ...timing[clip.id as keyof typeof timing],
            })),
          })),
        },
      },
      universalTimeline: {
        ...bundle.visual.universalTimeline!,
        items: bundle.visual.universalTimeline!.items.map((item) => ({
          ...item,
          ...timing[item.id as keyof typeof timing],
        })),
      },
    },
  };
}

describe('shared catalog transition edits', () => {
  let profile: string;
  let store: SqliteProjectHeadStore;
  let serial: number;
  beforeEach(() => {
    profile = mkdtempSync(join(tmpdir(), 'joy-transition-parity-'));
    vi.stubEnv('JOY_MEDIA_HOME', profile);
    vi.stubEnv('JOY_MEDIA_SQLITE_PATH', join(profile, 'transition project.sqlite3'));
    store = new SqliteProjectHeadStore(join(profile, 'transition project.sqlite3'));
    serial = 0;
    seed(fixture());
  });
  afterEach(() => {
    store?.close();
    const retain = process.env.JOY_MEDIA_TEST_KEEP_ROOTS === '1';
    vi.unstubAllEnvs();
    if (!retain) rmSync(profile, { recursive: true, force: true });
  });
  function seed(bundle: ProjectDocumentBundle) {
    return store.commit({
      projectId,
      requestKey: 'seed-' + serial++,
      expectedRevision: store.readHead(projectId)?.revision ?? null,
      policyDigest: 'fixture',
      operationDigest: 'seed-' + serial,
      bundle,
    });
  }
  async function invoke(args: string[], family = 'edit') {
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const consoleOutput = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const code = await runCli([
        family,
        ...args,
        ...(family === 'edit' ? ['--project', projectId] : []),
        '--json',
      ]);
      const output = [
        ...stdout.mock.calls.map((call) => String(call[0])),
        ...consoleOutput.mock.calls.map((call) => call.map(String).join(' ')),
      ];
      expect(output).toHaveLength(1);
      return { code, value: JSON.parse(output[0]!) };
    } finally {
      stdout.mockRestore();
      consoleOutput.mockRestore();
    }
  }
  async function apply(args: string[]) {
    const prepared = await invoke(['prepare', ...args]);
    expect(prepared, JSON.stringify(prepared)).toMatchObject({ code: 0 });
    const file = join(profile, 'plan-' + serial++ + '.json');
    writeFileSync(file, JSON.stringify(prepared.value));
    const applied = await invoke(['apply', file, '--apply']);
    expect(applied, JSON.stringify(applied)).toMatchObject({ code: 0 });
    return { file, prepared, applied };
  }
  async function refusal(args: string[], code: string) {
    const before = store.readHead(projectId);
    expect(await invoke(args)).toMatchObject({ code: 2, value: { code } });
    expect(store.readHead(projectId)).toEqual(before);
  }

  function imagePair(legacy = false): ProjectDocumentBundle {
    const bundle = fixture();
    const { universalTimeline: _canonical, ...visual } = bundle.visual;
    const objectId = (id: string) => (legacy ? 'media-controller-' + id : id + '-image');
    const base = {
      ...visual,
      assets: Object.fromEntries(
        ['left', 'right'].map((id) => [
          id + '-source',
          {
            id: id + '-source',
            kind: 'image' as const,
            displayName: id,
            descriptor: { mimeType: 'image/png' },
          },
        ]),
      ),
      visualObjects: Object.fromEntries(
        ['left', 'right'].map((id) => [
          objectId(id),
          {
            id: objectId(id),
            kind: 'image' as const,
            assetId: id + '-source',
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
        ]),
      ),
      pluginData: {
        ...visual.pluginData,
        'joy.clipObjects': Object.fromEntries(['left', 'right'].map((id) => [id, objectId(id)])),
      },
    };
    return {
      ...bundle,
      visual: legacy
        ? base
        : {
            ...base,
            universalTimeline: {
              ...bundle.visual.universalTimeline!,
              items: bundle.visual.universalTimeline!.items.map((item) => ({
                ...item,
                elementKind: 'image' as const,
                source: { kind: 'object' as const, id: objectId(item.id) },
              })),
            },
          },
    };
  }

  async function publicOutput(args: string[], format: 'human' | 'json' | 'machine') {
    const output: string[] = [];
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((value) => {
      output.push(String(value));
      return true;
    });
    const log = vi.spyOn(console, 'log').mockImplementation((...values) => {
      output.push(values.map(String).join(' '));
    });
    const error = vi.spyOn(console, 'error').mockImplementation((...values) => {
      output.push(values.map(String).join(' '));
    });
    try {
      const code = await runCli([
        'edit',
        ...args,
        '--project',
        projectId,
        ...(format === 'json'
          ? ['--json']
          : format === 'machine'
            ? ['--format', 'json', '--request-id', 'r2-' + serial++]
            : []),
      ]);
      return { code, text: output.join('\n') };
    } finally {
      stdout.mockRestore();
      log.mockRestore();
      error.mockRestore();
    }
  }

  it.each(['duplicate-junction', 'canonical-source'] as const)(
    'transition R2 removal and eligibility reject %s',
    async (kind) => {
      const bundle = fixture();
      const visual = {
        ...bundle.visual,
        transitions: [
          saved(),
          ...(kind === 'duplicate-junction' ? [{ ...saved(), id: 'other-transition' }] : []),
        ],
      };
      if (kind === 'canonical-source')
        Reflect.set(visual, 'universalTimeline', {
          ...visual.universalTimeline!,
          items: visual.universalTimeline!.items.map((item) =>
            item.id === 'left' ? { ...item, source: { kind: 'asset', id: 'right-source' } } : item,
          ),
        });
      seed({ ...bundle, visual });
      await refusal(
        ['prepare', 'transition.remove', 'saved-transition'],
        'EDIT_TRANSITION_SCOPE_MISMATCH',
      );
      const before = store.readHead(projectId)!;
      expect(await invoke(['transitions'])).toMatchObject({
        code: 0,
        value: {
          transitions: [
            expect.objectContaining({
              id: 'saved-transition',
              prepareEligibility: { state: 'blocked', reason: 'scope-mismatch' },
            }),
            ...(kind === 'duplicate-junction' ? [expect.anything()] : []),
          ],
        },
      });
      expect(store.readHead(projectId)).toEqual(before);
    },
  );

  it.each(['shared-map', 'foreign-canonical'] as const)(
    'transition R2 rejects a same-asset image with %s ownership',
    async (kind) => {
      const bundle = imagePair();
      if (kind === 'shared-map')
        Reflect.set(bundle.visual.pluginData, 'joy.clipObjects', {
          left: 'left-image',
          right: 'right-image',
          foreign: 'left-image',
        });
      else
        Reflect.set(bundle.visual, 'universalTimeline', {
          ...bundle.visual.universalTimeline!,
          items: [
            ...bundle.visual.universalTimeline!.items,
            {
              id: 'foreign-owner',
              compositionId: 'root',
              trackId: 'track-0',
              elementKind: 'image',
              startUs: 100_000,
              durationUs: 100_000,
              source: { kind: 'object', id: 'left-image' },
              withinTrackOrder: 99,
            },
          ],
        });
      seed(bundle);
      await refusal(
        [
          'prepare',
          'transition.addAtJunction',
          'left',
          'right',
          '--track',
          'track-0',
          '--duration',
          '0.5',
        ],
        'EDIT_TRANSITION_SCOPE_MISMATCH',
      );
    },
  );

  it('transition R2 accepts exact generated legacy image companions without changing their projection', async () => {
    seed(imagePair(true));
    const before = store.readHead(projectId)!;
    const transaction = await apply([
      'transition.addAtJunction',
      'left',
      'right',
      '--track',
      'track-0',
      '--duration',
      '0.5',
      '--preset',
      'gl:CrossZoom',
    ]);
    const after = store.readHead(projectId)!;
    expect(after.bundle.visual.universalTimeline).toBeUndefined();
    expect(after.bundle.visual.pluginData).toEqual(before.bundle.visual.pluginData);
    expect(after.bundle.visual.visualObjects).toEqual(before.bundle.visual.visualObjects);
    expect(after.bundle.visual.compositions).toEqual(before.bundle.visual.compositions);
    expect(await invoke(['undo', transaction.file, '--apply'])).toMatchObject({ code: 0 });
    expect(store.readHead(projectId)!.bundle).toEqual(before.bundle);
  });

  it.each(['time', 'row', 'source'] as const)(
    'transition R2 rejects a forged legacy companion %s',
    async (forgery) => {
      const bundle = imagePair(true);
      const normalized = normalizeUniversalTimeline(bundle.visual).document;
      const id = 'left:object:media-controller-left';
      const original = normalized.items.find((item) => item.id === id)!;
      const forged = {
        ...original,
        ...(forgery === 'time' ? { startUs: original.startUs + 1 } : {}),
        ...(forgery === 'row' ? { trackId: 'foreign-track' } : {}),
        ...(forgery === 'source'
          ? { source: { kind: 'object' as const, id: 'media-controller-right' } }
          : {}),
      };
      seed({
        ...bundle,
        visual: {
          ...bundle.visual,
          universalTimeline: {
            ...normalized,
            items: normalized.items.map((item) => (item.id === id ? forged : item)),
          },
        },
      });
      await refusal(
        [
          'prepare',
          'transition.addAtJunction',
          'left',
          'right',
          '--track',
          'track-0',
          '--duration',
          '0.5',
        ],
        'EDIT_TRANSITION_SCOPE_MISMATCH',
      );
    },
  );

  it('transition R2 refuses nonadjacent saved clips even outside the renderer window', async () => {
    const bundle = pairTimes(fixture(), 0, 5_000_000, 4_000_000, 2_000_000);
    const middle = {
      id: 'middle',
      kind: 'video' as const,
      assetId: 'left-source',
      startUs: 1_000_000,
      durationUs: 1_000_000,
      sourceInUs: 0,
    };
    for (const document of [bundle.timeline, bundle.visual]) {
      const root = document.compositions.root!;
      Reflect.set(
        root,
        'tracks',
        root.tracks.map((track) => ({
          ...track,
          clips: [...track.clips, middle],
        })),
      );
    }
    Reflect.set(bundle.visual, 'universalTimeline', {
      ...bundle.visual.universalTimeline!,
      items: [
        ...bundle.visual.universalTimeline!.items.map((item) =>
          item.id === 'right' ? { ...item, withinTrackOrder: 2 } : item,
        ),
        {
          id: middle.id,
          compositionId: 'root',
          trackId: 'track-0',
          elementKind: 'video',
          startUs: middle.startUs,
          durationUs: middle.durationUs,
          sourceInUs: 0,
          source: { kind: 'asset', id: middle.assetId },
          withinTrackOrder: 1,
        },
      ],
    });
    seed(bundle);
    await refusal(
      [
        'prepare',
        'transition.addAtJunction',
        'left',
        'right',
        '--track',
        'track-0',
        '--duration',
        '0.5',
      ],
      'EDIT_TRANSITION_JUNCTION_INVALID',
    );
  });

  it.each(['human', 'json', 'machine'] as const)(
    'transition R2 rejects repeated prepare options before %s can select the last value',
    async (format) => {
      const before = store.readHead(projectId)!;
      for (const duplicate of [
        ['--preset', 'gl:CrossZoom', '--preset=gl:fade'],
        ['--track', 'wrong', '--track', 'track-0'],
        ['--duration', '1', '--duration=0.5'],
        ['--project', 'wrong'],
        ['--expected-revision', before.revision, '--expected-revision', before.revision],
      ]) {
        const args = [
          'prepare',
          'transition.addAtJunction',
          'left',
          'right',
          ...(duplicate[0] === '--track' ? [] : ['--track', 'track-0']),
          ...(duplicate[0] === '--duration' ? [] : ['--duration', '0.5']),
          ...duplicate,
        ];
        const response = await publicOutput(args, format);
        expect(response.code, response.text).toBe(2);
        expect(response.text).toMatch(/repeated|more than once|"code":"USAGE"/u);
        expect(store.readHead(projectId)).toEqual(before);
      }
      const bundle = fixture();
      seed({ ...bundle, visual: { ...bundle.visual, transitions: [saved()] } });
      const keyedBefore = store.readHead(projectId)!;
      for (const duplicate of [
        ['--param', 'wrong', '--param', 'strength'],
        ['--param-value', '0.1', '--param-value=0.2'],
        ['--at', '0.1', '--at=0.2'],
      ]) {
        const response = await publicOutput(
          [
            'prepare',
            'transition.setKeyframe',
            'saved-transition',
            ...(duplicate[0] === '--param' ? [] : ['--param', 'strength']),
            ...(duplicate[0] === '--param-value' ? [] : ['--param-value', '0.2']),
            ...(duplicate[0] === '--at' ? [] : ['--at', '0.2']),
            ...duplicate,
          ],
          format,
        );
        expect(response.code, response.text).toBe(2);
        expect(response.text).toMatch(/repeated|more than once|"code":"USAGE"/u);
        expect(store.readHead(projectId)).toEqual(keyedBefore);
      }
    },
  );

  it.each(['human', 'json', 'machine'] as const)(
    'transition R2 refuses discarded controls on %s apply and Undo',
    async (format) => {
      const before = store.readHead(projectId)!;
      const prepared = await invoke([
        'prepare',
        'transition.addAtJunction',
        'left',
        'right',
        '--track',
        'track-0',
        '--duration',
        '0.5',
        '--preset',
        'gl:CrossZoom',
      ]);
      expect(prepared).toMatchObject({ code: 0 });
      const file = join(profile, 'r2-control-plan.json');
      writeFileSync(file, JSON.stringify(prepared.value));
      for (const flag of [
        ['--preset', 'gl:fade'],
        ['--track', 'track-0'],
        ['--param', 'strength'],
        ['--param-value', '0.1'],
        ['--at', '0.1'],
        ['--duration', '0.5'],
        ['--scope', 'output'],
      ]) {
        const response = await publicOutput(['apply', file, '--apply', ...flag], format);
        expect(response.code, response.text).toBe(2);
        expect(response.text).toContain(
          format === 'human'
            ? 'does not accept one of the supplied target or control flags'
            : format === 'machine'
              ? '"code":"USAGE"'
              : 'EDIT_TRANSITION_ARGUMENT_INVALID',
        );
        expect(store.readHead(projectId)).toEqual(before);
      }
      const duplicate = await publicOutput(['apply', file, '--apply', '--apply'], format);
      expect(duplicate.code, duplicate.text).toBe(2);
      expect(store.readHead(projectId)).toEqual(before);
      expect(await invoke(['apply', file, '--apply'])).toMatchObject({ code: 0 });
      const applied = store.readHead(projectId)!;
      const refusal = await publicOutput(['undo', file, '--apply', '--preset', 'gl:fade'], format);
      expect(refusal.code, refusal.text).toBe(2);
      expect(store.readHead(projectId)).toEqual(applied);
      expect(await invoke(['undo', file, '--apply'])).toMatchObject({ code: 0 });
      expect(store.readHead(projectId)!.bundle).toEqual(before.bundle);
    },
  );

  it('transition R2 guards machine dry-run and repeated input without writes', async () => {
    const before = store.readHead(projectId)!;
    const prepared = await invoke([
      'prepare',
      'transition.addAtJunction',
      'left',
      'right',
      '--track',
      'track-0',
      '--duration',
      '0.5',
      '--preset',
      'gl:CrossZoom',
    ]);
    const file = join(profile, 'r2-dry-plan.json');
    writeFileSync(file, JSON.stringify(prepared.value));
    for (const args of [
      ['apply', '--input', file, '--dry-run', '--preset', 'gl:fade'],
      ['apply', '--input', file, '--input', file, '--apply'],
      ['apply', '--input', file, '--dry-run', '--dry-run'],
    ]) {
      const response = await publicOutput(args, 'machine');
      expect(response.code, response.text).toBe(2);
      expect(store.readHead(projectId)).toEqual(before);
    }
    expect((await publicOutput(['apply', '--input', file, '--dry-run'], 'machine')).code).toBe(0);
    expect(store.readHead(projectId)).toEqual(before);
  });

  it('transition R2 refuses repeated Studio control tokens without retaining a writable plan', async () => {
    const before = store.readHead(projectId)!;
    const input = new PassThrough() as PassThrough & { isTTY?: boolean };
    const chunks: string[] = [];
    const output = new Writable({
      write(chunk, _encoding, done) {
        chunks.push(String(chunk));
        done();
      },
    }) as Writable & { isTTY?: boolean; columns?: number };
    input.isTTY = true;
    output.isTTY = true;
    output.columns = 80;
    input.end(
      'edit transition.addAtJunction left right --track track-0 --duration 0.5 --preset gl:CrossZoom --preset gl:fade\napply\napply\nquit\n',
    );
    const flags = {
      ...parseStudioEditArguments([], []).flags,
      project: projectId,
      sqlitePath: join(profile, 'transition project.sqlite3'),
    };
    expect(await handleStudioCommand([], flags, parseStudioEditArguments, { input, output })).toBe(
      0,
    );
    expect(chunks.join('')).toMatch(/repeated|more than once/u);
    expect(chunks.join('')).not.toContain('Saved revision:');
    expect(store.readHead(projectId)).toEqual(before);
  });

  it('discovers exactly the Desktop preset and scalar control inventory', async () => {
    expect(catalog).toHaveLength(38);
    expect(controls).toHaveLength(40);
    const result = await invoke(['list', 'transitions'], 'catalog');
    expect(result.code).toBe(0);
    expect(result.value.entries.map((entry: { id: string }) => entry.id)).toEqual(
      catalog.map((entry) => entry.id),
    );
    const one = await invoke(['show', 'transitions', 'gl:CrossZoom'], 'catalog');
    expect(one.code).toBe(0);
    expect(JSON.stringify(one.value)).toContain('strength');
    expect(JSON.stringify(one.value)).toContain('transition-local');
  });

  it('transition parity regression: honors an explicit non-fade public preset', async () => {
    const transaction = await apply([
      'transition.addAtJunction',
      'left',
      'right',
      '--track',
      'track-0',
      '--duration',
      '0.5',
      '--preset',
      'gl:CrossZoom',
    ]);
    expect(transaction.prepared.value.operation.transitionId).toBe('gl:CrossZoom');
    expect(store.readHead(projectId)!.bundle.visual.transitions?.[0]?.type).toBe('gl:CrossZoom');
  });

  it.each(catalog)('adds, replays and exactly undoes preset $id', async ({ id, defaultParams }) => {
    const before = store.readHead(projectId)!;
    const prepared = await invoke([
      'prepare',
      'transition.addAtJunction',
      'left',
      'right',
      '--track',
      'track-0',
      '--duration',
      '0.5',
      '--preset',
      id,
    ]);
    expect(prepared, JSON.stringify(prepared)).toMatchObject({
      code: 0,
      value: { policyDigest: TRANSITION_EDIT_POLICY, operation: { transitionId: id } },
    });
    expect(store.readHead(projectId)).toEqual(before);
    const file = join(profile, 'catalog-plan.json');
    writeFileSync(file, JSON.stringify(prepared.value));
    const applied = await invoke(['apply', file, '--apply']);
    expect(applied.code).toBe(0);
    const transition = store.readHead(projectId)!.bundle.visual.transitions?.[0];
    expect(transition).toMatchObject({
      type: id,
      durationUs: 500_000,
      trackId: 'track-0',
      leftClipId: 'left',
      rightClipId: 'right',
    });
    expect(transition?.params ?? {}).toEqual(
      Object.fromEntries(
        Object.entries(defaultParams).filter(([, value]) => typeof value === 'number'),
      ),
    );
    expect(await invoke(['apply', file, '--apply'])).toEqual(applied);
    expect((await invoke(['undo', file, '--apply'])).code).toBe(0);
    expect(store.readHead(projectId)!.bundle).toEqual(before.bundle);
  });

  it.each(Object.entries(LEGACY_TRANSITION_ALIASES))(
    'canonicalizes add alias %s and removes the saved alias',
    async (alias, canonical) => {
      const transaction = await apply([
        'transition.addAtJunction',
        'left',
        'right',
        '--track',
        'track-0',
        '--duration',
        '0.5',
        '--preset',
        alias,
      ]);
      expect(store.readHead(projectId)!.bundle.visual.transitions?.[0]?.type).toBe(canonical);
      expect((await invoke(['undo', transaction.file, '--apply'])).code).toBe(0);
      const bundle = fixture();
      seed({ ...bundle, visual: { ...bundle.visual, transitions: [saved(alias)] } });
      const before = store.readHead(projectId)!;
      const removed = await apply(['transition.remove', 'saved-transition']);
      expect(store.readHead(projectId)!.bundle.visual.transitions).toEqual([]);
      expect((await invoke(['undo', removed.file, '--apply'])).code).toBe(0);
      expect(store.readHead(projectId)!.bundle).toEqual(before.bundle);
    },
  );

  it.each(catalog)(
    'replaces and removes preset $id while preserving owned keys through Undo',
    async ({ id, defaultParams }) => {
      const bundle = fixture();
      const binding = {
        ownerKind: 'transition' as const,
        ownerId: 'saved-transition',
        propertyId: 'strength',
        timeDomain: 'transition-local' as const,
      };
      const animation = {
        binding,
        value: {
          kind: 'scalar' as const,
          curve: { keyframes: [{ timeUs: 0, value: 0.42, interpolation: 'linear' as const }] },
        },
      };
      seed({
        ...bundle,
        visual: {
          ...bundle.visual,
          transitions: [{ ...saved('gl:CrossZoom'), params: { strength: 0.7 } }],
          propertyAnimations: { [canonicalBindingKey(binding)]: animation },
        },
      });
      const before = store.readHead(projectId)!;
      const replacement = await apply(['transition.setPreset', 'saved-transition', '--preset', id]);
      const changed = store.readHead(projectId)!.bundle;
      expect(changed.visual.transitions?.[0]).toEqual({
        ...saved(id),
        params: Object.fromEntries(
          Object.entries(defaultParams).filter(([, value]) => typeof value === 'number'),
        ),
      });
      expect(changed.visual.propertyAnimations).toEqual(before.bundle.visual.propertyAnimations);
      expect((await invoke(['undo', replacement.file, '--apply'])).code).toBe(0);
      expect(store.readHead(projectId)!.bundle).toEqual(before.bundle);
      await apply(['transition.setPreset', 'saved-transition', '--preset', id]);
      const removed = await apply(['transition.remove', 'saved-transition']);
      expect(store.readHead(projectId)!.bundle.visual.transitions).toEqual([]);
      expect(
        Object.keys(store.readHead(projectId)!.bundle.visual.propertyAnimations ?? {}),
      ).toHaveLength(0);
      expect((await invoke(['undo', removed.file, '--apply'])).code).toBe(0);
      expect(store.readHead(projectId)!.bundle).toEqual(changed);
      expect(replacement.prepared.value.operation.presetId).toBe(id);
    },
  );

  it.each(controls)(
    'saves and samples Desktop float $presetId / $propertyId on the transition clock',
    async ({ presetId, propertyId }) => {
      const bundle = fixture();
      seed({ ...bundle, visual: { ...bundle.visual, transitions: [saved(presetId)] } });
      const defaultValue = getTransitionShader(presetId)!.defaultParams[propertyId] as number;
      const original = store.readHead(projectId)!;
      const staticEdit = await apply([
        'transition.setParam',
        'saved-transition',
        '--param',
        propertyId,
        '--param-value',
        JSON.stringify(defaultValue + 0.375),
      ]);
      expect(store.readHead(projectId)!.bundle.visual.transitions?.[0]?.params?.[propertyId]).toBe(
        defaultValue + 0.375,
      );
      expect((await invoke(['undo', staticEdit.file, '--apply'])).code).toBe(0);
      expect(store.readHead(projectId)!.bundle).toEqual(original.bundle);
      await apply([
        'transition.setKeyframe',
        'saved-transition',
        '--param',
        propertyId,
        '--at',
        '0',
        '--param-value',
        JSON.stringify(defaultValue + 0.125),
      ]);
      await apply([
        'transition.setKeyframe',
        'saved-transition',
        '--param',
        propertyId,
        '--at',
        '0.5',
        '--param-value',
        JSON.stringify(defaultValue + 0.625),
      ]);
      const keyed = store.readHead(projectId)!;
      const transition = keyed.bundle.visual.transitions![0]!;
      const params = sampleTransitionParams(
        transition,
        3_750_000,
        new Map([['right', { startUs: 4_000_000 }]]),
        keyed.bundle.visual.propertyAnimations,
      );
      expect(params[propertyId]).toBeCloseTo(defaultValue + 0.375, 10);
      expect(
        await invoke(['transition-keyframes', 'saved-transition', '--param', propertyId]),
      ).toMatchObject({
        code: 0,
        value: {
          kind: 'transition-keyframe-list',
          binding: { timeDomain: 'transition-local' },
          range: { startUs: 3_500_000, durationUs: 500_000 },
          keyTimesUs: [0, 500_000],
        },
      });
      await refusal(
        [
          'prepare',
          'transition.setParam',
          'saved-transition',
          '--param',
          propertyId,
          '--param-value',
          '0.5',
        ],
        'EDIT_TRANSITION_PARAMETER_ANIMATED',
      );
      const replacement = await apply([
        'transition.setKeyframe',
        'saved-transition',
        '--param',
        propertyId,
        '--at',
        '0',
        '--param-value',
        '0.75',
      ]);
      expect(
        (await invoke(['transition-keyframes', 'saved-transition', '--param', propertyId])).value
          .keyTimesUs,
      ).toEqual([0, 500_000]);
      expect((await invoke(['undo', replacement.file, '--apply'])).code).toBe(0);
      expect(store.readHead(projectId)!.bundle).toEqual(keyed.bundle);
      const removed = await apply([
        'transition.removeKeyframe',
        'saved-transition',
        '--param',
        propertyId,
        '--at',
        '0.5',
      ]);
      expect(
        (await invoke(['transition-keyframes', 'saved-transition', '--param', propertyId])).value
          .keyTimesUs,
      ).toEqual([0]);
      expect((await invoke(['undo', removed.file, '--apply'])).code).toBe(0);
      expect(store.readHead(projectId)!.bundle).toEqual(keyed.bundle);
    },
  );

  it.each([
    ['non-frame duration', 0, 4_000_000, 4_000_000, 4_000_000, '0.410001'],
    ['overlap', 0, 4_500_000, 4_000_000, 4_000_000, '0.5'],
    ['Desktop rounding gap', 0, 3_999_500, 4_000_000, 4_000_000, '0.5'],
    ['short clips with the Desktop default', 0, 100_000, 100_000, 100_000, '0.5'],
  ] as const)(
    'supports %s without changing clip timing',
    async (_label, a, ad, b, bd, duration) => {
      seed(pairTimes(fixture(), a, ad, b, bd));
      const before = store.readHead(projectId)!;
      const transaction = await apply([
        'transition.addAtJunction',
        'left',
        'right',
        '--track',
        'track-0',
        '--duration',
        duration,
        '--preset',
        'gl:CrossZoom',
      ]);
      expect(store.readHead(projectId)!.bundle.timeline).toEqual(before.bundle.timeline);
      expect((await invoke(['undo', transaction.file, '--apply'])).code).toBe(0);
      expect(store.readHead(projectId)!.bundle).toEqual(before.bundle);
    },
  );

  it('removes an existing out-of-duration key but refuses a new one', async () => {
    const bundle = fixture();
    const binding = {
      ownerKind: 'transition' as const,
      ownerId: 'saved-transition',
      propertyId: 'strength',
      timeDomain: 'transition-local' as const,
    };
    seed({
      ...bundle,
      visual: {
        ...bundle.visual,
        transitions: [{ ...saved(), durationUs: 200_000 }],
        propertyAnimations: {
          [canonicalBindingKey(binding)]: {
            binding,
            value: {
              kind: 'scalar',
              curve: { keyframes: [{ timeUs: 500_000, value: 0.8, interpolation: 'linear' }] },
            },
          },
        },
      },
    });
    await refusal(
      [
        'prepare',
        'transition.setKeyframe',
        'saved-transition',
        '--param',
        'strength',
        '--at',
        '0.5',
        '--param-value',
        '0.3',
      ],
      'EDIT_TRANSITION_KEYFRAME_TIME_INVALID',
    );
    const before = store.readHead(projectId)!;
    const transaction = await apply([
      'transition.removeKeyframe',
      'saved-transition',
      '--param',
      'strength',
      '--at',
      '0.5',
    ]);
    expect(
      Object.keys(store.readHead(projectId)!.bundle.visual.propertyAnimations ?? {}),
    ).toHaveLength(0);
    expect((await invoke(['undo', transaction.file, '--apply'])).code).toBe(0);
    expect(store.readHead(projectId)!.bundle).toEqual(before.bundle);
  });

  it.each([
    ['--scope', 'output'],
    ['--composition', 'other'],
    ['--object', 'elsewhere'],
    ['--clip', 'other'],
    ['--params', '{}'],
    ['--property', 'strength'],
    ['--value', '0.5'],
  ])('refuses unrelated %s controls before writing', async (flag, value) => {
    const bundle = fixture();
    seed({ ...bundle, visual: { ...bundle.visual, transitions: [saved()] } });
    await refusal(
      [
        'prepare',
        'transition.setParam',
        'saved-transition',
        '--param',
        'strength',
        '--param-value',
        '0.2',
        flag!,
        value!,
      ],
      'EDIT_TRANSITION_ARGUMENT_INVALID',
    );
    await refusal(
      ['transition-keyframes', 'saved-transition', '--param', 'strength', flag!, value!],
      'EDIT_TRANSITION_ARGUMENT_INVALID',
    );
  });

  it('refuses unknown presets, undeclared/vector controls, invalid times and values', async () => {
    const bundle = fixture();
    seed({ ...bundle, visual: { ...bundle.visual, transitions: [saved()] } });
    await refusal(
      ['prepare', 'transition.setPreset', 'saved-transition', '--preset', 'unknown-shader'],
      'EDIT_TRANSITION_BACKEND_UNSUPPORTED',
    );
    await refusal(
      [
        'prepare',
        'transition.setParam',
        'saved-transition',
        '--param',
        'missing',
        '--param-value',
        '0.2',
      ],
      'EDIT_TRANSITION_PARAMETER_UNSUPPORTED',
    );
    await refusal(
      [
        'prepare',
        'transition.setParam',
        'saved-transition',
        '--param',
        'strength',
        '--param-value',
        '[1,2]',
      ],
      'EDIT_TRANSITION_PARAMETER_INVALID',
    );
    await refusal(
      [
        'prepare',
        'transition.setParam',
        'saved-transition',
        '--param',
        'strength',
        '--param-value',
        '1e400',
      ],
      'EDIT_TRANSITION_PARAMETER_INVALID',
    );
    await refusal(
      [
        'prepare',
        'transition.setKeyframe',
        'saved-transition',
        '--param',
        'strength',
        '--at',
        '-1',
        '--param-value',
        '0.2',
      ],
      'usage_error',
    );
    await refusal(
      [
        'prepare',
        'transition.removeKeyframe',
        'saved-transition',
        '--param',
        'strength',
        '--at',
        '0',
      ],
      'EDIT_TRANSITION_KEYFRAME_NOT_FOUND',
    );
    seed({ ...bundle, visual: { ...bundle.visual, transitions: [saved('gl:Directional')] } });
    await refusal(
      [
        'prepare',
        'transition.setParam',
        'saved-transition',
        '--param',
        'direction',
        '--param-value',
        '0.2',
      ],
      'EDIT_TRANSITION_PARAMETER_UNSUPPORTED',
    );
  });

  it('retains CAS and serialized-plan validation on the new routes', async () => {
    const bundle = fixture();
    seed({ ...bundle, visual: { ...bundle.visual, transitions: [saved()] } });
    const prepared = await invoke([
      'prepare',
      'transition.setParam',
      'saved-transition',
      '--param',
      'strength',
      '--param-value',
      '0.2',
    ]);
    expect(prepared.code).toBe(0);
    expect(
      readTransitionOperation({ ...prepared.value.operation, scope: 'output' }),
    ).toBeUndefined();
    const file = join(profile, 'tampered.json');
    const { operationDigest: _digest, ...intent } = prepared.value;
    const altered = { ...intent, operation: { ...intent.operation, scope: 'output' } };
    writeFileSync(
      file,
      JSON.stringify({
        ...altered,
        operationDigest: createHash('sha256').update(JSON.stringify(altered)).digest('hex'),
      }),
    );
    await refusal(['apply', file, '--apply'], 'EDIT_PLAN_INVALID');
    writeFileSync(file, JSON.stringify(prepared.value));
    const current = store.readHead(projectId)!;
    seed({ ...current.bundle, visual: { ...current.bundle.visual, title: 'A newer revision' } });
    const before = store.readHead(projectId)!;
    const stale = await invoke(['apply', file, '--apply']);
    expect(stale.code).not.toBe(0);
    expect(JSON.stringify(stale.value)).toMatch(/STALE/u);
    expect(store.readHead(projectId)).toEqual(before);
  });

  it('refuses locked or ambiguous junctions and reports exact saved control discovery', async () => {
    const bundle = fixture();
    const locked = {
      ...bundle,
      visual: {
        ...bundle.visual,
        transitions: [saved()],
        compositions: {
          root: {
            ...bundle.visual.compositions.root!,
            tracks: bundle.visual.compositions.root!.tracks.map((track) => ({
              ...track,
              locked: true,
            })),
          },
        },
      },
    };
    seed(locked);
    await refusal(
      [
        'prepare',
        'transition.setParam',
        'saved-transition',
        '--param',
        'strength',
        '--param-value',
        '0.2',
      ],
      'EDIT_TRACK_LOCKED',
    );
    expect(
      await invoke(['transition-keyframes', 'saved-transition', '--param', 'strength']),
    ).toMatchObject({ code: 0 });
    expect(await invoke(['transitions'])).toMatchObject({
      code: 0,
      value: {
        transitions: [
          {
            type: 'gl:CrossZoom',
            canonicalType: 'gl:CrossZoom',
            editableParameters: ['strength'],
            prepareEligibility: { state: 'blocked', reason: 'locked' },
          },
        ],
      },
    });
    seed(pairTimes(bundle, 0, 3_998_999, 4_000_000, 4_000_000));
    await refusal(
      [
        'prepare',
        'transition.addAtJunction',
        'left',
        'right',
        '--track',
        'track-0',
        '--duration',
        '0.5',
      ],
      'EDIT_TRANSITION_JUNCTION_INVALID',
    );
    seed({
      ...bundle,
      visual: { ...bundle.visual, transitions: [saved(), { ...saved(), id: 'second-transition' }] },
    });
    await refusal(
      [
        'prepare',
        'transition.setParam',
        'saved-transition',
        '--param',
        'strength',
        '--param-value',
        '0.2',
      ],
      'EDIT_TRANSITION_SCOPE_MISMATCH',
    );
  });

  it.each([40, 80, 120])(
    'reviews, declines and exactly undoes transition routes in the Studio adapter at %s columns',
    async (columns) => {
      // Synthetic streams exercise the source adapter only; real ConPTY/Linux PTY evidence is separate.
      const binding = {
        ownerKind: 'transition' as const,
        ownerId: 'saved-transition',
        propertyId: 'strength',
        timeDomain: 'transition-local' as const,
      };
      const routes = [
        {
          name: 'transition.addAtJunction',
          command:
            'transition.addAtJunction left right --track track-0 --duration 0.5 --preset gl:CrossZoom',
          empty: true,
        },
        {
          name: 'transition.setPreset',
          command: 'transition.setPreset saved-transition --preset gl:Kaleidoscope',
        },
        {
          name: 'transition.setParam',
          command: 'transition.setParam saved-transition --param strength --param-value 0.7',
        },
        {
          name: 'transition.setKeyframe',
          command:
            'transition.setKeyframe saved-transition --param strength --at 0.25 --param-value 0.7',
        },
        {
          name: 'transition.removeKeyframe',
          command: 'transition.removeKeyframe saved-transition --param strength --at 0.25',
          keyed: true,
        },
        { name: 'transition.remove', command: 'transition.remove saved-transition' },
      ];
      const session = async (lines: string) => {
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
        output.columns = columns;
        input.end(lines);
        const flags = {
          ...parseStudioEditArguments([], []).flags,
          project: projectId,
          sqlitePath: join(profile, 'transition project.sqlite3'),
        };
        const code = await handleStudioCommand([], flags, parseStudioEditArguments, {
          input,
          output,
        });
        const text = chunks.join('');
        expect(code, text).toBe(0);
        return text.replace(/\s+/gu, ' ');
      };
      for (const route of routes) {
        const bundle = fixture();
        seed({
          ...bundle,
          visual: {
            ...bundle.visual,
            ...(route.empty ? {} : { transitions: [saved()] }),
            ...(route.keyed
              ? {
                  propertyAnimations: {
                    [canonicalBindingKey(binding)]: {
                      binding,
                      value: {
                        kind: 'scalar' as const,
                        curve: {
                          keyframes: [
                            { timeUs: 250_000, value: 0.2, interpolation: 'linear' as const },
                          ],
                        },
                      },
                    },
                  },
                }
              : {}),
          },
        });
        const before = store.readHead(projectId)!;
        const declined = await session('edit ' + route.command + '\ndiscard\nquit\n');
        expect(declined).toContain(route.name);
        expect(store.readHead(projectId)).toEqual(before);
        const applied = await session(
          (route.empty ? '' : 'transitions\ntransition-keyframes saved-transition strength\n') +
            'edit ' +
            route.command +
            '\napply\napply\nundo\nundo\nquit\n',
        );
        expect(applied, route.name).toContain('Saved revision:');
        expect(applied, route.name).toContain('Undo saved at revision');
        if (!route.empty) {
          expect(applied).toContain('gl:CrossZoom');
          expect(applied).toContain('transition-local');
        }
        expect(store.readHead(projectId)!.bundle).toEqual(before.bundle);
        expect(store.readHead(projectId)!.revision).not.toBe(before.revision);
      }
      const bundle = fixture();
      seed({ ...bundle, visual: { ...bundle.visual, transitions: [saved()] } });
      const before = store.readHead(projectId)!;
      const refused = await session(
        'edit transition.setParam saved-transition --param strength --param-value 0.2 --scope output\ntransition-keyframes saved-transition strength extra\nquit\n',
      );
      expect(refused).toContain('--scope');
      expect(refused).toContain('Use transition-keyframes');
      expect(store.readHead(projectId)).toEqual(before);
    },
  );

  it('uses the human CLI parser for an explicit catalog preset and rejects a conflicting scope', async () => {
    const output: string[] = [];
    const write = vi.spyOn(process.stdout, 'write').mockImplementation((value) => {
      output.push(String(value));
      return true;
    });
    const log = vi.spyOn(console, 'log').mockImplementation((...values) => {
      output.push(values.map(String).join(' '));
    });
    const error = vi.spyOn(console, 'error').mockImplementation((...values) => {
      output.push(values.map(String).join(' '));
    });
    try {
      const before = store.readHead(projectId)!;
      expect(
        await runCli([
          'edit',
          'prepare',
          'transition.addAtJunction',
          'left',
          'right',
          '--track',
          'track-0',
          '--duration',
          '0.5',
          '--preset',
          'gl:CrossZoom',
          '--project',
          projectId,
        ]),
      ).toBe(0);
      const plan = JSON.parse(output.join('\n'));
      expect(plan.operation.transitionId).toBe('gl:CrossZoom');
      expect(store.readHead(projectId)).toEqual(before);
      output.length = 0;
      expect(
        await runCli([
          'edit',
          'prepare',
          'transition.addAtJunction',
          'left',
          'right',
          '--track',
          'track-0',
          '--duration',
          '0.5',
          '--preset',
          'gl:CrossZoom',
          '--scope',
          'output',
          '--project',
          projectId,
        ]),
      ).toBe(2);
      expect(store.readHead(projectId)).toEqual(before);
      expect(output.join('\n')).toContain('does not accept');
    } finally {
      write.mockRestore();
      log.mockRestore();
      error.mockRestore();
    }
  });

  it('preserves review, dry-run, refusal, replay, Undo and key discovery in versioned machine JSON', async () => {
    const bundle = fixture();
    const binding = {
      ownerKind: 'transition' as const,
      ownerId: 'saved-transition',
      propertyId: 'strength',
      timeDomain: 'transition-local' as const,
    };
    const routes = [
      [
        'transition.addAtJunction',
        'left',
        'right',
        '--track',
        'track-0',
        '--duration',
        '0.5',
        '--preset',
        'gl:CrossZoom',
      ],
      ['transition.setPreset', 'saved-transition', '--preset', 'gl:Kaleidoscope'],
      ['transition.setParam', 'saved-transition', '--param', 'strength', '--param-value', '0.7'],
      [
        'transition.setKeyframe',
        'saved-transition',
        '--param',
        'strength',
        '--at',
        '0.25',
        '--param-value',
        '0.7',
      ],
      ['transition.removeKeyframe', 'saved-transition', '--param', 'strength', '--at', '0.25'],
      ['transition.remove', 'saved-transition'],
    ];
    const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const machine = async (args: string[]) => {
      output.mockClear();
      const code = await runCli(['edit', ...args, '--project', projectId, '--format', 'json']);
      expect(output).toHaveBeenCalledTimes(1);
      return { code, frame: JSON.parse(String(output.mock.calls[0]![0])) };
    };
    try {
      for (const route of routes) {
        seed({
          ...bundle,
          visual: {
            ...bundle.visual,
            ...(route[0] === 'transition.addAtJunction' ? {} : { transitions: [saved()] }),
            ...(route[0] === 'transition.removeKeyframe'
              ? {
                  propertyAnimations: {
                    [canonicalBindingKey(binding)]: {
                      binding,
                      value: {
                        kind: 'scalar' as const,
                        curve: {
                          keyframes: [
                            { timeUs: 250_000, value: 0.2, interpolation: 'linear' as const },
                          ],
                        },
                      },
                    },
                  },
                }
              : {}),
          },
        });
        const before = store.readHead(projectId)!;
        const prepared = await machine(['prepare', ...route]);
        expect(prepared).toMatchObject({
          code: 0,
          frame: {
            schemaVersion: 1,
            ok: true,
            command: 'edit prepare',
            result: { operation: { kind: route[0] } },
          },
        });
        expect(store.readHead(projectId)).toEqual(before);
        const file = join(profile, 'machine-plan-' + serial++ + '.json');
        writeFileSync(file, JSON.stringify(prepared.frame));
        expect(await machine(['apply', '--input', file, '--dry-run'])).toMatchObject({
          code: 0,
          frame: { ok: true, result: { kind: 'edit-validation' } },
        });
        expect(store.readHead(projectId)).toEqual(before);
        expect(await machine(['apply', '--input', file])).toMatchObject({
          code: 1,
          frame: { ok: false, error: { code: 'APPROVAL_REQUIRED' } },
        });
        expect(store.readHead(projectId)).toEqual(before);
        const applied = await machine(['apply', '--input', file, '--apply']);
        expect(applied).toMatchObject({ code: 0, frame: { ok: true } });
        const after = store.readHead(projectId)!;
        const replay = await machine(['apply', '--input', file, '--apply']);
        expect(replay.code).toBe(0);
        expect(replay.frame.result).toEqual(applied.frame.result);
        expect(store.readHead(projectId)).toEqual(after);
        expect(await machine(['undo', '--input', file, '--apply'])).toMatchObject({
          code: 0,
          frame: { ok: true },
        });
        expect(store.readHead(projectId)!.bundle).toEqual(before.bundle);
      }
      seed({ ...bundle, visual: { ...bundle.visual, transitions: [saved()] } });
      const before = store.readHead(projectId)!;
      expect(
        await machine(['transition-keyframes', 'saved-transition', '--param', 'strength']),
      ).toMatchObject({
        code: 0,
        frame: {
          ok: true,
          command: 'edit transition-keyframes',
          result: { keyTimesUs: [], binding: { timeDomain: 'transition-local' } },
        },
      });
      const invalid = await machine([
        'prepare',
        'transition.setParam',
        'saved-transition',
        '--param',
        'strength',
        '--param-value',
        '0.7',
        '--scope',
        'output',
      ]);
      expect(invalid.code).toBe(2);
      expect(invalid.frame.ok).toBe(false);
      expect(store.readHead(projectId)).toEqual(before);
    } finally {
      output.mockRestore();
    }
  });
});
