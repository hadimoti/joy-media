import { qualifiedTestRoot } from '../../../tooling/qa/qualified-test-root.mjs';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { installLegacyMigrationFence } from './legacy-migration-fence.js';
import {
  createPreMigrationSqliteBackup,
  requireQualifiedWindowsNtfsVolume,
  requireSingleLinuxRootMount,
  syncVerifiedPreMigrationBackupForFence,
  verifyPreMigrationSqliteBackup,
} from './sqlite-backup.js';

const ext4Root = '24 0 8:1 / / rw - ext4 /dev/sda1 rw\n';
const refuseMount = (reason: string): never => {
  throw new Error(reason);
};

it('rejects synthetic submounts and unsupported filesystems', () => {
  const backupPaths = [
    '/srv/backup',
    '/srv/backup/snapshot.sqlite',
    '/srv/backup/backup-manifest.json',
  ];
  expect(requireSingleLinuxRootMount(ext4Root, backupPaths, refuseMount)).toBe(0xef53n);
  const xfsRoot = '24 0 8:1 / / rw - xfs /dev/sda1 rw\n';
  expect(requireSingleLinuxRootMount(xfsRoot, backupPaths, refuseMount)).toBe(0x58465342n);
  const bindMount = '25 24 8:1 /other /srv/backup rw - ext4 /dev/sda1 rw\n';
  expect(() => requireSingleLinuxRootMount(ext4Root + bindMount, backupPaths, refuseMount)).toThrow(
    /mount point/u,
  );
  const fileMount = '25 24 8:1 /other /srv/backup/snapshot.sqlite rw - ext4 /dev/sda1 rw\n';
  expect(() => requireSingleLinuxRootMount(ext4Root + fileMount, backupPaths, refuseMount)).toThrow(
    /mount point/u,
  );
  const escapedMount = '25 24 8:1 /other /srv/backup\\040copy rw - ext4 /dev/sda1 rw\n';
  expect(() =>
    requireSingleLinuxRootMount(ext4Root + escapedMount, ['/srv/backup copy'], refuseMount),
  ).toThrow(/mount point/u);
  expect(() =>
    requireSingleLinuxRootMount('24 0 0:9 / / rw - overlay overlay rw\n', backupPaths, refuseMount),
  ).toThrow(/not qualified/u);
  expect(() =>
    requireSingleLinuxRootMount(
      '24 0 8:1 /subdir / rw - ext4 /dev/sda1 rw\n',
      backupPaths,
      refuseMount,
    ),
  ).toThrow(/filesystem root/u);

  const nsfsMount =
    '735 116 0:4 net:[4026531833] /run/docker/netns/default rw shared:438 - nsfs nsfs rw\n';
  expect(requireSingleLinuxRootMount(ext4Root + nsfsMount, backupPaths, refuseMount)).toBe(0xef53n);
  expect(() =>
    requireSingleLinuxRootMount(
      ext4Root + nsfsMount,
      ['/run/docker/netns/default/backup'],
      refuseMount,
    ),
  ).toThrow(/mount point/u);
  expect(() =>
    requireSingleLinuxRootMount(
      ext4Root + '735 116 0:4 relative /run/other rw - ext4 /dev/sda1 rw\n',
      backupPaths,
      refuseMount,
    ),
  ).toThrow(/non-absolute path/u);
});

// These Windows-only fixtures exercise real NTFS fixed volumes and fail-closed refusal on junctions/non-NTFS/UNC.
it.skipIf(process.platform !== 'win32')(
  'syncs qualified Windows NTFS backup directories and refuses unqualified junctions/non-NTFS/UNC',
  async () => {
    expect(() =>
      requireQualifiedWindowsNtfsVolume('\\\\server\\share\\backup', refuseMount),
    ).toThrow(/local drive letter/u);
    expect(() =>
      requireQualifiedWindowsNtfsVolume('E:\\backup', refuseMount, () => ({
        FileSystem: 'exFAT',
        DriveType: 2,
      })),
    ).toThrow(/not a local fixed NTFS/u);

    const fixtureRoot = qualifiedTestRoot();
    expect(resolve(realpathSync(fixtureRoot)).toLowerCase()).toBe(
      resolve(fixtureRoot).toLowerCase(),
    );
    const root = mkdtempSync(join(fixtureRoot, 'joy-port02-durability-'));
    try {
      const backupDir = join(root, 'backup');
      const sourceDbPath = join(root, 'synthetic.sqlite');
      const seed = new DatabaseSync(sourceDbPath);
      try {
        seed.exec(
          'CREATE TABLE project_documents (project_id TEXT PRIMARY KEY, revision_id TEXT NOT NULL, document_json TEXT NOT NULL, look_instances_json TEXT, updated_at TEXT NOT NULL);' +
            "INSERT INTO project_documents VALUES ('synthetic', 'r1', '{\"id\":\"synthetic\",\"assets\":{}}', NULL, '2026-01-01');" +
            'CREATE TABLE snapshots (project_id TEXT NOT NULL, revision INTEGER NOT NULL, schema_version INTEGER NOT NULL, payload TEXT NOT NULL, checksum TEXT NOT NULL, PRIMARY KEY (project_id, revision));' +
            'CREATE TABLE transactions (project_id TEXT NOT NULL, revision INTEGER NOT NULL, payload TEXT NOT NULL, checksum TEXT NOT NULL, PRIMARY KEY (project_id, revision));' +
            'CREATE TABLE local_assets (asset_id TEXT PRIMARY KEY, kind TEXT NOT NULL, display_name TEXT NOT NULL, sha256 TEXT NOT NULL, bytes INTEGER NOT NULL, stored_path TEXT, created_at TEXT NOT NULL, internal INTEGER NOT NULL, descriptor_json TEXT);',
        );
      } finally {
        seed.close();
      }

      const backup = await createPreMigrationSqliteBackup({ sourceDbPath, backupDir });
      const verifiedBackup = verifyPreMigrationSqliteBackup(backup.backupDir, {
        expectedManifestSha256: backup.manifestSha256,
      });
      const junctionBackupDir = join(root, 'backup-junction');
      symlinkSync(backup.backupDir, junctionBackupDir, 'junction');
      expect(() =>
        syncVerifiedPreMigrationBackupForFence({
          ...verifiedBackup,
          backupDir: junctionBackupDir,
          snapshotDbPath: join(junctionBackupDir, 'snapshot.sqlite'),
          manifestPath: join(junctionBackupDir, 'backup-manifest.json'),
        }),
      ).toThrowError(expect.objectContaining({ code: 'BACKUP_DURABILITY_UNSUPPORTED' }));

      const db = new DatabaseSync(sourceDbPath);
      try {
        db.exec('PRAGMA synchronous = FULL; PRAGMA journal_mode = DELETE; BEGIN IMMEDIATE');
        installLegacyMigrationFence(db, {
          projectId: 'synthetic',
          ownerToken: 'owner',
          backupDir: backup.backupDir,
          expectedManifestSha256: backup.manifestSha256,
          assetIds: [],
        });
        db.exec('COMMIT');
        expect(() =>
          db
            .prepare('UPDATE project_documents SET document_json = ? WHERE project_id = ?')
            .run('changed', 'synthetic'),
        ).toThrow(/JOY_LEGACY_PROJECT_FENCED/u);
        expect(
          verifyPreMigrationSqliteBackup(backup.backupDir, {
            expectedManifestSha256: backup.manifestSha256,
          }).manifestSha256,
        ).toBe(backup.manifestSha256);
      } finally {
        if (db.isTransaction) db.exec('ROLLBACK');
        db.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
