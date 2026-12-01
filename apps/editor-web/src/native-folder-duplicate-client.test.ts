import { describe, expect, it, vi } from 'vitest';
import { createEmptyEditorProject, emptyLookInstancesDocument } from '@joy-media/project-schema';
import {
  deriveFolderDuplicateBundle,
  folderDuplicateCanonicalJson,
  type ProjectDocumentBundle,
} from '@joy-media/project-persistence';
import {
  FOLDER_DUPLICATE_CHANNEL,
  prepareFolderDuplicate,
  parsePendingFolderDuplicate,
  duplicateDesktopFolderProject,
} from './native-folder-duplicate-client.js';

const sourceId = 'source';
const sourceRevision = 'saved-revision';
const seeds = createEmptyEditorProject({
  projectId: sourceId,
  title: 'Original',
  now: '2026-11-30T00:00:00Z',
  width: 320,
  height: 180,
  fps: 30,
});
const source: ProjectDocumentBundle = {
  timeline: seeds.timeline,
  visual: seeds.visual,
  lookInstances: emptyLookInstancesDocument(sourceId),
};
const title = 'Copy';
const request = {
  version: 1 as const,
  sourceProjectId: sourceId,
  sourceRevision,
  projectId: 'copy',
  requestKey: 'copy-request',
  title,
  bundleSha256: 'a'.repeat(64),
};
const identity = {
  projectId: request.projectId,
  requestKey: request.requestKey,
  bundleSha256: request.bundleSha256,
};

describe('saved-folder duplicate renderer contract', () => {
  it('derives the exact destination digest from the verified saved head without writing it', async () => {
    const invoke = vi.fn(async () => ({
      version: 1,
      kind: 'found',
      projectId: sourceId,
      revision: sourceRevision,
      bundle: source,
    }));
    const pending = await prepareFolderDuplicate(
      { invoke },
      sourceId,
      sourceRevision,
      source,
      title,
      request.projectId,
      request.requestKey,
    );
    const bundle = deriveFolderDuplicateBundle(source, request);
    const digest = await crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(folderDuplicateCanonicalJson(bundle)),
    );
    expect(pending).toEqual({
      version: 2,
      title,
      request: {
        ...request,
        bundleSha256: Array.from(new Uint8Array(digest), (b) =>
          b.toString(16).padStart(2, '0'),
        ).join(''),
      },
    });
    expect(invoke).toHaveBeenCalledExactlyOnceWith('desktop.media.project.head.get', {
      version: 1,
      projectId: sourceId,
    });
    expect(parsePendingFolderDuplicate(JSON.parse(JSON.stringify(pending)))).toEqual(pending);
    expect(
      parsePendingFolderDuplicate({
        ...pending,
        request: { ...pending.request, folderPath: 'ignored' },
      }),
    ).toBeUndefined();
    expect(parsePendingFolderDuplicate({ ...pending, title: 'Other' })).toBeUndefined();
  });
  it('refuses a local draft or a different saved revision before duplicate publication', async () => {
    const invoke = vi.fn(async () => ({
      version: 1,
      kind: 'found',
      projectId: sourceId,
      revision: sourceRevision,
      bundle: source,
    }));
    const dirty = { ...source, visual: { ...source.visual, title: 'Unsaved' } };
    await expect(
      prepareFolderDuplicate({ invoke }, sourceId, sourceRevision, dirty, title, 'copy', 'req'),
    ).rejects.toThrow(/verified saved revision/);
    await expect(
      prepareFolderDuplicate({ invoke }, sourceId, 'old', source, title, 'copy', 'req'),
    ).rejects.toThrow(/verified saved revision/);
    expect(invoke.mock.calls).toHaveLength(2);
  });
  it('accepts only an exact matching receipt and preserves uncertain requests', async () => {
    const invoke = vi.fn<(channel: string, payload: unknown) => Promise<unknown>>();
    const created = {
      version: 1,
      kind: 'created',
      ...identity,
      revision: 'copy-rev',
      replayed: false,
    };
    invoke
      .mockResolvedValueOnce(created)
      .mockResolvedValueOnce({ ...created, projectId: 'foreign' })
      .mockResolvedValueOnce({ ...created, bundleSha256: '0'.repeat(64) })
      .mockRejectedValueOnce(new Error('unconfirmed'))
      .mockResolvedValueOnce({
        version: 1,
        kind: 'refused',
        ...identity,
        code: 'DUPLICATE_SOURCE_CHANGED',
      });
    const bridge = { invoke };
    expect(await duplicateDesktopFolderProject(bridge, request)).toMatchObject({
      kind: 'created',
      revision: 'copy-rev',
    });
    for (let i = 0; i < 3; i++)
      expect(await duplicateDesktopFolderProject(bridge, request)).toMatchObject({
        kind: 'pending',
        ...identity,
      });
    expect(await duplicateDesktopFolderProject(bridge, request)).toMatchObject({
      kind: 'refused',
      ...identity,
      code: 'DUPLICATE_SOURCE_CHANGED',
    });
    expect(invoke.mock.calls).toEqual(
      Array.from({ length: 5 }, () => [FOLDER_DUPLICATE_CHANNEL, request]),
    );
  });
});
