import { describe, expect, it, vi } from 'vitest';
import type * as PersistenceDesktop from '@joy-media/project-persistence/desktop';
import {
  createProjectFolderWorkerDispatcher,
  closeProjectFolderSessions,
  createProjectFolderWorkerRuntime,
} from './project-folder-worker.js';

const mocks = vi.hoisted(() => ({
  disposition: vi.fn(),
  open: vi.fn(),
  capture: vi.fn(),
  same: vi.fn(),
  operation: vi.fn(),
}));
vi.mock('@joy-media/project-persistence/desktop', async (importOriginal) => {
  const actual = await importOriginal<typeof PersistenceDesktop>();
  return {
    ...actual,
    SqliteProjectFolderCatalog: class {
      projectDisposition = mocks.disposition;
      close() {}
    },
    openProjectFolder: mocks.open,
    captureProjectFolderBinding: mocks.capture,
    sameProjectFolderBinding: mocks.same,
    withProjectFolderOperation: mocks.operation,
  };
});

const request = (requestId: string, projectId: string, operation = 'head.read') => ({
  version: 1,
  requestId,
  projectId,
  operation,
  payload: {},
});

describe('project folder worker dispatcher', () => {
  it('refuses uninstalled and malformed operations without invoking handlers', async () => {
    const handler = vi.fn(async () => ({}));
    const dispatch = createProjectFolderWorkerDispatcher({ 'head.read': handler });
    expect(await dispatch(request('a', 'p', 'head.commit'))).toMatchObject({
      ok: false,
      code: 'unavailable',
    });
    expect(await dispatch(request('a', 'p', 'arbitrary'))).toBeUndefined();
    expect(handler).not.toHaveBeenCalled();
  });

  it('serializes work for one project and allows a different project to proceed', async () => {
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const seen: string[] = [];
    const dispatch = createProjectFolderWorkerDispatcher({
      'head.read': async (entry) => {
        seen.push(entry.requestId);
        if (entry.requestId === 'first') await blocked;
        return entry.projectId;
      },
    });
    const first = dispatch(request('first', 'p'));
    const second = dispatch(request('second', 'p'));
    const other = dispatch(request('other', 'q'));
    await expect(other).resolves.toMatchObject({ ok: true, value: 'q' });
    expect(seen).toEqual(['first', 'other']);
    release();
    await Promise.all([first, second]);
    expect(seen).toEqual(['first', 'other', 'second']);
  });

  it('sanitizes handler exceptions', async () => {
    const dispatch = createProjectFolderWorkerDispatcher({
      'head.read': async () => {
        throw new Error('C:\\private\\project.sqlite');
      },
    });
    expect(await dispatch(request('first', 'p'))).toEqual({
      version: 1,
      requestId: 'first',
      ok: false,
      code: 'operation-failed',
    });
  });
});

it('attempts both session closes and catalog cleanup even if one close fails', async () => {
  const firstHead = vi.fn(() => {
    throw new Error('private path');
  });
  const firstFolder = vi.fn(async () => {
    throw new Error('other private path');
  });
  const secondHead = vi.fn();
  const secondFolder = vi.fn(async () => {});
  const closeCatalog = vi.fn(() => {
    throw new Error('catalog path');
  });
  const sessions = new Map([
    ['p1', { heads: { close: firstHead }, handle: { close: firstFolder } }],
    ['p2', { heads: { close: secondHead }, handle: { close: secondFolder } }],
  ]);
  const failure = await closeProjectFolderSessions(sessions as never, closeCatalog).catch(
    (error) => error,
  );
  expect(failure.failures).toEqual([
    { projectId: 'p1', phase: 'head' },
    { projectId: 'p1', phase: 'folder' },
    { phase: 'catalog' },
  ]);
  expect(secondHead).toHaveBeenCalledOnce();
  expect(secondFolder).toHaveBeenCalledOnce();
  expect(closeCatalog).toHaveBeenCalledOnce();
});

it('forwards only the catalog binding before opening and rechecks cached sessions', async () => {
  vi.clearAllMocks();
  const binding = { token: 'catalog' };
  const handle = { mode: 'read-only', close: vi.fn(async () => {}) };
  mocks.disposition.mockReturnValue({ kind: 'bound', record: { root: 'trusted-root', binding } });
  mocks.open.mockResolvedValue({ ok: true, value: handle });
  mocks.capture.mockReturnValue({ ok: true, value: binding });
  mocks.same.mockReturnValue(true);
  mocks.operation.mockResolvedValue({ ok: true, value: null });
  const runtime = createProjectFolderWorkerRuntime({
    catalogPath: 'catalog',
    projectsRoot: 'projects',
  });
  await expect(
    runtime.dispatch({ ...request('one', 'p'), payload: { binding: 'renderer' } }),
  ).resolves.toMatchObject({ ok: true });
  expect(mocks.open).toHaveBeenCalledWith('trusted-root', 'p', 'read-only', undefined, binding);
  await runtime.dispatch(request('two', 'p'));
  expect(mocks.open).toHaveBeenCalledOnce();
  mocks.disposition.mockReturnValue({ kind: 'pending' });
  await expect(runtime.dispatch(request('three', 'p'))).resolves.toMatchObject({
    ok: false,
    code: 'recovery',
  });
  mocks.disposition.mockReturnValue({ kind: 'unbound' });
  await expect(runtime.dispatch(request('four', 'p'))).resolves.toMatchObject({
    ok: false,
    code: 'changed',
  });
  mocks.disposition.mockReturnValue({ kind: 'bound', record: { root: 'trusted-root', binding } });
  mocks.same.mockReturnValue(false);
  await expect(runtime.dispatch(request('five', 'p'))).resolves.toMatchObject({
    ok: false,
    code: 'changed',
  });
  expect(mocks.open).toHaveBeenCalledOnce();
});

it('passes the catalog binding to write opens and retains the post-open check', async () => {
  vi.clearAllMocks();
  const binding = { token: 'trusted' };
  const handle = { mode: 'write', close: vi.fn(async () => {}) };
  mocks.disposition.mockReturnValue({ kind: 'bound', record: { root: 'trusted-root', binding } });
  mocks.open.mockResolvedValue({ ok: true, value: handle });
  mocks.capture.mockReturnValue({ ok: true, value: binding });
  mocks.same.mockReturnValue(false);
  const runtime = createProjectFolderWorkerRuntime({
    catalogPath: 'catalog',
    projectsRoot: 'projects',
  });
  await expect(
    runtime.dispatch({ ...request('write', 'p', 'document.write'), payload: {} }),
  ).resolves.toMatchObject({ ok: false, code: 'changed' });
  expect(mocks.open).toHaveBeenCalledWith('trusted-root', 'p', 'write', undefined, binding);
  expect(handle.close).toHaveBeenCalledOnce();
  expect(mocks.operation).not.toHaveBeenCalled();
});

it('refuses folder permanent deletion before opening any bound folder and permits only explicit legacy routing', async () => {
  vi.clearAllMocks();
  const runtime = createProjectFolderWorkerRuntime({
    catalogPath: 'catalog',
    projectsRoot: 'projects',
  });
  const purge = {
    ...request('purge', 'p', 'head.purge'),
    payload: { expectedRevision: 'r1', expectedLifecycleGeneration: 1 },
  };
  mocks.disposition.mockReturnValue({
    kind: 'bound',
    record: { root: 'trusted-root', binding: { token: 'catalog' } },
  });
  // This mock never opens real storage, including in the regression's red state.
  mocks.open.mockResolvedValue({ ok: false, code: 'io' });
  await expect(runtime.dispatch(purge)).resolves.toMatchObject({
    ok: false,
    code: 'folder-purge-unsupported',
  });
  expect(mocks.open).not.toHaveBeenCalled();
  expect(mocks.operation).not.toHaveBeenCalled();
  mocks.disposition.mockReturnValue({ kind: 'pending' });
  await expect(runtime.dispatch(purge)).resolves.toMatchObject({ ok: false, code: 'recovery' });
  mocks.disposition.mockReturnValue({
    kind: 'trashed',
    trashId: 'trash-1',
    originalRoot: 'trusted-root',
    trashedRoot: 'trusted-trash',
  });
  await expect(runtime.dispatch(purge)).resolves.toMatchObject({
    ok: false,
    code: 'folder-purge-unsupported',
  });
  mocks.disposition.mockReturnValue({ kind: 'unbound' });
  await expect(runtime.dispatch(purge)).resolves.toMatchObject({
    ok: true,
    value: { kind: 'unbound' },
  });
  expect(mocks.open).not.toHaveBeenCalled();
  expect(mocks.operation).not.toHaveBeenCalled();
});

it('rejects a purported manifest on head purge before consulting the catalog', async () => {
  vi.clearAllMocks();
  mocks.disposition.mockReturnValue({ kind: 'unbound' });
  const runtime = createProjectFolderWorkerRuntime({
    catalogPath: 'catalog',
    projectsRoot: 'projects',
  });
  const purge = {
    ...request('purge-manifest', 'p', 'head.purge'),
    payload: {
      expectedRevision: 'r1',
      expectedLifecycleGeneration: 1,
      manifest: { projectId: 'p' },
    },
  };
  await expect(runtime.dispatch(purge)).resolves.toMatchObject({
    ok: false,
    code: 'invalid-input',
  });
  expect(mocks.disposition).not.toHaveBeenCalled();
  expect(mocks.open).not.toHaveBeenCalled();
  expect(mocks.operation).not.toHaveBeenCalled();
});

it('S4: media.import-local-file rejects relative paths, bad assetIds, and empty files fail-closed before touching the catalog', async () => {
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const tmpDir = mkdtempSync(join(tmpdir(), 'joy-worker-s4-'));
  try {
    const emptyFile = join(tmpDir, 'empty.wav');
    writeFileSync(emptyFile, Buffer.alloc(0));
    vi.clearAllMocks();
    const runtime = createProjectFolderWorkerRuntime({
      catalogPath: 'catalog',
      projectsRoot: 'projects',
    });
    const basePayload = {
      filePath: emptyFile,
      assetId: `folder-import-${'a'.repeat(32)}`,
      expectedRevision: 'rev-1',
      mediaKind: 'audio',
      displayName: 'empty.wav',
      mimeType: 'audio/wav',
    };
    await expect(
      runtime.dispatch({
        ...request('imp-rel', 'p', 'media.import-local-file'),
        payload: { ...basePayload, filePath: 'relative/file.wav' },
      }),
    ).resolves.toMatchObject({ ok: false, code: 'invalid-input' });
    await expect(
      runtime.dispatch({
        ...request('imp-id', 'p', 'media.import-local-file'),
        payload: { ...basePayload, assetId: 'bad-id' },
      }),
    ).resolves.toMatchObject({ ok: false, code: 'invalid-input' });
    await expect(
      runtime.dispatch({
        ...request('imp-empty', 'p', 'media.import-local-file'),
        payload: basePayload,
      }),
    ).resolves.toMatchObject({ ok: false, code: 'invalid-input' });
    expect(mocks.disposition).not.toHaveBeenCalled();
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
