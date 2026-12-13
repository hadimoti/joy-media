import { qualifiedTestRoot } from '../../../tooling/qa/qualified-test-root.mjs';
import { mkdtempSync, readFileSync, renameSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { rollbackLegacyProjectMigration } from './project-folder-migration.js';
import { createPreMigrationSqliteBackup, verifyPreMigrationSqliteBackup } from './sqlite-backup.js';

// Intentionally retained for inspection. Never point these fixtures at user projects.
function fixture() {
  const root = mkdtempSync(
    join(qualifiedTestRoot(), 'joy-port02-review-'),
  );
  const sourceDbPath = join(root, 'synthetic.sqlite');
  const db = new DatabaseSync(sourceDbPath);
  try {
    db.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('synthetic')");
  } finally {
    db.close();
  }
  return { root, sourceDbPath, backupDir: join(root, 'backup') };
}

describe('PORT-02 backup review regressions', () => {
  it('requires a trusted manifest digest before inspecting rollback input', async () => {
    const result = await rollbackLegacyProjectMigration({
      projectId: 'synthetic',
      backupDir: 'missing',
      expectedBackupManifestSha256: undefined as unknown as string,
    });
    expect(result).toMatchObject({ ok: false, code: 'invalid-input' });
  });

  it('refuses a backup whose manifest does not match the recorded digest', async () => {
    const f = fixture();
    const created = await createPreMigrationSqliteBackup(f);
    writeFileSync(created.manifestPath, `${readFileSync(created.manifestPath, 'utf8')} `);
    const result = await rollbackLegacyProjectMigration({
      projectId: 'synthetic',
      backupDir: f.backupDir,
      expectedBackupManifestSha256: created.manifestSha256,
    });
    expect(result).toMatchObject({ ok: false, code: 'backup-failed' });
  });

  it('refuses in-place snapshot changes before manifest publication', async () => {
    const f = fixture();
    await expect(
      createPreMigrationSqliteBackup({
        ...f,
        afterSnapshotPublish: ({ snapshotDbPath }) => {
          const bytes = readFileSync(snapshotDbPath);
          bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 1;
          writeFileSync(snapshotDbPath, bytes);
        },
      }),
    ).rejects.toMatchObject({ code: 'BACKUP_CHECKSUM_MISMATCH' });
    expect(existsSync(join(f.backupDir, 'backup-manifest.json'))).toBe(false);
    expect(existsSync(join(f.backupDir, '.joy-backup-publish.lock'))).toBe(true);
  });

  it('refuses changes to the staged manifest before publication', async () => {
    const f = fixture();
    await expect(
      createPreMigrationSqliteBackup({
        ...f,
        beforePublish: ({ stageDir }) => {
          const path = join(stageDir, 'backup-manifest.json');
          writeFileSync(path, `${readFileSync(path, 'utf8')} `);
        },
      }),
    ).rejects.toMatchObject({ code: 'BACKUP_CHECKSUM_MISMATCH' });
    expect(existsSync(join(f.backupDir, 'backup-manifest.json'))).toBe(false);
  });

  it('refuses a snapshot replaced between hashing and SQLite verification', async () => {
    const f = fixture();
    const created = await createPreMigrationSqliteBackup(f);
    expect(() =>
      verifyPreMigrationSqliteBackup(f.backupDir, {
        expectedManifestSha256: created.manifestSha256,
        afterArtifactHash: ({ artifactPath }) => {
          const bytes = readFileSync(artifactPath);
          renameSync(artifactPath, join(f.backupDir, 'displaced.sqlite'));
          writeFileSync(artifactPath, bytes);
        },
      }),
    ).toThrowError(expect.objectContaining({ code: 'BACKUP_INTEGRITY_FAILED' }));
  });

  it('verifies an unchanged backup using its recorded manifest digest', async () => {
    const f = fixture();
    const created = await createPreMigrationSqliteBackup(f);
    expect(
      verifyPreMigrationSqliteBackup(f.backupDir, {
        expectedManifestSha256: created.manifestSha256,
      }).manifestSha256,
    ).toBe(created.manifestSha256);
  });

  it.each(['snapshot.sqlite:stream', 'two-databases'])(
    'rejects invalid manifest artifact %s',
    async (kind) => {
      const f = fixture();
      const created = await createPreMigrationSqliteBackup(f);
      const manifest = JSON.parse(readFileSync(created.manifestPath, 'utf8'));
      if (kind === 'two-databases')
        manifest.artifacts.push({ ...manifest.artifacts[0], relativePath: 'other.sqlite' });
      else manifest.artifacts[0].relativePath = kind;
      writeFileSync(created.manifestPath, JSON.stringify(manifest));
      expect(() => verifyPreMigrationSqliteBackup(f.backupDir)).toThrowError(
        expect.objectContaining({ code: 'BACKUP_MANIFEST_INVALID' }),
      );
    },
  );
});
