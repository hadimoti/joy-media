import { realpathSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isUnresolvedImportAssetId, type AssetRecordV1 } from '@joy-media/project-schema';

interface LocalAssetRow {
  readonly kind: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly stored_path: string | null;
}

export type NativeOriginalResolution =
  | {
      readonly status: 'ready';
      readonly path: string;
      readonly sha256: string;
      readonly bytes: number;
    }
  | { readonly status: 'unregistered' | 'missing' | 'changed' | 'unavailable' };

const SHA256 = /^[a-f0-9]{64}$/u;

/** Resolve an original bound to a saved asset's exact ID and integrity metadata. */
export function resolveNativeProjectOriginal(
  databasePath: string,
  asset: AssetRecordV1,
): NativeOriginalResolution {
  // An unhashed missing import has no proven relationship to an existing
  // globally registered asset, even if both happen to have the same ID.
  if (asset.originalIdentity?.state === 'unresolved-import' || isUnresolvedImportAssetId(asset.id))
    return { status: 'unregistered' };
  let row: LocalAssetRow | undefined;
  let actualDatabase: string;
  let database: DatabaseSync | undefined;
  try {
    actualDatabase = realpathSync(databasePath);
    database = new DatabaseSync(actualDatabase, { readOnly: true });
    database.exec('PRAGMA busy_timeout = 5000');
    if (
      !database
        .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'local_assets'")
        .get()
    )
      return { status: 'unregistered' };
    row = database
      .prepare('SELECT kind, sha256, bytes, stored_path FROM local_assets WHERE asset_id = ?')
      .get(asset.id) as LocalAssetRow | undefined;
  } catch {
    return { status: 'unavailable' };
  } finally {
    database?.close();
  }
  if (row === undefined || row.stored_path === null) return { status: 'unregistered' };
  if (
    row.kind !== asset.kind ||
    !SHA256.test(row.sha256) ||
    !Number.isSafeInteger(row.bytes) ||
    row.bytes < 1 ||
    (asset.sha256 !== undefined && asset.sha256 !== row.sha256) ||
    (asset.bytes !== undefined && asset.bytes !== row.bytes)
  )
    return { status: 'changed' };
  const originals = join(dirname(actualDatabase), 'media', 'originals');
  const filename = row.sha256 + '.bin';
  const path = join(originals, filename);
  if (resolve(row.stored_path) !== path) return { status: 'changed' };
  try {
    const info = statSync(path, { throwIfNoEntry: false });
    if (info === undefined) return { status: 'missing' };
    if (
      !info.isFile() ||
      info.size !== row.bytes ||
      realpathSync(path) !== join(realpathSync(originals), filename)
    )
      return { status: 'changed' };
    return { status: 'ready', path, sha256: row.sha256, bytes: row.bytes };
  } catch {
    return { status: 'unavailable' };
  }
}
