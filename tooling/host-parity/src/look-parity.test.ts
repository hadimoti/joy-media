import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as motionCore from '../../../packages/motion-core/src/index.js';
import * as nativeLookAudio from '../../../apps/cli/src/commands/look-audio-native.js';
import { CommandFailure } from '../../../apps/cli/src/utils/project-loader.js';
import { compileNativeLook, lookBakeDigest } from '../../../apps/cli/src/commands/look-edit.js';
import {
  BUILT_IN_LOOK_PACKS,
  type LookDefinition,
} from '../../../packages/motion-core/src/index.js';
import {
  createEmptyEditorProject,
  emptyLookInstancesDocument,
  canonicalBindingKey,
  textDocumentFromString,
} from '../../../packages/project-schema/src/index.js';
import {
  SqliteProjectHeadStore,
  type ProjectHead,
} from '../../../packages/project-persistence/src/desktop.js';
import type { ProjectDocumentBundle } from '../../../packages/project-persistence/src/index.js';
import type { RenderFrameIR } from '../../../packages/render-ir/src/index.js';
import { renderPixiPreview } from '../../../packages/renderer-pixi/src/index.js';
import { runCli, parseStudioEditArguments, type CliFlags } from '../../../apps/cli/src/cli.js';
import {
  handleEditCommand,
  compileTitleInsertion,
} from '../../../apps/cli/src/commands/edit-cmd.js';
import { prepareLookPlan } from '../../../apps/editor-web/src/joy-agent/look-operations.js';
import { compileJoyCodeCompoundDraft } from '../../../apps/editor-web/src/joy-code-compound-compiler.js';
import { handleStudioCommand } from '../../../apps/cli/src/commands/studio.js';

const projectId = 'native-look-parity';
function fixture(portrait = false): ProjectDocumentBundle {
  const base = createEmptyEditorProject({
    projectId,
    title: 'Native Looks parity',
    now: '2026-11-28T00:00:00.000Z',
    width: portrait ? 360 : 640,
    height: portrait ? 640 : 360,
    fps: 30,
    durationUs: 4_000_000,
  });
  let bundle: ProjectDocumentBundle = {
    ...base,
    lookInstances: emptyLookInstancesDocument(projectId),
  };
  for (let i = 0; i < 3; i++)
    bundle = compileTitleInsertion(
      { projectId, revision: 'fixture', bundle } as ProjectHead,
      {
        kind: 'text.insertTemplate',
        templateId: 'clean-title',
        content: 'JOY ' + i + ' سلام',
        startUs: 0,
        durationUs: 4_000_000,
        placementPreset: 'center',
      },
      'seed-' + i,
    );
  const caption = {
    id: 'caption',
    kind: 'caption' as const,
    captionDocumentId: 'caption-doc',
    startUs: 0,
    durationUs: 4_000_000,
  };
  const track = {
    id: 'captions',
    kind: 'caption' as const,
    name: 'Captions',
    order: 9,
    enabled: true,
    locked: false,
    clips: [caption],
  };
  const visual = {
    ...bundle.visual,
    captionDocuments: {
      'caption-doc': {
        id: 'caption-doc',
        language: 'fa-IR',
        direction: 'rtl' as const,
        speakers: [],
        words: { w: { id: 'w', text: 'سلام', startUs: 0, endUs: 1_000_000 } },
        segments: [{ id: 'cue', startUs: 0, endUs: 1_000_000, wordIds: ['w'] }],
      },
    },
    compositions: {
      ...bundle.visual.compositions,
      root: {
        ...bundle.visual.compositions.root!,
        tracks: [...bundle.visual.compositions.root!.tracks, track],
      },
    },
    universalTimeline: {
      schemaVersion: 1 as const,
      items: [
        ...(bundle.visual.universalTimeline?.items ?? []),
        {
          id: 'caption',
          compositionId: 'root',
          trackId: 'captions',
          elementKind: 'caption' as const,
          startUs: 0,
          durationUs: 4_000_000,
          source: { kind: 'caption' as const, id: 'caption-doc' },
          withinTrackOrder: 0,
        },
      ],
    },
  };
  return { ...bundle, visual };
}
function bindings(pack: LookDefinition) {
  let visual = 0;
  return Object.fromEntries(
    pack.slots.map((slot) => [
      slot.id,
      slot.ownerKind === 'caption-clip' ? 'caption' : 'text-clean-title-seed-' + visual++ + '-0',
    ]),
  );
}
function nonNeutral(pack: LookDefinition): Record<string, number | string | boolean> {
  return Object.fromEntries(
    pack.controls.map((control) => [
      control.id,
      control.kind === 'scalar'
        ? 0.83
        : control.kind === 'boolean'
          ? !control.default
          : control.kind === 'enum'
            ? control.options.at(-1)!
            : control.kind === 'font'
              ? control.families.at(-1)!
              : control.palettePairs.at(-1)!.id,
    ]),
  );
}
describe('native Living Looks saved-project parity', () => {
  let directory: string, database: string, store: SqliteProjectHeadStore;
  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'joy-look-native-evidence-'));
    database = join(directory, 'project.sqlite3');
    vi.stubEnv('HOME', directory);
    vi.stubEnv('USERPROFILE', directory);
    vi.stubEnv('JOY_MEDIA_HOME', directory);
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
    store.close();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });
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
  async function prepare(kind: string, target: string, params?: unknown) {
    const result = await invoke(
      ['prepare', kind, target],
      params === undefined ? {} : { params: JSON.stringify(params) },
    );
    expect(result.code, JSON.stringify(result.value)).toBe(0);
    const path = join(directory, 'plan-' + result.value.requestKey + '.json');
    writeFileSync(path, JSON.stringify(result.value));
    return { plan: result.value, path };
  }
  for (const pack of BUILT_IN_LOOK_PACKS)
    it('native prepare/apply matches Desktop ' + pack.id, async () => {
      const before = store.readHead(projectId)!;
      const controls = nonNeutral(pack),
        entityBindings = bindings(pack);
      const prepared = await prepare('look.apply', pack.id, { bindings: entityBindings, controls });
      expect(store.readHead(projectId)).toEqual(before);
      const desktop = prepareLookPlan(
        {
          definition: pack,
          definitionVersion: pack.version,
          compositionId: 'root',
          compositionDurationUs: 4_000_000,
          format: 'landscape',
          entityBindings,
          controlValues: controls,
          overriddenBindingIds: [],
          resolvedFonts: {},
        },
        'Compare native Look',
        Object.fromEntries(
          Object.values(before.bundle.visual.visualObjects).map((object) => [
            object.id,
            object.text ?? '',
          ]),
        ),
      );
      expect(desktop.ok).toBe(true);
      const draft = compileJoyCodeCompoundDraft({
        planId: 'desktop-look',
        baseRevision: before.revision,
        timeline: before.bundle.timeline,
        visualProject: before.bundle.visual,
        operations: desktop.plan!.operations,
      });
      expect(draft.ok, JSON.stringify(draft)).toBe(true);
      const dry = await invoke(['apply', prepared.path], { apply: false, dryRun: true });
      expect(dry.code).toBe(0);
      expect(store.readHead(projectId)).toEqual(before);
      const applied = await invoke(['apply', prepared.path]);
      expect(applied.code, JSON.stringify(applied.value)).toBe(0);
      const after = store.readHead(projectId)!;
      if (draft.ok) expect(after.bundle.visual).toEqual(draft.document);
      expect(
        after.bundle.lookInstances.instances[prepared.plan.operation.instanceId],
      ).toMatchObject({ definitionId: pack.id, entityBindings, controlValues: controls });
      const replay = await invoke(['apply', prepared.path]);
      expect(replay.value).toEqual(applied.value);
      expect(store.readHead(projectId)).toEqual(after);
      expect((await invoke(['undo', prepared.path])).code).toBe(0);
      expect(store.readHead(projectId)!.bundle).toEqual(before.bundle);
    });
  it('discovers five packs and persisted instances through the versioned machine route', async () => {
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    try {
      expect(
        await runCli([
          'edit',
          'looks',
          '--project',
          projectId,
          '--format',
          'json',
          '--non-interactive',
        ]),
      ).toBe(0);
      const result = JSON.parse(String(stdout.mock.calls[0]?.[0]));
      expect(result).toMatchObject({ ok: true });
      expect(JSON.stringify(result)).toContain('music-pulse');
    } finally {
      stdout.mockRestore();
    }
  });
  it('review R2 updates, protects a manual key, explicitly resets it, and detaches without altering visual bytes', async () => {
    const pack = BUILT_IN_LOOK_PACKS[0]!,
      entityBindings = bindings(pack);
    const first = await prepare('look.apply', pack.id, {
      bindings: entityBindings,
      controls: nonNeutral(pack),
    });
    expect((await invoke(['apply', first.path])).code).toBe(0);
    const id = first.plan.operation.instanceId;
    const target = pack.bindingTargets.find(
      (target) => target.channel === 'keyframe' && target.propertyId === 'opacity',
    )!;
    const object = entityBindings[target.ownerSlotId]!;
    const manual = await invoke(['prepare', 'motion.setKeyframe'], {
      object,
      property: 'opacity',
      at: 1,
      value: 0.37,
    });
    expect(manual.code, JSON.stringify(manual.value)).toBe(0);
    const manualPath = join(directory, 'manual.json');
    writeFileSync(manualPath, JSON.stringify(manual.value));
    const manualApplied = await invoke(['apply', manualPath]);
    expect(manualApplied.code, JSON.stringify(manualApplied.value)).toBe(0);
    const manualHead = store.readHead(projectId)!;
    expect(manualHead.bundle.lookInstances.instances[id]?.overriddenBindingIds).toContain(
      target.bindingId,
    );
    const update = await prepare('look.update', id, { controls: { energy: 0.11 } });
    expect((await invoke(['apply', update.path])).code).toBe(0);
    const channel = canonicalBindingKey({
      ownerKind: 'visual-object',
      ownerId: object,
      propertyId: 'opacity',
      timeDomain: 'composition',
    });
    expect(store.readHead(projectId)!.bundle.visual.propertyAnimations?.[channel]).toEqual(
      manualHead.bundle.visual.propertyAnimations?.[channel],
    );
    const resetHead = store.readHead(projectId)!;
    const desktopReset = prepareLookPlan(
      {
        definition: pack,
        definitionVersion: pack.version,
        compositionId: 'root',
        compositionDurationUs: 4_000_000,
        format: 'landscape',
        entityBindings,
        controlValues: update.plan.operation.controls,
        overriddenBindingIds: resetHead.bundle.lookInstances.instances[id]!.overriddenBindingIds,
        resetBindingIds: [target.bindingId],
        resolvedFonts: {},
      },
      'Reset reviewed Look override',
      {},
      resetHead.bundle.visual,
    );
    expect(desktopReset.ok).toBe(true);
    const desktopDraft = compileJoyCodeCompoundDraft({
      planId: 'reset-look',
      baseRevision: resetHead.revision,
      timeline: resetHead.bundle.timeline,
      visualProject: resetHead.bundle.visual,
      operations: desktopReset.plan!.operations,
    });
    expect(desktopDraft.ok, JSON.stringify(desktopDraft)).toBe(true);
    const reset = await prepare('look.resetOverrides', id, { bindingIds: [target.bindingId] });
    expect((await invoke(['apply', reset.path])).code).toBe(0);
    expect(
      store.readHead(projectId)!.bundle.lookInstances.instances[id]?.overriddenBindingIds,
    ).not.toContain(target.bindingId);
    const resetCurve =
      store.readHead(projectId)!.bundle.visual.propertyAnimations?.[channel]?.value;
    expect(resetCurve?.kind).toBe('scalar');
    if (resetCurve?.kind === 'scalar')
      expect(resetCurve.curve.keyframes.some((key) => key.timeUs === 1_000_000)).toBe(false);
    if (desktopDraft.ok)
      expect(store.readHead(projectId)!.bundle.visual).toEqual(desktopDraft.document);
    const beforeDetach = store.readHead(projectId)!.bundle;
    const detach = await prepare('look.detach', id);
    expect((await invoke(['apply', detach.path])).code).toBe(0);
    expect(store.readHead(projectId)!.bundle.visual).toEqual(beforeDetach.visual);
    expect(store.readHead(projectId)!.bundle.lookInstances.instances[id]).toBeUndefined();
    expect((await invoke(['undo', detach.path])).code).toBe(0);
    expect(store.readHead(projectId)!.bundle).toEqual(beforeDetach);
  });
  it.each([
    { bindings: { headline: 'missing' } },
    { bindings: { headline: 'text-clean-title-seed-0-0' }, controls: { unexpected: 1 } },
    { bindings: { headline: 'text-clean-title-seed-0-0' }, controls: { energy: 2 } },
    { bindings: { headline: 'text-clean-title-seed-0-0' }, controls: { energy: '0.5' } },
    { bindings: { headline: 'text-clean-title-seed-0-0' }, bakeFromAudio: 'true' },
    { bindings: { headline: 'text-clean-title-seed-0-0' }, arbitraryCode: 'x' },
  ])('refuses invalid Look arguments without native writes: %j', async (params) => {
    const before = store.readHead(projectId)!;
    expect(
      (
        await invoke(['prepare', 'look.apply', 'editorial-clean'], {
          params: JSON.stringify(params),
        })
      ).code,
    ).not.toBe(0);
    expect(store.readHead(projectId)).toEqual(before);
  });
  it('rejects an unknown saved override against the pinned definition at the operation boundary', async () => {
    const first = await prepare('look.apply', 'editorial-clean', {
      bindings: { headline: 'text-clean-title-seed-0-0' },
    });
    expect((await invoke(['apply', first.path])).code).toBe(0);
    const current = store.readHead(projectId)!,
      instanceId = first.plan.operation.instanceId;
    const stored = current.bundle.lookInstances.instances[instanceId]!;
    const bundle = {
      ...current.bundle,
      lookInstances: {
        ...current.bundle.lookInstances,
        instances: {
          [instanceId]: { ...stored, overriddenBindingIds: ['unknown-definition-binding'] },
        },
      },
    };
    store.commit({
      projectId,
      expectedRevision: current.revision,
      requestKey: 'unknown-override',
      policyDigest: 'fixture',
      operationDigest: 'unknown-override',
      bundle,
    });
    const before = store.readHead(projectId)!;
    expect((await invoke(['prepare', 'look.update', instanceId], { params: '{}' })).code).not.toBe(
      0,
    );
    expect(store.readHead(projectId)).toEqual(before);
  });
  it('refuses foreign scope flags instead of dropping them', async () => {
    const before = store.readHead(projectId)!;
    for (const extra of [
      { composition: 'other' },
      { object: 'x' },
      { scope: 'output' },
      { track: 'captions' },
    ]) {
      expect(
        (
          await invoke(['prepare', 'look.apply', 'editorial-clean'], {
            params: JSON.stringify({ bindings: { headline: 'text-clean-title-seed-0-0' } }),
            ...extra,
          })
        ).code,
      ).not.toBe(0);
      expect(store.readHead(projectId)).toEqual(before);
    }
  });
  it('refuses a locked target and a stale reviewed plan without partial appearance or instance writes', async () => {
    const first = await prepare('look.apply', 'editorial-clean', {
      bindings: { headline: 'text-clean-title-seed-0-0' },
    });
    const before = store.readHead(projectId)!;
    const locked = {
      ...before.bundle,
      timeline: {
        ...before.bundle.timeline,
        compositions: {
          ...before.bundle.timeline.compositions,
          root: {
            ...before.bundle.timeline.compositions.root!,
            tracks: before.bundle.timeline.compositions.root!.tracks.map((track) =>
              track.id === 'text-track-seed-0' ? { ...track, locked: true } : track,
            ),
          },
        },
      },
    };
    store.commit({
      projectId,
      expectedRevision: before.revision,
      requestKey: 'lock',
      policyDigest: 'fixture',
      operationDigest: 'lock',
      bundle: locked,
    });
    const current = store.readHead(projectId)!;
    expect((await invoke(['apply', first.path])).code).not.toBe(0);
    expect(
      (
        await invoke(['prepare', 'look.apply', 'editorial-clean'], {
          params: JSON.stringify({ bindings: { headline: 'text-clean-title-seed-0-0' } }),
        })
      ).code,
    ).not.toBe(0);
    expect(store.readHead(projectId)).toEqual(current);
  });
  it('rejects a re-digested plan with an altered pinned definition', async () => {
    const first = await prepare('look.apply', 'editorial-clean', {
      bindings: { headline: 'text-clean-title-seed-0-0' },
    });
    const before = store.readHead(projectId)!;
    const { operationDigest: _, ...intent } = first.plan;
    intent.operation.definitionVersion++;
    writeFileSync(
      first.path,
      JSON.stringify({
        ...intent,
        operationDigest: createHash('sha256').update(JSON.stringify(intent)).digest('hex'),
      }),
    );
    expect((await invoke(['apply', first.path])).code).not.toBe(0);
    expect(store.readHead(projectId)).toEqual(before);
  });
  it('supports the actual Studio edit preview and decline path', async () => {
    const input = Object.assign(new PassThrough(), { isTTY: true }),
      output = Object.assign(new PassThrough(), { isTTY: true, columns: 100 });
    let transcript = '';
    output.on('data', (chunk) => {
      transcript += String(chunk);
    });
    const before = store.readHead(projectId)!;
    input.end(
      'edit look.apply editorial-clean --params \'{"bindings":{"headline":"text-clean-title-seed-0-0"}}\'\ndiscard\nquit\n',
    );
    const code = await handleStudioCommand(
      [],
      { project: projectId, sqlitePath: database, json: false, apply: false } as CliFlags,
      parseStudioEditArguments,
      { input, output },
    );
    expect(code).toBe(0);
    expect(transcript).toContain('look.apply');
    expect(transcript).not.toContain('Could not prepare edit');
    expect(store.readHead(projectId)).toEqual(before);
  });

  function saveReviewedIntent(plan: Record<string, unknown>, path: string) {
    const { operationDigest: _digest, ...intent } = plan;
    const result = {
      ...intent,
      operationDigest: createHash('sha256').update(JSON.stringify(intent)).digest('hex'),
    };
    writeFileSync(path, JSON.stringify(result));
    return result;
  }
  function fixtureCommit(bundle: ProjectDocumentBundle, key: string) {
    const current = store.readHead(projectId)!;
    store.commit({
      projectId,
      expectedRevision: current.revision,
      requestKey: key,
      policyDigest: 'fixture',
      operationDigest: key,
      bundle,
    });
  }
  it.each(['bindings', 'controls'])(
    'review R2 rejects explicit null %s on fresh update',
    async (field) => {
      const first = await prepare('look.apply', 'editorial-clean', {
        bindings: { headline: 'text-clean-title-seed-0-0' },
      });
      expect((await invoke(['apply', first.path])).code).toBe(0);
      const before = store.readHead(projectId)!;
      expect(
        (
          await invoke(['prepare', 'look.update', first.plan.operation.instanceId], {
            params: JSON.stringify({ [field]: null }),
          })
        ).code,
      ).not.toBe(0);
      expect(store.readHead(projectId)).toEqual(before);
    },
  );
  it.each(['binding', 'control'])(
    'review R2 rejects omitted effective %s in a re-digested saved update',
    async (field) => {
      const first = await prepare('look.apply', 'editorial-clean', {
        bindings: bindings(BUILT_IN_LOOK_PACKS[0]!),
        controls: nonNeutral(BUILT_IN_LOOK_PACKS[0]!),
      });
      expect((await invoke(['apply', first.path])).code).toBe(0);
      const update = await prepare('look.update', first.plan.operation.instanceId, {
        controls: { energy: 0.11 },
      });
      if (field === 'binding') delete update.plan.operation.bindings.deck;
      else delete update.plan.operation.controls.energy;
      saveReviewedIntent(update.plan, update.path);
      const before = store.readHead(projectId)!;
      expect((await invoke(['apply', update.path])).code).not.toBe(0);
      expect(store.readHead(projectId)).toEqual(before);
    },
  );
  it('review R2 rejects a saved reset with an empty reset list', async () => {
    const first = await prepare('look.apply', 'editorial-clean', {
      bindings: { headline: 'text-clean-title-seed-0-0' },
    });
    expect((await invoke(['apply', first.path])).code).toBe(0);
    const reset = await prepare('look.resetOverrides', first.plan.operation.instanceId, {
      bindingIds: ['headline-opacity'],
    });
    reset.plan.operation.resetBindingIds = [];
    saveReviewedIntent(reset.plan, reset.path);
    const before = store.readHead(projectId)!;
    expect((await invoke(['apply', reset.path])).code).not.toBe(0);
    expect(store.readHead(projectId)).toEqual(before);
  });
  it('review R2 protects every binding assigned to one manually edited channel', async () => {
    const pack = BUILT_IN_LOOK_PACKS[0]!,
      entityBindings = bindings(pack);
    entityBindings.deck = entityBindings.headline!;
    const first = await prepare('look.apply', pack.id, {
      bindings: entityBindings,
      controls: nonNeutral(pack),
    });
    expect((await invoke(['apply', first.path])).code).toBe(0);
    const manual = await invoke(['prepare', 'motion.setKeyframe'], {
      object: entityBindings.headline,
      property: 'opacity',
      at: 1,
      value: 0.37,
    });
    expect(manual.code).toBe(0);
    const manualPath = join(directory, 'duplicate-channel-manual.json');
    writeFileSync(manualPath, JSON.stringify(manual.value));
    expect((await invoke(['apply', manualPath])).code).toBe(0);
    const before = store.readHead(projectId)!;
    const instance = before.bundle.lookInstances.instances[first.plan.operation.instanceId]!;
    expect(instance.overriddenBindingIds).toEqual(
      expect.arrayContaining(['headline-opacity', 'deck-opacity']),
    );
    const channel = canonicalBindingKey({
      ownerKind: 'visual-object',
      ownerId: entityBindings.headline!,
      propertyId: 'opacity',
      timeDomain: 'composition',
    });
    const update = await prepare('look.update', instance.id, { controls: { energy: 0.02 } });
    expect((await invoke(['apply', update.path])).code).toBe(0);
    expect(store.readHead(projectId)!.bundle.visual.propertyAnimations![channel]).toEqual(
      before.bundle.visual.propertyAnimations![channel],
    );
  });
  it('review R2 allows the actual unique child-caption Desktop scope and rejects its locked owner', async () => {
    const before = store.readHead(projectId)!;
    const visual = before.bundle.visual,
      root = visual.compositions.root!;
    const captionTrack = root.tracks.find((track) =>
      track.clips.some((clip) => clip.id === 'caption'),
    )!;
    const moved: ProjectDocumentBundle = {
      ...before.bundle,
      visual: {
        ...visual,
        compositions: {
          ...visual.compositions,
          root: { ...root, tracks: root.tracks.filter((track) => track !== captionTrack) },
          child: { ...root, id: 'child', tracks: [captionTrack] },
        },
        universalTimeline: {
          ...visual.universalTimeline!,
          items: visual.universalTimeline!.items.map((item) =>
            item.id === 'caption' ? { ...item, compositionId: 'child' } : item,
          ),
        },
      },
      timeline: {
        ...before.bundle.timeline,
        compositions: {
          ...before.bundle.timeline.compositions,
          child: { ...before.bundle.timeline.compositions.root!, id: 'child', tracks: [] },
        },
      },
    };
    fixtureCommit(moved, 'caption-child');
    const first = await prepare('look.apply', 'editorial-clean', {
      bindings: bindings(BUILT_IN_LOOK_PACKS[0]!),
    });
    expect(first.plan.operation.compositionId).toBe('root');
    expect((await invoke(['apply', first.path])).code).toBe(0);
    expect(
      store.readHead(projectId)!.bundle.visual.compositions.child!.tracks[0]!.clips[0],
    ).not.toEqual(captionTrack.clips[0]);
    expect((await invoke(['undo', first.path])).code).toBe(0);
    const restored = store.readHead(projectId)!;
    fixtureCommit(
      {
        ...restored.bundle,
        visual: {
          ...restored.bundle.visual,
          compositions: {
            ...restored.bundle.visual.compositions,
            child: {
              ...restored.bundle.visual.compositions.child!,
              tracks: [{ ...captionTrack, locked: true }],
            },
          },
        },
      },
      'caption-child-lock',
    );
    const locked = store.readHead(projectId)!;
    expect(
      (
        await invoke(['prepare', 'look.apply', 'editorial-clean'], {
          params: JSON.stringify({ bindings: bindings(BUILT_IN_LOOK_PACKS[0]!) }),
        })
      ).code,
    ).not.toBe(0);
    expect(store.readHead(projectId)).toEqual(locked);
  });
  it('review R2 preserves a title whose only copy is stored in textDocument', async () => {
    const before = store.readHead(projectId)!,
      objectId = 'text-clean-title-seed-0-0';
    const object = before.bundle.visual.visualObjects[objectId]!;
    const { text: _text, ...rest } = object;
    const document = textDocumentFromString('Document only: سلام', 'saved-block');
    fixtureCommit(
      {
        ...before.bundle,
        visual: {
          ...before.bundle.visual,
          visualObjects: {
            ...before.bundle.visual.visualObjects,
            [objectId]: { ...rest, textDocument: document },
          },
        },
      },
      'text-document-only',
    );
    const first = await prepare('look.apply', 'editorial-clean', {
      bindings: { headline: objectId },
    });
    expect((await invoke(['apply', first.path])).code).toBe(0);
    expect(store.readHead(projectId)!.bundle.visual.visualObjects[objectId]!.textDocument).toEqual(
      document,
    );
  });
  it('review R2 replays and undoes an exact historical receipt without the current definition', async () => {
    const prepared = await prepare('look.apply', 'editorial-clean', {
      bindings: { headline: 'text-clean-title-seed-0-0' },
    });
    prepared.plan.operation.definitionDigest = '0'.repeat(64);
    const historical = saveReviewedIntent(prepared.plan, prepared.path);
    const before = store.readHead(projectId)!;
    const receipt = store.commitWithUndo({
      projectId,
      expectedRevision: before.revision,
      requestKey: prepared.plan.requestKey,
      policyDigest: prepared.plan.policyDigest,
      operationDigest: historical.operationDigest,
      bundle: {
        ...before.bundle,
        visual: { ...before.bundle.visual, title: 'Historical approved Look result' },
      },
    });
    const current = store.readHead(projectId)!;
    const replay = await invoke(['apply', prepared.path]);
    expect(replay.code, JSON.stringify(replay.value)).toBe(0);
    expect(replay.value.receipt).toEqual(receipt);
    expect(store.readHead(projectId)).toEqual(current);
    expect((await invoke(['undo', prepared.path])).code).toBe(0);
    expect(store.readHead(projectId)!.bundle).toEqual(before.bundle);
  });
  it('review R2 refuses cancellation before synchronous preparation and immediately after compile', async () => {
    const first = await prepare('look.apply', 'editorial-clean', {
      bindings: { headline: 'text-clean-title-seed-0-0' },
    });
    const before = store.readHead(projectId)!;
    const early = new AbortController();
    early.abort(new Error('early cancel'));
    await expect(
      invoke(['prepare', 'look.apply', 'editorial-clean'], {
        params: JSON.stringify({ bindings: { headline: 'text-clean-title-seed-0-0' } }),
        machine: { signal: early.signal },
      }),
    ).rejects.toThrow('early cancel');
    const late = new AbortController(),
      original = motionCore.compileLook;
    const spy = vi.spyOn(motionCore, 'compileLook').mockImplementation((input) => {
      const result = original(input);
      late.abort(new Error('cancel after compile'));
      return result;
    });
    try {
      await expect(
        invoke(['apply', first.path], { machine: { signal: late.signal } }),
      ).rejects.toThrow('cancel after compile');
    } finally {
      spy.mockRestore();
    }
    expect(store.readHead(projectId)).toEqual(before);
  });
  it('review R2 accepts bounded machine timeouts on Look prepare and file apply', async () => {
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    try {
      const params = JSON.stringify({ bindings: { headline: 'text-clean-title-seed-0-0' } });
      const code = await runCli([
        'edit',
        'prepare',
        'look.apply',
        'editorial-clean',
        '--params',
        params,
        '--project',
        projectId,
        '--format',
        'json',
        '--non-interactive',
        '--timeout-ms',
        '10000',
      ]);
      expect(code).toBe(0);
      const frame = JSON.parse(String(stdout.mock.calls.at(-1)?.[0]));
      const path = join(directory, 'machine-timeout.json');
      writeFileSync(path, JSON.stringify(frame.result));
      expect(
        await runCli([
          'edit',
          'apply',
          path,
          '--apply',
          '--project',
          projectId,
          '--format',
          'json',
          '--non-interactive',
          '--timeout-ms',
          '10000',
        ]),
      ).toBe(0);
    } finally {
      stdout.mockRestore();
    }
  });

  it.each(['prepare', 'apply'] as const)(
    'review R2 expires a synchronous %s before any publication',
    async (action) => {
      const prepared = await prepare('look.apply', 'editorial-clean', {
        bindings: { headline: 'text-clean-title-seed-0-0' },
      });
      const before = store.readHead(projectId)!;
      let now = 0;
      const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
      const original = motionCore.compileLook;
      const compiler = vi.spyOn(motionCore, 'compileLook').mockImplementation((input) => {
        const result = original(input);
        now = 20_000;
        return result;
      });
      const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
      try {
        const args =
          action === 'prepare'
            ? [
                'edit',
                'prepare',
                'look.apply',
                'editorial-clean',
                '--params',
                JSON.stringify({ bindings: { headline: 'text-clean-title-seed-0-0' } }),
              ]
            : ['edit', 'apply', prepared.path, '--apply'];
        expect(
          await runCli([
            ...args,
            '--project',
            projectId,
            '--format',
            'json',
            '--non-interactive',
            '--timeout-ms',
            '10000',
          ]),
        ).toBe(1);
        expect(String(stdout.mock.calls.at(-1)?.[0])).toContain('REQUEST_TIMEOUT');
        expect(store.readHead(projectId)).toEqual(before);
      } finally {
        stdout.mockRestore();
        compiler.mockRestore();
        clock.mockRestore();
      }
    },
  );
  it('review R2 routes a Studio interrupt through the live audio preparation signal', async () => {
    const input = Object.assign(new PassThrough(), { isTTY: true });
    const output = Object.assign(new PassThrough(), { isTTY: true, columns: 100 });
    const before = store.readHead(projectId)!;
    let captured: AbortSignal | undefined;
    const decoder = vi
      .spyOn(nativeLookAudio, 'prepareNativeLookAudio')
      .mockImplementation((_database, _head, _operation, signal) => {
        captured = signal;
        return new Promise((_resolve, reject) => {
          if (signal === undefined) {
            input.end();
            reject(new Error('Missing Studio signal'));
            return;
          }
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          input.write('\u0003');
        });
      });
    try {
      const running = handleStudioCommand(
        [],
        { project: projectId, sqlitePath: database, json: false, apply: false } as CliFlags,
        parseStudioEditArguments,
        { input, output },
      );
      input.write(
        'edit look.apply editorial-clean --params \'{"bindings":{"headline":"text-clean-title-seed-0-0"},"bakeFromAudio":true}\'\n',
      );
      expect(await running).toBe(130);
      expect(captured?.aborted).toBe(true);
      expect(store.readHead(projectId)).toEqual(before);
    } finally {
      input.end();
      decoder.mockRestore();
    }
  });

  it.each([
    'EDIT_LOOK_AUDIO_EMPTY',
    'EDIT_LOOK_AUDIO_DECODE_FAILED',
    'EDIT_LOOK_AUDIO_DECODER_UNAVAILABLE',
  ])(
    'review R2 keeps injected native refusal %s typed and redacted in the real machine route',
    async (code) => {
      const before = store.readHead(projectId)!;
      const decoder = vi
        .spyOn(nativeLookAudio, 'prepareNativeLookAudio')
        .mockRejectedValue(
          new CommandFailure(code, 'C:\\private\\audio.m4a native decoder detail', 2),
        );
      const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
      try {
        expect(
          await runCli([
            'edit',
            'prepare',
            'look.apply',
            'editorial-clean',
            '--params',
            JSON.stringify({
              bindings: { headline: 'text-clean-title-seed-0-0' },
              bakeFromAudio: true,
            }),
            '--project',
            projectId,
            '--format',
            'json',
            '--non-interactive',
          ]),
        ).toBe(2);
        const frame = JSON.parse(String(stdout.mock.calls.at(-1)?.[0]));
        expect(frame).toMatchObject({ schemaVersion: 1, ok: false, error: { code } });
        expect(JSON.stringify(frame)).not.toContain('private');
        expect(store.readHead(projectId)).toEqual(before);
      } finally {
        stdout.mockRestore();
        decoder.mockRestore();
      }
    },
  );
  it('review R2 reports an actual saved scope refusal through the versioned machine envelope', async () => {
    const prepared = await prepare('look.apply', 'editorial-clean', {
      bindings: { headline: 'text-clean-title-seed-0-0' },
    });
    prepared.plan.operation.compositionId = 'different';
    saveReviewedIntent(prepared.plan, prepared.path);
    const before = store.readHead(projectId)!;
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    try {
      expect(
        await runCli([
          'edit',
          'apply',
          prepared.path,
          '--apply',
          '--project',
          projectId,
          '--format',
          'json',
          '--non-interactive',
        ]),
      ).toBe(2);
      expect(JSON.parse(String(stdout.mock.calls.at(-1)?.[0]))).toMatchObject({
        schemaVersion: 1,
        ok: false,
        error: { code: 'EDIT_LOOK_SCOPE_MISMATCH' },
      });
      expect(store.readHead(projectId)).toEqual(before);
    } finally {
      stdout.mockRestore();
    }
  });
  it('review R2 reconciles changed audio bake timestamps identically in the native and Desktop compilers', async () => {
    const pack = BUILT_IN_LOOK_PACKS[0]!,
      entityBindings = bindings(pack),
      controls = nonNeutral(pack);
    const first = await prepare('look.apply', pack.id, { bindings: entityBindings, controls });
    expect((await invoke(['apply', first.path])).code).toBe(0);
    const update = await prepare('look.update', first.plan.operation.instanceId, {});
    let head = store.readHead(projectId)!;
    const target = pack.bindingTargets.find(
      (binding) => binding.channel === 'keyframe' && binding.propertyId === 'opacity',
    )!;
    const channel = canonicalBindingKey({
      ownerKind: target.ownerKind,
      ownerId: entityBindings[target.ownerSlotId]!,
      propertyId: target.propertyId,
      timeDomain: target.timeDomain,
    });
    for (const times of [
      [0, 500_000],
      [0, 750_000, 1_000_000],
    ]) {
      const bakes = [
        {
          bindingId: target.bindingId,
          keys: times.map((timeUs, index) => ({ timeUs, value: 0.2 + 0.2 * index })),
        },
      ];
      const operation = {
        ...update.plan.operation,
        bakeFromAudio: true,
        audioAuthority: {
          clipId: 'synthetic-compiler-input',
          assetId: 'synthetic',
          sha256: '0'.repeat(64),
          bytes: 8,
          startUs: 0,
          durationUs: 4_000_000,
          sourceInUs: 0,
          bakeDigest: lookBakeDigest(bakes),
        },
      };
      const native = compileNativeLook(head, operation, bakes);
      const desktop = prepareLookPlan(
        {
          definition: pack,
          definitionVersion: pack.version,
          compositionId: 'root',
          compositionDurationUs: 4_000_000,
          format: 'landscape',
          entityBindings,
          controlValues: controls,
          overriddenBindingIds: [],
          resolvedFonts: {},
          audioBakes: bakes,
        },
        'Re-bake reviewed channel',
        {},
        head.bundle.visual,
      );
      expect(desktop.ok).toBe(true);
      const draft = compileJoyCodeCompoundDraft({
        planId: 'rebake',
        baseRevision: head.revision,
        timeline: head.bundle.timeline,
        visualProject: head.bundle.visual,
        operations: desktop.plan!.operations,
      });
      expect(draft.ok, JSON.stringify(draft)).toBe(true);
      if (draft.ok) expect(native.visual).toEqual(draft.document);
      const curve = native.visual.propertyAnimations?.[channel]?.value;
      expect(curve?.kind).toBe('scalar');
      if (curve?.kind === 'scalar')
        expect(curve.curve.keyframes.map((key) => key.timeUs)).toEqual(times);
      head = { ...head, bundle: native };
    }
  });

  async function r3Manual(objectId: string, at: number, value: number) {
    const prepared = await invoke(['prepare', 'motion.setKeyframe'], {
      object: objectId,
      property: 'opacity',
      at,
      value,
    });
    expect(prepared.code, JSON.stringify(prepared.value)).toBe(0);
    const path = join(directory, 'r3-manual-' + at + '.json');
    writeFileSync(path, JSON.stringify(prepared.value));
    expect((await invoke(['apply', path])).code).toBe(0);
  }
  function r3Desktop(head: ProjectHead, input: Parameters<typeof prepareLookPlan>[0]) {
    const prepared = prepareLookPlan(input, 'Focused R3 Look boundary', {}, head.bundle.visual);
    if (!prepared.ok) return { prepared, draft: undefined };
    return {
      prepared,
      draft: compileJoyCodeCompoundDraft({
        planId: 'r3-look',
        baseRevision: head.revision,
        timeline: head.bundle.timeline,
        visualProject: head.bundle.visual,
        operations: prepared.plan!.operations,
      }),
    };
  }
  function r3Input(
    pack: LookDefinition,
    entityBindings: Record<string, string>,
    controls: Record<string, number | string | boolean>,
  ) {
    return {
      definition: pack,
      definitionVersion: pack.version,
      compositionId: 'root',
      compositionDurationUs: 4_000_000,
      format: 'landscape' as const,
      entityBindings,
      controlValues: controls,
      overriddenBindingIds: [],
      resolvedFonts: {},
    };
  }
  it.each(['native', 'desktop'] as const)(
    'review R3 ordinary first apply preserves unrelated preexisting keys in %s',
    async (host) => {
      const pack = BUILT_IN_LOOK_PACKS[0]!,
        entityBindings = bindings(pack);
      const controls = nonNeutral(pack),
        owner = entityBindings.headline!;
      await r3Manual(owner, 0, 0.25);
      await r3Manual(owner, 1, 0.37);
      const before = store.readHead(projectId)!;
      const channel = canonicalBindingKey({
        ownerKind: 'visual-object',
        ownerId: owner,
        propertyId: 'opacity',
        timeDomain: 'composition',
      });
      let visual = before.bundle.visual;
      if (host === 'native') {
        const operation = await prepare('look.apply', pack.id, {
          bindings: entityBindings,
          controls,
        });
        expect((await invoke(['apply', operation.path])).code).toBe(0);
        visual = store.readHead(projectId)!.bundle.visual;
        expect((await invoke(['undo', operation.path])).code).toBe(0);
        expect(store.readHead(projectId)!.bundle).toEqual(before.bundle);
      } else {
        const result = r3Desktop(before, r3Input(pack, entityBindings, controls));
        expect(result.prepared.ok).toBe(true);
        expect(result.draft?.ok, JSON.stringify(result.draft)).toBe(true);
        if (result.draft?.ok) visual = result.draft.document;
        expect(store.readHead(projectId)).toEqual(before);
      }
      const value = visual.propertyAnimations?.[channel]?.value;
      expect(value?.kind).toBe('scalar');
      if (value?.kind !== 'scalar') return;
      expect(value.curve.keyframes.find((key) => key.timeUs === 1_000_000)?.value).toBe(0.37);
      expect(value.curve.keyframes.find((key) => key.timeUs === 0)?.value).toBe(1);
    },
  );
  it.each(['native', 'desktop'] as const)(
    'review R3 refuses partial alias reset and accepts explicit full reset in %s',
    async (host) => {
      const pack = BUILT_IN_LOOK_PACKS[0]!,
        entityBindings = bindings(pack);
      entityBindings.deck = entityBindings.headline!;
      const controls = nonNeutral(pack);
      const initial = await prepare('look.apply', pack.id, { bindings: entityBindings, controls });
      expect((await invoke(['apply', initial.path])).code).toBe(0);
      await r3Manual(entityBindings.headline!, 1, 0.37);
      const before = store.readHead(projectId)!;
      const instance = before.bundle.lookInstances.instances[initial.plan.operation.instanceId]!;
      expect(instance.overriddenBindingIds).toEqual(
        expect.arrayContaining(['headline-opacity', 'deck-opacity']),
      );
      const channel = canonicalBindingKey({
        ownerKind: 'visual-object',
        ownerId: entityBindings.headline!,
        propertyId: 'opacity',
        timeDomain: 'composition',
      });
      let visual = before.bundle.visual;
      if (host === 'native') {
        const refused = await invoke(['prepare', 'look.resetOverrides', instance.id], {
          params: JSON.stringify({ bindingIds: ['headline-opacity'] }),
        });
        expect(refused.code).not.toBe(0);
        expect(store.readHead(projectId)).toEqual(before);
        const reset = await prepare('look.resetOverrides', instance.id, {
          bindingIds: ['headline-opacity', 'deck-opacity'],
        });
        expect((await invoke(['apply', reset.path])).code).toBe(0);
        visual = store.readHead(projectId)!.bundle.visual;
        expect(
          store.readHead(projectId)!.bundle.lookInstances.instances[instance.id]!
            .overriddenBindingIds,
        ).not.toContain('headline-opacity');
        expect(
          store.readHead(projectId)!.bundle.lookInstances.instances[instance.id]!
            .overriddenBindingIds,
        ).not.toContain('deck-opacity');
        expect((await invoke(['undo', reset.path])).code).toBe(0);
        expect(store.readHead(projectId)!.bundle).toEqual(before.bundle);
      } else {
        const input = {
          ...r3Input(pack, entityBindings, controls),
          overriddenBindingIds: instance.overriddenBindingIds,
        };
        const partial = prepareLookPlan(
          { ...input, resetBindingIds: ['headline-opacity'] },
          'Partial alias reset',
          {},
          before.bundle.visual,
        );
        expect(partial.ok).toBe(false);
        expect(partial.plan).toBeUndefined();
        expect(partial.compilation.operations).toEqual([]);
        const full = r3Desktop(before, {
          ...input,
          resetBindingIds: ['headline-opacity', 'deck-opacity'],
        });
        expect(full.prepared.ok).toBe(true);
        expect(full.draft?.ok, JSON.stringify(full.draft)).toBe(true);
        if (full.draft?.ok) visual = full.draft.document;
        expect(store.readHead(projectId)).toEqual(before);
      }
      const value = visual.propertyAnimations?.[channel]?.value;
      expect(value?.kind).toBe('scalar');
      if (value?.kind === 'scalar')
        expect(value.curve.keyframes.some((key) => key.timeUs === 1_000_000)).toBe(false);
    },
  );
  it('review R3 rejects an undeclared effective stored control in a re-digested update', async () => {
    const first = await prepare('look.apply', 'editorial-clean', {
      bindings: { headline: 'text-clean-title-seed-0-0' },
    });
    expect((await invoke(['apply', first.path])).code).toBe(0);
    const update = await prepare('look.update', first.plan.operation.instanceId, {
      controls: { energy: 0.11 },
    });
    const current = store.readHead(projectId)!,
      instanceId = first.plan.operation.instanceId;
    const instance = current.bundle.lookInstances.instances[instanceId]!;
    fixtureCommit(
      {
        ...current.bundle,
        lookInstances: {
          ...current.bundle.lookInstances,
          instances: {
            ...current.bundle.lookInstances.instances,
            [instanceId]: {
              ...instance,
              controlValues: { ...instance.controlValues, unknownStored: 0.5 },
            },
          },
        },
      },
      'r3-unknown-control',
    );
    const before = store.readHead(projectId)!;
    const fresh = await invoke(['prepare', 'look.update', instanceId], { params: '{}' });
    expect(fresh.code).not.toBe(0);
    expect(store.readHead(projectId)).toEqual(before);
    update.plan.baseRevision = before.revision;
    saveReviewedIntent(update.plan, update.path);
    expect((await invoke(['apply', update.path])).code).not.toBe(0);
    expect(store.readHead(projectId)).toEqual(before);
  });
  function r3ChildTitle(bundle: ProjectDocumentBundle): ProjectDocumentBundle {
    const trackId = 'text-track-seed-0';
    const classic = bundle.timeline.compositions.root!,
      visual = bundle.visual.compositions.root!;
    const nativeTrack = classic.tracks.find((track) => track.id === trackId)!;
    const visualTrack = visual.tracks.find((track) => track.id === trackId)!;
    return {
      ...bundle,
      timeline: {
        ...bundle.timeline,
        compositions: {
          ...bundle.timeline.compositions,
          root: { ...classic, tracks: classic.tracks.filter((track) => track.id !== trackId) },
          child: {
            ...classic,
            id: 'child',
            durationUs: 2_000_000,
            tracks: [
              {
                ...nativeTrack,
                clips: nativeTrack.clips.map((clip) => ({ ...clip, durationUs: 2_000_000 })),
              },
            ],
          },
        },
      },
      visual: {
        ...bundle.visual,
        compositions: {
          ...bundle.visual.compositions,
          root: { ...visual, tracks: visual.tracks.filter((track) => track.id !== trackId) },
          child: {
            ...visual,
            id: 'child',
            durationUs: 2_000_000,
            tracks: [
              {
                ...visualTrack,
                clips: visualTrack.clips.map((clip) => ({ ...clip, durationUs: 2_000_000 })),
              },
            ],
          },
        },
        universalTimeline: {
          ...bundle.visual.universalTimeline!,
          items: bundle.visual.universalTimeline!.items.map((item) =>
            item.trackId === trackId
              ? { ...item, compositionId: 'child', durationUs: 2_000_000 }
              : item,
          ),
        },
      },
    };
  }
  it('review R3 supports the unique child title with root timing and exact native Undo', async () => {
    fixtureCommit(r3ChildTitle(store.readHead(projectId)!.bundle), 'r3-child-title');
    const before = store.readHead(projectId)!,
      pack = BUILT_IN_LOOK_PACKS[0]!;
    const entityBindings = bindings(pack),
      controls = nonNeutral(pack);
    const desktop = r3Desktop(before, r3Input(pack, entityBindings, controls));
    expect(desktop.prepared.ok).toBe(true);
    expect(desktop.draft?.ok, JSON.stringify(desktop.draft)).toBe(true);
    const first = await prepare('look.apply', pack.id, { bindings: entityBindings, controls });
    expect(first.plan.operation.compositionId).toBe('root');
    expect((await invoke(['apply', first.path])).code).toBe(0);
    const after = store.readHead(projectId)!;
    if (desktop.draft?.ok) expect(after.bundle.visual).toEqual(desktop.draft.document);
    const channel = canonicalBindingKey({
      ownerKind: 'visual-object',
      ownerId: entityBindings.headline!,
      propertyId: 'y',
      timeDomain: 'composition',
    });
    const value = after.bundle.visual.propertyAnimations?.[channel]?.value;
    expect(value?.kind).toBe('scalar');
    if (value?.kind === 'scalar') expect(value.curve.keyframes.at(-1)?.timeUs).toBe(4_000_000);
    expect((await invoke(['undo', first.path])).code).toBe(0);
    expect(store.readHead(projectId)!.bundle).toEqual(before.bundle);
  });
  it.each(['locked', 'ambiguous'] as const)(
    'review R3 refuses a %s child title without writes',
    async (fault) => {
      let changed = r3ChildTitle(store.readHead(projectId)!.bundle);
      if (fault === 'locked') {
        const child = changed.visual.compositions.child!;
        changed = {
          ...changed,
          visual: {
            ...changed.visual,
            compositions: {
              ...changed.visual.compositions,
              child: { ...child, tracks: child.tracks.map((t) => ({ ...t, locked: true })) },
            },
          },
        };
      } else {
        const item = changed.visual.universalTimeline!.items.find(
          (i) => i.trackId === 'text-track-seed-0',
        )!;
        changed = {
          ...changed,
          visual: {
            ...changed.visual,
            universalTimeline: {
              ...changed.visual.universalTimeline!,
              items: [
                ...changed.visual.universalTimeline!.items,
                {
                  ...item,
                  id: 'second-child-owner',
                  withinTrackOrder: 1,
                  source: { kind: 'object', id: 'text-clean-title-seed-0-0' },
                },
              ],
            },
          },
        };
      }
      fixtureCommit(changed, 'r3-child-' + fault);
      const before = store.readHead(projectId)!;
      expect(
        (
          await invoke(['prepare', 'look.apply', 'editorial-clean'], {
            params: JSON.stringify({ bindings: { headline: 'text-clean-title-seed-0-0' } }),
          })
        ).code,
      ).not.toBe(0);
      expect(store.readHead(projectId)).toEqual(before);
    },
  );
  it.each(['prepare', 'apply'] as const)(
    'review R3 maps locked old visual owner through actual machine %s',
    async (action) => {
      const first = await prepare('look.apply', 'editorial-clean', {
        bindings: { headline: 'text-clean-title-seed-0-0' },
      });
      expect((await invoke(['apply', first.path])).code).toBe(0);
      const detach = await prepare('look.detach', first.plan.operation.instanceId);
      const current = store.readHead(projectId)!;
      fixtureCommit(
        {
          ...current.bundle,
          timeline: {
            ...current.bundle.timeline,
            compositions: {
              ...current.bundle.timeline.compositions,
              root: {
                ...current.bundle.timeline.compositions.root!,
                tracks: current.bundle.timeline.compositions.root!.tracks.map((track) =>
                  track.id === 'text-track-seed-0' ? { ...track, locked: true } : track,
                ),
              },
            },
          },
        },
        'r3-old-owner-lock',
      );
      const before = store.readHead(projectId)!;
      detach.plan.baseRevision = before.revision;
      saveReviewedIntent(detach.plan, detach.path);
      const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
      try {
        const args =
          action === 'prepare'
            ? ['edit', 'prepare', 'look.detach', first.plan.operation.instanceId]
            : ['edit', 'apply', detach.path, '--apply'];
        const code = await runCli([
          ...args,
          '--project',
          projectId,
          '--sqlite-path',
          database,
          '--format',
          'json',
          '--non-interactive',
        ]);
        const value = JSON.parse(String(stdout.mock.calls.at(-1)?.[0]));
        expect(code, JSON.stringify(value)).toBe(2);
        expect(value.error.code).toBe('EDIT_TRACK_LOCKED');
        expect(value.ok).toBe(false);
      } finally {
        stdout.mockRestore();
      }
      expect(store.readHead(projectId)).toEqual(before);
    },
  );

  it('review R3 rebakes only the explicitly baked channel and merges unrelated channel keys', async () => {
    const pack = BUILT_IN_LOOK_PACKS[0]!,
      entityBindings = bindings(pack),
      controls = nonNeutral(pack);
    const ownerId = entityBindings.headline!;
    const opacityBinding = {
      ownerKind: 'visual-object' as const,
      ownerId,
      propertyId: 'opacity',
      timeDomain: 'composition' as const,
    };
    const yBinding = { ...opacityBinding, propertyId: 'y' };
    const opacityChannel = canonicalBindingKey(opacityBinding),
      yChannel = canonicalBindingKey(yBinding);
    const before = store.readHead(projectId)!;
    fixtureCommit(
      {
        ...before.bundle,
        visual: {
          ...before.bundle.visual,
          propertyAnimations: {
            [opacityChannel]: {
              binding: opacityBinding,
              value: {
                kind: 'scalar',
                curve: {
                  keyframes: [{ timeUs: 1_000_000, value: 0.37, interpolation: 'linear' }],
                },
              },
            },
            [yChannel]: {
              binding: yBinding,
              value: {
                kind: 'scalar',
                curve: {
                  keyframes: [{ timeUs: 1_000_000, value: 7.25, interpolation: 'linear' }],
                },
              },
            },
          },
        },
      },
      'r3-preexisting-two-channels',
    );
    const prepared = await prepare('look.apply', pack.id, { bindings: entityBindings, controls });
    const head = store.readHead(projectId)!;
    const bakes = [
      {
        bindingId: 'headline-opacity',
        keys: [
          { timeUs: 0, value: 0.2 },
          { timeUs: 500_000, value: 0.8 },
        ],
      },
    ];
    const operation = {
      ...prepared.plan.operation,
      bakeFromAudio: true,
      audioAuthority: {
        clipId: 'synthetic-compiler-input',
        assetId: 'synthetic',
        sha256: '0'.repeat(64),
        bytes: 8,
        startUs: 0,
        durationUs: 4_000_000,
        sourceInUs: 0,
        bakeDigest: lookBakeDigest(bakes),
      },
    };
    const native = compileNativeLook(head, operation, bakes);
    const desktop = r3Desktop(head, {
      ...r3Input(pack, entityBindings, controls),
      audioBakes: bakes,
    });
    expect(desktop.prepared.ok).toBe(true);
    expect(desktop.draft?.ok, JSON.stringify(desktop.draft)).toBe(true);
    if (desktop.draft?.ok) expect(native.visual).toEqual(desktop.draft.document);
    const opacity = native.visual.propertyAnimations![opacityChannel]!.value;
    const y = native.visual.propertyAnimations![yChannel]!.value;
    expect(opacity.kind).toBe('scalar');
    expect(y.kind).toBe('scalar');
    if (opacity.kind === 'scalar')
      expect(opacity.curve.keyframes.map((key) => key.timeUs)).toEqual([0, 500_000]);
    if (y.kind === 'scalar')
      expect(y.curve.keyframes.find((key) => key.timeUs === 1_000_000)?.value).toBe(7.25);
    expect(store.readHead(projectId)).toEqual(head);
  });

  async function r4ProtectedHead(shared = false) {
    const pack = BUILT_IN_LOOK_PACKS[0]!;
    const entityBindings = bindings(pack),
      controls = nonNeutral(pack);
    if (shared) entityBindings.deck = entityBindings.headline!;
    const initial = await prepare('look.apply', pack.id, { bindings: entityBindings, controls });
    expect((await invoke(['apply', initial.path])).code).toBe(0);
    await r3Manual(entityBindings.headline!, 0.32, 0.37);
    await r3Manual(entityBindings.headline!, 1.25, 0.49);
    const head = store.readHead(projectId)!;
    const channel = canonicalBindingKey({
      ownerKind: 'visual-object',
      ownerId: entityBindings.headline!,
      propertyId: 'opacity',
      timeDomain: 'composition',
    });
    const protectedValue = head.bundle.visual.propertyAnimations![channel]!;
    expect(protectedValue.value.kind).toBe('scalar');
    if (protectedValue.value.kind === 'scalar')
      expect(
        protectedValue.value.curve.keyframes.find((key) => key.timeUs === 320_000)?.value,
      ).toBe(0.37);
    return { pack, entityBindings, controls, initial, head, channel, protectedValue };
  }
  const r4SyntheticBakes = [
    {
      bindingId: 'deck-opacity',
      keys: [
        { timeUs: 320_000, value: 0.2 },
        { timeUs: 900_000, value: 0.8 },
      ],
    },
  ];
  function r4AudioOperation(operation: Parameters<typeof compileNativeLook>[1]) {
    // Synthetic compiler input only. Real codec identity is covered by the
    // separate owned source-runtime MP3/M4A oracle, never inferred here.
    return {
      ...operation,
      bakeFromAudio: true,
      audioAuthority: {
        clipId: 'synthetic-compiler-input',
        assetId: 'synthetic',
        sha256: '0'.repeat(64),
        bytes: 8,
        startUs: 0,
        durationUs: 4_000_000,
        sourceInUs: 0,
        bakeDigest: lookBakeDigest(r4SyntheticBakes),
      },
    };
  }
  for (const host of ['native', 'desktop'] as const)
    it.each(['ordinary', 'rebake'] as const)(
      'review R4 refuses %s rebind through a protected physical channel in ' + host,
      async (mode) => {
        const { pack, entityBindings, controls, initial, head, channel, protectedValue } =
          await r4ProtectedHead();
        const nextBindings = { ...entityBindings, deck: entityBindings.headline! };
        const instance = head.bundle.lookInstances.instances[initial.plan.operation.instanceId]!;
        expect(instance.overriddenBindingIds).toContain('headline-opacity');
        expect(instance.overriddenBindingIds).not.toContain('deck-opacity');
        if (host === 'native' && mode === 'ordinary') {
          const fresh = await invoke(['prepare', 'look.update', instance.id], {
            params: JSON.stringify({ bindings: { deck: entityBindings.headline! } }),
          });
          if (fresh.code === 0) {
            // On the old source this executes the actually accepted saved plan,
            // so red evidence captures the overwritten coincident key.
            const path = join(directory, 'r4-accepted-rebind.json');
            writeFileSync(path, JSON.stringify(fresh.value));
            expect((await invoke(['apply', path])).code).toBe(0);
            expect(store.readHead(projectId)!.bundle.visual.propertyAnimations![channel]).toEqual(
              protectedValue,
            );
          }
          expect(fresh.code).toBe(2);
          expect(fresh.value).toMatchObject({ type: 'error', code: 'EDIT_LOOK_COMPILE_REJECTED' });
        } else if (host === 'native') {
          let compiled: ProjectDocumentBundle | undefined, error: unknown;
          try {
            compiled = compileNativeLook(
              head,
              r4AudioOperation({
                ...initial.plan.operation,
                kind: 'look.update',
                bindings: nextBindings,
              }),
              r4SyntheticBakes,
            );
          } catch (caught) {
            error = caught;
          }
          if (compiled)
            expect(compiled.visual.propertyAnimations![channel]).toEqual(protectedValue);
          expect(compiled).toBeUndefined();
          expect(error).toBeInstanceOf(CommandFailure);
          expect(error).toMatchObject({ code: 'EDIT_LOOK_COMPILE_REJECTED' });
        } else {
          const resolution = motionCore.resolveLookRun(
            { visualProject: head.bundle.visual, lookInstances: head.bundle.lookInstances },
            {
              kind: 'update',
              instanceId: instance.id,
              nextEntityBindings: { deck: entityBindings.headline! },
              ...(mode === 'rebake' ? { audioBakes: r4SyntheticBakes } : {}),
            },
            { resolvedFonts: {}, availableFonts: [], makeInstanceId: () => 'unused' },
          );
          expect(resolution.kind).toBe('run');
          if (resolution.kind !== 'run') throw new Error('Valid Look update did not resolve');
          expect(resolution.compileInput.entityBindings).toEqual(nextBindings);
          const desktop = r3Desktop(head, resolution.compileInput);
          if (desktop.draft?.ok)
            expect(desktop.draft.document.propertyAnimations![channel]).toEqual(protectedValue);
          expect(desktop.prepared.ok).toBe(false);
          expect(desktop.prepared.plan).toBeUndefined();
          expect(desktop.prepared.compilation.operations).toEqual([]);
          expect(desktop.prepared.compilation.diagnostics).toEqual(
            expect.arrayContaining([
              expect.objectContaining({ code: 'LOOK_COMPILE_PROTECTED_CHANNEL_ALIAS' }),
            ]),
          );
        }
        expect(store.readHead(projectId)).toEqual(head);
        expect(head.bundle.visual.propertyAnimations![channel]).toEqual(protectedValue);
        expect(pack.id).toBe('editorial-clean');
        expect(controls.entrance).toBe('hold');
      },
    );
  it.each(['native', 'desktop'] as const)(
    'review R4 distinct-owner update preserves the protected channel in %s',
    async (host) => {
      const { pack, entityBindings, controls, initial, head, channel, protectedValue } =
        await r4ProtectedHead();
      const instance = head.bundle.lookInstances.instances[initial.plan.operation.instanceId]!;
      let visual = head.bundle.visual;
      if (host === 'native') {
        const update = await prepare('look.update', instance.id, { controls: { energy: 0.11 } });
        expect((await invoke(['apply', update.path])).code).toBe(0);
        visual = store.readHead(projectId)!.bundle.visual;
        expect((await invoke(['undo', update.path])).code).toBe(0);
        expect(store.readHead(projectId)!.bundle).toEqual(head.bundle);
      } else {
        const desktop = r3Desktop(head, {
          ...r3Input(pack, entityBindings, { ...controls, energy: 0.11 }),
          overriddenBindingIds: instance.overriddenBindingIds,
        });
        expect(desktop.prepared.ok).toBe(true);
        expect(desktop.draft?.ok, JSON.stringify(desktop.draft)).toBe(true);
        if (desktop.draft?.ok) visual = desktop.draft.document;
        expect(store.readHead(projectId)).toEqual(head);
      }
      expect(visual.propertyAnimations![channel]).toEqual(protectedValue);
      const y = canonicalBindingKey({
        ownerKind: 'visual-object',
        ownerId: entityBindings.headline!,
        propertyId: 'y',
        timeDomain: 'composition',
      });
      expect(visual.propertyAnimations![y]).not.toEqual(head.bundle.visual.propertyAnimations![y]);
    },
  );
  it.each(['native', 'desktop'] as const)(
    'review R4 fully protected shared aliases remain unwritten during rebake in %s',
    async (host) => {
      const { pack, entityBindings, controls, initial, head, channel, protectedValue } =
        await r4ProtectedHead(true);
      const instance = head.bundle.lookInstances.instances[initial.plan.operation.instanceId]!;
      expect(instance.overriddenBindingIds).toEqual(
        expect.arrayContaining(['headline-opacity', 'deck-opacity']),
      );
      let visual = head.bundle.visual;
      if (host === 'native') {
        visual = compileNativeLook(
          head,
          r4AudioOperation({
            ...initial.plan.operation,
            kind: 'look.update',
            controls: { ...controls, energy: 0.11 },
          }),
          r4SyntheticBakes,
        ).visual;
      } else {
        const desktop = r3Desktop(head, {
          ...r3Input(pack, entityBindings, { ...controls, energy: 0.11 }),
          overriddenBindingIds: instance.overriddenBindingIds,
          audioBakes: r4SyntheticBakes,
        });
        expect(desktop.prepared.ok).toBe(true);
        expect(desktop.draft?.ok, JSON.stringify(desktop.draft)).toBe(true);
        if (desktop.draft?.ok) visual = desktop.draft.document;
        expect(
          desktop.prepared.compilation.operations.some(
            (operation) =>
              operation.kind === 'motion.setKeyframe' && operation.propertyId === 'opacity',
          ),
        ).toBe(false);
      }
      expect(visual.propertyAnimations![channel]).toEqual(protectedValue);
      expect(store.readHead(projectId)).toEqual(head);
    },
  );
  it.each(['native', 'desktop'] as const)(
    'review R4 complete explicit reset authorizes an inherited mixed alias channel in %s',
    async (host) => {
      const { pack, entityBindings, controls, initial, head, channel } = await r4ProtectedHead();
      const instance = head.bundle.lookInstances.instances[initial.plan.operation.instanceId]!;
      const nextBindings = { ...entityBindings, deck: entityBindings.headline! };
      // A valid persisted older mixed-alias instance remains recoverable by the
      // explicit whole-channel reset, without requiring destructive migration.
      fixtureCommit(
        {
          ...head.bundle,
          lookInstances: {
            ...head.bundle.lookInstances,
            instances: {
              ...head.bundle.lookInstances.instances,
              [instance.id]: { ...instance, entityBindings: nextBindings },
            },
          },
        },
        'r4-inherited-mixed-alias',
      );
      const before = store.readHead(projectId)!;
      const resetBindingIds = ['headline-opacity', 'deck-opacity'];
      let visual = before.bundle.visual;
      if (host === 'native') {
        const reset = await prepare('look.resetOverrides', instance.id, {
          bindingIds: resetBindingIds,
        });
        expect((await invoke(['apply', reset.path])).code).toBe(0);
        const after = store.readHead(projectId)!;
        visual = after.bundle.visual;
        expect(after.bundle.lookInstances.instances[instance.id]!.overriddenBindingIds).not.toEqual(
          expect.arrayContaining(['headline-opacity']),
        );
        expect((await invoke(['undo', reset.path])).code).toBe(0);
        expect(store.readHead(projectId)!.bundle).toEqual(before.bundle);
      } else {
        const desktop = r3Desktop(before, {
          ...r3Input(pack, nextBindings, controls),
          overriddenBindingIds: instance.overriddenBindingIds,
          resetBindingIds,
        });
        expect(desktop.prepared.ok).toBe(true);
        expect(desktop.draft?.ok, JSON.stringify(desktop.draft)).toBe(true);
        if (desktop.draft?.ok) visual = desktop.draft.document;
        expect(store.readHead(projectId)).toEqual(before);
      }
      const value = visual.propertyAnimations![channel]!.value;
      expect(value.kind).toBe('scalar');
      if (value.kind === 'scalar') {
        expect(value.curve.keyframes.find((key) => key.timeUs === 320_000)?.value).toBe(1);
        expect(value.curve.keyframes.some((key) => key.timeUs === 1_250_000)).toBe(false);
      }
    },
  );
});

describe('LOOK-01-T3 graded chart and FFmpeg export parity', () => {
  it('round-trips known gray, RGB and alpha patches through the ProRes 4444 export pixel format', () => {
    const patchSize = 16;
    const patches = [
      { id: 'transparent', color: { r: 255, g: 0, b: 255, a: 0 } },
      { id: 'black', color: { r: 0, g: 0, b: 0, a: 255 } },
      { id: 'gray-64', color: { r: 64, g: 64, b: 64, a: 255 } },
      { id: 'gray-128', color: { r: 128, g: 128, b: 128, a: 255 } },
      { id: 'gray-224', color: { r: 224, g: 224, b: 224, a: 255 } },
      { id: 'white', color: { r: 255, g: 255, b: 255, a: 255 } },
      { id: 'red', color: { r: 255, g: 0, b: 0, a: 255 } },
      { id: 'green', color: { r: 0, g: 255, b: 0, a: 255 } },
      { id: 'blue', color: { r: 0, g: 0, b: 255, a: 255 } },
      { id: 'half-alpha', color: { r: 32, g: 128, b: 224, a: 128 } },
    ] as const;
    const width = patches.length * patchSize;
    const height = patchSize;
    const frame: RenderFrameIR = {
      version: 1,
      compositionId: 'look-chart',
      timeUs: 0,
      viewport: { width, height, dpr: 1 },
      background: { r: 0, g: 0, b: 0, a: 0 },
      colorGrade: {
        version: 2,
        enabled: true,
        lift: 0,
        gamma: 1,
        gain: 1,
        saturation: 1,
        adjust: {
          exposure: 0.12,
          contrast: 0.08,
          pivot: 0.42,
          temperature: 0.025,
          tint: -0.015,
          saturation: 1.08,
        },
      },
      nodes: patches.map((patch, index) => ({
        kind: 'sprite',
        id: patch.id,
        width: patchSize,
        height: patchSize,
        color: patch.color,
        zIndex: index,
        opacity: 1,
        transform: { translateX: index * patchSize, translateY: 0, scaleX: 1, scaleY: 1 },
      })),
    };
    const preview = renderPixiPreview(frame).pixels;
    const configuredEvidenceDir = process.env.JOY_LOOK_PARITY_EVIDENCE_DIR?.trim();
    const evidenceDir = configuredEvidenceDir
      ? configuredEvidenceDir
      : mkdtempSync(join(tmpdir(), 'joy-look-chart-parity-'));
    mkdirSync(evidenceDir, { recursive: true });
    const png = spawnSync(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'rawvideo',
        '-pixel_format',
        'rgba',
        '-video_size',
        `${width}x${height}`,
        '-i',
        'pipe:0',
        '-frames:v',
        '1',
        '-c:v',
        'png',
        '-f',
        'image2pipe',
        'pipe:1',
      ],
      { input: Buffer.from(preview), maxBuffer: 16 * 1024 * 1024 },
    );
    if (png.error) throw png.error;
    expect(png.status, png.stderr.toString()).toBe(0);
    const pngFrame = Buffer.from(png.stdout);
    expect(pngFrame.byteLength).toBeGreaterThan(0);
    writeFileSync(join(evidenceDir, 'look-color-chart-source.png'), pngFrame);

    const outputPath = join(evidenceDir, 'look-color-chart-prores4444.mov');
    const encode = spawnSync(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-f',
        'image2pipe',
        '-framerate',
        '1',
        '-c:v',
        'png',
        '-i',
        'pipe:0',
        '-frames:v',
        '1',
        '-an',
        '-c:v',
        'prores_ks',
        '-profile:v',
        '4',
        '-pix_fmt',
        'yuva444p10le',
        '-alpha_bits',
        '16',
        '-f',
        'mov',
        outputPath,
      ],
      { input: pngFrame, maxBuffer: 16 * 1024 * 1024 },
    );
    if (encode.error) throw encode.error;
    expect(encode.status, encode.stderr.toString()).toBe(0);

    const decode = spawnSync(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-i',
        outputPath,
        '-frames:v',
        '1',
        '-map',
        '0:v:0',
        '-f',
        'rawvideo',
        '-pix_fmt',
        'rgba',
        'pipe:1',
      ],
      { maxBuffer: 16 * 1024 * 1024 },
    );
    if (decode.error) throw decode.error;
    expect(decode.status, decode.stderr.toString()).toBe(0);
    const decoded = Buffer.from(decode.stdout);
    expect(decoded.byteLength).toBe(preview.byteLength);

    const sampleAt = (pixels: Uint8Array, patchIndex: number) => {
      const offset =
        (Math.floor(height / 2) * width + patchIndex * patchSize + Math.floor(patchSize / 2)) * 4;
      return [...pixels.slice(offset, offset + 4)];
    };
    const samples = patches.map((patch, index) => {
      const expected = sampleAt(preview, index);
      const actual = sampleAt(decoded, index);
      return {
        id: patch.id,
        expectedRgba: expected,
        decodedRgba: actual,
        maxRgbDelta: Math.max(
          Math.abs(expected[0]! - actual[0]!),
          Math.abs(expected[1]! - actual[1]!),
          Math.abs(expected[2]! - actual[2]!),
        ),
        alphaDelta: Math.abs(expected[3]! - actual[3]!),
      };
    });
    const maxRgbDelta = Math.max(...samples.map((sample) => sample.maxRgbDelta));
    const maxAlphaDelta = Math.max(...samples.map((sample) => sample.alphaDelta));
    expect(samples[0]!.expectedRgba[3]).toBe(0);
    expect(samples.at(-1)!.expectedRgba[3]).toBe(128);
    expect(maxRgbDelta).toBeLessThanOrEqual(4);
    expect(maxAlphaDelta).toBeLessThanOrEqual(1);

    const report = {
      schema: 'joy-look-01-t3-color-chart-parity-v1',
      previewRoute:
        'renderPixiPreview -> effects-cpu.applyColorGradeToPixels -> color-grade-math.applyColorGradeV2',
      exportRoute:
        'ffmpeg image2pipe PNG frames -> prores_ks profile 4, yuva444p10le, alpha_bits 16',
      independentDecode: 'ffmpeg rawvideo rgba',
      width,
      height,
      limits: { maxPatchCenterRgbDelta: 4, maxPatchCenterAlphaDelta: 1 },
      maxPatchCenterRgbDelta: maxRgbDelta,
      maxPatchCenterAlphaDelta: maxAlphaDelta,
      samples,
      hashes: {
        previewRgba: createHash('sha256').update(preview).digest('hex'),
        sourcePng: createHash('sha256').update(pngFrame).digest('hex'),
        encodedMov: createHash('sha256').update(readFileSync(outputPath)).digest('hex'),
        decodedRgba: createHash('sha256').update(decoded).digest('hex'),
      },
      proresMovPath: outputPath,
    };
    writeFileSync(
      join(evidenceDir, 'look-color-chart-parity.json'),
      JSON.stringify(report, null, 2),
    );
    writeFileSync(join(evidenceDir, 'look-color-chart-preview.rgba'), preview);
    writeFileSync(join(evidenceDir, 'look-color-chart-decoded.rgba'), decoded);
  });
});
