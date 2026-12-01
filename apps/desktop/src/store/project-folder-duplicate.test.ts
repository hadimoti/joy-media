import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  deriveFolderDuplicateBundle,
  folderDuplicateCanonicalJson,
  parseFolderDuplicateRequest,
  type FolderDuplicateRequest,
} from '@joy-media/project-persistence';
import {
  createFolderProject,
  prepareFolderProjectPackage,
  readVerifiedSelectedProjectPackageFile,
  SqliteProjectFolderCatalog,
} from '@joy-media/project-persistence/desktop';
import { createProjectFolderWorkerRuntime } from './project-folder-worker.js';
import { duplicateSavedFolder } from './project-folder-duplicate.js';
import { ProjectFolderServiceError } from './project-folder-worker-protocol.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const sha = (s: string | Uint8Array) => createHash('sha256').update(s).digest('hex');
function inventory(root: string) {
  const rows: Record<string, string> = {};
  function visit(p: string) {
    for (const item of readdirSync(p, { withFileTypes: true })) {
      const q = join(p, item.name);
      if (item.isDirectory()) visit(q);
      else if (item.isFile()) rows[relative(root, q)] = sha(readFileSync(q));
    }
  }
  visit(root);
  return rows;
}
describe('ordinary native saved-folder duplicate', () => {
  it('retires a definite source-open refusal only with no destination intent', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-duplicate-source-open-'));
    roots.push(root);
    const projectsRoot = join(root, 'projects'),
      catalogPath = join(root, 'profile.sqlite3');
    mkdirSync(projectsRoot);
    const catalog = new SqliteProjectFolderCatalog(catalogPath);
    const request: FolderDuplicateRequest = {
      version: 1,
      sourceProjectId: 'source',
      sourceRevision: 'r1',
      projectId: 'copy',
      requestKey: 'req',
      title: 'Copy',
      bundleSha256: 'a'.repeat(64),
    };
    const context = {
      catalog,
      catalogPath,
      projectsRoot,
      openBound: async () => {
        throw new ProjectFolderServiceError('missing');
      },
    };
    try {
      expect(await duplicateSavedFolder(context, request)).toMatchObject({
        kind: 'refused',
        code: 'DUPLICATE_SOURCE_UNAVAILABLE',
      });
      expect(catalog.projectDisposition('copy')).toEqual({ kind: 'unbound' });
      expect(readdirSync(projectsRoot)).toEqual([]);
      expect(
        await duplicateSavedFolder(
          {
            ...context,
            openBound: async () => {
              throw new Error('unknown');
            },
          },
          request,
        ),
      ).toMatchObject({ kind: 'pending', code: 'DUPLICATE_UNCONFIRMED' });
      expect(catalog.projectDisposition('copy')).toEqual({ kind: 'unbound' });
      expect(readdirSync(projectsRoot)).toEqual([]);
    } finally {
      catalog.close();
    }
  });

  it('copies the verified saved bundle and all three originals, preserves source, and replays exactly', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-native-duplicate-'));
    roots.push(root);
    const projectsRoot = join(root, 'projects'),
      scratch = join(root, 'scratch'),
      catalogPath = join(root, 'profile.sqlite3');
    mkdirSync(projectsRoot);
    mkdirSync(scratch);
    const projectId = 'source';
    const selected = readVerifiedSelectedProjectPackageFile(
      join(process.cwd(), 'tests/desktop/fixtures/demo-project.json'),
    );
    const plan = prepareFolderProjectPackage(selected.verified, {
      projectId,
      requestKey: 'import-source',
      apply: true,
      expectedPackageDigest: selected.verified.contentDigest,
    });
    const seed = await createFolderProject({
      catalogPath,
      projectsRoot,
      title: plan.title,
      commit: plan.commit,
      originals: plan.originals,
    });
    if (!seed.ok) throw new Error(seed.message);
    const catalog = new SqliteProjectFolderCatalog(catalogPath, { readOnly: true });
    const source = catalog.get(projectId)!;
    catalog.close();
    const before = inventory(source.root);
    const runtime = createProjectFolderWorkerRuntime({
      catalogPath,
      projectsRoot,
      previewScratchRoot: scratch,
    });
    let count = 0;
    const call = async (operation: string, payload: unknown, scope = projectId) => {
      const r = await runtime.dispatch({
        version: 1,
        requestId: 'duplicate-test-' + ++count,
        projectId: scope,
        operation,
        payload,
      });
      if (!r?.ok) throw new Error(JSON.stringify(r));
      return r.value;
    };
    const requestBase = {
      version: 1 as const,
      sourceProjectId: projectId,
      sourceRevision: seed.value.revision,
      projectId: 'copy',
      requestKey: 'copy-request',
      title: 'Copy',
    };
    const expected = deriveFolderDuplicateBundle(plan.commit.bundle, requestBase);
    const request: FolderDuplicateRequest = {
      ...requestBase,
      bundleSha256: sha(folderDuplicateCanonicalJson(expected)),
    };
    try {
      // Ordinary unavailable configuration: the projects parent does not exist.
      // No fault injection, competing writer or filesystem mutation of the source.
      const unavailableRoot = join(root, 'not-configured', 'projects');
      const unavailable = createProjectFolderWorkerRuntime({
        catalogPath,
        projectsRoot: unavailableRoot,
        previewScratchRoot: scratch,
      });
      try {
        const reply = await unavailable.dispatch({
          version: 1,
          requestId: 'duplicate-unavailable-root',
          projectId: 'source',
          operation: 'duplicate',
          payload: request,
        });
        expect(reply).toMatchObject({
          ok: true,
          value: { kind: 'refused', code: 'DUPLICATE_DESTINATION_UNAVAILABLE' },
        });
      } finally {
        await unavailable.dispatch({
          version: 1,
          requestId: 'duplicate-unavailable-shutdown',
          projectId: 'worker-control',
          operation: 'shutdown',
          payload: {},
        });
      }
      const unboundCatalog = new SqliteProjectFolderCatalog(catalogPath, { readOnly: true });
      try {
        expect(unboundCatalog.projectDisposition('copy')).toEqual({ kind: 'unbound' });
      } finally {
        unboundCatalog.close();
      }
      expect(existsSync(unavailableRoot)).toBe(false);
      expect(readdirSync(scratch)).toEqual([]);
      expect(inventory(source.root)).toEqual(before);
      expect(
        parseFolderDuplicateRequest({ ...request, path: 'not-a-contract-field' }),
      ).toBeUndefined();
      expect(parseFolderDuplicateRequest({ ...request, projectId })).toBeUndefined();
      expect(await call('duplicate', { ...request, sourceRevision: 'old-revision' })).toMatchObject(
        { kind: 'refused', code: 'DUPLICATE_SOURCE_CHANGED' },
      );
      expect(await call('duplicate', { ...request, bundleSha256: '0'.repeat(64) })).toMatchObject({
        kind: 'refused',
        code: 'DUPLICATE_SOURCE_CHANGED',
      });
      expect(readdirSync(projectsRoot)).toHaveLength(1);
      const copied = await call('duplicate', request);
      expect(copied).toMatchObject({
        kind: 'created',
        projectId: 'copy',
        requestKey: request.requestKey,
        bundleSha256: request.bundleSha256,
        replayed: false,
      });
      const receipt = copied as { revision: string };
      expect(await call('head.read', {}, 'copy')).toMatchObject({
        kind: 'bound',
        value: { revision: receipt.revision, bundle: expected },
      });
      expect(await call('duplicate', request)).toMatchObject({
        kind: 'created',
        revision: receipt.revision,
        replayed: true,
      });
      expect(await call('duplicate', { ...request, title: 'Different' })).toMatchObject({
        kind: 'pending',
        code: 'DUPLICATE_UNCONFIRMED',
      });
      expect(readdirSync(projectsRoot)).toHaveLength(2);
      const afterCatalog = new SqliteProjectFolderCatalog(catalogPath, { readOnly: true });
      try {
        const dest = afterCatalog.get('copy')!;
        expect(dest.root).not.toBe(source.root);
        for (const asset of Object.values(expected.visual.assets)) {
          const p = join(dest.root, 'assets', asset.sha256 + '.bin');
          expect(existsSync(p)).toBe(true);
          expect(sha(readFileSync(p))).toBe(asset.sha256);
          expect(readFileSync(p).length).toBe(asset.bytes);
        }
      } finally {
        afterCatalog.close();
      }
      expect(Object.keys(expected.visual.assets)).toHaveLength(3);
      expect(readdirSync(scratch)).toEqual([]);
    } finally {
      await call('shutdown', {}, 'worker-control');
    }
    expect(inventory(source.root)).toEqual(before);
  });
});
