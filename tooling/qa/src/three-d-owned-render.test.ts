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
import {
  addPrimitiveNodeToScene,
  createDefaultEditableSceneDocument,
  updateSceneNodeTransform,
} from '../../../apps/editor-web/src/scene3d-authoring.js';
import { resolveThreeDSceneForSelection } from '../../../apps/editor-web/src/three-d-render-layer.js';
import type { SceneDocumentV1 } from '@joy-media/project-schema';
import type { ProjectDocumentBundle } from '@joy-media/project-persistence';

// A 2 by 1 PNG, one unfiltered RGBA scanline containing opaque red and green.
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAADklEQVR4nGP4z8DwHwQBEPgD/U6VwW8AAAAASUVORK5CYII=',
  'base64',
);
const editedPng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAAEUlEQVR4nGNgYPj///9/hv8AEvYE/C576RMAAAAASUVORK5CYII=',
  'base64',
);
const sha256 = createHash('sha256').update(png).digest('hex');
const editedSha256 = createHash('sha256').update(editedPng).digest('hex');
const projectId = 'three-d-folder';
const previewChannel = 'desktop.media.project.folder.preview';
const importChannel = 'desktop.media.project.folder.import-stream';

it.each([
  'reopen',
  'edit-reopen',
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
    const authored = addPrimitiveNodeToScene(createDefaultEditableSceneDocument('scene-authored'), {
      spec: { kind: 'cube', width: 1, height: 1, depth: 1 },
    });
    const originalDocument = authored.scene;
    const originalScene = {
      version: 1 as const,
      sceneId: originalDocument.id,
      sourceRefs: [],
      camera: { position: [0, 0, 6] as const, target: [0, 0, 0] as const },
      model: {
        position: [0, 0, 0] as const,
        rotation: [0, 0, 0] as const,
        scale: [1, 1, 1] as const,
      },
      light: { intensity: 1, color: '#ffffff' },
      material: { colors: [] },
    };
    const visual =
      mode === 'edit-reopen'
        ? { ...empty.visual, sceneDocuments: { [originalDocument.id]: originalDocument } }
        : empty.visual;
    const initial = { ...empty, visual, lookInstances: emptyLookInstancesDocument(projectId) };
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
      const makeSession = (
        timeline: ProjectDocumentBundle['timeline'],
        doc: ProjectDocumentBundle['visual'],
      ) => {
        const storage = new Map<string, string>();
        return new EditorSession(
          {
            getItem: (key) => storage.get(key) ?? null,
            setItem: (key, v) => {
              storage.set(key, v);
            },
            removeItem: (key) => {
              storage.delete(key);
            },
          },
          timeline,
          doc,
        );
      };
      const session = makeSession(empty.timeline, visual);
      const persist = vi.fn(async () => ({ sha256 })),
        remember = vi.fn(),
        record = vi.fn(
          (_publication: unknown, attached: boolean) =>
            !(mode === 'ledger-before' && !attached) && !(mode === 'ledger-after' && attached),
        ),
        uncertain = vi.fn();
      const add = (
        editor = session,
        confirmed = revision,
        edit?: { clipId: string; document: SceneDocumentV1 },
      ) => {
        const image = edit ? editedPng : png;
        const asset = {
          assetId: edit ? 'joycode-3d-edited' : 'joycode-3d-test',
          displayName: 'Manual 3D render',
          bytes: image.length,
          mimeType: 'image/png',
          ...(mode === 'edit-reopen'
            ? {
                scene: edit
                  ? {
                      ...originalScene,
                      camera: { ...originalScene.camera, position: [1, 2, 8] as const },
                    }
                  : originalScene,
              }
            : {}),
          ...(edit ? { sourceClipId: edit.clipId, sceneDocument: edit.document } : {}),
        };
        return addProjectThreeDRenderLayer({
          session: editor,
          playheadUs: edit ? 6_000_000 : 0,
          token: edit ? 'edited' : 'manual',
          asset,
          persist,
          beforeDispatch: remember,
          folder: {
            projectId,
            blob: new Blob([new Uint8Array(image)], { type: 'image/png' }),
            confirmedRevision: mode === 'stale-head' ? 'stale' : confirmed,
            current: () => current,
            record,
            uncertain,
          },
        });
      };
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
      const opened = await dispatch('head.read', {});
      const reopened = opened.bundle as ProjectDocumentBundle;
      if (mode === 'edit-reopen') {
        const edit = makeSession(reopened.timeline, reopened.visual);
        const shiftedDocument = updateSceneNodeTransform(originalDocument, authored.nodeId, {
          translation: [2, 0, 0],
        });
        const cameraId = originalDocument.activeCameraNodeId!;
        const editedDocument = updateSceneNodeTransform(shiftedDocument, cameraId, {
          translation: [1, 2, 8],
        });
        const appended = await add(edit, opened.revision as string, {
          clipId: result.clipId,
          document: editedDocument,
        });
        const editedScene = resolveThreeDSceneForSelection(edit.visualProject, [appended.clipId]);
        expect(editedScene?.sceneId).toBeDefined();
        expect(editedScene?.sceneId).not.toBe(originalDocument.id);
        expect(edit.visualProject.sceneDocuments?.[originalDocument.id]).toEqual(originalDocument);
        expect(editedScene?.camera.position).toEqual([1, 2, 8]);
        expect(edit.visualProject.sceneDocuments?.[editedScene!.sceneId]).toEqual({
          ...editedDocument,
          id: editedScene!.sceneId,
        });
        expect(resolveThreeDSceneForSelection(edit.visualProject, [result.clipId])).toEqual(
          originalScene,
        );
        const final = readCompleteEditorSessionBundle(edit)!;
        edit.undo();
        expect(edit.timelineProject).toEqual(reopened.timeline);
        expect(edit.visualProject).toEqual(reopened.visual);
        await dispatch('head.commit', {
          projectId,
          requestKey: 'append-edited',
          expectedRevision: opened.revision,
          policyDigest: 'policy',
          operationDigest: 'append-edited',
          bundle: final,
        });
        await dispatch('shutdown', {});
        runtime = start();
        const after = (await dispatch('head.read', {})).bundle as ProjectDocumentBundle;
        expect(after).toEqual(final);
        for (const value of Object.values(after.visual.assets)) {
          const expected = value.sha256 === sha256 ? png : editedPng;
          const expectedHash = value.sha256 === sha256 ? sha256 : editedSha256;
          const available = await folderMediaPreview(
            projectId,
            value,
            [{ sha256: expectedHash, bytes: expected.length }],
            'read',
          );
          if (available.kind !== 'ready') throw new Error('Missing captured original');
          expect(Buffer.from(await available.blob.arrayBuffer())).toEqual(expected);
        }
        expect(Object.keys(after.visual.assets)).toHaveLength(2);
        expect(remember).toHaveBeenCalledTimes(2);
        expect(persist).not.toHaveBeenCalled();
        return;
      }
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
