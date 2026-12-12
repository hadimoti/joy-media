import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  deriveFolderDuplicateBundle,
  folderDuplicateCanonicalJson,
  parseFolderDuplicateRequest,
  type FolderDuplicateRequest,
} from '@joy-media/project-persistence';
import {
  createFolderProject,
  openProjectFolder,
  prepareFolderProjectPackage,
  readSavedProjectHeadFromDatabase,
  readVerifiedSelectedProjectPackageFile,
  SqliteProjectFolderCatalog,
  verifyCanonicalProjectIdPositions,
  withProjectFolderOperation,
} from '@joy-media/project-persistence/desktop';
import { createProjectFolderWorkerRuntime } from './project-folder-worker.js';
import { duplicateSavedFolder } from './project-folder-duplicate.js';
import { ProjectFolderServiceError } from './project-folder-worker-protocol.js';

const demoProjectFixture = fileURLToPath(
  new URL('../../../../tests/desktop/fixtures/demo-project.json', import.meta.url),
);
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
    const selected = readVerifiedSelectedProjectPackageFile(demoProjectFixture);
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

  it('refuses trashed target or source projectId before opening bound folders or staging media (Batch A)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-duplicate-trashed-'));
    roots.push(root);
    const projectsRoot = join(root, 'projects');
    const scratch = join(root, 'scratch');
    const catalogPath = join(root, 'profile.sqlite3');
    mkdirSync(projectsRoot);
    mkdirSync(scratch);

    const catalog = new SqliteProjectFolderCatalog(catalogPath);
    const openBound = vi.fn(async () => undefined);
    try {
      catalog.recordTrash({
        trashId: 'trash-dup-1',
        projectId: 'trashed-target',
        originalRoot: join(projectsRoot, 'Orig-trashed-target.joyproj'),
        trashedRoot: join(projectsRoot, '.joy-trash', 'trash-dup-1', 'Orig-trashed-target.joyproj'),
        manifestSha256: 'a'.repeat(64),
        trashedAt: '2026-12-10T00:00:00.000Z',
        receiptJson: '{}',
      });

      const outcomeTargetTrashed = await duplicateSavedFolder(
        { catalog, catalogPath, projectsRoot, scratchRoot: scratch, openBound },
        {
          version: 1,
          sourceProjectId: 'source-id',
          sourceRevision: 'r1',
          projectId: 'trashed-target',
          requestKey: 'req-trashed-target',
          title: 'Copy Trashed',
          bundleSha256: 'b'.repeat(64),
        },
      );
      expect(outcomeTargetTrashed).toMatchObject({
        kind: 'pending',
        code: 'DUPLICATE_DESTINATION_CONFLICT',
      });
      expect(openBound).not.toHaveBeenCalled();
      expect(readdirSync(scratch)).toEqual([]);

      const outcomeSourceTrashed = await duplicateSavedFolder(
        { catalog, catalogPath, projectsRoot, scratchRoot: scratch, openBound },
        {
          version: 1,
          sourceProjectId: 'trashed-target',
          sourceRevision: 'r1',
          projectId: 'fresh-target',
          requestKey: 'req-trashed-source',
          title: 'Copy From Trashed',
          bundleSha256: 'b'.repeat(64),
        },
      );
      expect(outcomeSourceTrashed).toMatchObject({
        kind: 'refused',
        code: 'DUPLICATE_SOURCE_UNAVAILABLE',
      });
      expect(openBound).not.toHaveBeenCalled();
      expect(readdirSync(scratch)).toEqual([]);
    } finally {
      catalog.close();
    }
  });

  it('rewrites all nested projectId positions across deriveFolderDuplicateBundle and duplicateSavedFolder (Batch A)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-duplicate-v1232-'));
    roots.push(root);
    const projectsRoot = join(root, 'projects');
    const scratch = join(root, 'scratch');
    const catalogPath = join(root, 'profile.sqlite3');
    mkdirSync(projectsRoot);
    mkdirSync(scratch);

    const selected = readVerifiedSelectedProjectPackageFile(demoProjectFixture);
    const sourceId = 'source-rich-dup';
    const plan = prepareFolderProjectPackage(selected.verified, {
      projectId: sourceId,
      requestKey: 'import-rich-source',
      apply: true,
      expectedPackageDigest: selected.verified.contentDigest,
    });
    const baseBundle = plan.commit.bundle;
    const richBundle = {
      ...baseBundle,
      projectId: sourceId,
      timeline: {
        ...baseBundle.timeline,
        projectId: sourceId,
        compositions: Object.fromEntries(
          Object.entries(baseBundle.timeline.compositions).map(([k, v]) => [
            k,
            { ...v, projectId: sourceId },
          ]),
        ),
      },
      visual: {
        ...baseBundle.visual,
        projectId: sourceId,
        compositions: Object.fromEntries(
          Object.entries(baseBundle.visual.compositions).map(([k, v]) => [
            k,
            { ...v, projectId: sourceId },
          ]),
        ),
        assets: Object.fromEntries(
          Object.entries(baseBundle.visual.assets).map(([k, v]) => [
            k,
            { ...v, projectId: sourceId },
          ]),
        ),
        captionDocuments: {
          'cap-1': {
            id: 'cap-1',
            projectId: sourceId,
            language: 'en',
            direction: 'ltr' as const,
            speakers: [{ id: 's1', name: 'Host' }],
            words: { w1: { id: 'w1', text: 'Hello', startUs: 0, endUs: 500_000 } },
            segments: [{ id: 'seg1', startUs: 0, endUs: 500_000, wordIds: ['w1'] }],
            transcriptSource: {
              version: 1,
              sourceBytes: 'unverified' as const,
              projectId: sourceId,
              editorProjectId: sourceId,
              timelineProjectId: sourceId,
              visualProjectId: sourceId,
              controlPlaneProjectId: sourceId,
              compositionId: 'root',
              documentId: 'cap-1',
              media: {
                trackId: 'track-0',
                clip: {
                  id: 'v1',
                  kind: 'video' as const,
                  assetId: Object.keys(baseBundle.visual.assets)[0]!,
                  startUs: 0,
                  durationUs: 500_000,
                  sourceInUs: 0,
                },
                sourceEndUs: 500_000,
                asset: Object.values(baseBundle.visual.assets)[0]!,
              },
              caption: {
                visualTrackId: 'caption-track',
                timelineTrackId: 'track-0',
                visualClip: {
                  id: 'c1',
                  kind: 'caption' as const,
                  captionDocumentId: 'cap-1',
                  startUs: 0,
                  durationUs: 500_000,
                },
                timelineClip: {
                  id: 'c1',
                  kind: 'video' as const,
                  assetId: 'joy-caption-layer',
                  startUs: 0,
                  durationUs: 500_000,
                  sourceInUs: 0,
                },
              },
              language: 'en',
              speakers: [{ id: 's1', name: 'Host' }],
              sourceWords: { w1: { id: 'w1', text: 'Hello', startUs: 0, endUs: 500_000 } },
              placedWords: { w1: { id: 'w1', text: 'Hello', startUs: 0, endUs: 500_000 } },
              placedSegments: [{ id: 'seg1', startUs: 0, endUs: 500_000, wordIds: ['w1'] }],
            },
          },
        },
      },
      lookInstances: { ...baseBundle.lookInstances, projectId: sourceId },
      graph: {
        schemaVersion: 1,
        projectId: sourceId,
        nodes: [
          {
            id: 'trim-a',
            projectId: sourceId,
            type: 'transform.trim',
            schemaVersion: 1,
            label: 'Trim',
            inputs: [],
            outputs: [],
            config: {},
            executionPolicy: { requiredCapabilities: [], requiresApproval: false },
          },
        ],
        edges: [],
        groups: [{ id: 'g1', label: 'Grp', nodeIds: ['trim-a'], projectId: sourceId }],
      },
      artifacts: {
        projectId: sourceId,
        artifacts: {
          a1: {
            id: 'a1',
            kind: 'script',
            schemaVersion: 1,
            revision: 1,
            label: 'Art',
            contentRef: { type: 'inline', value: 'x' },
            binding: { type: 'none' },
            provenance: {
              sourceArtifactIds: [],
              inputHashes: [],
              createdBy: { type: 'human', id: 'u1' },
              projectId: sourceId,
            },
            createdAt: '2026-12-09T00:00:00.000Z',
            updatedAt: '2026-12-09T00:00:00.000Z',
            projectId: sourceId,
          },
        },
        versions: {
          a1: [
            {
              id: 'av1',
              artifactId: 'a1',
              revision: 1,
              contentRef: { type: 'inline', value: 'x' },
              provenance: {
                sourceArtifactIds: [],
                inputHashes: [],
                createdBy: { type: 'human', id: 'u1' },
                projectId: sourceId,
              },
              createdAt: '2026-12-09T00:00:00.000Z',
              projectId: sourceId,
            },
          ],
        },
      },
    } as unknown as typeof baseBundle;

    const seeded = await createFolderProject({
      catalogPath,
      projectsRoot,
      title: plan.title,
      commit: { ...plan.commit, bundle: richBundle },
      originals: plan.originals,
    });
    if (!seeded.ok) throw new Error(seeded.message);

    const reqBase = {
      version: 1 as const,
      sourceProjectId: sourceId,
      sourceRevision: seeded.value.revision,
      projectId: 'copy-rich-dup',
      requestKey: 'copy-rich-req',
      title: 'Copy Rich',
    };
    const expected = deriveFolderDuplicateBundle(richBundle, reqBase);
    expect(verifyCanonicalProjectIdPositions(expected, 'copy-rich-dup')).toEqual({
      ok: true,
      value: true,
    });

    const req: FolderDuplicateRequest = {
      ...reqBase,
      bundleSha256: sha(folderDuplicateCanonicalJson(expected)),
    };
    const catalog = new SqliteProjectFolderCatalog(catalogPath);
    try {
      const catRec = catalog.get(sourceId)!;
      const opened = await openProjectFolder(
        catRec.root,
        sourceId,
        'read-only',
        undefined,
        catRec.binding,
      );
      if (!opened.ok) throw new Error(opened.message);
      try {
        const outcome = await duplicateSavedFolder(
          {
            catalog,
            catalogPath,
            projectsRoot,
            scratchRoot: scratch,
            openBound: async () => opened.value,
          },
          req,
        );
        expect(outcome).toMatchObject({
          kind: 'created',
          projectId: 'copy-rich-dup',
          replayed: false,
        });
      } finally {
        await opened.value.close();
      }
      const copyRec = catalog.get('copy-rich-dup')!;
      const openedCopy = await openProjectFolder(
        copyRec.root,
        'copy-rich-dup',
        'read-only',
        undefined,
        copyRec.binding,
      );
      if (!openedCopy.ok) throw new Error(openedCopy.message);
      try {
        const check = await withProjectFolderOperation(
          openedCopy.value,
          'copy-rich-dup',
          false,
          (db) => {
            const head = readSavedProjectHeadFromDatabase(db, 'copy-rich-dup')!;
            expect(verifyCanonicalProjectIdPositions(head.bundle, 'copy-rich-dup')).toEqual({
              ok: true,
              value: true,
            });
          },
        );
        expect(check.ok).toBe(true);
      } finally {
        await openedCopy.value.close();
      }
    } finally {
      catalog.close();
    }
  });
});
