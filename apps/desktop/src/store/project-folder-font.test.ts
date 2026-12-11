import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { createEmptyEditorProject, emptyLookInstancesDocument } from '@joy-media/project-schema';
import {
  createFolderProject,
  SqliteProjectFolderCatalog,
} from '@joy-media/project-persistence/desktop';
import { createProjectFolderWorkerRuntime } from './project-folder-worker.js';

const sha = (value: Uint8Array) => createHash('sha256').update(value).digest('hex');
describe('project folder font route', () => {
  it('imports only bounded font identities and reads only the saved matching declaration', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-font-route-'));
    const projectsRoot = join(root, 'projects'),
      scratch = join(root, 'scratch');
    mkdirSync(projectsRoot);
    mkdirSync(scratch);
    const catalogPath = join(root, 'catalog.sqlite'),
      projectId = 'synthetic-font';
    const empty = createEmptyEditorProject({
      projectId,
      title: 'Font',
      now: '2026-11-30T00:00:00Z',
      width: 320,
      height: 180,
      fps: 30,
    });
    const bundle = {
      timeline: empty.timeline,
      visual: empty.visual,
      lookInstances: emptyLookInstancesDocument(projectId),
    };
    const created = await createFolderProject({
      catalogPath,
      projectsRoot,
      title: 'Font',
      commit: {
        projectId,
        requestKey: 'create',
        expectedRevision: null,
        policyDigest: 'policy',
        operationDigest: 'operation',
        bundle,
      },
    });
    if (!created.ok) throw new Error(created.message);
    const catalog = new SqliteProjectFolderCatalog(catalogPath, { readOnly: true });
    const folder = catalog.list()[0]!.root;
    catalog.close();
    const runtime = createProjectFolderWorkerRuntime({
      catalogPath,
      projectsRoot,
      previewScratchRoot: scratch,
    });
    let n = 0;
    const call = (operation: string, payload: unknown, scope = projectId) =>
      runtime.dispatch({
        version: 1,
        requestId: 'font-' + ++n,
        projectId: scope,
        operation,
        payload,
      });
    const dispatch = async (operation: string, payload: unknown) => {
      const r = await call(operation, payload);
      if (!r?.ok) throw new Error(JSON.stringify(r));
      return (r.value as { value: Record<string, unknown> }).value;
    };
    const data = Buffer.from('synthetic font bytes only');
    const digest = sha(data);
    const assetId = 'folder-import-' + 'a'.repeat(32);
    const begin = {
      action: 'begin-font-import',
      assetId,
      expectedRevision: created.value.revision,
      sha256: digest,
      bytes: data.length,
      displayName: 'demo.woff2',
      mimeType: 'font/woff2',
    };
    try {
      expect((await call('media.recovery', { ...begin, mimeType: 'font/evil' }))?.ok).toBe(false);
      expect((await call('media.recovery', { ...begin, bytes: 11 }))?.ok).toBe(false);
      expect((await call('media.recovery', { ...begin, displayName: '../font' }))?.ok).toBe(false);
      expect(await dispatch('media.recovery', { ...begin, expectedRevision: 'stale' })).toEqual({
        kind: 'stale',
      });
      const invalid = await dispatch('media.recovery', {
        ...begin,
        assetId: 'folder-import-' + 'b'.repeat(32),
        sha256: '0'.repeat(64),
      });
      await call('media.recovery', {
        action: 'append',
        token: invalid.token,
        offset: 0,
        dataBase64: data.toString('base64'),
      });
      expect(await dispatch('media.recovery', { action: 'finish', token: invalid.token })).toEqual({
        kind: 'unavailable',
      });
      expect(existsSync(join(folder, 'assets', '0'.repeat(64) + '.bin'))).toBe(false);
      const started = await dispatch('media.recovery', begin);
      expect(started.kind).toBe('begun');
      expect(
        (
          await call('media.recovery', {
            action: 'append',
            token: started.token,
            offset: 0,
            dataBase64: data.toString('base64'),
          })
        )?.ok,
      ).toBe(true);
      expect(
        await dispatch('media.recovery', { action: 'finish', token: started.token }),
      ).toMatchObject({ kind: 'added', assetId });
      const original = join(folder, 'assets', digest + '.bin');
      expect(readFileSync(original)).toEqual(data);
      expect(await dispatch('font.read', { fontId: 'body' })).toEqual({ kind: 'unavailable' });
      const conflict = await dispatch('media.recovery', { ...begin, mimeType: 'font/ttf' });
      await call('media.recovery', {
        action: 'append',
        token: conflict.token,
        offset: 0,
        dataBase64: data.toString('base64'),
      });
      expect(await dispatch('media.recovery', { action: 'finish', token: conflict.token })).toEqual(
        { kind: 'unavailable' },
      );
      expect(readFileSync(original)).toEqual(data);
      const changed = {
        ...bundle,
        visual: {
          ...bundle.visual,
          assets: {
            [assetId]: {
              id: assetId,
              kind: 'other' as const,
              displayName: 'demo.woff2',
              sha256: digest,
              bytes: data.length,
              descriptor: { mimeType: 'font/woff2' },
            },
          },
          projectFonts: { body: { assetId, sha256: digest } },
        },
      };
      await dispatch('head.commit', {
        projectId,
        requestKey: 'font',
        expectedRevision: created.value.revision,
        policyDigest: 'policy',
        operationDigest: 'font',
        bundle: changed,
      });
      expect(await dispatch('font.read', { fontId: 'body' })).toMatchObject({
        kind: 'ready',
        sha256: digest,
        mimeType: 'font/woff2',
        data: new Uint8Array(data),
      });
      expect(await dispatch('font.read', { fontId: 'other' })).toEqual({ kind: 'unavailable' });
      expect(await dispatch('media.preview', { assetId, mode: 'read' })).toEqual({
        kind: 'unavailable',
      });
      const db = new DatabaseSync(join(folder, 'project.sqlite'));
      try {
        db.prepare('UPDATE joy_folder_assets SET relative_path = ? WHERE asset_id = ?').run(
          'assets/elsewhere.bin',
          assetId,
        );
      } finally {
        db.close();
      }
      expect(await dispatch('font.read', { fontId: 'body' })).toEqual({ kind: 'unavailable' });
      const repaired = new DatabaseSync(join(folder, 'project.sqlite'));
      try {
        repaired
          .prepare('UPDATE joy_folder_assets SET relative_path = ? WHERE asset_id = ?')
          .run('assets/' + digest + '.bin', assetId);
      } finally {
        repaired.close();
      }
      expect(readFileSync(original)).toEqual(data);
      writeFileSync(original, Buffer.alloc(data.length, 1));
      expect(await dispatch('font.read', { fontId: 'body' })).toEqual({ kind: 'unavailable' });
      expect(existsSync(original)).toBe(true);
    } finally {
      await call('shutdown', {}, 'worker-control');
      rmSync(root, { recursive: true, force: true });
    }
  }, 60000);
});
