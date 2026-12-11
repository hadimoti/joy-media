import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createEmptyEditorProject, emptyLookInstancesDocument } from '@joy-media/project-schema';
import {
  createProjectFolder,
  openProjectFolder,
  readSavedProjectHeadFromDatabase,
  SqliteProjectHeadStore,
  withProjectFolderOperation,
} from '@joy-media/project-persistence/desktop';
import { runCli } from '../cli.js';

const fixtures: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of fixtures.splice(0)) rmSync(root, { recursive: true, force: true });
});

it('prepares and applies a text edit using a held folder database', async () => {
  const root = mkdtempSync(join(tmpdir(), 'joy-folder-edit-'));
  fixtures.push(root);
  const created = await createProjectFolder(root, 'Edit', 'folder-edit');
  expect(created.ok).toBe(true);
  if (!created.ok) return;
  const folder = created.value;
  const { timeline, visual } = createEmptyEditorProject({
    projectId: 'folder-edit',
    title: 'Edit',
    now: '2026-01-01T00:00:00.000Z',
    width: 640,
    height: 360,
    fps: 30,
    exportPreset: 'custom',
  });
  const seeded = await withProjectFolderOperation(folder, 'folder-edit', true, (db) => {
    const store = new SqliteProjectHeadStore({ database: db });
    try {
      return store.commit({
        projectId: 'folder-edit',
        requestKey: 'seed',
        expectedRevision: null,
        policyDigest: 'test',
        operationDigest: 'test',
        bundle: {
          timeline,
          visual: {
            ...visual,
            visualObjects: {
              title: {
                id: 'title',
                kind: 'text',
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
          lookInstances: emptyLookInstancesDocument('folder-edit'),
        },
      });
    } finally {
      store.close();
    }
  });
  expect(seeded.ok).toBe(true);
  await folder.close();
  const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  const prepare = await runCli([
    'edit',
    'prepare',
    'text.setContent',
    'title',
    'After',
    '--project-folder',
    folder.root,
    '--json',
  ]);
  expect(prepare, JSON.stringify(output.mock.calls)).toBe(0);
  const plan = JSON.parse(String(output.mock.calls[0]?.[0]));
  const planPath = join(root, 'plan.json');
  writeFileSync(planPath, JSON.stringify(plan));
  output.mockClear();
  const applied = await runCli([
    'edit',
    'apply',
    planPath,
    '--project-folder',
    folder.root,
    '--apply',
    '--json',
  ]);
  expect(applied, JSON.stringify(output.mock.calls)).toBe(0);
  expect(JSON.parse(String(output.mock.calls[0]?.[0]))).toMatchObject({ kind: 'edit-receipt' });
  const reopened = await openProjectFolder(folder.root, 'folder-edit', 'read-only');
  expect(reopened.ok).toBe(true);
  if (!reopened.ok) return;
  try {
    const head = await withProjectFolderOperation(reopened.value, 'folder-edit', false, (db) =>
      readSavedProjectHeadFromDatabase(db, 'folder-edit'),
    );
    expect(head.ok).toBe(true);
    if (head.ok)
      expect(head.value?.bundle.visual.visualObjects.title).toMatchObject({ text: 'After' });
  } finally {
    await reopened.value.close();
  }
  output.mockClear();
  const undone = await runCli([
    'edit',
    'undo',
    planPath,
    '--project-folder',
    folder.root,
    '--apply',
    '--json',
  ]);
  expect(undone, JSON.stringify(output.mock.calls)).toBe(0);
  const restored = await openProjectFolder(folder.root, 'folder-edit', 'read-only');
  expect(restored.ok).toBe(true);
  if (!restored.ok) return;
  try {
    const head = await withProjectFolderOperation(restored.value, 'folder-edit', false, (db) =>
      readSavedProjectHeadFromDatabase(db, 'folder-edit'),
    );
    expect(head.ok).toBe(true);
    if (head.ok)
      expect(head.value?.bundle.visual.visualObjects.title).toMatchObject({ text: 'Before' });
  } finally {
    await restored.value.close();
  }
});
