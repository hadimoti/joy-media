import { describe, expect, it } from 'vitest';
import { buildManifest, sha256Hex } from './manifest.js';
import {
  verifyNoDataLoss,
  verifyProjectArchiveSnapshotIntegrity,
  type ProjectArchiveSnapshotIntegrity,
} from './integrity-verification.js';

function projectEntry(id: string) {
  return { name: `projects/${id}.json`, bytes: Buffer.from(`{"id":"${id}"}`) };
}

function mediaEntry(projectId: string, assetId: string) {
  return { name: `media/${projectId}/${assetId}-clip.mp4`, bytes: Buffer.from('abc') };
}

describe('verifyNoDataLoss', () => {
  it('passes when the archive has exactly the expected project count', () => {
    const manifest = buildManifest([projectEntry('a'), projectEntry('b')]);
    expect(verifyNoDataLoss(manifest, 2)).toEqual({
      ok: true,
      expectedProjectCount: 2,
      manifestProjectCount: 2,
      issues: [],
    });
  });

  it('fails when the archive has fewer projects than the live source reported', () => {
    const manifest = buildManifest([projectEntry('a')]);
    const result = verifyNoDataLoss(manifest, 3);
    expect(result.ok).toBe(false);
    expect(result.manifestProjectCount).toBe(1);
    expect(result.issues[0]).toMatch(/expected 3/);
  });

  it('fails when the archive has more projects than expected (also worth flagging)', () => {
    const manifest = buildManifest([projectEntry('a'), projectEntry('b')]);
    expect(verifyNoDataLoss(manifest, 1).ok).toBe(false);
  });

  it('does not count media entries as projects', () => {
    const manifest = buildManifest([projectEntry('a'), mediaEntry('a', 'asset-1')]);
    expect(verifyNoDataLoss(manifest, 1)).toMatchObject({ ok: true, manifestProjectCount: 1 });
  });

  it('passes for zero projects on both sides', () => {
    const manifest = buildManifest([]);
    expect(verifyNoDataLoss(manifest, 0).ok).toBe(true);
  });
});

describe('verifyProjectArchiveSnapshotIntegrity (PORT-03-T3)', () => {
  it('verifies SQLite headers, asset SHA-256 digests, and manifest consistency together', () => {
    const sqliteBytes = Buffer.concat([Buffer.from('SQLite format 3\0', 'ascii'), Buffer.from('project')]);
    const anchorBytes = Buffer.concat([Buffer.from('SQLite format 3\0', 'ascii'), Buffer.from('anchor')]);
    const mediaBytes = Buffer.from('asset-payload-1');
    const mediaSha = sha256Hex(mediaBytes);
    const entries = [
      { name: 'project.sqlite', bytes: sqliteBytes },
      { name: 'assets/.anchor.sqlite', bytes: anchorBytes },
      { name: `assets/${mediaSha}.bin`, bytes: mediaBytes },
    ];
    const manifest = buildManifest(entries, () => 'T0');
    const integrity: ProjectArchiveSnapshotIntegrity = {
      formatVersion: 1,
      projectId: '11111111-1111-4111-8111-111111111111',
      title: 'Snapshot OK',
      folderName: 'Snapshot OK--11111111.joyproj',
      revision: 2,
      headRevision: 'revision-2',
      projectSqliteEntry: 'project.sqlite',
      projectSqliteSha256: sha256Hex(sqliteBytes),
      anchorSqliteEntry: 'assets/.anchor.sqlite',
      anchorSqliteSha256: sha256Hex(anchorBytes),
      savedVersionCount: 1,
      assetDigests: [
        {
          assetId: 'asset-1',
          entryName: `assets/${mediaSha}.bin`,
          sha256: mediaSha,
          byteLength: mediaBytes.byteLength,
        },
      ],
      expectedEntryCount: 3,
    };

    expect(verifyProjectArchiveSnapshotIntegrity(entries, manifest, integrity).ok).toBe(true);

    const brokenSqlite = verifyProjectArchiveSnapshotIntegrity(
      [
        { name: 'project.sqlite', bytes: Buffer.from('NOT_SQLITE') },
        entries[1]!,
        entries[2]!,
      ],
      buildManifest(
        [
          { name: 'project.sqlite', bytes: Buffer.from('NOT_SQLITE') },
          entries[1]!,
          entries[2]!,
        ],
        () => 'T0',
      ),
      {
        ...integrity,
        projectSqliteSha256: sha256Hex(Buffer.from('NOT_SQLITE')),
      },
    );
    expect(brokenSqlite.ok).toBe(false);
    expect(brokenSqlite.issues.join(' ')).toMatch(/SQLite/u);
  });
});
