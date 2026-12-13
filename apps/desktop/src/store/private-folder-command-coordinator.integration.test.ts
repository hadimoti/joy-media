import { qualifiedTestRoot } from '../../../../tooling/qa/qualified-test-root.mjs';
import { mkdtempSync, mkdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { threadId, Worker } from 'node:worker_threads';
import { expect, it } from 'vitest';
import { createEmptyEditorProject, emptyLookInstancesDocument } from '@joy-media/project-schema';
import {
  captureProjectFolderBinding,
  createProjectFolder,
  readSavedProjectHeadFromDatabase,
  SqliteProjectFolderCatalog,
  SqliteProjectHeadStore,
  withProjectFolderOperation,
} from '@joy-media/project-persistence/desktop';
import type {
  ProjectFolderHandle,
  ProjectHeadReceipt,
} from '@joy-media/project-persistence/desktop';
import { ProjectFolderWorkerClient } from './project-folder-service.js';
import type * as CoordinatorModule from './private-folder-command-coordinator.js';

type Coordinator = InstanceType<typeof CoordinatorModule.PrivateFolderCommandCoordinator>;
type Attempt = { readonly token: string; readonly worker: Worker; readonly exited: boolean };
const projectId = 'synthetic-ops01-coordinator';

// The coordinator resolves its worker relative to its own module. Bundle both
// real entry points together instead of replacing the worker constructor.
async function bundleEntrypoints(directory: string): Promise<void> {
  const require = createRequire(import.meta.url);
  const esbuildPath = require.resolve('esbuild', {
    paths: [dirname(require.resolve('vitest/node'))],
  });
  const esbuild = require(esbuildPath) as { build(options: object): Promise<unknown> };
  const storeDirectory = dirname(fileURLToPath(import.meta.url));
  const repository = resolve(storeDirectory, '../../../..');
  const packages = [
    'agent-tools',
    'audio-core',
    'commands',
    'expression-core',
    'job-protocol',
    'motion-core',
    'plugin-sdk',
    'project-persistence',
    'project-schema',
    'provider-sdk',
    'render-ir',
    'transition-shaders',
  ];
  const alias = Object.fromEntries(
    packages.map((name) => [
      `@joy-media/${name}`,
      join(repository, 'packages', name, 'src', 'index.ts'),
    ]),
  );
  alias['@joy-media/project-persistence/desktop'] = join(
    repository,
    'packages/project-persistence/src/desktop.ts',
  );
  alias['@joy-media/plugin-sdk/browser'] = join(repository, 'packages/plugin-sdk/src/browser.ts');
  writeFileSync(join(directory, 'package.json'), '{"type":"module"}\n', { flag: 'wx' });
  await esbuild.build({
    entryPoints: {
      'private-folder-command-coordinator': join(
        storeDirectory,
        'private-folder-command-coordinator.ts',
      ),
      'project-folder-worker': join(storeDirectory, 'project-folder-worker.ts'),
    },
    outdir: directory,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    logLevel: 'silent',
    alias,
    banner: {
      js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);',
    },
  });
}

async function bounded<T>(work: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out`)), 30_000);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function attempts(coordinator: Coordinator): Map<string, Attempt> {
  return (coordinator as unknown as { readonly attempts: Map<string, Attempt> }).attempts;
}

async function closeCoordinator(coordinator: Coordinator): Promise<void> {
  const attempt = attempts(coordinator).get(projectId);
  if (attempt !== undefined && !attempt.exited) {
    const exited = new Promise<void>((done) => {
      attempt.worker.once('exit', () => done());
    });
    await coordinator.stop(projectId, attempt.token);
    await bounded(exited, 'Coordinator worker exit');
  }
  if (attempt !== undefined && !(await coordinator.stop(projectId, attempt.token)))
    throw new Error('Coordinator did not observe worker exit');
  coordinator.close();
}

function projectSnapshot(databasePath: string) {
  const database = new DatabaseSync(databasePath, { readOnly: true });
  try {
    return {
      head: readSavedProjectHeadFromDatabase(database, projectId),
      receipts: database
        .prepare('SELECT COUNT(*) AS count FROM project_head_receipts WHERE project_id = ?')
        .get(projectId)?.['count'],
      history: database
        .prepare(
          'SELECT applied, head_revision FROM project_head_command_history WHERE project_id = ? ORDER BY position',
        )
        .all(projectId),
    };
  } finally {
    database.close();
  }
}

function expectLiveWal(databasePath: string): void {
  expect(statSync(`${databasePath}-wal`).size).toBeGreaterThan(32);
  const reader = new DatabaseSync(databasePath, { readOnly: true });
  try {
    expect(reader.prepare('PRAGMA journal_mode').get()).toMatchObject({ journal_mode: 'wal' });
  } finally {
    reader.close();
  }
}

it.skipIf(process.platform !== 'win32')(
  'coordinates a real staged folder command and retains receipts across restarts without automatic replay',
  async () => {
    const base = resolve(qualifiedTestRoot());
    if (realpathSync(base).toLowerCase() !== base.toLowerCase())
      throw new Error('Fixture parent is an alias');
    const fixture = mkdtempSync(join(base, 'joy-ops01-coordinator-'));
    console.info(`Retaining synthetic coordinator fixture: ${fixture}`);
    const projectsRoot = join(fixture, 'projects');
    const catalogPath = join(fixture, 'catalog.sqlite');
    const workerPath = join(fixture, 'project-folder-worker.js');
    const config = { catalogPath, projectsRoot };
    mkdirSync(projectsRoot);

    let folder: ProjectFolderHandle | undefined;
    let coordinator: Coordinator | undefined;
    try {
      await bundleEntrypoints(fixture);
      const created = await createProjectFolder(
        projectsRoot,
        'Synthetic OPS-01 Coordinator',
        projectId,
      );
      if (!created.ok) throw new Error(`Fixture folder creation failed: ${created.code}`);
      folder = created.value;
      const databasePath = folder.databasePath;
      const documents = createEmptyEditorProject({
        projectId,
        title: 'Synthetic OPS-01 Coordinator',
        now: '2026-01-01T00:00:00.000Z',
        width: 640,
        height: 360,
        fps: 30,
      });
      const bundle = { ...documents, lookInstances: emptyLookInstancesDocument(projectId) };
      const seeded = await withProjectFolderOperation(folder, projectId, true, (database) => {
        const heads = new SqliteProjectHeadStore({ database });
        try {
          return heads.commit({
            projectId,
            expectedRevision: null,
            requestKey: 'seed',
            policyDigest: 'synthetic',
            operationDigest: 'synthetic-seed',
            bundle,
          });
        } finally {
          heads.close();
        }
      });
      if (!seeded.ok) throw new Error(`Fixture seed failed: ${seeded.code}`);
      const binding = captureProjectFolderBinding(folder);
      if (!binding.ok) throw new Error(`Fixture binding failed: ${binding.code}`);
      const catalogDatabase = new DatabaseSync(catalogPath);
      try {
        expect(catalogDatabase.prepare('PRAGMA journal_mode = WAL').get()).toMatchObject({
          journal_mode: 'wal',
        });
      } finally {
        catalogDatabase.close();
      }
      const catalog = new SqliteProjectFolderCatalog(catalogPath);
      try {
        expect(catalog.register({ projectId, root: folder.root, binding: binding.value })).toEqual({
          kind: 'registered',
        });
        expect(catalog.projectDisposition(projectId)).toMatchObject({
          kind: 'bound',
          record: { root: folder.root },
        });
        expect(catalog.initializePendingCommandRequests().list()).toEqual([]);
      } finally {
        catalog.close();
      }
      await folder.close();
      folder = undefined;

      // Obtain the fence through the real worker, not by duplicating its hash algorithm.
      const bootstrapWorker = new Worker(workerPath, { workerData: config });
      const bootstrap = new ProjectFolderWorkerClient(bootstrapWorker);
      let bindingFence: string;
      try {
        expect(bootstrapWorker.threadId).toBeGreaterThan(0);
        expect(bootstrapWorker.threadId).not.toBe(threadId);
        const response = await bounded(
          bootstrap.request(projectId, 'command.binding', {}),
          'Binding request',
        );
        expect(response).toMatchObject({
          ok: true,
          value: { kind: 'bound', value: { bindingFence: expect.any(String) } },
        });
        if (!response.ok) throw new Error('Binding request failed');
        bindingFence = (response.value as { value: { bindingFence: string } }).value.bindingFence;
        expect(bindingFence).toMatch(/^[a-f0-9]{64}$/u);
      } finally {
        await bootstrap.shutdown();
      }

      const coordinatorUrl = pathToFileURL(
        join(fixture, 'private-folder-command-coordinator.js'),
      ).href;
      const module = (await import(/* @vite-ignore */ coordinatorUrl)) as typeof CoordinatorModule;
      const initial = projectSnapshot(databasePath);
      expect(initial.head).toMatchObject({
        projectId,
        revision: seeded.value.resultingRevision,
        bundle,
      });
      expect(initial.receipts).toBe(1);
      expect(initial.history).toEqual([]);
      const serializedRequest = JSON.stringify({
        version: 1,
        requestId: 'transport-apply',
        projectId,
        operation: 'command.apply',
        payload: {
          projectId,
          requestId: 'command-apply',
          expectedRevision: seeded.value.resultingRevision,
          actor: { type: 'human', id: 'synthetic-editor' },
          bindingFence,
          command: {
            type: 'timeline.setTrackMuted',
            payload: { compositionId: 'root', trackId: 'track-0', muted: true },
          },
        },
      });

      coordinator = new module.PrivateFolderCommandCoordinator(config);
      const cancelled = coordinator.stage(serializedRequest);
      if (cancelled.kind !== 'staged') throw new Error('Cancellation fixture staging failed');
      expect(coordinator.discardUnsent(projectId, cancelled.record.token, serializedRequest)).toBe(
        true,
      );
      expect(coordinator.read(projectId)).toBeUndefined();
      await expect(coordinator.dispatch(projectId, cancelled.record.token)).resolves.toEqual({
        kind: 'blocked',
      });
      expect(attempts(coordinator).size).toBe(0);
      expect(projectSnapshot(databasePath)).toEqual(initial);
      expectLiveWal(catalogPath);
      const staged = coordinator.stage(serializedRequest);
      if (staged.kind !== 'staged') throw new Error('Fixture staging failed');
      const record = staged.record;
      expect(record.token).not.toBe(cancelled.record.token);
      expect(coordinator.discardUnsent(projectId, cancelled.record.token, serializedRequest)).toBe(
        false,
      );
      expect(record).toMatchObject({ projectId, serializedRequest, state: 'staged-unsent' });
      expect(coordinator.list()).toEqual([record]);
      expect(attempts(coordinator).size).toBe(0);
      expect(projectSnapshot(databasePath)).toEqual(initial);
      expectLiveWal(catalogPath);
      await closeCoordinator(coordinator);
      coordinator = undefined;

      coordinator = new module.PrivateFolderCommandCoordinator(config);
      expect(coordinator.read(projectId)).toEqual(record);
      expect(attempts(coordinator).size).toBe(0);
      await expect(coordinator.retry(projectId, record.token)).resolves.toEqual({
        kind: 'blocked',
      });
      expect(attempts(coordinator).size).toBe(0);
      expect(projectSnapshot(databasePath)).toEqual(initial);
      const dispatched = coordinator.dispatch(projectId, record.token);
      const attempt = attempts(coordinator).get(projectId);
      expect(attempt?.worker).toBeInstanceOf(Worker);
      expect(attempt!.worker.threadId).toBeGreaterThan(0);
      expect(attempt!.worker.threadId).not.toBe(threadId);
      expect(coordinator.read(projectId)).toMatchObject({
        state: 'dispatch-uncertain',
        serializedRequest,
      });
      const result = await bounded(dispatched, 'Coordinator dispatch');
      expect(result.kind).toBe('confirmed');
      if (result.kind !== 'confirmed') throw new Error('Coordinator did not confirm the command');
      const response = JSON.parse(result.serializedResponse) as {
        value: { value: ProjectHeadReceipt };
      };
      expect(response).toMatchObject({
        version: 1,
        requestId: 'transport-apply',
        ok: true,
        value: {
          kind: 'bound',
          value: {
            projectId,
            baseRevision: seeded.value.resultingRevision,
            resultingRevision: expect.any(String),
          },
        },
      });
      const receipt = response.value.value;
      expect(receipt.resultingRevision).not.toBe(seeded.value.resultingRevision);
      expect(coordinator.read(projectId)).toMatchObject({
        state: 'confirmed',
        token: record.token,
        serializedRequest,
        serializedResponse: result.serializedResponse,
      });
      expect(coordinator.acknowledge(projectId, record.token, 'wrong receipt')).toBe(false);
      const applied = projectSnapshot(databasePath);
      expect(applied.head?.revision).toBe(receipt.resultingRevision);
      expect(applied.head?.bundle.timeline.compositions.root!.tracks[0]!.muted).toBe(true);
      expect(applied.head?.bundle.visual).toEqual(bundle.visual);
      expect(applied.receipts).toBe(2);
      expect(applied.history).toMatchObject([
        { applied: 1, head_revision: receipt.resultingRevision },
      ]);
      expectLiveWal(databasePath);
      expectLiveWal(catalogPath);
      await closeCoordinator(coordinator);
      coordinator = undefined;

      coordinator = new module.PrivateFolderCommandCoordinator(config);
      expect(coordinator.read(projectId)).toMatchObject({
        state: 'confirmed',
        serializedResponse: result.serializedResponse,
      });
      expect(attempts(coordinator).size).toBe(0);
      await expect(coordinator.dispatch(projectId, record.token)).resolves.toEqual({
        kind: 'blocked',
      });
      await expect(coordinator.retry(projectId, record.token)).resolves.toEqual({
        kind: 'blocked',
      });
      expect(attempts(coordinator).size).toBe(0);
      expect(projectSnapshot(databasePath)).toEqual(applied);
      expect(coordinator.acknowledge(projectId, 'wrong-token', result.serializedResponse)).toBe(
        false,
      );
      expect(coordinator.acknowledge(projectId, record.token, result.serializedResponse)).toBe(
        true,
      );
      expect(coordinator.read(projectId)).toBeUndefined();
      await closeCoordinator(coordinator);
      coordinator = undefined;

      coordinator = new module.PrivateFolderCommandCoordinator(config);
      expect(coordinator.list()).toEqual([]);
      expect(attempts(coordinator).size).toBe(0);
      expect(projectSnapshot(databasePath)).toEqual(applied);
      const uncertainRequest = JSON.stringify({
        version: 1,
        requestId: 'transport-uncertain',
        projectId,
        operation: 'command.apply',
        payload: {
          projectId,
          requestId: 'command-uncertain',
          expectedRevision: receipt.resultingRevision,
          actor: { type: 'human', id: 'synthetic-editor' },
          bindingFence,
          command: {
            type: 'timeline.setTrackMuted',
            payload: { compositionId: 'root', trackId: 'track-0', muted: false },
          },
        },
      });
      const uncertain = coordinator.stage(uncertainRequest);
      if (uncertain.kind !== 'staged') throw new Error('Uncertain fixture staging failed');
      await closeCoordinator(coordinator);
      coordinator = undefined;

      // Simulate a persisted claim with an unknown outcome; no second command is sent.
      const claimant = new SqliteProjectFolderCatalog(catalogPath);
      try {
        expect(
          claimant
            .pendingCommandRequests()
            .beginDispatch(projectId, uncertain.record.token, uncertainRequest),
        ).toBe(true);
      } finally {
        claimant.close();
      }
      coordinator = new module.PrivateFolderCommandCoordinator(config);
      expect(coordinator.read(projectId)).toMatchObject({
        state: 'dispatch-uncertain',
        serializedRequest: uncertainRequest,
      });
      expect(attempts(coordinator).size).toBe(0);
      await expect(coordinator.dispatch(projectId, uncertain.record.token)).resolves.toEqual({
        kind: 'blocked',
      });
      await expect(coordinator.retry(projectId, uncertain.record.token)).resolves.toEqual({
        kind: 'blocked',
      });
      expect(attempts(coordinator).size).toBe(0);
      expect(
        coordinator.acknowledge(projectId, uncertain.record.token, result.serializedResponse),
      ).toBe(false);
      expect(projectSnapshot(databasePath)).toEqual(applied);
    } finally {
      try {
        if (coordinator !== undefined) await closeCoordinator(coordinator);
      } finally {
        if (folder !== undefined && !folder.closed) await folder.close();
      }
    }
  },
  180_000,
);
