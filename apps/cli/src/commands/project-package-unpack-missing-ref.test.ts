import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createEmptyEditorProject, emptyLookInstancesDocument } from '@joy-media/project-schema';
import {
  SqliteProjectHeadStore,
  readSavedProjectHead,
} from '@joy-media/project-persistence/desktop';
import { parseProjectPackage, remapPortableProjectDocuments } from '@joy-media/project-persistence';
import { unpackProjectPackageFile } from './project-package-unpack.js';

function makePackage(declared: boolean) {
  // Retain this fresh synthetic directory; no test cleanup runs on user files.
  const dir = mkdtempSync(join(tmpdir(), 'joy-cli-unlisted-asset-'));
  const time = '2026-11-27T00:00:00.000Z';
  const source = createEmptyEditorProject({
    projectId: 'source',
    title: 'Source',
    now: time,
    width: 1920,
    height: 1080,
    fps: 30,
  });
  const asset = { id: 'foreign-missing-id', kind: 'image', displayName: 'Missing image' };
  const pkg = {
    format: 'joy-media-project',
    schemaVersion: 1,
    app: 'JOY Media',
    exportedAt: time,
    source: { id: 'source', title: 'Source', createdAt: time, updatedAt: time },
    documents: {
      ...source,
      visual: {
        ...source.visual,
        assets: declared ? { [asset.id]: asset } : {},
        visualObjects: {
          object: {
            id: 'object',
            kind: 'image',
            assetId: asset.id,
            transform: { x: 0, y: 0, scaleX: 1, scaleY: 1, rotationDeg: 0, opacity: 1 },
          },
          other: {
            id: 'other',
            kind: 'image',
            assetId: asset.id,
            transform: { x: 0, y: 0, scaleX: 1, scaleY: 1, rotationDeg: 0, opacity: 1 },
          },
        },
      },
      lookInstances: emptyLookInstancesDocument('source'),
    },
    media: declared ? [{ asset, status: 'missing', missingReason: 'unavailable' }] : [],
  };
  const packagePath = join(dir, 'fixture.joyproject.json');
  const databasePath = join(dir, 'profile.sqlite3');
  const bytes = JSON.stringify(pkg);
  writeFileSync(packagePath, bytes, { flag: 'wx' });
  const digest = createHash('sha256').update(bytes).digest('hex');
  return { packagePath, databasePath, projectId: 'target', requestKey: 'request', digest };
}

describe('editable package unresolved references', () => {
  it('refuses unlisted dangling references before both prepare and apply write a database', () => {
    const { digest, ...options } = makePackage(false);
    for (const apply of [false, true]) {
      try {
        unpackProjectPackageFile({ ...options, apply, expectedPackageDigest: digest });
        throw new Error('Expected refusal');
      } catch (error) {
        expect(error).toMatchObject({ code: 'PROJECT_PACKAGE_INVALID' });
        expect(String(error)).toContain('Relink the media');
      }
      expect(existsSync(options.databasePath)).toBe(false);
    }
  });

  it('retains normal declared missing-media imports and exact replay', () => {
    const { digest, ...options } = makePackage(true);
    const prepared = unpackProjectPackageFile({ ...options, apply: false });
    expect(prepared.media.missing).toBe(1);
    const approved = { ...options, apply: true, expectedPackageDigest: digest };
    const applied = unpackProjectPackageFile(approved);
    const reopened = readSavedProjectHead(options.databasePath, 'target');
    const mappedId = reopened?.bundle.visual.visualObjects.object?.assetId;
    expect(applied.media.missing).toBe(1);
    expect(mappedId).toMatch(/^asset-/);
    expect(mappedId).not.toBe('foreign-missing-id');
    expect(reopened?.bundle.visual.visualObjects.other?.assetId).toBe(mappedId);
    expect(unpackProjectPackageFile(approved).resultingRevision).toBe(applied.resultingRevision);
  });

  it('replays a previously committed legacy request without reopening its unsafe write path', () => {
    const { digest, ...options } = makePackage(false);
    const pkg = parseProjectPackage(JSON.parse(readFileSync(options.packagePath, 'utf8')));
    const legacy = remapPortableProjectDocuments(pkg, {
      projectId: options.projectId,
      title: pkg.source.title,
      timestamp: pkg.exportedAt,
      assetIdMap: {},
    });
    const store = new SqliteProjectHeadStore(options.databasePath);
    const seeded = store.commitPackageImport({
      projectId: options.projectId,
      requestKey: options.requestKey,
      contentDigest: digest,
      bundle: {
        ...legacy,
        lookInstances: legacy.lookInstances ?? emptyLookInstancesDocument(options.projectId),
      },
      assetIds: [],
    });
    store.close();
    const before = readSavedProjectHead(options.databasePath, options.projectId);
    const replay = unpackProjectPackageFile({
      ...options,
      apply: true,
      expectedPackageDigest: digest,
    });
    expect(replay.resultingRevision).toBe(seeded.resultingRevision);
    expect(readSavedProjectHead(options.databasePath, options.projectId)).toEqual(before);
    expect(() =>
      unpackProjectPackageFile({ ...options, apply: true, expectedPackageDigest: '0'.repeat(64) }),
    ).toThrowError(expect.objectContaining({ code: 'PROJECT_PACKAGE_DIGEST_MISMATCH' }));
    expect(() =>
      unpackProjectPackageFile({
        ...options,
        requestKey: 'different',
        apply: true,
        expectedPackageDigest: digest,
      }),
    ).toThrowError(expect.objectContaining({ code: 'PROJECT_PACKAGE_IMPORT_PROJECT_CONFLICT' }));
    expect(readSavedProjectHead(options.databasePath, options.projectId)).toEqual(before);

    const changed = { ...pkg, exportedAt: '2026-11-27T00:00:01.000Z' };
    const changedBytes = JSON.stringify(changed);
    writeFileSync(options.packagePath, changedBytes);
    const changedDigest = createHash('sha256').update(changedBytes).digest('hex');
    expect(() =>
      unpackProjectPackageFile({ ...options, apply: true, expectedPackageDigest: changedDigest }),
    ).toThrowError(expect.objectContaining({ code: 'PROJECT_HEAD_REQUEST_CONFLICT' }));
    expect(readSavedProjectHead(options.databasePath, options.projectId)).toEqual(before);
  });
});
