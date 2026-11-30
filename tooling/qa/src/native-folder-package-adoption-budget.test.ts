import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createEmptyEditorProject, emptyLookInstancesDocument } from '@joy-media/project-schema';
import {
  prepareFolderProjectPackage,
  readVerifiedSelectedProjectPackageFile,
  SqliteProjectFolderCatalog,
} from '@joy-media/project-persistence/desktop';
import type { ProjectDocumentBundle } from '@joy-media/project-persistence';
import {
  DESKTOP_PACKAGE_ADOPTION_MAX_BUNDLE_BYTES as LIMIT,
  DESKTOP_PACKAGE_ADOPTION_LIMIT_CODE as LIMIT_CODE,
} from '../../../apps/desktop/src/store/project-folder-package.js';
import {
  createProjectFolderPackageWorkerRuntime,
  createProjectFolderWorkerRuntime,
} from '../../../apps/desktop/src/store/project-folder-worker.js';
import type { ProjectFolderOperation } from '../../../apps/desktop/src/store/project-folder-worker-protocol.js';
import { createNativeFolderPackageImport } from '../../../apps/desktop/src/main/native-folder-package-import.js';
import {
  adoptNativeEditorSessionDraft,
  loadAdoptedNativeEditorSessionDraft,
  ADOPTED_NATIVE_DRAFT_DATA_PREFIX,
} from '../../../apps/editor-web/src/native-editor-draft-adoption.js';
import {
  acquireProjectWriter,
  type OriginWriterLockManager,
} from '../../../apps/editor-web/src/project-writer.js';

const sha = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8');
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const identity = { projectId: 'p'.repeat(256), requestKey: 'r47-import' };

function fixture(targetBytes: number, optional = true) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'joy-r47-adoption-budget-'));
  roots.push(root);
  const path = join(root, 'package.joyproject.json');
  const sourceId = 'source-r47';
  const now = '2026-11-30T00:00:00.000Z';
  const seed = createEmptyEditorProject({
    projectId: sourceId,
    title: 'Budget fixture',
    now,
    width: 640,
    height: 360,
    fps: 30,
  });
  const artifact = {
    id: 'budget-artifact',
    kind: 'script',
    schemaVersion: 1,
    revision: 1,
    label: 'Boundary data',
    contentRef: { type: 'inline', value: '\u06cc"\\' },
    binding: { type: 'none' },
    provenance: {
      sourceArtifactIds: [],
      inputHashes: [],
      createdBy: { type: 'human', id: 'fixture' },
    },
    createdAt: now,
    updatedAt: now,
  };
  const pkg = {
    format: 'joy-media-project',
    schemaVersion: 1,
    app: 'JOY Media',
    exportedAt: now,
    source: { id: sourceId, title: seed.visual.title, createdAt: now, updatedAt: now },
    documents: {
      timeline: seed.timeline,
      visual: seed.visual,
      lookInstances: emptyLookInstancesDocument(sourceId),
      ...(optional ? { graph: { schemaVersion: 1, nodes: [], edges: [] } } : {}),
      artifacts: { artifacts: { [artifact.id]: artifact }, versions: {} },
    },
    media: [],
  };
  const save = () => writeFileSync(path, JSON.stringify(pkg));
  const plan = () => {
    const selection = readVerifiedSelectedProjectPackageFile(path);
    return {
      selection,
      plan: prepareFolderProjectPackage(selection.verified, { ...identity, apply: false }),
    };
  };
  save();
  const initial = bytes(plan().plan.commit.bundle);
  const needed = targetBytes - initial;
  // UTF-8 multibyte text and JSON escaping are part of the measured input.
  artifact.contentRef.value += '\u06cc'.repeat(Math.floor(needed / 2)) + 'x'.repeat(needed % 2);
  save();
  const result = plan();
  expect(bytes(result.plan.commit.bundle)).toBe(targetBytes);
  const config = {
    catalogPath: join(root, 'catalog.sqlite3'),
    projectsRoot: join(root, 'projects'),
  };
  const runtime = createProjectFolderPackageWorkerRuntime(config);
  const request = async (
    projectId: string,
    operation: ProjectFolderOperation,
    payload: unknown,
  ) => {
    const response = await runtime.dispatch({
      version: 1,
      requestId: randomUUID(),
      projectId,
      operation,
      payload,
    });
    if (!response) throw new Error('Missing worker response');
    return response;
  };
  const controller = createNativeFolderPackageImport({
    worker: { request },
    choosePackage: async () => path,
  });
  const input = { version: 1, action: 'prepare', ...identity };
  const close = async () => {
    await controller.stop();
    await request('worker-control', 'shutdown', {});
  };
  return {
    config,
    path,
    input,
    result,
    controller,
    request,
    close,
    digest: sha(readFileSync(path)),
  };
}

describe('Desktop package pre-publication adoption budget', () => {
  it.each([LIMIT + 1, 5_505_963])(
    'refuses a normalized %i-byte bundle before creating or staging a destination, while shared CLI preparation remains valid',
    async (size) => {
      const f = fixture(size);
      try {
        expect(f.result.plan.commit.bundle.visual.id).toBe(identity.projectId);
        expect(await f.controller.invoke(f.input)).toEqual({
          version: 1,
          kind: 'refused',
          code: LIMIT_CODE,
        });
        const verified = await f.request(identity.projectId, 'package.verify', {
          path: f.path,
          requestKey: identity.requestKey,
          contentDigest: f.digest,
          stamp: f.result.selection.stamp,
        });
        expect(verified).toMatchObject({
          ok: true,
          value: { version: 1, kind: 'refused', code: LIMIT_CODE },
        });
        expect(verified.ok && verified.value).not.toHaveProperty('stageToken');
        expect(existsSync(f.config.catalogPath)).toBe(false);
        expect(existsSync(f.config.projectsRoot)).toBe(false);
        expect(sha(readFileSync(f.path))).toBe(f.digest);
      } finally {
        await f.close();
      }
    },
  );

  it('admits the exact limit, publishes once, and adopts the authoritative head in the real fresh renderer namespace', async () => {
    const f = fixture(LIMIT);
    try {
      const p = (await f.controller.invoke(f.input)) as {
        kind: string;
        token: string;
        contentDigest: string;
      };
      expect(p).toMatchObject({ kind: 'prepared', contentDigest: f.digest });
      expect(existsSync(f.config.catalogPath)).toBe(false);
      expect(existsSync(f.config.projectsRoot)).toBe(false);
      const apply = {
        version: 1,
        action: 'apply',
        ...identity,
        token: p.token,
        contentDigest: p.contentDigest,
      };
      const confirmed = (await f.controller.invoke(apply)) as { kind: string; revision: string };
      expect(confirmed).toMatchObject({ kind: 'confirmed', replayed: false, baseRevision: null });
      const ordinary = createProjectFolderWorkerRuntime(f.config);
      const call = (operation: ProjectFolderOperation, projectId = identity.projectId) =>
        ordinary.dispatch({
          version: 1,
          requestId: randomUUID(),
          projectId,
          operation,
          payload: {},
        });
      try {
        const read = await call('head.read');
        expect(read).toMatchObject({
          ok: true,
          value: { kind: 'bound', value: { revision: confirmed.revision } },
        });
        const bundle = (read as { value: { value: { bundle: ProjectDocumentBundle } } }).value.value
          .bundle;
        expect(bundle).toEqual(f.result.plan.commit.bundle);
        expect(bytes(bundle)).toBe(LIMIT);
        const data = new Map<string, string>();
        const storage = {
          getItem: (key: string) => data.get(key) ?? null,
          setItem: (key: string, value: string) => {
            data.set(key, value);
          },
          removeItem: (key: string) => {
            data.delete(key);
          },
        };
        const lockManager: OriginWriterLockManager = {
          request: async (name, _options, callback) => callback({ name, mode: 'exclusive' }),
        };
        const result = await acquireProjectWriter({ storage, lockManager });
        if (result.kind !== 'owned') throw new Error('Test writer not owned');
        try {
          const entry = {
            id: identity.projectId,
            title: bundle.visual.title,
            createdAt: bundle.visual.createdAt,
            updatedAt: bundle.visual.updatedAt,
            timelineProjectId: identity.projectId,
            visualProjectId: identity.projectId,
          };
          const adopted = adoptNativeEditorSessionDraft(storage, entry, bundle, result.writer);
          expect(adopted.bundle).toEqual(bundle);
          const logs = [...data.entries()].filter(([key]) =>
            key.startsWith(ADOPTED_NATIVE_DRAFT_DATA_PREFIX),
          );
          expect(logs).toHaveLength(5);
          const namespaceBytes = logs.reduce(
            (sum, [, value]) => sum + Buffer.byteLength(value, 'utf8'),
            0,
          );
          expect(namespaceBytes).toBeGreaterThan(LIMIT);
          expect(namespaceBytes).toBeLessThan(4 * 1024 * 1024);
          expect(namespaceBytes - LIMIT).toBeLessThan(64 * 1024);
          const loaded = loadAdoptedNativeEditorSessionDraft(storage, entry, result.writer);
          expect(loaded.kind).toBe('found');
          if (loaded.kind !== 'found') throw new Error('Test adoption did not reload');
          expect(loaded.draft.bundle).toEqual(bundle);
          console.log(
            JSON.stringify({
              bundleBytes: bytes(bundle),
              namespaceBytes,
              logCount: logs.length,
              projectIdBytes: identity.projectId.length,
            }),
          );
        } finally {
          await result.writer.release();
        }
        await call('close');
      } finally {
        await call('shutdown', 'worker-control');
      }
      const replay = await f.controller.invoke(apply);
      expect(replay).toMatchObject({
        kind: 'confirmed',
        revision: confirmed.revision,
        replayed: true,
      });
      expect(
        await f.controller.invoke({
          ...apply,
          action: 'acknowledge',
          revision: confirmed.revision,
        }),
      ).toMatchObject({ kind: 'released' });
      const cat = new SqliteProjectFolderCatalog(f.config.catalogPath, { readOnly: true });
      try {
        expect(cat.list()).toHaveLength(1);
      } finally {
        cat.close();
      }
      expect(sha(readFileSync(f.path))).toBe(f.digest);
    } finally {
      await f.close();
    }
  });
});
