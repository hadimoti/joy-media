import { ArchiveEntryNames, isPortableArchiveEntryName } from './archive-entry-path.js';
import { sha256Hex, verifyManifest, type ArchiveEntry, type ArchiveManifest } from './manifest.js';

/**
 * No-data-loss verification (JOY Media desktop migration, wave 6). Run this after export,
 * against an independently-obtained project count from the live data source (not from the
 * archive itself — comparing a manifest to its own entries only proves internal consistency,
 * never completeness) to catch a source query that silently dropped rows.
 */

export interface NoDataLossCheck {
  readonly ok: boolean;
  readonly expectedProjectCount: number;
  readonly manifestProjectCount: number;
  readonly issues: readonly string[];
}

export interface ProjectArchiveAssetDigest {
  readonly assetId: string;
  readonly entryName: string;
  readonly sha256: string;
  readonly byteLength: number;
}

export interface ProjectArchiveSnapshotIntegrity {
  readonly formatVersion: 1;
  readonly projectId: string;
  readonly title: string;
  readonly folderName: string;
  readonly revision: number;
  readonly headRevision?: string | null;
  readonly projectSqliteEntry: string;
  readonly projectSqliteSha256: string;
  readonly anchorSqliteEntry: string;
  readonly anchorSqliteSha256: string;
  readonly savedVersionCount: number;
  readonly assetDigests: readonly ProjectArchiveAssetDigest[];
  readonly expectedEntryCount: number;
}

export interface ProjectSnapshotIntegrityCheck {
  readonly ok: boolean;
  readonly projectId: string;
  readonly entryCount: number;
  readonly assetCount: number;
  readonly issues: readonly string[];
}

const PROJECT_ENTRY_PATTERN = /^projects\/[^/]+\.json$/;
const SQLITE_HEADER_PREFIX = Buffer.from('SQLite format 3\0', 'ascii');

function hasSqliteMagicHeader(bytes: Uint8Array): boolean {
  if (bytes.byteLength < SQLITE_HEADER_PREFIX.byteLength) {
    return false;
  }
  return (
    Buffer.compare(
      Buffer.from(bytes.subarray(0, SQLITE_HEADER_PREFIX.byteLength)),
      SQLITE_HEADER_PREFIX,
    ) === 0
  );
}

export function verifyNoDataLoss(
  manifest: ArchiveManifest,
  expectedProjectCount: number,
): NoDataLossCheck {
  const manifestProjectCount = manifest.entries.filter((entry) =>
    PROJECT_ENTRY_PATTERN.test(entry.name),
  ).length;
  const issues: string[] = [];
  if (manifestProjectCount !== expectedProjectCount) {
    issues.push(
      `expected ${expectedProjectCount} project(s) from the live source, archive contains ${manifestProjectCount}`,
    );
  }
  if (manifest.entryCount !== manifest.entries.length) {
    // Defensive: this should be structurally impossible from buildManifest, but a
    // hand-constructed or corrupted manifest object could disagree with itself.
    issues.push(
      `manifest.entryCount (${manifest.entryCount}) does not match manifest.entries.length (${manifest.entries.length})`,
    );
  }
  return { ok: issues.length === 0, expectedProjectCount, manifestProjectCount, issues };
}

export function verifyProjectArchiveSnapshotIntegrity(
  entries: readonly ArchiveEntry[],
  manifest: ArchiveManifest,
  snapshotIntegrity: ProjectArchiveSnapshotIntegrity,
): ProjectSnapshotIntegrityCheck {
  const issues: string[] = [];
  if (snapshotIntegrity.formatVersion !== 1) {
    issues.push(
      `unsupported snapshotIntegrity formatVersion: ${String(snapshotIntegrity.formatVersion)}`,
    );
  }
  if (snapshotIntegrity.projectId.trim().length === 0) {
    issues.push('snapshotIntegrity.projectId must not be empty');
  }
  if (manifest.entryCount !== manifest.entries.length) {
    issues.push(
      `manifest.entryCount (${manifest.entryCount}) does not match manifest.entries.length (${manifest.entries.length})`,
    );
  }
  if (entries.length !== snapshotIntegrity.expectedEntryCount) {
    issues.push(
      `expected ${snapshotIntegrity.expectedEntryCount} archive entries, got ${entries.length}`,
    );
  }

  const entryMap = new Map<string, ArchiveEntry>();
  const names = new ArchiveEntryNames();
  for (const entry of entries) {
    if (!isPortableArchiveEntryName(entry.name)) {
      issues.push(`non-portable archive entry name: ${entry.name}`);
      continue;
    }
    if (!names.add(entry.name)) {
      issues.push(`duplicate or case-colliding archive entry name: ${entry.name}`);
      continue;
    }
    entryMap.set(entry.name, entry);
  }

  const manifestCheck = verifyManifest(entries, manifest);
  if (!manifestCheck.ok) {
    issues.push(manifestCheck.reason);
  }

  const projectDbEntry = entryMap.get(snapshotIntegrity.projectSqliteEntry);
  if (!projectDbEntry) {
    issues.push(`missing project database entry: ${snapshotIntegrity.projectSqliteEntry}`);
  } else {
    if (sha256Hex(projectDbEntry.bytes) !== snapshotIntegrity.projectSqliteSha256) {
      issues.push(`project database SHA-256 mismatch for ${snapshotIntegrity.projectSqliteEntry}`);
    }
    if (!hasSqliteMagicHeader(projectDbEntry.bytes)) {
      issues.push(
        `project database header is not valid SQLite: ${snapshotIntegrity.projectSqliteEntry}`,
      );
    }
  }

  const anchorDbEntry = entryMap.get(snapshotIntegrity.anchorSqliteEntry);
  if (!anchorDbEntry) {
    issues.push(`missing anchor database entry: ${snapshotIntegrity.anchorSqliteEntry}`);
  } else {
    if (sha256Hex(anchorDbEntry.bytes) !== snapshotIntegrity.anchorSqliteSha256) {
      issues.push(`anchor database SHA-256 mismatch for ${snapshotIntegrity.anchorSqliteEntry}`);
    }
    if (!hasSqliteMagicHeader(anchorDbEntry.bytes)) {
      issues.push(
        `anchor database header is not valid SQLite: ${snapshotIntegrity.anchorSqliteEntry}`,
      );
    }
  }

  const expectedAssets = new Set<string>();
  for (const asset of snapshotIntegrity.assetDigests) {
    expectedAssets.add(asset.entryName);
    const assetEntry = entryMap.get(asset.entryName);
    if (!assetEntry) {
      issues.push(`missing project asset entry: ${asset.entryName}`);
      continue;
    }
    if (assetEntry.bytes.byteLength !== asset.byteLength) {
      issues.push(
        `asset byteLength mismatch for ${asset.entryName}: expected ${asset.byteLength}, got ${assetEntry.bytes.byteLength}`,
      );
    }
    if (sha256Hex(assetEntry.bytes) !== asset.sha256) {
      issues.push(`asset SHA-256 mismatch for ${asset.entryName}`);
    }
  }

  for (const entryName of entryMap.keys()) {
    if (/^assets\/[^/]+\.bin$/u.test(entryName) && !expectedAssets.has(entryName)) {
      issues.push(`untracked owned asset binary in archive: ${entryName}`);
    }
  }

  return {
    ok: issues.length === 0,
    projectId: snapshotIntegrity.projectId,
    entryCount: entries.length,
    assetCount: snapshotIntegrity.assetDigests.length,
    issues,
  };
}
