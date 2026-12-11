import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEmptyEditorProject, emptyLookInstancesDocument } from '@joy-media/project-schema';
import {
  createProjectFolder,
  captureProjectFolderBinding,
  SqliteProjectFolderCatalog,
  SqliteProjectHeadStore,
  withProjectFolderOperation,
} from '@joy-media/project-persistence/desktop';
import { runCli } from '../cli.js';

const fixtures: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of fixtures.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('CLI folder project open', () => {
  it('opens the catalog-located folder through its verified embedded identity', async () => {
    const parent = mkdtempSync(join(tmpdir(), 'joy-cli-folder-open-'));
    fixtures.push(parent);
    const id = 'folder-cli-project';
    const profile = join(parent, 'profile.sqlite');
    const created = await createProjectFolder(parent, 'نمونه', id);
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const handle = created.value;
    const { timeline, visual } = createEmptyEditorProject({
      projectId: id,
      title: 'نمونه',
      now: '2026-01-01T00:00:00.000Z',
      width: 640,
      height: 360,
      fps: 30,
      exportPreset: 'custom',
    });
    const saved = await withProjectFolderOperation(handle, id, true, (db) => {
      const store = new SqliteProjectHeadStore({ database: db });
      try {
        return store.commit({
          projectId: id,
          requestKey: 'initial',
          expectedRevision: null,
          policyDigest: 'test',
          operationDigest: 'test',
          bundle: { timeline, visual, lookInstances: emptyLookInstancesDocument(id) },
        });
      } finally {
        store.close();
      }
    });
    expect(saved.ok).toBe(true);
    const binding = captureProjectFolderBinding(handle);
    expect(binding.ok).toBe(true);
    if (!binding.ok) {
      await handle.close();
      return;
    }
    await handle.close();
    const directOutput = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    expect(
      await runCli([
        'project',
        'open',
        '--project-folder',
        handle.root,
        '--sqlite-path',
        profile,
        '--json',
      ]),
    ).toBe(0);
    expect(JSON.parse(String(directOutput.mock.calls[0]?.[0]))).toMatchObject({
      projectId: id,
      title: 'نمونه',
    });
    expect(existsSync(profile)).toBe(false);
    directOutput.mockClear();
    expect(
      await runCli([
        'timeline',
        'query',
        '--project-folder',
        handle.root,
        '--sqlite-path',
        profile,
        '--json',
      ]),
    ).toBe(0);
    expect(JSON.parse(String(directOutput.mock.calls[0]?.[0]))).toMatchObject({
      kind: 'timeline-query',
      projectId: id,
    });
    expect(existsSync(profile)).toBe(false);
    directOutput.mockClear();
    expect(
      await runCli([
        'project',
        'open',
        'wrong-id',
        '--project-folder',
        handle.root,
        '--sqlite-path',
        profile,
        '--json',
      ]),
    ).toBe(1);
    expect(JSON.parse(String(directOutput.mock.calls[0]?.[0]))).toMatchObject({
      code: 'PROJECT_FOLDER_WRONG_PROJECT',
    });
    expect(existsSync(profile)).toBe(false);
    directOutput.mockRestore();
    const catalog = new SqliteProjectFolderCatalog(profile);
    try {
      expect(
        catalog.register({ projectId: id, root: handle.root, binding: binding.value }).kind,
      ).toBe('registered');
    } finally {
      catalog.close();
    }
    const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    expect(await runCli(['project', 'open', id, '--sqlite-path', profile, '--json'])).toBe(0);
    expect(JSON.parse(String(output.mock.calls[0]?.[0]))).toMatchObject({
      kind: 'project-head',
      projectId: id,
      title: 'نمونه',
    });
    output.mockClear();
    expect(await runCli(['project', 'show', id, '--sqlite-path', profile, '--json'])).toBe(0);
    expect(JSON.parse(String(output.mock.calls[0]?.[0]))).toMatchObject({
      id,
      title: 'نمونه',
      source: 'folder',
      path: handle.root,
      tracks: [
        { id: 'track-0', family: 'visual' },
        { id: 'track-1', family: 'audio' },
      ],
    });
    output.mockClear();
    expect(await runCli(['project', 'list', '--sqlite-path', profile, '--json'])).toBe(0);
    expect(JSON.parse(String(output.mock.calls[0]?.[0]))).toEqual([
      expect.objectContaining({ id, title: 'نمونه', status: 'active', path: handle.root }),
    ]);
    output.mockClear();
    expect(await runCli(['project', 'status', id, '--sqlite-path', profile, '--json'])).toBe(0);
    expect(JSON.parse(String(output.mock.calls[0]?.[0]))).toMatchObject({
      projectId: id,
      status: 'found',
    });
    rmSync(handle.root, { recursive: true, force: true });
    output.mockClear();
    expect(await runCli(['project', 'list', '--sqlite-path', profile, '--json'])).toBe(0);
    expect(JSON.parse(String(output.mock.calls[0]?.[0]))).toEqual([
      expect.objectContaining({ id, status: 'unavailable', path: handle.root }),
    ]);
  });
});
