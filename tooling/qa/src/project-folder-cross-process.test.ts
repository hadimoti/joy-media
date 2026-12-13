import { qualifiedTestRoot } from '../qualified-test-root.mjs';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { createEmptyEditorProject, emptyLookInstancesDocument } from '@joy-media/project-schema';
import type { ProjectDocumentBundle } from '@joy-media/project-persistence';
import {
  captureProjectFolderBinding,
  createProjectFolder,
  digestPreparedEditIntent,
  SqliteProjectFolderCatalog,
  SqliteProjectHeadStore,
  withProjectFolderOperation,
} from '@joy-media/project-persistence/desktop';
import type { ProjectFolderHandle } from '@joy-media/project-persistence/desktop';
import { createProjectFolderWorkerRuntime } from '../../../apps/desktop/src/store/project-folder-worker.js';
import { ProjectHeadLifecycle } from '../../../apps/editor-web/src/project-head-lifecycle.js';
import type { ProjectHeadLifecycleClient } from '../../../apps/editor-web/src/project-head-lifecycle.js';
import type { ProjectHeadReadResult } from '../../../apps/editor-web/src/project-head-client.js';

it('refuses a CLI edit while Desktop holds the folder and recovers the draft after reopening', async () => {
  const root = mkdtempSync(join(tmpdir(), 'joy-ops01-cross-process-'));
  const id = 'cross-process-project';
  const catalogPath = join(root, 'catalog.sqlite');
  let runtime: ReturnType<typeof createProjectFolderWorkerRuntime> | undefined;
  try {
    const created = await createProjectFolder(root, 'Cross process', id);
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error('Could not create fixture');
    const folder = created.value;
    const { timeline, visual } = createEmptyEditorProject({
      projectId: id,
      title: 'Cross process',
      now: '2026-01-01T00:00:00.000Z',
      width: 640,
      height: 360,
      fps: 30,
      exportPreset: 'custom',
    });
    const initial = {
      timeline,
      visual: {
        ...visual,
        visualObjects: {
          title: {
            id: 'title',
            kind: 'text' as const,
            text: 'Before',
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
      },
      lookInstances: emptyLookInstancesDocument(id),
    };
    const seeded = await withProjectFolderOperation(folder, id, true, (db) => {
      const store = new SqliteProjectHeadStore({ database: db });
      try {
        return store.commit({
          projectId: id,
          expectedRevision: null,
          requestKey: 'seed',
          policyDigest: 'fixture',
          operationDigest: 'fixture',
          bundle: initial,
        });
      } finally {
        store.close();
      }
    });
    expect(seeded.ok).toBe(true);
    const binding = captureProjectFolderBinding(folder);
    if (!binding.ok || !seeded.ok) throw new Error('Could not bind fixture');
    const catalog = new SqliteProjectFolderCatalog(catalogPath);
    try {
      expect(
        catalog.register({ projectId: id, root: folder.root, binding: binding.value }).kind,
      ).toBe('registered');
    } finally {
      catalog.close();
      await folder.close();
    }

    runtime = createProjectFolderWorkerRuntime({ catalogPath, projectsRoot: root });
    const client: ProjectHeadLifecycleClient = {
      async get(projectId) {
        const response = await runtime?.dispatch({
          version: 1,
          requestId: 'read',
          projectId,
          operation: 'head.read',
          payload: {},
        });
        if (!response?.ok) throw new Error('Desktop folder read failed');
        const value = response.value as {
          kind: string;
          value: { revision: string; bundle: typeof initial } | undefined;
        };
        if (value.kind !== 'bound' || value.value === undefined)
          throw new Error('Desktop folder head missing');
        return {
          kind: 'found',
          projectId,
          revision: value.value.revision,
          bundle: value.value.bundle,
        } as ProjectHeadReadResult;
      },
      async resumePendingWithRequest() {
        return { result: { kind: 'nothing-pending' } };
      },
      async saveDetailed() {
        throw new Error('Unexpected Desktop save');
      },
    };
    const memory = new Map<string, string>();
    const storage = {
      getItem: (key: string) => memory.get(key) ?? null,
      setItem: (key: string, value: string) => {
        memory.set(key, value);
      },
    };
    const lifecycle = new ProjectHeadLifecycle({
      client,
      storage,
      policyDigest: 'fixture',
      operationDigest: 'fixture',
      hashBundle: async (bundle) =>
        createHash('sha256').update(JSON.stringify(bundle)).digest('hex'),
    });
    const entry = {
      id,
      title: visual.title,
      createdAt: visual.createdAt,
      updatedAt: visual.updatedAt,
      timelineProjectId: timeline.id,
      visualProjectId: visual.id,
    };
    expect((await lifecycle.open(entry, () => initial)).kind).toBe('bound');
    const draft = { ...initial, visual: { ...initial.visual, title: 'Human draft' } };

    const require = createRequire(import.meta.url);
    const esbuildPath = require.resolve('esbuild', {
      paths: [dirname(require.resolve('vitest/node'))],
    });
    const esbuild = require(esbuildPath) as { build(options: object): Promise<unknown> };
    const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
    const executable = join(root, 'cli.mjs');
    await esbuild.build({
      entryPoints: [join(repo, 'apps/cli/src/bin.ts')],
      outfile: executable,
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node24',
      logLevel: 'silent',
      banner: {
        js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);',
      },
    });
    const env = {
      SystemRoot: process.env['SystemRoot'],
      PATH: process.env['PATH'],
      TEMP: root,
      TMP: root,
      HOME: root,
      USERPROFILE: root,
      APPDATA: root,
      LOCALAPPDATA: root,
      JOY_MEDIA_HOME: root,
    };
    const common = ['--project-folder', folder.root, '--sqlite-path', catalogPath, '--json'];
    const blocked = spawnSync(
      process.execPath,
      [executable, 'edit', 'prepare', 'text.setContent', 'title', 'CLI edit', ...common],
      { encoding: 'utf8', windowsHide: true, env },
    );
    expect(blocked.status).toBe(1);
    expect(JSON.parse(blocked.stdout)).toMatchObject({ code: 'PROJECT_FOLDER_BUSY' });
    expect(await lifecycle.hasExternalRevision(() => true)).toBe(false);
    expect(
      (
        await runtime.dispatch({
          version: 1,
          requestId: 'shutdown',
          projectId: id,
          operation: 'shutdown',
          payload: {},
        })
      )?.ok,
    ).toBe(true);
    runtime = undefined;
    const run = (args: string[]) =>
      JSON.parse(
        execFileSync(
          process.execPath,
          [
            executable,
            ...args,
            '--project-folder',
            folder.root,
            '--sqlite-path',
            catalogPath,
            '--json',
          ],
          { encoding: 'utf8', windowsHide: true, env },
        ),
      );
    const plan = run(['edit', 'prepare', 'text.setContent', 'title', 'CLI edit']);
    const planPath = join(root, 'plan.json');
    writeFileSync(planPath, JSON.stringify(plan));
    const receipt = run(['edit', 'apply', planPath, '--apply']);
    expect(receipt.kind).toBe('edit-receipt');
    expect(receipt.receipt.baseRevision).toBe(seeded.value.resultingRevision);
    expect(run(['edit', 'apply', planPath, '--apply']).receipt).toEqual(receipt.receipt);
    runtime = createProjectFolderWorkerRuntime({ catalogPath, projectsRoot: root });
    expect(await lifecycle.hasExternalRevision(() => true)).toBe(true);
    const recovered = await lifecycle.open(entry, () => draft);
    expect(recovered.kind).toBe('conflict');
    if (recovered.kind !== 'conflict') throw new Error('Expected conflict');
    expect(recovered.localBundle?.visual.title).toBe('Human draft');
    expect(recovered.headBundle.visual.visualObjects.title).toMatchObject({ text: 'CLI edit' });
    expect(draft.visual.title).toBe('Human draft');
  } finally {
    if (runtime)
      await runtime.dispatch({
        version: 1,
        requestId: 'shutdown',
        projectId: id,
        operation: 'shutdown',
        payload: {},
      });
    rmSync(root, { recursive: true, force: true });
  }
}, 120_000);

it('colors a saved track through the folder lease with exact replay, conflict refusal and Undo', async () => {
  const root = mkdtempSync(
    join(qualifiedTestRoot(), 'joy-track-color-folder-'),
  );
  console.info(`Retaining synthetic track color fixture: ${root}`);
  const id = 'track-color-project';
  const catalogPath = join(root, 'catalog.sqlite');
  let runtime: ReturnType<typeof createProjectFolderWorkerRuntime> | undefined;
  let setupFolder: ProjectFolderHandle | undefined;
  try {
    const created = await createProjectFolder(root, 'Track color fixture', id);
    if (!created.ok) throw new Error(created.message);
    setupFolder = created.value;
    const { timeline, visual } = createEmptyEditorProject({
      projectId: id,
      title: 'Track color fixture',
      now: '2026-01-01T00:00:00.000Z',
      width: 640,
      height: 360,
      fps: 30,
      exportPreset: 'custom',
    });
    const initial = {
      timeline,
      visual: {
        ...visual,
        timelineTrackDeck: {
          schemaVersion: 1 as const,
          futureDeck: { preserve: true },
          rows: [
            {
              compositionId: 'root',
              trackId: 'track-0',
              family: 'visual' as const,
              name: 'Visual 1',
              order: 1,
              enabled: true,
              locked: false,
              futureRow: 'preserve',
            },
          ],
        },
      },
      lookInstances: emptyLookInstancesDocument(id),
    };
    const seeded = await withProjectFolderOperation(setupFolder, id, true, (db) => {
      const store = new SqliteProjectHeadStore({ database: db });
      try {
        return store.commit({
          projectId: id,
          expectedRevision: null,
          requestKey: 'seed',
          policyDigest: 'fixture',
          operationDigest: 'fixture',
          bundle: initial,
        });
      } finally {
        store.close();
      }
    });
    const binding = captureProjectFolderBinding(setupFolder);
    if (!seeded.ok || !binding.ok) throw new Error('Could not bind synthetic project');
    const catalog = new SqliteProjectFolderCatalog(catalogPath);
    try {
      expect(
        catalog.register({ projectId: id, root: setupFolder.root, binding: binding.value }).kind,
      ).toBe('registered');
    } finally {
      catalog.close();
      await setupFolder.close();
    }

    const require = createRequire(import.meta.url);
    const esbuildPath = require.resolve('esbuild', {
      paths: [dirname(require.resolve('vitest/node'))],
    });
    const esbuild = require(esbuildPath) as { build(options: object): Promise<unknown> };
    const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
    const executable = join(root, 'cli.mjs');
    await esbuild.build({
      entryPoints: [join(repo, 'apps/cli/src/bin.ts')],
      outfile: executable,
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node24',
      logLevel: 'silent',
      banner: {
        js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);',
      },
    });
    const env = {
      SystemRoot: process.env['SystemRoot'],
      PATH: process.env['PATH'],
      TEMP: root,
      TMP: root,
      JOY_MEDIA_HOME: root,
    };
    const run = (args: string[]) =>
      spawnSync(
        process.execPath,
        [executable, ...args, '--project', id, '--sqlite-path', catalogPath, '--json'],
        { encoding: 'utf8', windowsHide: true, env },
      );
    const prepare = (color: string) =>
      run(['edit', 'prepare', 'timeline.setTrackLabelColor', 'track-0', color]);
    const invalidColor = prepare('invalid');
    expect(invalidColor.status).toBe(2);
    expect(JSON.parse(invalidColor.stdout)).toMatchObject({ type: 'error', code: 'USAGE' });
    const missingTrack = run([
      'edit',
      'prepare',
      'timeline.setTrackLabelColor',
      'missing',
      'forest',
    ]);
    expect(missingTrack.status).toBe(2);
    expect(JSON.parse(missingTrack.stdout)).toMatchObject({
      type: 'error',
      code: 'EDIT_TRACK_DECK_MISMATCH',
    });
    const explicitPath = run([
      'edit',
      'prepare',
      'timeline.setTrackLabelColor',
      'track-0',
      'forest',
      '--project-folder',
      setupFolder.root,
    ]);
    expect(explicitPath.status).toBe(1);
    expect(JSON.parse(explicitPath.stdout)).toMatchObject({
      type: 'error',
      code: 'PROJECT_FOLDER_REQUIRED',
    });
    const wrongRevision = run([
      'edit',
      'prepare',
      'timeline.setTrackLabelColor',
      'track-0',
      'forest',
      '--expected-revision',
      'older-revision',
    ]);
    expect(wrongRevision.status).toBe(1);
    expect(JSON.parse(wrongRevision.stdout)).toMatchObject({
      ok: false,
      error: { code: 'STALE_REVISION', currentRevision: seeded.value.resultingRevision },
    });
    const first = prepare('forest');
    const competing = prepare('rose');
    expect(first.status, first.stdout + first.stderr).toBe(0);
    expect(competing.status, competing.stdout + competing.stderr).toBe(0);
    const plan = JSON.parse(first.stdout);
    expect(plan).toMatchObject({ version: 1, kind: 'prepared-edit' });
    expect(plan).toMatchObject({
      projectId: id,
      baseRevision: seeded.value.resultingRevision,
      operation: {
        kind: 'timeline.setTrackLabelColor',
        compositionId: 'root',
        trackId: 'track-0',
        color: 'forest',
      },
    });
    const planPath = join(root, 'plan.json');
    const competingPath = join(root, 'competing.json');
    writeFileSync(planPath, first.stdout);
    const { operationDigest: _wrongDigest, ...wrongProjectIntent } = {
      ...plan,
      projectId: 'another-project',
    };
    writeFileSync(
      competingPath,
      JSON.stringify({
        ...wrongProjectIntent,
        operationDigest: digestPreparedEditIntent(wrongProjectIntent),
      }),
    );
    const wrongProject = run(['edit', 'apply', competingPath, '--apply']);
    expect(wrongProject.status).toBe(2);
    expect(JSON.parse(wrongProject.stdout)).toMatchObject({
      type: 'error',
      code: 'EDIT_PLAN_INVALID',
    });
    writeFileSync(competingPath, competing.stdout);

    runtime = createProjectFolderWorkerRuntime({ catalogPath, projectsRoot: root });
    const readHead = () =>
      runtime!.dispatch({
        version: 1,
        requestId: 'read',
        projectId: id,
        operation: 'head.read',
        payload: {},
      });
    const closeHead = () =>
      runtime!.dispatch({
        version: 1,
        requestId: 'close',
        projectId: id,
        operation: 'close',
        payload: {},
      });
    const before = await readHead();
    expect(before).toMatchObject({
      ok: true,
      value: { kind: 'bound', value: { bundle: initial } },
    });
    const blocked = run(['edit', 'apply', planPath, '--apply']);
    expect(blocked.status).toBe(1);
    expect(JSON.parse(blocked.stdout)).toMatchObject({
      type: 'error',
      code: 'PROJECT_FOLDER_BUSY',
    });
    expect(await readHead()).toEqual(before);
    expect(await closeHead()).toMatchObject({ ok: true });

    const applied = run(['edit', 'apply', planPath, '--apply']);
    expect(applied.status, applied.stdout + applied.stderr).toBe(0);
    const receipt = JSON.parse(applied.stdout).receipt;
    expect(receipt).toMatchObject({ projectId: id, baseRevision: seeded.value.resultingRevision });
    const replay = run([
      'edit',
      'apply',
      planPath,
      '--apply',
      '--expected-revision',
      plan.baseRevision,
    ]);
    expect(replay.status, replay.stdout + replay.stderr).toBe(0);
    expect(JSON.parse(replay.stdout).result.receipt).toEqual(receipt);
    const stale = run(['edit', 'apply', competingPath, '--apply']);
    expect(stale.status).toBe(1);
    expect(JSON.parse(stale.stdout)).toMatchObject({
      type: 'error',
      code: 'PROJECT_HEAD_STALE',
      currentRevision: receipt.resultingRevision,
    });

    const { operationDigest: _digest, ...changedIntent } = {
      ...plan,
      operation: { ...plan.operation, color: 'rose' },
    };
    writeFileSync(
      competingPath,
      JSON.stringify({
        ...changedIntent,
        operationDigest: digestPreparedEditIntent(changedIntent),
      }),
    );
    const conflict = run(['edit', 'apply', competingPath, '--apply']);
    expect(conflict.status).toBe(1);
    expect(JSON.parse(conflict.stdout)).toMatchObject({
      type: 'error',
      code: 'PROJECT_HEAD_REQUEST_CONFLICT',
    });
    const protectedUndo = run(['edit', 'prepare', 'timeline.setTrackLocked', 'track-0', 'true']);
    expect(protectedUndo.status).toBe(0);
    writeFileSync(competingPath, protectedUndo.stdout);
    const refusedHistory = run(['edit', 'apply', competingPath, '--apply']);
    expect(refusedHistory.status).toBe(1);
    expect(JSON.parse(refusedHistory.stdout)).toMatchObject({
      type: 'error',
      code: 'EDIT_HISTORY_CONFLICT',
    });

    const colored = await readHead();
    expect(colored).toMatchObject({
      ok: true,
      value: { kind: 'bound', value: { revision: receipt.resultingRevision } },
    });
    if (!colored?.ok) throw new Error('Could not inspect synthetic project');
    const coloredBundle = (colored.value as { value: { bundle: ProjectDocumentBundle } }).value
      .bundle;
    expect(
      coloredBundle.timeline.compositions.root?.tracks.find((track) => track.id === 'track-0')
        ?.labelColor,
    ).toBe('forest');
    expect(
      coloredBundle.visual.timelineTrackDeck?.rows.find((row) => row.trackId === 'track-0')
        ?.labelColor,
    ).toBe('forest');
    expect(coloredBundle.visual.timelineTrackDeck).toMatchObject({
      futureDeck: { preserve: true },
      rows: [{ trackId: 'track-0', futureRow: 'preserve' }],
    });
    expect(await closeHead()).toMatchObject({ ok: true });
    const undone = run(['edit', 'undo', planPath, '--apply']);
    expect(undone.status, undone.stdout + undone.stderr).toBe(0);
    const undoReplay = run([
      'edit',
      'undo',
      planPath,
      '--apply',
      '--expected-revision',
      receipt.resultingRevision,
    ]);
    expect(undoReplay.status, undoReplay.stdout + undoReplay.stderr).toBe(0);
    expect(JSON.parse(undoReplay.stdout).result.receipt).toEqual(JSON.parse(undone.stdout).receipt);
    const restored = await readHead();
    if (!restored?.ok) throw new Error('Could not inspect restored project');
    expect((restored.value as { value: { bundle: unknown } }).value.bundle).toEqual(initial);
    expect(await closeHead()).toMatchObject({ ok: true });

    const restoredRevision = (restored.value as { value: { revision: string } }).value.revision;
    const seedColor = await runtime.dispatch({
      version: 1,
      requestId: 'desktop-color',
      projectId: id,
      operation: 'head.commit',
      payload: {
        projectId: id,
        expectedRevision: restoredRevision,
        requestKey: 'desktop-color',
        policyDigest: 'fixture',
        operationDigest: 'desktop-color',
        bundle: coloredBundle,
      },
    });
    expect(seedColor?.ok).toBe(true);
    expect(await closeHead()).toMatchObject({ ok: true });
    const clear = prepare('default');
    expect(clear.status).toBe(0);
    writeFileSync(competingPath, clear.stdout);
    expect(run(['edit', 'apply', competingPath, '--apply']).status).toBe(0);
    const cleared = await readHead();
    if (!cleared?.ok) throw new Error('Could not inspect cleared label');
    const clearedBundle = (cleared.value as { value: { bundle: ProjectDocumentBundle } }).value
      .bundle;
    expect(
      clearedBundle.timeline.compositions.root?.tracks.find((track) => track.id === 'track-0'),
    ).not.toHaveProperty('labelColor');
    expect(
      clearedBundle.visual.timelineTrackDeck?.rows.find((row) => row.trackId === 'track-0'),
    ).not.toHaveProperty('labelColor');
    expect(await closeHead()).toMatchObject({ ok: true });
    expect(run(['edit', 'undo', competingPath, '--apply']).status).toBe(0);
    const afterUndo = await readHead();
    if (!afterUndo?.ok) throw new Error('Could not inspect undo of default');
    const undoBundle = (afterUndo.value as { value: { bundle: ProjectDocumentBundle } }).value
      .bundle;
    expect(
      undoBundle.timeline.compositions.root?.tracks.find((track) => track.id === 'track-0')
        ?.labelColor,
    ).toBe('forest');
    expect(
      undoBundle.visual.timelineTrackDeck?.rows.find((row) => row.trackId === 'track-0')
        ?.labelColor,
    ).toBe('forest');
    expect(await closeHead()).toMatchObject({ ok: true });
    const fallback = run(['edit', 'prepare', 'timeline.setTrackLabelColor', 'track-1', 'iris']);
    expect(fallback.status).toBe(0);
    writeFileSync(competingPath, fallback.stdout);
    const undoRevision = (afterUndo.value as { value: { revision: string } }).value.revision;
    const desktopSave = await runtime.dispatch({
      version: 1,
      requestId: 'desktop-save',
      projectId: id,
      operation: 'head.commit',
      payload: {
        projectId: id,
        expectedRevision: undoRevision,
        requestKey: 'desktop-save',
        policyDigest: 'fixture',
        operationDigest: 'desktop-save',
        bundle: { ...undoBundle, visual: { ...undoBundle.visual, title: 'Human desktop edit' } },
      },
    });
    expect(desktopSave).toMatchObject({ ok: true, value: { kind: 'bound' } });
    if (!desktopSave?.ok) throw new Error('Could not save Desktop edit');
    const desktopRevision = (desktopSave.value as { value: { resultingRevision: string } }).value
      .resultingRevision;
    const blockedByWriter = run(['edit', 'apply', competingPath, '--apply']);
    expect(blockedByWriter.status).toBe(1);
    expect(JSON.parse(blockedByWriter.stdout)).toMatchObject({
      type: 'error',
      code: 'PROJECT_FOLDER_BUSY',
    });
    expect(await closeHead()).toMatchObject({ ok: true });
    const staleAfterDesktop = run(['edit', 'apply', competingPath, '--apply']);
    expect(staleAfterDesktop.status).toBe(1);
    expect(JSON.parse(staleAfterDesktop.stdout)).toMatchObject({
      type: 'error',
      code: 'PROJECT_HEAD_STALE',
      currentRevision: desktopRevision,
    });
    const freshFallback = run([
      'edit',
      'prepare',
      'timeline.setTrackLabelColor',
      'track-1',
      'iris',
    ]);
    expect(freshFallback.status).toBe(0);
    writeFileSync(competingPath, freshFallback.stdout);
    expect(run(['edit', 'apply', competingPath, '--apply']).status).toBe(0);
    const fallbackHead = await readHead();
    if (!fallbackHead?.ok) throw new Error('Could not inspect fallback track');
    const fallbackBundle = (fallbackHead.value as { value: { bundle: ProjectDocumentBundle } })
      .value.bundle;
    expect(
      fallbackBundle.timeline.compositions.root?.tracks.find((track) => track.id === 'track-1')
        ?.labelColor,
    ).toBe('iris');
    expect(fallbackBundle.visual.timelineTrackDeck).toEqual(undoBundle.visual.timelineTrackDeck);
    expect(fallbackBundle.visual.title).toBe('Human desktop edit');
    expect(await closeHead()).toMatchObject({ ok: true });
    expect(run(['edit', 'undo', competingPath, '--apply']).status).toBe(0);
    const beforeTyped = await readHead();
    if (!beforeTyped?.ok) throw new Error('Could not inspect typed command base');
    const typedBase = (beforeTyped.value as { value: { revision: string } }).value.revision;
    const bindingReply = await runtime.dispatch({
      version: 1,
      requestId: 'binding',
      projectId: id,
      operation: 'command.binding',
      payload: {},
    });
    if (!bindingReply?.ok) throw new Error('Could not bind typed command');
    const fence = (bindingReply.value as { value: { bindingFence: string } }).value.bindingFence;
    const actor = { type: 'human', id: 'synthetic-editor' } as const;
    const typed = await runtime.dispatch({
      version: 1,
      requestId: 'typed-apply',
      projectId: id,
      operation: 'command.apply',
      payload: {
        projectId: id,
        expectedRevision: typedBase,
        requestId: 'typed-apply',
        actor,
        bindingFence: fence,
        command: {
          type: 'timeline.setTrackMuted',
          payload: { compositionId: 'root', trackId: 'track-1', muted: true },
        },
      },
    });
    if (!typed?.ok) throw new Error('Could not create typed command history');
    const typedRevision = (typed.value as { value: { resultingRevision: string } }).value
      .resultingRevision;
    expect(await closeHead()).toMatchObject({ ok: true });
    const whileTyped = run(['edit', 'prepare', 'timeline.setTrackLocked', 'track-0', 'true']);
    expect(whileTyped.status).toBe(0);
    writeFileSync(competingPath, whileTyped.stdout);
    const protectedTyped = run(['edit', 'apply', competingPath, '--apply']);
    expect(protectedTyped.status).toBe(1);
    expect(JSON.parse(protectedTyped.stdout)).toMatchObject({
      type: 'error',
      code: 'EDIT_HISTORY_CONFLICT',
    });
    const typedUndo = await runtime.dispatch({
      version: 1,
      requestId: 'typed-undo',
      projectId: id,
      operation: 'command.undo',
      payload: {
        projectId: id,
        expectedRevision: typedRevision,
        requestId: 'typed-undo',
        actor,
        bindingFence: fence,
      },
    });
    expect(typedUndo).toMatchObject({ ok: true, value: { kind: 'bound' } });
    if (!typedUndo?.ok) throw new Error('Could not undo typed command');
    const redoBase = (typedUndo.value as { value: { resultingRevision: string } }).value
      .resultingRevision;
    expect(await closeHead()).toMatchObject({ ok: true });
    const whileRedo = run(['edit', 'prepare', 'timeline.setTrackLocked', 'track-0', 'true']);
    expect(whileRedo.status).toBe(0);
    writeFileSync(competingPath, whileRedo.stdout);
    const protectedRedo = run(['edit', 'apply', competingPath, '--apply']);
    expect(protectedRedo.status).toBe(1);
    expect(JSON.parse(protectedRedo.stdout)).toMatchObject({
      type: 'error',
      code: 'EDIT_HISTORY_CONFLICT',
    });
    const typedRedo = await runtime.dispatch({
      version: 1,
      requestId: 'typed-redo',
      projectId: id,
      operation: 'command.redo',
      payload: {
        projectId: id,
        expectedRevision: redoBase,
        requestId: 'typed-redo',
        actor,
        bindingFence: fence,
      },
    });
    expect(typedRedo).toMatchObject({ ok: true, value: { kind: 'bound' } });
  } finally {
    try {
      if (runtime)
        await runtime.dispatch({
          version: 1,
          requestId: 'shutdown',
          projectId: id,
          operation: 'shutdown',
          payload: {},
        });
    } finally {
      if (setupFolder && !setupFolder.closed) await setupFolder.close();
    }
  }
}, 120_000);

it('blocks a prepared CLI edit during a writable Desktop session before it can check a stale revision', async () => {
  const root = mkdtempSync(join(tmpdir(), 'joy-ops01-writable-session-'));
  const id = 'writable-session-project';
  const catalogPath = join(root, 'catalog.sqlite');
  let runtime: ReturnType<typeof createProjectFolderWorkerRuntime> | undefined;
  let setupFolder: ProjectFolderHandle | undefined;
  try {
    const created = await createProjectFolder(root, 'Writable session', id);
    if (!created.ok) throw new Error(created.message);
    const folder = created.value;
    setupFolder = folder;
    const { timeline, visual } = createEmptyEditorProject({
      projectId: id,
      title: 'Writable session',
      now: '2026-01-01T00:00:00.000Z',
      width: 640,
      height: 360,
      fps: 30,
      exportPreset: 'custom',
    });
    const initial = {
      timeline,
      visual: {
        ...visual,
        visualObjects: {
          title: {
            id: 'title',
            kind: 'text' as const,
            text: 'Before',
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
      },
      lookInstances: emptyLookInstancesDocument(id),
    };
    const seeded = await withProjectFolderOperation(folder, id, true, (db) => {
      const store = new SqliteProjectHeadStore({ database: db });
      try {
        return store.commit({
          projectId: id,
          expectedRevision: null,
          requestKey: 'seed',
          policyDigest: 'fixture',
          operationDigest: 'fixture',
          bundle: initial,
        });
      } finally {
        store.close();
      }
    });
    const binding = captureProjectFolderBinding(folder);
    if (!binding.ok || !seeded.ok) throw new Error('Could not bind fixture');
    const catalog = new SqliteProjectFolderCatalog(catalogPath);
    try {
      expect(
        catalog.register({ projectId: id, root: folder.root, binding: binding.value }).kind,
      ).toBe('registered');
    } finally {
      catalog.close();
      await folder.close();
    }

    const require = createRequire(import.meta.url);
    const esbuildPath = require.resolve('esbuild', {
      paths: [dirname(require.resolve('vitest/node'))],
    });
    const esbuild = require(esbuildPath) as { build(options: object): Promise<unknown> };
    const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
    const executable = join(root, 'cli.mjs');
    await esbuild.build({
      entryPoints: [join(repo, 'apps/cli/src/bin.ts')],
      outfile: executable,
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node24',
      logLevel: 'silent',
      banner: {
        js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);',
      },
    });
    const env = {
      SystemRoot: process.env['SystemRoot'],
      PATH: process.env['PATH'],
      TEMP: root,
      TMP: root,
      HOME: root,
      USERPROFILE: root,
      APPDATA: root,
      LOCALAPPDATA: root,
      JOY_MEDIA_HOME: root,
    };
    const run = (args: string[]) =>
      spawnSync(
        process.execPath,
        [
          executable,
          ...args,
          '--project-folder',
          folder.root,
          '--sqlite-path',
          catalogPath,
          '--json',
        ],
        { encoding: 'utf8', windowsHide: true, env },
      );
    const prepared = run(['edit', 'prepare', 'text.setContent', 'title', 'CLI edit']);
    expect(prepared.status).toBe(0);
    const plan = JSON.parse(prepared.stdout);
    expect(plan.baseRevision).toBe(seeded.value.resultingRevision);
    const planPath = join(root, 'plan.json');
    writeFileSync(planPath, JSON.stringify(plan));

    runtime = createProjectFolderWorkerRuntime({ catalogPath, projectsRoot: root });
    const saved = await runtime.dispatch({
      version: 1,
      requestId: 'desktop-save',
      projectId: id,
      operation: 'head.commit',
      payload: {
        projectId: id,
        expectedRevision: seeded.value.resultingRevision,
        requestKey: 'desktop-save',
        policyDigest: 'fixture',
        operationDigest: 'desktop-save',
        bundle: { ...initial, visual: { ...initial.visual, title: 'Human saved' } },
      },
    });
    expect(saved?.ok).toBe(true);
    if (!saved?.ok) throw new Error('Desktop save failed');
    const desktopRevision = (saved.value as { value: { resultingRevision: string } }).value
      .resultingRevision;
    expect(desktopRevision).not.toBe(plan.baseRevision);

    const blocked = run(['edit', 'apply', planPath, '--apply']);
    expect(blocked.status).toBe(1);
    expect(JSON.parse(blocked.stdout)).toMatchObject({ code: 'PROJECT_FOLDER_BUSY' });
    expect(
      (
        await runtime.dispatch({
          version: 1,
          requestId: 'close',
          projectId: id,
          operation: 'close',
          payload: {},
        })
      )?.ok,
    ).toBe(true);
    const stale = run(['edit', 'apply', planPath, '--apply']);
    expect(stale.status).toBe(1);
    expect(JSON.parse(stale.stdout)).toMatchObject({
      code: 'PROJECT_HEAD_STALE',
      currentRevision: desktopRevision,
    });

    const refreshed = run(['edit', 'prepare', 'text.setContent', 'title', 'CLI edit']);
    expect(refreshed.status).toBe(0);
    const freshPlan = JSON.parse(refreshed.stdout);
    expect(freshPlan.baseRevision).toBe(desktopRevision);
    writeFileSync(planPath, JSON.stringify(freshPlan));
    const applied = run(['edit', 'apply', planPath, '--apply']);
    expect(applied.status).toBe(0);
    expect(JSON.parse(applied.stdout)).toMatchObject({
      kind: 'edit-receipt',
      receipt: { baseRevision: desktopRevision },
    });
    const read = await runtime.dispatch({
      version: 1,
      requestId: 'desktop-read',
      projectId: id,
      operation: 'head.read',
      payload: {},
    });
    expect(read).toMatchObject({
      ok: true,
      value: {
        kind: 'bound',
        value: {
          bundle: {
            visual: {
              title: 'Human saved',
              visualObjects: { title: { text: 'CLI edit' } },
            },
          },
        },
      },
    });

    const closeDesktopFolder = () =>
      runtime?.dispatch({
        version: 1,
        requestId: 'close-title',
        projectId: id,
        operation: 'close',
        payload: {},
      });
    expect(await closeDesktopFolder()).toMatchObject({ ok: true });
    const title = run([
      'edit',
      'prepare',
      'text.insertTemplate',
      'clean-title',
      'Opening card',
      '--start',
      '5',
      '--duration',
      '2',
    ]);
    expect(title.status, title.stdout + title.stderr).toBe(0);
    const titlePlan = JSON.parse(title.stdout);
    const titlePath = join(root, 'title-plan.json');
    writeFileSync(titlePath, JSON.stringify(titlePlan));
    const titleApplied = run(['edit', 'apply', titlePath, '--apply']);
    expect(titleApplied.status, titleApplied.stdout + titleApplied.stderr).toBe(0);
    const titleReceipt = JSON.parse(titleApplied.stdout).receipt;
    expect(titleReceipt).toMatchObject({ baseRevision: titlePlan.baseRevision });
    const titleReplay = run(['edit', 'apply', titlePath, '--apply']);
    expect(titleReplay.status, titleReplay.stdout + titleReplay.stderr).toBe(0);
    expect(JSON.parse(titleReplay.stdout).receipt).toEqual(titleReceipt);

    const objectId = `text-clean-title-${titlePlan.requestKey}-0`;
    const readDesktopHead = () =>
      runtime?.dispatch({
        version: 1,
        requestId: 'read-title',
        projectId: id,
        operation: 'head.read',
        payload: {},
      });
    const withTitle = await readDesktopHead();
    expect(withTitle).toMatchObject({
      ok: true,
      value: {
        kind: 'bound',
        value: {
          revision: titleReceipt.resultingRevision,
          bundle: { visual: { visualObjects: { [objectId]: { text: 'Opening card' } } } },
        },
      },
    });
    if (!withTitle?.ok) throw new Error('Could not read compound edit');
    const titleBundle = (withTitle.value as { value: { bundle: typeof initial } }).value.bundle;
    expect(
      titleBundle.timeline.compositions.root?.tracks.flatMap((track) => track.clips),
    ).toContainEqual(
      expect.objectContaining({
        id: `clip-${objectId}`,
        startUs: 5_000_000,
        durationUs: 2_000_000,
      }),
    );

    const blockedUndo = run(['edit', 'undo', titlePath, '--apply']);
    expect(blockedUndo.status).toBe(1);
    expect(JSON.parse(blockedUndo.stdout)).toMatchObject({ code: 'PROJECT_FOLDER_BUSY' });
    expect(await readDesktopHead()).toEqual(withTitle);
    expect(await closeDesktopFolder()).toMatchObject({ ok: true });
    const undone = run(['edit', 'undo', titlePath, '--apply']);
    expect(undone.status, undone.stdout + undone.stderr).toBe(0);
    const undoReceipt = JSON.parse(undone.stdout).receipt;
    expect(undoReceipt).toMatchObject({ baseRevision: titleReceipt.resultingRevision });
    const undoReplay = run(['edit', 'undo', titlePath, '--apply']);
    expect(undoReplay.status, undoReplay.stdout + undoReplay.stderr).toBe(0);
    expect(JSON.parse(undoReplay.stdout).receipt).toEqual(undoReceipt);

    const restored = await readDesktopHead();
    expect(restored).toMatchObject({
      ok: true,
      value: { kind: 'bound', value: { revision: undoReceipt.resultingRevision } },
    });
    if (!restored?.ok || !read?.ok) throw new Error('Could not compare saved bundles');
    expect((restored.value as { value: { bundle: unknown } }).value.bundle).toEqual(
      (read.value as { value: { bundle: unknown } }).value.bundle,
    );
  } finally {
    try {
      if (runtime)
        await runtime.dispatch({
          version: 1,
          requestId: 'shutdown',
          projectId: id,
          operation: 'shutdown',
          payload: {},
        });
    } finally {
      if (setupFolder && !setupFolder.closed) await setupFolder.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
}, 120_000);
