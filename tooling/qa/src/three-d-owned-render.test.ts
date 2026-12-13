import { createHash } from 'node:crypto';
import { inflateSync } from 'node:zlib';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createEmptyEditorProject, emptyLookInstancesDocument } from '@joy-media/project-schema';
import {
  createFolderProject,
  SqliteProjectFolderCatalog,
} from '@joy-media/project-persistence/desktop';
import { createProjectFolderWorkerRuntime } from '../../../apps/desktop/src/store/project-folder-worker.js';
import { EditorSession } from '../../../apps/editor-web/src/editor-session.js';
import { readCompleteEditorSessionBundle } from '../../../apps/editor-web/src/editor-session-hydration.js';
import { folderMediaPreview } from '../../../apps/editor-web/src/folder-media-preview.js';
import { addProjectThreeDRenderLayer } from '../../../apps/editor-web/src/three-d-folder-render.js';
import type { ProjectDocumentBundle } from '@joy-media/project-persistence';

// A 2 by 1 PNG, one unfiltered RGBA scanline containing opaque red and green.
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAADklEQVR4nGP4z8DwHwQBEPgD/U6VwW8AAAAASUVORK5CYII=',
  'base64',
);
const sha256 = createHash('sha256').update(png).digest('hex');
const projectId = 'three-d-folder';
const previewChannel = 'desktop.media.project.folder.preview';
const importChannel = 'desktop.media.project.folder.import-stream';

it.each([
  'reopen',
  'mismatch',
  'owner-changed',
  'stale-head',
  'cancel-upload',
  'no-proof',
  'cleanup-warning',
  'ledger-before',
  'ledger-after',
  'unbound',
] as const)(
  'owns the image behind a manual 3D layer (%s)',
  async (mode) => {
    const root = mkdtempSync(join(tmpdir(), 'joy-3d-render-'));
    const catalogPath = join(root, 'catalog.sqlite'),
      projectsRoot = join(root, 'projects'),
      previewScratchRoot = join(root, 'scratch');
    mkdirSync(projectsRoot);
    mkdirSync(previewScratchRoot);
    const title = '3D Render';
    const empty = createEmptyEditorProject({
      projectId,
      title,
      now: '2026-12-13T00:00:00Z',
      width: 320,
      height: 180,
      fps: 30,
    });
    const initial = { ...empty, lookInstances: emptyLookInstancesDocument(projectId) };
    const created = await createFolderProject({
      catalogPath,
      projectsRoot,
      title,
      commit: {
        projectId,
        requestKey: 'create',
        expectedRevision: null,
        policyDigest: 'policy',
        operationDigest: 'create',
        bundle: initial,
      },
    });
    if (!created.ok) throw new Error(created.message);
    const revision = created.value.revision;
    const catalog = new SqliteProjectFolderCatalog(catalogPath, { readOnly: true });
    const folder = catalog.list()[0]!.root;
    catalog.close();
    const start = () =>
      createProjectFolderWorkerRuntime({ catalogPath, projectsRoot, previewScratchRoot });
    let runtime = start(),
      sequence = 0,
      current = true;
    const dispatch = async (operation: string, payload: unknown) => {
      const result = await runtime.dispatch({
        version: 1,
        projectId: operation === 'shutdown' ? 'worker-control' : projectId,
        requestId: 'scene-' + ++sequence,
        operation,
        payload,
      });
      if (!result?.ok) throw new Error('Rejected ' + operation);
      return ((result.value as { value?: Record<string, unknown> }).value ??
        result.value) as Record<string, unknown>;
    };
    const invoke = async (channel: string, input: Record<string, unknown>) => {
      expect(input.projectId).toBe(projectId);
      if (channel === previewChannel) {
        if (mode === 'no-proof') return { kind: 'unavailable' };
        const { assetId, draft } = input;
        return dispatch('media.preview', {
          assetId,
          mode: input.mode,
          ...(draft ? { draft } : {}),
        });
      }
      expect(channel).toBe(importChannel);
      const request = input.request as Record<string, unknown>;
      if (request.action === 'inspect')
        return mode === 'unbound' ? { kind: 'unbound' } : dispatch('media.import.inspect', {});
      const result = await dispatch('media.recovery', request);
      if (request.action === 'append' && mode === 'cancel-upload') current = false;
      if (request.action === 'finish') {
        if (mode === 'mismatch') return { ...result, sha256: 'b'.repeat(64) };
        if (mode === 'owner-changed') current = false;
        if (mode === 'cleanup-warning') return { ...result, cleanupWarning: true };
      }
      return result;
    };
    vi.stubGlobal('window', {
      location: { origin: 'joy-media-app://renderer' },
      joyDesktop: {
        channels: [previewChannel, previewChannel + '.release', importChannel],
        invoke,
      },
    });
    try {
      const storage = new Map<string, string>();
      const session = new EditorSession(
        {
          getItem: (key) => storage.get(key) ?? null,
          setItem: (key, v) => {
            storage.set(key, v);
          },
          removeItem: (key) => {
            storage.delete(key);
          },
        },
        empty.timeline,
        empty.visual,
      );
      const persist = vi.fn(async () => ({ sha256 })),
        remember = vi.fn(),
        record = vi.fn(
          (_publication: unknown, attached: boolean) =>
            !(mode === 'ledger-before' && !attached) && !(mode === 'ledger-after' && attached),
        ),
        uncertain = vi.fn();
      const add = () =>
        addProjectThreeDRenderLayer({
          session,
          playheadUs: 0,
          token: 'manual',
          asset: {
            assetId: 'joycode-3d-test',
            displayName: 'Manual 3D render',
            bytes: png.length,
            mimeType: 'image/png',
          },
          persist,
          beforeDispatch: remember,
          folder: {
            projectId,
            blob: new Blob([new Uint8Array(png)], { type: 'image/png' }),
            confirmedRevision: mode === 'stale-head' ? 'stale' : revision,
            current: () => current,
            record,
            uncertain,
          },
        });
      if (
        mode === 'mismatch' ||
        mode === 'owner-changed' ||
        mode === 'stale-head' ||
        mode === 'cancel-upload' ||
        mode === 'no-proof' ||
        mode === 'ledger-before'
      ) {
        await expect(add()).rejects.toThrow(
          mode === 'mismatch'
            ? /unconfirmed/
            : mode === 'cancel-upload'
              ? /could not verify/
              : mode === 'ledger-before'
                ? /retained.*receipt persistence needs reconciliation/i
                : mode === 'stale-head'
                  ? /changed/
                  : /retained/,
        );
        expect(remember).not.toHaveBeenCalled();
        expect(persist).not.toHaveBeenCalled();
        expect(Object.keys(session.visualProject.assets)).toEqual([]);
        expect(uncertain).toHaveBeenCalledTimes(mode === 'mismatch' ? 1 : 0);
        if (mode === 'cancel-upload' || mode === 'stale-head') {
          expect(record).not.toHaveBeenCalled();
          expect(() => readFileSync(join(folder, 'assets', sha256 + '.bin'))).toThrow();
        } else {
          expect(readFileSync(join(folder, 'assets', sha256 + '.bin'))).toEqual(png);
        }
        if (mode === 'owner-changed' || mode === 'no-proof' || mode === 'ledger-before')
          expect(record).toHaveBeenCalledWith(
            expect.objectContaining({ kind: 'confirmed' }),
            false,
          );
        expect((await dispatch('head.read', {})).revision).toBe(revision);
        return;
      }
      const result = await add();
      if (mode === 'unbound') {
        expect(persist).toHaveBeenCalledOnce();
        expect(session.visualProject.assets['joycode-3d-test']).toBeDefined();
        return;
      }
      const bundle = readCompleteEditorSessionBundle(session)!;
      await dispatch('head.commit', {
        projectId,
        requestKey: 'add',
        expectedRevision: revision,
        policyDigest: 'policy',
        operationDigest: 'scene',
        bundle,
      });
      await dispatch('shutdown', {});
      runtime = start();
      const reopened = (await dispatch('head.read', {})).bundle as ProjectDocumentBundle;
      const asset = Object.values(reopened.visual.assets)[0]!;
      const original = await folderMediaPreview(
        projectId,
        asset,
        [{ sha256, bytes: png.length }],
        'read',
      );
      expect(original.kind).toBe('ready');
      if (original.kind !== 'ready') throw new Error('Missing original');
      const restored = Buffer.from(await original.blob.arrayBuffer());
      expect(restored).toEqual(png);
      expect(original.blob.type).toBe('image/png');
      expect([...inflateSync(restored.subarray(41, 41 + restored.readUInt32BE(33)))]).toEqual([
        0, 255, 0, 0, 255, 0, 255, 0, 255,
      ]);
      expect(readFileSync(join(folder, 'assets', sha256 + '.bin'))).toEqual(png);
      expect(asset.id).toMatch(/^folder-import-[a-f0-9]{32}$/);
      expect(remember).toHaveBeenCalledWith(asset.id);
      expect(reopened.visual.visualObjects[result.objectId]?.assetId).toBe(asset.id);
      expect(record.mock.calls.map(([, attached]) => attached)).toEqual([false, true]);
      expect(result.cleanupWarning).toBe(mode === 'cleanup-warning');
      expect(result.receiptPersistenceWarning).toBe(mode === 'ledger-after');
      expect(persist).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
      await dispatch('shutdown', {});
      rmSync(root, { recursive: true, force: true });
    }
  },
  30000,
);
