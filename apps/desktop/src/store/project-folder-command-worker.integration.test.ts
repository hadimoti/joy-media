import { qualifiedTestRoot } from '../../../../tooling/qa/qualified-test-root.mjs';
import { mkdtempSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { threadId, Worker } from 'node:worker_threads';
import { expect, it } from 'vitest';
import { createEmptyEditorProject, emptyLookInstancesDocument } from '@joy-media/project-schema';
import {
  captureProjectFolderBinding,
  createProjectFolder,
  SqliteProjectFolderCatalog,
  SqliteProjectHeadStore,
  withProjectFolderOperation,
} from '@joy-media/project-persistence/desktop';
import type {
  ProjectFolderHandle,
  ProjectHead,
  ProjectHeadReceipt,
} from '@joy-media/project-persistence/desktop';
import { ProjectFolderWorkerClient } from './project-folder-service.js';
import type {
  ProjectFolderOperation,
  ProjectFolderWorkerResponse,
} from './project-folder-worker-protocol.js';

const projectId = 'synthetic-ops01-worker';
const actor = { type: 'human', id: 'synthetic-editor' } as const;

async function bundleWorker(outfile: string): Promise<void> {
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
  await esbuild.build({
    entryPoints: [join(storeDirectory, 'project-folder-worker.ts')],
    outfile,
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

function bound<T>(response: ProjectFolderWorkerResponse): T {
  expect(response).toMatchObject({ ok: true, value: { kind: 'bound' } });
  if (
    !response.ok ||
    typeof response.value !== 'object' ||
    response.value === null ||
    (response.value as { kind?: unknown }).kind !== 'bound'
  ) {
    throw new Error('Expected a bound folder-worker response');
  }
  return (response.value as { value: T }).value;
}

function checkLiveWal(databasePath: string, receipts: number, applied: number): void {
  expect(statSync(`${databasePath}-wal`).size).toBeGreaterThan(32);
  const reader = new DatabaseSync(databasePath, { readOnly: true });
  try {
    expect(reader.prepare('PRAGMA journal_mode').get()).toMatchObject({ journal_mode: 'wal' });
    expect(
      reader
        .prepare('SELECT COUNT(*) AS count FROM project_head_receipts WHERE project_id = ?')
        .get(projectId),
    ).toMatchObject({ count: receipts });
    expect(
      reader
        .prepare('SELECT applied FROM project_head_command_history WHERE project_id = ?')
        .all(projectId),
    ).toMatchObject([{ applied }]);
  } finally {
    reader.close();
  }
}

it.skipIf(process.platform !== 'win32')(
  'persists real folder-worker command receipts and history across worker restarts with a live WAL',
  async () => {
    const base = resolve(qualifiedTestRoot());
    if (realpathSync(base).toLowerCase() !== base.toLowerCase())
      throw new Error('Fixture parent is an alias');
    const fixture = mkdtempSync(join(base, 'joy-ops01-folder-worker-'));
    console.info(`Retaining synthetic folder-worker fixture: ${fixture}`);
    const projectsRoot = join(fixture, 'projects');
    const previewScratchRoot = join(fixture, 'scratch');
    const catalogPath = join(fixture, 'catalog.sqlite');
    const workerPath = join(fixture, 'project-folder-worker.mjs');
    mkdirSync(projectsRoot);
    mkdirSync(previewScratchRoot);

    let folder: ProjectFolderHandle | undefined;
    let client: ProjectFolderWorkerClient | undefined;
    try {
      await bundleWorker(workerPath);
      const created = await createProjectFolder(projectsRoot, 'Synthetic OPS-01', projectId);
      if (!created.ok) throw new Error(`Fixture folder creation failed: ${created.code}`);
      folder = created.value;
      const databasePath = folder.databasePath;
      const selectedFolder = folder.root;
      const documents = createEmptyEditorProject({
        projectId,
        title: 'Synthetic OPS-01',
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
      } finally {
        catalog.close();
      }
      await folder.close();
      folder = undefined;

      const start = () => {
        const worker = new Worker(workerPath, {
          workerData: { catalogPath, projectsRoot, previewScratchRoot },
        });
        expect(worker.threadId).toBeGreaterThan(0);
        expect(worker.threadId).not.toBe(threadId);
        return new ProjectFolderWorkerClient(worker);
      };
      const request = async (operation: ProjectFolderOperation, payload: unknown) => {
        if (client === undefined) throw new Error('Worker is not running');
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          return await Promise.race([
            client.request(projectId, operation, payload),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new Error('Worker request timed out')), 30_000);
            }),
          ]);
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
      };
      const readHead = async () => bound<ProjectHead>(await request('head.read', {}));
      const restart = async () => {
        if (client !== undefined) await client.shutdown();
        client = start();
      };

      client = start();
      const original = await readHead();
      expect(original).toMatchObject({
        projectId,
        revision: seeded.value.resultingRevision,
        bundle,
      });
      const { bindingFence } = bound<{ bindingFence: string }>(
        await request('command.binding', {}),
      );
      expect(bindingFence).toMatch(/^[a-f0-9]{64}$/u);
      const command = {
        projectId,
        actor,
        expectedRevision: original.revision,
        requestId: 'stable-apply',
        bindingFence,
        command: {
          type: 'timeline.setTrackMuted',
          payload: { compositionId: 'root', trackId: 'track-0', muted: true },
        },
      };
      const applied = bound<ProjectHeadReceipt>(await request('command.apply', command));
      expect(applied).toMatchObject({ projectId, baseRevision: original.revision });
      expect(applied.resultingRevision).not.toBe(original.revision);
      const afterApply = await readHead();
      expect(afterApply.revision).toBe(applied.resultingRevision);
      expect(afterApply.bundle.timeline.compositions.root!.tracks[0]!.muted).toBe(true);
      expect(afterApply.bundle.visual).toEqual(original.bundle.visual);
      expect(afterApply.bundle.lookInstances).toEqual(original.bundle.lookInstances);
      expect(bound<ProjectHeadReceipt>(await request('command.apply', command))).toEqual(applied);
      expect(
        await request('command.apply', {
          ...command,
          command: { ...command.command, payload: { ...command.command.payload, muted: false } },
        }),
      ).toMatchObject({ ok: false, code: 'request-conflict' });
      expect(
        await request('command.apply', {
          ...command,
          requestId: 'stale-agent',
          actor: { type: 'agent', id: 'synthetic-agent' },
        }),
      ).toMatchObject({ ok: false, code: 'stale', currentRevision: applied.resultingRevision });
      checkLiveWal(databasePath, 2, 1);
      expect(
        await client.request('worker-control', 'folder.register-selected', {
          folder: selectedFolder,
        }),
      ).toMatchObject({ ok: true, value: { kind: 'opened', projectId } });
      expect(await readHead()).toEqual(afterApply);
      checkLiveWal(databasePath, 2, 1);

      const externallyHeld = await createProjectFolder(
        projectsRoot,
        'Synthetic externally held',
        'synthetic-picker-external',
      );
      if (!externallyHeld.ok) throw new Error(`Fixture creation failed: ${externallyHeld.code}`);
      try {
        expect(
          await client.request('worker-control', 'folder.register-selected', {
            folder: externallyHeld.value.root,
          }),
        ).toMatchObject({ ok: true, value: { kind: 'error', code: 'busy' } });
      } finally {
        await externallyHeld.value.close();
      }

      await restart();
      expect(await readHead()).toEqual(afterApply);
      expect(
        bound<{ bindingFence: string }>(await request('command.binding', {})).bindingFence,
      ).toBe(bindingFence);
      expect(bound<ProjectHeadReceipt>(await request('command.apply', command))).toEqual(applied);
      const undo = {
        projectId,
        actor,
        expectedRevision: applied.resultingRevision,
        requestId: 'stable-undo',
        bindingFence,
      };
      const undone = bound<ProjectHeadReceipt>(await request('command.undo', undo));
      expect(undone).toMatchObject({ projectId, baseRevision: applied.resultingRevision });
      expect((await readHead()).bundle).toEqual(original.bundle);
      expect(bound<ProjectHeadReceipt>(await request('command.undo', undo))).toEqual(undone);
      checkLiveWal(databasePath, 3, 0);

      await restart();
      expect(await readHead()).toMatchObject({
        revision: undone.resultingRevision,
        bundle: original.bundle,
      });
      expect(bound<ProjectHeadReceipt>(await request('command.undo', undo))).toEqual(undone);
      const redo = {
        projectId,
        actor,
        expectedRevision: undone.resultingRevision,
        requestId: 'stable-redo',
        bindingFence,
      };
      const redone = bound<ProjectHeadReceipt>(await request('command.redo', redo));
      expect(redone).toMatchObject({ projectId, baseRevision: undone.resultingRevision });
      expect(bound<ProjectHeadReceipt>(await request('command.redo', redo))).toEqual(redone);
      expect((await readHead()).bundle).toEqual(afterApply.bundle);
      checkLiveWal(databasePath, 4, 1);

      await restart();
      expect(await readHead()).toMatchObject({
        revision: redone.resultingRevision,
        bundle: afterApply.bundle,
      });
      expect(bound<ProjectHeadReceipt>(await request('command.redo', redo))).toEqual(redone);
      expect(bound<ProjectHeadReceipt>(await request('command.apply', command))).toEqual(applied);
      expect((await readHead()).revision).toBe(redone.resultingRevision);
    } finally {
      try {
        if (client !== undefined) await client.shutdown();
      } finally {
        if (folder !== undefined && !folder.closed) await folder.close();
      }
    }
  },
  120_000,
);
