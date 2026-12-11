import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createEmptyEditorProject, emptyLookInstancesDocument } from '@joy-media/project-schema';
import {
  createFolderProject,
  openProjectFolder,
  readSavedProjectHeadFromDatabase,
  SqliteProjectFolderCatalog,
  withProjectFolderOperation,
} from '@joy-media/project-persistence/desktop';
import { createProjectFolderWorkerRuntime } from './project-folder-worker.js';
import { MAX_RECOVERY_CHUNK_BYTES } from './project-folder-recovery.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
function inventory(root: string) {
  const found: Record<string, string> = {};
  function walk(dir: string) {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, e.name);
      if (e.isDirectory()) walk(path);
      else if (e.isFile()) found[relative(root, path)] = sha(readFileSync(path));
    }
  }
  walk(root);
  return found;
}

describe('saved folder media preview', () => {
  it('imports new project-owned bytes only against an active saved revision and previews the draft', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-new-folder-import-'));
    roots.push(root);
    const projectsRoot = join(root, 'projects'),
      scratch = join(root, 'scratch');
    mkdirSync(projectsRoot);
    mkdirSync(scratch);
    const catalogPath = join(root, 'profile.sqlite3'),
      projectId = 'new-import';
    const empty = createEmptyEditorProject({
      projectId,
      title: 'New import',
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
      title: 'New import',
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
    const revision = created.value.revision;
    const catalog = new SqliteProjectFolderCatalog(catalogPath, { readOnly: true });
    const folder = catalog.list()[0]!.root;
    catalog.close();
    const data = Buffer.alloc(33 * 1024 * 1024 + 7, 13),
      assetId = 'folder-import-' + 'a'.repeat(32),
      digest = sha(data);
    const draft = { kind: 'audio', sha256: digest, bytes: data.length, mimeType: 'audio/wav' };
    const begin = {
      action: 'begin-import',
      assetId,
      expectedRevision: revision,
      sha256: digest,
      bytes: data.length,
      mediaKind: 'audio',
      displayName: 'New.wav',
      mimeType: 'audio/wav',
    };
    const runtime = createProjectFolderWorkerRuntime({
      catalogPath,
      projectsRoot,
      previewScratchRoot: scratch,
    });
    let count = 0;
    const call = (operation: string, payload: unknown, scope = projectId) =>
      runtime.dispatch({
        version: 1,
        requestId: 'import-' + ++count,
        projectId: scope,
        operation,
        payload,
      });
    const dispatch = async (operation: string, payload: unknown, scope = projectId) => {
      const reply = await call(operation, payload, scope);
      if (!reply?.ok) throw new Error('Unexpected worker error ' + JSON.stringify(reply));
      return reply.value as Record<string, unknown>;
    };
    const bound = (value: Record<string, unknown>) => value.value as Record<string, unknown>;
    try {
      expect(await dispatch('media.import.inspect', {}, 'other')).toEqual({ kind: 'unbound' });
      expect(bound(await dispatch('media.import.inspect', {}))).toEqual({
        kind: 'ready',
        revision,
      });
      expect(
        bound(await dispatch('media.recovery', { ...begin, expectedRevision: 'wrong' })),
      ).toEqual({ kind: 'stale' });
      expect((await call('media.recovery', { ...begin, displayName: '../private.wav' }))?.ok).toBe(
        false,
      );
      expect((await call('media.recovery', { ...begin, mediaKind: 'video' }))?.ok).toBe(false);
      expect((await call('media.recovery', { ...begin, assetId: 'foreign' }))?.ok).toBe(false);
      expect(await dispatch('media.recovery', begin, 'other')).toEqual({ kind: 'unbound' });
      const pending = bound(await dispatch('media.recovery', begin));
      expect(pending).toMatchObject({ kind: 'begun', assetId });
      expect(
        await dispatch(
          'media.recovery',
          { action: 'append', token: pending.token, offset: 0, dataBase64: 'AQ==' },
          'other',
        ),
      ).toEqual({ kind: 'unavailable' });
      expect(await dispatch('media.recovery', { action: 'abort', token: pending.token })).toEqual({
        kind: 'discarded',
      });
      expect(existsSync(join(folder, 'assets', digest + '.bin'))).toBe(false);
      const begun = bound(await dispatch('media.recovery', begin));
      const token = begun.token;
      for (let offset = 0; offset < data.length; offset += MAX_RECOVERY_CHUNK_BYTES) {
        const chunk = data.subarray(offset, offset + MAX_RECOVERY_CHUNK_BYTES);
        expect(
          await dispatch('media.recovery', {
            action: 'append',
            token,
            offset,
            dataBase64: chunk.toString('base64'),
          }),
        ).toEqual({ kind: 'appended', nextOffset: offset + chunk.length });
      }
      expect(bound(await dispatch('media.recovery', { action: 'finish', token }))).toEqual({
        kind: 'added',
        assetId,
        revision,
        sha256: digest,
        bytes: data.length,
      });
      expect(sha(readFileSync(join(folder, 'assets', digest + '.bin')))).toBe(digest);
      // Exact retries of the same owned ID are permitted only with the same label.
      const retry = bound(
        await dispatch('media.recovery', { ...begin, displayName: 'Different.wav' }),
      );
      for (let offset = 0; offset < data.length; offset += MAX_RECOVERY_CHUNK_BYTES) {
        const chunk = data.subarray(offset, offset + MAX_RECOVERY_CHUNK_BYTES);
        expect(
          await dispatch('media.recovery', {
            action: 'append',
            token: retry.token,
            offset,
            dataBase64: chunk.toString('base64'),
          }),
        ).toEqual({ kind: 'appended', nextOffset: offset + chunk.length });
      }
      expect(
        bound(await dispatch('media.recovery', { action: 'finish', token: retry.token })),
      ).toEqual({ kind: 'unavailable' });
      // A subtype is a durable admission claim, not a caller-selected preview label.
      const wrongMime = bound(
        await dispatch('media.recovery', { ...begin, mimeType: 'audio/mpeg' }),
      );
      for (let offset = 0; offset < data.length; offset += MAX_RECOVERY_CHUNK_BYTES) {
        const chunk = data.subarray(offset, offset + MAX_RECOVERY_CHUNK_BYTES);
        expect(
          await dispatch('media.recovery', {
            action: 'append',
            token: wrongMime.token,
            offset,
            dataBase64: chunk.toString('base64'),
          }),
        ).toEqual({ kind: 'appended', nextOffset: offset + chunk.length });
      }
      expect(
        bound(await dispatch('media.recovery', { action: 'finish', token: wrongMime.token })),
      ).toEqual({ kind: 'unavailable' });
      expect(await dispatch('close', {})).toEqual({ kind: 'closed' });
      expect(
        bound(
          await dispatch('media.preview', {
            assetId,
            mode: 'stream',
            draft: { ...draft, mimeType: 'audio/mpeg' },
          }),
        ),
      ).toEqual({ kind: 'unavailable' });
      expect(bound(await dispatch('head.read', {}))).toMatchObject({ revision, bundle });
      expect(bound(await dispatch('media.preview', { assetId, mode: 'stream' }))).toEqual({
        kind: 'not-declared',
      });
      const preview = bound(await dispatch('media.preview', { assetId, mode: 'stream', draft }));
      expect(preview).toMatchObject({ kind: 'stream', sha256: digest, bytes: data.length });
      expect(bound(await dispatch('media.preview.access', { token: preview.token }))).toMatchObject(
        { kind: 'stream-access', sha256: digest, bytes: data.length },
      );
      expect(await dispatch('media.preview.release', { token: preview.token })).toEqual({
        kind: 'released',
      });
      const changed = {
        ...bundle,
        visual: {
          ...bundle.visual,
          assets: {
            [assetId]: {
              id: assetId,
              kind: 'audio' as const,
              displayName: 'New.wav',
              sha256: digest,
              bytes: data.length,
              descriptor: { mimeType: 'audio/mpeg' },
            },
          },
        },
      };
      await dispatch('head.commit', {
        projectId,
        requestKey: 'new-import',
        expectedRevision: revision,
        policyDigest: 'policy',
        operationDigest: 'new-import',
        bundle: changed,
      });
      const committed = bound(await dispatch('head.read', {}));
      expect(committed.revision).toEqual(expect.any(String));
      expect(committed.revision).not.toBe(revision);
      expect(
        bound(await dispatch('media.recovery', { ...begin, expectedRevision: committed.revision })),
      ).toEqual({ kind: 'unavailable' });
      expect(bound(await dispatch('media.import.inspect', {}))).toEqual({
        kind: 'ready',
        revision: committed.revision,
      });
      // The saved declaration takes precedence over the original subtype and draft claim.
      const declared = bound(await dispatch('media.preview', { assetId, mode: 'stream', draft }));
      expect(declared).toMatchObject({ kind: 'stream', mimeType: 'audio/mpeg' });
      expect(
        bound(await dispatch('media.preview.access', { token: declared.token })),
      ).toMatchObject({ kind: 'stream-access', mimeType: 'audio/mpeg' });
      expect(await dispatch('media.preview.release', { token: declared.token })).toEqual({
        kind: 'released',
      });
      // Ordinary sequential editor save during a staged upload invalidates its admission.
      const next = Buffer.from('new import not yet attached');
      const nextId = 'folder-import-' + 'd'.repeat(32),
        nextSha = sha(next);
      const staged = bound(
        await dispatch('media.recovery', {
          ...begin,
          assetId: nextId,
          sha256: nextSha,
          bytes: next.length,
          expectedRevision: committed.revision,
        }),
      );
      expect(staged).toMatchObject({ kind: 'begun', assetId: nextId });
      expect(
        await dispatch('media.recovery', {
          action: 'append',
          token: staged.token,
          offset: 0,
          dataBase64: next.toString('base64'),
        }),
      ).toEqual({ kind: 'appended', nextOffset: next.length });
      const newer = { ...changed, visual: { ...changed.visual, title: 'New saved title' } };
      await dispatch('head.commit', {
        projectId,
        requestKey: 'newer-import',
        expectedRevision: committed.revision,
        policyDigest: 'policy',
        operationDigest: 'newer-import',
        bundle: newer,
      });
      const latest = bound(await dispatch('head.read', {}));
      expect(latest.revision).toEqual(expect.any(String));
      expect(latest.revision).not.toBe(committed.revision);
      expect(
        bound(await dispatch('media.recovery', { action: 'finish', token: staged.token })),
      ).toEqual({ kind: 'stale' });
      expect(existsSync(join(folder, 'assets', nextSha + '.bin'))).toBe(false);
      expect(readdirSync(scratch)).toEqual([]);
      expect(bound(await dispatch('head.read', {}))).toMatchObject({
        revision: latest.revision,
        bundle: newer,
      });
    } finally {
      await dispatch('shutdown', {}, 'worker-control');
    }
  }, 60000);

  it('imports a streamed replacement as a distinct owned asset and previews its verified draft', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-stream-replace-'));
    roots.push(root);
    const projectsRoot = join(root, 'projects'),
      scratch = join(root, 'scratch');
    mkdirSync(projectsRoot);
    mkdirSync(scratch);
    const catalogPath = join(root, 'profile.sqlite3'),
      projectId = 'large-replacement-fixture';
    const absent = Buffer.from('absent original');
    const asset = {
      id: 'absent-audio',
      kind: 'audio' as const,
      displayName: 'Absent',
      sha256: sha(absent),
      bytes: absent.length,
      descriptor: { mimeType: 'audio/wav' },
    };
    const replacement = Buffer.alloc(33 * 1024 * 1024 + 7, 13),
      replacementId = 'folder-replacement-0123456789abcdef';
    const draft = {
      kind: 'audio' as const,
      sha256: sha(replacement),
      bytes: replacement.length,
      mimeType: 'audio/wav',
    };
    const empty = createEmptyEditorProject({
      projectId,
      title: 'Large replace',
      now: '2026-11-30T00:00:00Z',
      width: 320,
      height: 180,
      fps: 30,
    });
    const bundle = {
      timeline: empty.timeline,
      visual: { ...empty.visual, assets: { [asset.id]: asset } },
      lookInstances: emptyLookInstancesDocument(projectId),
    };
    const created = await createFolderProject({
      catalogPath,
      projectsRoot,
      title: 'Large replace',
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
    const revision = created.value.revision;
    const catalog = new SqliteProjectFolderCatalog(catalogPath, { readOnly: true });
    const folder = catalog.list()[0]!.root;
    catalog.close();
    const oldPath = join(folder, 'assets', asset.sha256 + '.bin'),
      newPath = join(folder, 'assets', draft.sha256 + '.bin');
    const runtime = createProjectFolderWorkerRuntime({
      catalogPath,
      projectsRoot,
      previewScratchRoot: scratch,
    });
    let count = 0;
    const dispatch = async (operation: string, payload: unknown, scope = projectId) => {
      const reply = await runtime.dispatch({
        version: 1,
        requestId: 'replace-' + ++count,
        projectId: scope,
        operation,
        payload,
      });
      if (!reply?.ok) throw new Error('Unexpected worker error ' + JSON.stringify(reply));
      return reply.value as Record<string, unknown>;
    };
    const bound = (value: Record<string, unknown>) => value.value as Record<string, unknown>;
    const begin = {
      action: 'begin-replacement',
      assetId: asset.id,
      expectedRevision: revision,
      replacementId,
      sha256: draft.sha256,
      bytes: draft.bytes,
      mimeType: draft.mimeType,
    };
    try {
      expect(bound(await dispatch('media.recovery', { ...begin, mimeType: 'video/mp4' }))).toEqual({
        kind: 'unavailable',
      });
      expect(bound(await dispatch('media.recovery', { ...begin, sha256: asset.sha256 }))).toEqual({
        kind: 'unavailable',
      });
      const aborted = bound(await dispatch('media.recovery', begin));
      expect(aborted).toMatchObject({ kind: 'begun', replacementId });
      expect(await dispatch('media.recovery', { action: 'abort', token: aborted.token })).toEqual({
        kind: 'discarded',
      });
      expect(existsSync(newPath)).toBe(false);
      const begun = bound(await dispatch('media.recovery', begin));
      const token = begun.token;
      for (let offset = 0; offset < replacement.length; offset += MAX_RECOVERY_CHUNK_BYTES) {
        const chunk = replacement.subarray(offset, offset + MAX_RECOVERY_CHUNK_BYTES);
        expect(
          await dispatch('media.recovery', {
            action: 'append',
            token,
            offset,
            dataBase64: chunk.toString('base64'),
          }),
        ).toEqual({ kind: 'appended', nextOffset: offset + chunk.length });
      }
      expect(bound(await dispatch('media.recovery', { action: 'finish', token }))).toEqual({
        kind: 'imported',
        revision,
        replacementId,
        sha256: draft.sha256,
        bytes: draft.bytes,
      });
      expect(existsSync(oldPath)).toBe(false);
      expect(sha(readFileSync(newPath))).toBe(draft.sha256);
      expect(bound(await dispatch('head.read', {}))).toMatchObject({ revision, bundle });
      expect(
        bound(await dispatch('media.preview', { assetId: replacementId, mode: 'stream' })),
      ).toEqual({ kind: 'not-declared' });
      expect(
        bound(
          await dispatch('media.preview', {
            assetId: replacementId,
            mode: 'stream',
            draft: { ...draft, sha256: '0'.repeat(64) },
          }),
        ),
      ).toEqual({ kind: 'unavailable' });
      const preview = bound(
        await dispatch('media.preview', { assetId: replacementId, mode: 'stream', draft }),
      );
      expect(preview).toMatchObject({
        kind: 'stream',
        sha256: draft.sha256,
        bytes: draft.bytes,
        mimeType: draft.mimeType,
      });
      expect(bound(await dispatch('media.preview.access', { token: preview.token }))).toMatchObject(
        { kind: 'stream-access', sha256: draft.sha256, bytes: draft.bytes },
      );
      // A conflicting saved declaration invalidates the previously verified draft.
      const conflict = {
        id: replacementId,
        kind: 'audio' as const,
        displayName: 'Conflicting declaration',
        sha256: 'c'.repeat(64),
        bytes: draft.bytes,
        descriptor: { mimeType: draft.mimeType },
      };
      const changed = {
        ...bundle,
        visual: {
          ...bundle.visual,
          assets: { ...bundle.visual.assets, [replacementId]: conflict },
        },
      };
      const committed = bound(
        await dispatch('head.commit', {
          projectId,
          requestKey: 'conflict',
          expectedRevision: revision,
          policyDigest: 'policy',
          operationDigest: 'conflict',
          bundle: changed,
        }),
      );
      expect(committed.revision).not.toBe(revision);
      expect(bound(await dispatch('media.preview.access', { token: preview.token }))).toEqual({
        kind: 'unavailable',
      });
      expect(
        bound(await dispatch('media.preview', { assetId: replacementId, mode: 'stream', draft })),
      ).toEqual({ kind: 'unavailable' });
      expect(await dispatch('media.preview.release', { token: preview.token })).toEqual({
        kind: 'released',
      });
      expect(readdirSync(scratch)).toEqual([]);
    } finally {
      await dispatch('shutdown', {}, 'worker-control');
    }
  }, 60000);

  it('uses the streamed publication path for a small replacement of a large absent original', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-small-replace-large-'));
    roots.push(root);
    const projectsRoot = join(root, 'projects'),
      scratch = join(root, 'scratch');
    mkdirSync(projectsRoot);
    mkdirSync(scratch);
    const catalogPath = join(root, 'profile.sqlite3'),
      projectId = 'small-replace-large';
    const old = {
      id: 'large-absent',
      kind: 'audio' as const,
      displayName: 'Absent',
      sha256: 'b'.repeat(64),
      bytes: 33 * 1024 * 1024,
      descriptor: { mimeType: 'audio/wav' },
    };
    const replacement = Buffer.from('different original'),
      replacementId = 'folder-replacement-0123456789abcdef',
      digest = sha(replacement);
    const empty = createEmptyEditorProject({
      projectId,
      title: 'Small replacement',
      now: '2026-11-30T00:00:00Z',
      width: 320,
      height: 180,
      fps: 30,
    });
    const bundle = {
      timeline: empty.timeline,
      visual: { ...empty.visual, assets: { [old.id]: old } },
      lookInstances: emptyLookInstancesDocument(projectId),
    };
    const created = await createFolderProject({
      catalogPath,
      projectsRoot,
      title: empty.visual.title,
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
    const revision = created.value.revision;
    const runtime = createProjectFolderWorkerRuntime({
      catalogPath,
      projectsRoot,
      previewScratchRoot: scratch,
    });
    let count = 0;
    const dispatch = async (operation: string, payload: unknown, scope = projectId) => {
      const reply = await runtime.dispatch({
        version: 1,
        requestId: 'small-' + ++count,
        projectId: scope,
        operation,
        payload,
      });
      if (!reply?.ok) throw new Error('Unexpected worker error ' + JSON.stringify(reply));
      return reply.value as Record<string, unknown>;
    };
    const bound = (value: Record<string, unknown>) => value.value as Record<string, unknown>;
    try {
      const begin = {
        action: 'begin-replacement',
        assetId: old.id,
        expectedRevision: revision,
        replacementId,
        sha256: digest,
        bytes: replacement.length,
        mimeType: 'audio/wav',
      };
      const begun = bound(await dispatch('media.recovery', begin));
      expect(begun).toMatchObject({ kind: 'begun', replacementId });
      const token = begun.token;
      expect(
        await dispatch('media.recovery', {
          action: 'append',
          token,
          offset: 0,
          dataBase64: replacement.toString('base64'),
        }),
      ).toEqual({ kind: 'appended', nextOffset: replacement.length });
      expect(bound(await dispatch('media.recovery', { action: 'finish', token }))).toEqual({
        kind: 'imported',
        revision,
        replacementId,
        sha256: digest,
        bytes: replacement.length,
      });
      expect(bound(await dispatch('head.read', {}))).toMatchObject({ revision, bundle });
      expect(readdirSync(scratch)).toEqual([]);
    } finally {
      await dispatch('shutdown', {}, 'worker-control');
    }
  });

  it('streams a large exact restore with bounded acknowledgements, abort and saved revision preservation', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-folder-large-restore-test-'));
    roots.push(root);
    const projectsRoot = join(root, 'projects'),
      scratch = join(root, 'scratch');
    mkdirSync(projectsRoot);
    mkdirSync(scratch);
    const catalogPath = join(root, 'profile.sqlite3'),
      projectId = 'large-restore-fixture';
    const original = Buffer.alloc(17 * 1024 * 1024 + 7, 11);
    const asset = {
      id: 'large-original',
      kind: 'audio' as const,
      displayName: 'Large original',
      sha256: sha(original),
      bytes: original.length,
      descriptor: { mimeType: 'audio/wav' },
    };
    const empty = createEmptyEditorProject({
      projectId,
      title: 'Large restore',
      now: '2026-11-30T00:00:00Z',
      width: 320,
      height: 180,
      fps: 30,
    });
    const bundle = {
      timeline: empty.timeline,
      visual: { ...empty.visual, assets: { [asset.id]: asset } },
      lookInstances: emptyLookInstancesDocument(projectId),
    };
    const created = await createFolderProject({
      catalogPath,
      projectsRoot,
      title: 'Large restore',
      commit: {
        projectId,
        requestKey: 'create',
        expectedRevision: null,
        policyDigest: 'policy',
        operationDigest: 'operation',
        bundle,
      },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error('Fixture creation failed');
    const revision = created.value.revision;
    const catalog = new SqliteProjectFolderCatalog(catalogPath, { readOnly: true });
    const folder = catalog.list()[0]!.root;
    catalog.close();
    const owned = join(folder, 'assets', asset.sha256 + '.bin');
    const runtime = createProjectFolderWorkerRuntime({
      catalogPath,
      projectsRoot,
      previewScratchRoot: scratch,
    });
    let count = 0;
    const dispatch = async (operation: string, payload: unknown, scope = projectId) => {
      const reply = await runtime.dispatch({
        version: 1,
        requestId: 'req-' + ++count,
        projectId: scope,
        operation,
        payload,
      });
      if (!reply?.ok) throw new Error('Unexpected worker error ' + JSON.stringify(reply));
      return reply.value as Record<string, unknown>;
    };
    const bound = (value: Record<string, unknown>) => value.value as Record<string, unknown>;
    const begin = {
      action: 'begin',
      assetId: asset.id,
      expectedRevision: revision,
      sha256: asset.sha256,
      bytes: asset.bytes,
    };
    const upload = async (data: Buffer) => {
      const begun = bound(await dispatch('media.recovery', begin));
      expect(begun).toMatchObject({
        kind: 'begun',
        revision,
        bytes: asset.bytes,
        sha256: asset.sha256,
      });
      const token = begun.token as string;
      for (let offset = 0; offset < data.length; offset += MAX_RECOVERY_CHUNK_BYTES) {
        const chunk = data.subarray(offset, offset + MAX_RECOVERY_CHUNK_BYTES);
        expect(
          await dispatch('media.recovery', {
            action: 'append',
            token,
            offset,
            dataBase64: chunk.toString('base64'),
          }),
        ).toEqual({ kind: 'appended', nextOffset: offset + chunk.length });
      }
      return token;
    };
    try {
      expect(
        bound(await dispatch('media.preview', { assetId: asset.id, mode: 'probe-recovery' })),
      ).toMatchObject({ kind: 'missing', revision, bytes: asset.bytes, sha256: asset.sha256 });
      expect(
        bound(await dispatch('media.recovery', { ...begin, expectedRevision: 'old' })),
      ).toEqual({ kind: 'stale' });
      expect(bound(await dispatch('media.recovery', { ...begin, sha256: '0'.repeat(64) }))).toEqual(
        { kind: 'unavailable' },
      );
      const first = bound(await dispatch('media.recovery', begin));
      const token = first.token as string;
      expect(
        await dispatch(
          'media.recovery',
          { action: 'append', token, offset: 0, dataBase64: 'AQID' },
          'foreign',
        ),
      ).toEqual({ kind: 'unavailable' });
      expect(
        await dispatch('media.recovery', {
          action: 'append',
          token,
          offset: 2,
          dataBase64: 'AQID',
        }),
      ).toEqual({ kind: 'unavailable' });
      expect(
        await dispatch('media.recovery', {
          action: 'append',
          token,
          offset: 0,
          dataBase64: 'AQID',
        }),
      ).toEqual({ kind: 'appended', nextOffset: 3 });
      expect(await dispatch('media.recovery', { action: 'abort', token })).toEqual({
        kind: 'discarded',
      });
      expect(existsSync(owned)).toBe(false);
      expect(readdirSync(scratch)).toEqual([]);
      const wrong = Buffer.from(original);
      wrong[0] = 12;
      expect(
        bound(await dispatch('media.recovery', { action: 'finish', token: await upload(wrong) })),
      ).toEqual({ kind: 'unavailable' });
      expect(existsSync(owned)).toBe(false);
      const receipt = bound(
        await dispatch('media.recovery', { action: 'finish', token: await upload(original) }),
      );
      expect(receipt).toEqual({
        kind: 'restored',
        revision,
        sha256: asset.sha256,
        bytes: asset.bytes,
      });
      expect(sha(readFileSync(owned))).toBe(asset.sha256);
      expect(
        bound(await dispatch('media.preview', { assetId: asset.id, mode: 'probe-recovery' })),
      ).toMatchObject({ kind: 'available', sha256: asset.sha256, bytes: asset.bytes });
      expect(bound(await dispatch('head.read', {}))).toMatchObject({ revision, bundle });
      expect(readdirSync(scratch)).toEqual([]);
      expect(
        bound(
          await dispatch('media.recovery', { action: 'finish', token: await upload(original) }),
        ),
      ).toEqual(receipt);
    } finally {
      await dispatch('shutdown', {}, 'worker-control');
    }
    expect(readdirSync(scratch)).toEqual([]);
  }, 60000);

  it('streams a saved original above the buffered limit and releases its detached snapshot', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-folder-stream-test-'));
    roots.push(root);
    const projectsRoot = join(root, 'projects');
    mkdirSync(projectsRoot);
    const catalogPath = join(root, 'profile.sqlite3'),
      projectId = 'folder-stream-fixture';
    const original = Buffer.alloc(33 * 1024 * 1024, 7);
    const asset = {
      id: 'large-audio',
      kind: 'audio' as const,
      displayName: 'large.wav',
      bytes: original.length,
      sha256: sha(original),
      descriptor: { mimeType: 'audio/wav' },
    };
    const empty = createEmptyEditorProject({
      projectId,
      title: 'Streaming fixture',
      now: '2026-11-29T00:00:00Z',
      width: 640,
      height: 360,
      fps: 30,
    });
    const bundle = {
      timeline: empty.timeline,
      visual: { ...empty.visual, assets: { [asset.id]: asset } },
      lookInstances: emptyLookInstancesDocument(projectId),
    };
    const created = await createFolderProject({
      catalogPath,
      projectsRoot,
      title: empty.visual.title,
      commit: {
        projectId,
        requestKey: 'seed-stream',
        expectedRevision: null,
        policyDigest: 'test',
        operationDigest: 'test',
        bundle,
      },
      originals: [{ assetId: asset.id, bytes: original }],
    });
    if (!created.ok) throw new Error(created.message);
    const revision = created.value.revision;
    const worker = createProjectFolderWorkerRuntime({ catalogPath, projectsRoot });
    let count = 0;
    const call = (operation: string, payload: unknown, scope = projectId) =>
      worker.dispatch({
        version: 1,
        requestId: 'stream-' + ++count,
        projectId: scope,
        operation,
        payload,
      });
    try {
      expect(await call('media.preview', { assetId: asset.id, mode: 'read' })).toMatchObject({
        ok: true,
        value: { kind: 'bound', value: { kind: 'unavailable' } },
      });
      expect(
        await call('media.preview', { assetId: asset.id, mode: 'probe-stream' }),
      ).toMatchObject({
        ok: true,
        value: {
          kind: 'bound',
          value: { kind: 'available', bytes: asset.bytes, sha256: asset.sha256 },
        },
      });
      const response = await call('media.preview', { assetId: asset.id, mode: 'stream' });
      expect(response).toMatchObject({
        ok: true,
        value: {
          kind: 'bound',
          value: {
            kind: 'stream',
            bytes: asset.bytes,
            sha256: asset.sha256,
            token: expect.stringMatching(/^[a-f0-9]{48}$/u),
          },
        },
      });
      const result = (
        response as { value: { value: { token: string; path?: string; data?: unknown } } }
      ).value.value;
      expect(result.path).toBeUndefined();
      expect(result.data).toBeUndefined();
      const token = result.token;
      expect(await call('media.preview.access', { token }, 'other-project')).toMatchObject({
        ok: true,
        value: { kind: 'unavailable' },
      });
      const accessed = await call('media.preview.access', { token });
      expect(accessed).toMatchObject({
        ok: true,
        value: { kind: 'bound', value: { kind: 'stream-access', token } },
      });
      const path = (accessed as { value: { value: { path: string } } }).value.value.path;
      expect(sha(readFileSync(path))).toBe(asset.sha256);
      expect(await call('head.read', {})).toMatchObject({
        ok: true,
        value: { kind: 'bound', value: { revision, bundle } },
      });
      // The detached snapshot holds no folder lease: ordinary save upgrades the read session.
      const saved = { ...bundle, visual: { ...bundle.visual, title: 'Saved while streaming' } };
      expect(
        await call('head.commit', {
          projectId,
          requestKey: 'stream-save',
          expectedRevision: revision,
          policyDigest: 'test',
          operationDigest: 'test',
          bundle: saved,
        }),
      ).toMatchObject({ ok: true });
      expect(await call('media.preview.access', { token })).toMatchObject({
        ok: true,
        value: { kind: 'bound', value: { kind: 'stream-access', token } },
      });
      expect(await call('media.preview.release', { token })).toMatchObject({
        ok: true,
        value: { kind: 'released' },
      });
      expect(existsSync(path)).toBe(false);
      expect(await call('media.preview.access', { token })).toMatchObject({
        ok: true,
        value: { kind: 'unavailable' },
      });
      expect(await call('close', {})).toMatchObject({ ok: true, value: { kind: 'closed' } });
    } finally {
      await worker.dispatch({
        version: 1,
        requestId: 'stream-shutdown',
        projectId: 'worker-control',
        operation: 'shutdown',
        payload: {},
      });
    }
  }, 60000);

  it('restores the exact absent original, with unchanged saved head and idempotent replay', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-folder-restore-test-'));
    roots.push(root);
    const projectsRoot = join(root, 'projects');
    mkdirSync(projectsRoot);
    const catalogPath = join(root, 'profile.sqlite3'),
      projectId = 'folder-restore-fixture';
    const original = Buffer.from('exact recorded missing original');
    const other = Buffer.from('separate retained original');
    const asset = {
      id: '_missing-voice',
      kind: 'audio' as const,
      displayName: 'voice.wav',
      bytes: original.length,
      sha256: sha(original),
      descriptor: { mimeType: 'audio/wav' },
    };
    const kept = { ...asset, id: 'kept', bytes: other.length, sha256: sha(other) };
    const empty = createEmptyEditorProject({
      projectId,
      title: 'Restore fixture',
      now: '2026-11-29T00:00:00Z',
      width: 640,
      height: 360,
      fps: 30,
    });
    const bundle = {
      timeline: empty.timeline,
      visual: { ...empty.visual, assets: { [asset.id]: asset, [kept.id]: kept } },
      lookInstances: emptyLookInstancesDocument(projectId),
    };
    const created = await createFolderProject({
      catalogPath,
      projectsRoot,
      title: empty.visual.title,
      commit: {
        projectId,
        requestKey: 'seed-restore',
        expectedRevision: null,
        policyDigest: 'test',
        operationDigest: 'test',
        bundle,
      },
      originals: [{ assetId: kept.id, bytes: other }],
    });
    if (!created.ok) throw new Error(created.message);
    const revision = created.value.revision;
    const catalog = new SqliteProjectFolderCatalog(catalogPath, { readOnly: true });
    const record = catalog.list()[0]!;
    catalog.close();
    const folder = record.root;
    const before = inventory(folder);
    const worker = createProjectFolderWorkerRuntime({ catalogPath, projectsRoot });
    let count = 0;
    const call = (operation: string, payload: unknown) =>
      worker.dispatch({
        version: 1,
        requestId: 'restore-' + ++count,
        projectId,
        operation,
        payload,
      });
    const restore = {
      assetId: asset.id,
      expectedRevision: revision,
      dataBase64: original.toString('base64'),
    };
    const expected = { ok: true, value: { kind: 'bound', value: { kind: 'restored', revision } } };
    try {
      expect(await call('media.preview', { assetId: asset.id, mode: 'probe' })).toMatchObject({
        ok: true,
        value: {
          kind: 'bound',
          value: { kind: 'missing', revision, bytes: original.length, sha256: asset.sha256 },
        },
      });
      expect(
        await call('media.restore-original', { ...restore, expectedRevision: 'previous' }),
      ).toMatchObject({ ok: true, value: { kind: 'bound', value: { kind: 'stale' } } });
      expect(
        await call('media.restore-original', {
          ...restore,
          dataBase64: Buffer.alloc(original.length).toString('base64'),
        }),
      ).toMatchObject({ ok: true, value: { kind: 'bound', value: { kind: 'unavailable' } } });
      expect(existsSync(join(folder, 'assets', asset.sha256 + '.bin'))).toBe(false);
      expect(readFileSync(join(folder, 'assets', kept.sha256 + '.bin'))).toEqual(other);
      expect(await call('media.restore-original', restore)).toMatchObject(expected);
      expect(await call('media.preview', { assetId: asset.id, mode: 'read' })).toMatchObject({
        ok: true,
        value: { kind: 'bound', value: { kind: 'ready', data: new Uint8Array(original) } },
      });
      expect(await call('close', {})).toMatchObject({ ok: true, value: { kind: 'closed' } });
      const after = inventory(folder);
      expect(await call('media.restore-original', restore)).toMatchObject(expected);
      expect(await call('close', {})).toMatchObject({ ok: true, value: { kind: 'closed' } });
      expect(inventory(folder)).toEqual(after);
    } finally {
      await worker.dispatch({
        version: 1,
        requestId: 'restore-shutdown',
        projectId: 'worker-control',
        operation: 'shutdown',
        payload: {},
      });
    }
    const reopened = await openProjectFolder(
      folder,
      projectId,
      'read-only',
      undefined,
      record.binding,
    );
    if (!reopened.ok) throw new Error(reopened.message);
    try {
      expect(
        await withProjectFolderOperation(reopened.value, projectId, false, (db) =>
          readSavedProjectHeadFromDatabase(db, projectId),
        ),
      ).toMatchObject({ ok: true, value: { revision, bundle } });
    } finally {
      await reopened.value.close();
    }
    expect(readFileSync(join(folder, 'assets', asset.sha256 + '.bin'))).toEqual(original);
    expect(readFileSync(join(folder, 'assets', kept.sha256 + '.bin'))).toEqual(other);
    expect(Object.keys(inventory(folder)).filter((p) => p.endsWith('.bin'))).toHaveLength(2);
    expect(Object.keys(before).filter((p) => p.endsWith('.bin'))).toHaveLength(1);
  });

  it('imports a different project-owned original and retains it across save and reopen', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-folder-replacement-test-'));
    roots.push(root);
    const projectsRoot = join(root, 'projects');
    mkdirSync(projectsRoot);
    const catalogPath = join(root, 'profile.sqlite3'),
      projectId = 'folder-replacement-fixture';
    const old = Buffer.from('missing original');
    const replacement = Buffer.from('different owned original');
    const asset = {
      id: 'missing-audio',
      kind: 'audio' as const,
      displayName: 'old.wav',
      bytes: old.length,
      sha256: sha(old),
      descriptor: { mimeType: 'audio/wav' },
    };
    const newId = 'folder-replacement-0123456789abcdef';
    const newAsset = {
      ...asset,
      id: newId,
      displayName: 'replacement.wav',
      bytes: replacement.length,
      sha256: sha(replacement),
    };
    const empty = createEmptyEditorProject({
      projectId,
      title: 'Replacement fixture',
      now: '2026-11-29T00:00:00Z',
      width: 640,
      height: 360,
      fps: 30,
    });
    const bundle = {
      timeline: empty.timeline,
      visual: { ...empty.visual, assets: { [asset.id]: asset } },
      lookInstances: emptyLookInstancesDocument(projectId),
    };
    const created = await createFolderProject({
      catalogPath,
      projectsRoot,
      title: empty.visual.title,
      commit: {
        projectId,
        requestKey: 'seed-replacement',
        expectedRevision: null,
        policyDigest: 'test',
        operationDigest: 'test',
        bundle,
      },
    });
    if (!created.ok) throw new Error(created.message);
    const revision = created.value.revision;
    const catalog = new SqliteProjectFolderCatalog(catalogPath, { readOnly: true });
    const folder = catalog.list()[0]!.root;
    catalog.close();
    const worker = createProjectFolderWorkerRuntime({ catalogPath, projectsRoot });
    let count = 0;
    const call = (operation: string, payload: unknown) =>
      worker.dispatch({
        version: 1,
        requestId: 'replacement-' + ++count,
        projectId,
        operation,
        payload,
      });
    const request = {
      assetId: asset.id,
      expectedRevision: revision,
      replacementId: newId,
      sha256: newAsset.sha256,
      bytes: newAsset.bytes,
      mimeType: 'audio/wav',
      dataBase64: replacement.toString('base64'),
    };
    const draft = {
      kind: 'audio',
      sha256: newAsset.sha256,
      bytes: newAsset.bytes,
      mimeType: 'audio/wav',
    };
    try {
      expect(
        await call('media.import-replacement', { ...request, expectedRevision: 'older' }),
      ).toMatchObject({
        ok: true,
        value: { kind: 'bound', value: { kind: 'stale' } },
      });
      expect(
        await call('media.import-replacement', { ...request, sha256: '0'.repeat(64) }),
      ).toMatchObject({
        ok: true,
        value: { kind: 'bound', value: { kind: 'unavailable' } },
      });
      expect(await call('media.import-replacement', request)).toMatchObject({
        ok: true,
        value: {
          kind: 'bound',
          value: {
            kind: 'imported',
            revision,
            replacementId: newId,
            sha256: newAsset.sha256,
            bytes: newAsset.bytes,
          },
        },
      });
      expect(await call('media.preview', { assetId: newId, mode: 'read', draft })).toMatchObject({
        ok: true,
        value: { kind: 'bound', value: { kind: 'ready', data: new Uint8Array(replacement) } },
      });
      expect(await call('media.preview', { assetId: newId, mode: 'read' })).toMatchObject({
        ok: true,
        value: { kind: 'bound', value: { kind: 'not-declared' } },
      });
      expect(await call('head.read', {})).toMatchObject({
        ok: true,
        value: { kind: 'bound', value: { revision, bundle } },
      });
      const savedBundle = {
        ...bundle,
        visual: { ...bundle.visual, assets: { ...bundle.visual.assets, [newId]: newAsset } },
      };
      expect(
        await call('head.commit', {
          projectId,
          requestKey: 'save-replacement',
          expectedRevision: revision,
          policyDigest: 'test',
          operationDigest: 'test',
          bundle: savedBundle,
        }),
      ).toMatchObject({ ok: true });
      expect(await call('close', {})).toMatchObject({ ok: true, value: { kind: 'closed' } });
      expect(await call('head.read', {})).toMatchObject({
        ok: true,
        value: { kind: 'bound', value: { bundle: savedBundle } },
      });
      expect(await call('media.preview', { assetId: newId, mode: 'read' })).toMatchObject({
        ok: true,
        value: { kind: 'bound', value: { kind: 'ready', data: new Uint8Array(replacement) } },
      });
    } finally {
      await worker.dispatch({
        version: 1,
        requestId: 'replacement-shutdown',
        projectId: 'worker-control',
        operation: 'shutdown',
        payload: {},
      });
    }
    expect(readFileSync(join(folder, 'assets', newAsset.sha256 + '.bin'))).toEqual(replacement);
    expect(existsSync(join(folder, 'assets', asset.sha256 + '.bin'))).toBe(false);
  });

  it('reads and probes verified originals without modifying the saved folder or falling back to legacy', async () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-folder-preview-test-'));
    roots.push(root);
    const projectsRoot = join(root, 'projects');
    mkdirSync(projectsRoot);
    const catalogPath = join(root, 'profile.sqlite3'),
      projectId = 'folder-preview-fixture';
    const original = Buffer.from('verified synthetic audio bytes');
    const asset = {
      id: '_voice',
      kind: 'audio' as const,
      displayName: 'preview.wav',
      bytes: original.length,
      sha256: sha(original),
      descriptor: { mimeType: 'audio/wav' },
    };
    const absent = { ...asset, id: 'absent-original' };
    const unresolved = {
      id: 'unresolved-import-preview',
      kind: 'audio' as const,
      displayName: 'offline.wav',
      originalIdentity: { state: 'unresolved-import' as const },
    };
    const empty = createEmptyEditorProject({
      projectId,
      title: 'Preview fixture',
      now: '2026-11-29T00:00:00Z',
      width: 640,
      height: 360,
      fps: 30,
    });
    const created = await createFolderProject({
      catalogPath,
      projectsRoot,
      title: empty.visual.title,
      commit: {
        projectId,
        requestKey: 'seed-preview',
        expectedRevision: null,
        policyDigest: 'test',
        operationDigest: 'test',
        bundle: {
          timeline: empty.timeline,
          visual: {
            ...empty.visual,
            assets: { [asset.id]: asset, [absent.id]: absent, [unresolved.id]: unresolved },
          },
          lookInstances: emptyLookInstancesDocument(projectId),
        },
      },
      originals: [{ assetId: asset.id, bytes: original }],
    });
    if (!created.ok) throw new Error(created.message);
    const catalog = new SqliteProjectFolderCatalog(catalogPath, { readOnly: true });
    const folder = catalog.list()[0]!.root;
    catalog.close();
    const before = inventory(folder);
    const worker = createProjectFolderWorkerRuntime({ catalogPath, projectsRoot });
    let count = 0;
    const call = (id: string, assetId: string, mode: string) =>
      worker.dispatch({
        version: 1,
        requestId: 'preview-' + ++count,
        projectId: id,
        operation: 'media.preview',
        payload: { assetId, mode },
      });
    try {
      const identity = { sha256: asset.sha256, bytes: asset.bytes, mimeType: 'audio/wav' };
      expect(await call(projectId, asset.id, 'probe')).toMatchObject({
        ok: true,
        value: { kind: 'bound', value: { kind: 'available', ...identity } },
      });
      expect(await call(projectId, asset.id, 'read')).toMatchObject({
        ok: true,
        value: {
          kind: 'bound',
          value: { kind: 'ready', ...identity, data: new Uint8Array(original) },
        },
      });
      for (const id of [absent.id, unresolved.id]) {
        expect(await call(projectId, id, 'read')).toMatchObject({
          ok: true,
          value: { kind: 'bound', value: { kind: 'unavailable' } },
        });
      }
      expect(await call(projectId, 'unsaved-draft', 'read')).toMatchObject({
        ok: true,
        value: { kind: 'bound', value: { kind: 'not-declared' } },
      });
      expect(await call('legacy-project', asset.id, 'read')).toMatchObject({
        ok: true,
        value: { kind: 'unbound' },
      });
      expect(await call(projectId, asset.id, 'unsupported')).toMatchObject({
        ok: false,
        code: 'invalid-input',
      });
      expect(existsSync(join(folder, 'assets', asset.sha256 + '.bin'))).toBe(true);
      expect(inventory(folder)).toEqual(before);
    } finally {
      await worker.dispatch({
        version: 1,
        requestId: 'preview-shutdown',
        projectId: 'worker-control',
        operation: 'shutdown',
        payload: {},
      });
    }
    expect(inventory(folder)).toEqual(before);
  });
});
