import { createHash } from 'node:crypto';
import {
  createReadStream,
  createWriteStream,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  unlinkSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { ProjectDocumentBundle } from '@joy-media/project-persistence';
import {
  importProjectFolderAsset,
  type ProjectFolderHandle,
  type ProjectHead,
} from '@joy-media/project-persistence/desktop';
import type { StockDownloadResult } from '@joy-media/project-persistence/stock-providers';
import type { AssetDescriptorV1, AssetRecordV1 } from '@joy-media/project-schema';
import { CommandFailure } from '../utils/project-loader.js';
import { compileStockMediaInsert, type CompiledStockMediaInsert } from './edit-cmd.js';

export const STOCK_IMPORT_POLICY = 'joy-media-cli-stock-import-v1';

interface LocalAssetRow {
  readonly asset_id: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly internal: number;
}

export interface StagedStockAsset {
  readonly asset: AssetRecordV1;
  readonly alreadyInProject: boolean;
  readonly sqliteOriginalPath?: string;
}

export interface StockPlacementSpec {
  readonly trackId?: string | undefined;
  readonly startUs?: number | undefined;
  readonly durationUs?: number | undefined;
  readonly requestKey: string;
}

function normalizeStockMimeType(kind: 'image' | 'video', rawMimeType: string): string {
  const base = rawMimeType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (/^(image|video)\/[a-z0-9.+-]+$/u.test(base) && base.startsWith(`${kind}/`)) {
    return base;
  }
  return kind === 'image' ? 'image/jpeg' : 'video/mp4';
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function assertRegularNonSymlinkFile(filePath: string, errorCode: string, label: string): void {
  let info: ReturnType<typeof lstatSync>;
  try {
    info = lstatSync(filePath);
  } catch {
    throw new CommandFailure(errorCode, `${label} does not exist or cannot be accessed.`, 1);
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new CommandFailure(errorCode, `${label} must be a regular non-symlink file.`, 1);
  }
}

async function computeFileSha256AndBytes(
  filePath: string,
  errorCode: string,
  label: string,
): Promise<{ readonly sha256: string; readonly bytes: number }> {
  assertRegularNonSymlinkFile(filePath, errorCode, label);
  try {
    return await new Promise<{ readonly sha256: string; readonly bytes: number }>(
      (resolveHash, rejectHash) => {
        const hash = createHash('sha256');
        let bytes = 0;
        const stream = createReadStream(filePath);
        stream.on('data', (chunk) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          bytes += buf.length;
          hash.update(buf);
        });
        stream.on('end', () => resolveHash({ sha256: hash.digest('hex'), bytes }));
        stream.on('error', rejectHash);
      },
    );
  } catch (error) {
    if (error instanceof CommandFailure) throw error;
    throw new CommandFailure(errorCode, `${label} could not be read for verification.`, 1);
  }
}

async function verifyRegularFileIdentity(
  filePath: string,
  expectedSha256: string,
  expectedBytes: number,
  errorCode: string,
  label: string,
): Promise<void> {
  const actual = await computeFileSha256AndBytes(filePath, errorCode, label);
  if (actual.sha256 !== expectedSha256 || actual.bytes !== expectedBytes) {
    throw new CommandFailure(
      errorCode,
      `${label} failed integrity verification (hash or byte-size mismatch).`,
      1,
    );
  }
}

async function copyAndHashToTempFile(
  sourcePath: string,
  tempPath: string,
  errorCode: string,
): Promise<{ readonly sha256: string; readonly bytes: number }> {
  assertRegularNonSymlinkFile(sourcePath, errorCode, 'Stock source file');
  try {
    return await new Promise<{ readonly sha256: string; readonly bytes: number }>(
      (resolveCopy, rejectCopy) => {
        const hash = createHash('sha256');
        let bytes = 0;
        const input = createReadStream(sourcePath);
        const output = createWriteStream(tempPath, { flags: 'wx', mode: 0o600 });
        let settled = false;
        const fail = (err: unknown) => {
          if (settled) return;
          settled = true;
          input.destroy();
          output.destroy();
          rejectCopy(err);
        };
        input.on('data', (chunk) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          bytes += buf.length;
          hash.update(buf);
        });
        input.on('error', fail);
        output.on('error', fail);
        output.on('finish', () => {
          if (settled) return;
          settled = true;
          resolveCopy({ sha256: hash.digest('hex'), bytes });
        });
        input.pipe(output);
      },
    );
  } catch (error) {
    if (error instanceof CommandFailure) throw error;
    throw new CommandFailure(errorCode, 'Failed to write staged stock asset temporary file.', 1);
  }
}

function ensureConfinedSqliteOriginalsDir(storageRoot: string): string {
  const resolvedRoot = resolve(storageRoot);
  let canonicalRoot: string;
  try {
    const rootStat = lstatSync(resolvedRoot);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      throw new CommandFailure(
        'ASSET_UNSAFE_SOURCE',
        'Project storage root must be a real non-symlink directory.',
        1,
      );
    }
    canonicalRoot = realpathSync(resolvedRoot);
  } catch (error) {
    if (error instanceof CommandFailure) throw error;
    throw new CommandFailure(
      'ASSET_UNSAFE_SOURCE',
      'Project storage root could not be verified.',
      1,
    );
  }

  const mediaDir = join(resolvedRoot, 'media');
  const originalsDir = join(mediaDir, 'originals');
  try {
    for (const dirPath of [mediaDir, originalsDir]) {
      if (existsSync(dirPath)) {
        const info = lstatSync(dirPath);
        if (info.isSymbolicLink() || !info.isDirectory()) {
          throw new CommandFailure(
            'ASSET_UNSAFE_SOURCE',
            'Project media originals directory cannot be a symlink or non-directory.',
            1,
          );
        }
      } else {
        mkdirSync(dirPath);
      }
    }
    const canonicalOriginals = realpathSync(originalsDir);
    const rel = relative(canonicalRoot, canonicalOriginals);
    if (isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) {
      throw new CommandFailure(
        'ASSET_UNSAFE_SOURCE',
        'Project media originals directory escaped the storage root.',
        1,
      );
    }
    return canonicalOriginals;
  } catch (error) {
    if (error instanceof CommandFailure) throw error;
    throw new CommandFailure(
      'ASSET_UNSAFE_SOURCE',
      'Failed to prepare confined project media originals directory.',
      1,
    );
  }
}

/** Build a schema-valid project asset record from a verified stock download result. */
export function buildStockAssetRecord(
  downloaded: StockDownloadResult,
  existingAsset?: AssetRecordV1,
): AssetRecordV1 {
  if (existingAsset !== undefined) {
    if (
      existingAsset.kind !== downloaded.kind ||
      existingAsset.sha256 !== downloaded.sha256 ||
      existingAsset.bytes !== downloaded.bytes
    ) {
      throw new CommandFailure(
        'ASSET_ID_CONFLICT',
        'This project already has conflicting metadata for this content ID.',
        1,
      );
    }
    return existingAsset;
  }
  const width = positiveInteger(Math.round(downloaded.width));
  const height = positiveInteger(Math.round(downloaded.height));
  const durationUs =
    downloaded.kind === 'video' ? positiveInteger(downloaded.durationUs) : undefined;
  const descriptor: AssetDescriptorV1 = {
    mimeType: normalizeStockMimeType(downloaded.kind, downloaded.mimeType),
    ...(width !== undefined && height !== undefined ? { width, height } : {}),
    ...(durationUs !== undefined ? { durationUs } : {}),
  };
  const fallbackName = `${downloaded.provider}-${downloaded.kind}`;
  const displayName = downloaded.displayName.trim().slice(0, 255) || fallbackName;
  return {
    id: downloaded.assetId,
    kind: downloaded.kind,
    displayName,
    sha256: downloaded.sha256,
    bytes: downloaded.bytes,
    descriptor,
  };
}

/** Copy/verify a downloaded stock library asset into a `.joyproj` folder without touching the library copy. */
export async function stageStockAssetInFolder(
  folder: ProjectFolderHandle,
  head: ProjectHead,
  downloaded: StockDownloadResult,
): Promise<StagedStockAsset> {
  const existing = head.bundle.visual.assets[downloaded.assetId];
  const asset = buildStockAssetRecord(downloaded, existing);
  await verifyRegularFileIdentity(
    downloaded.absolutePath,
    downloaded.sha256,
    downloaded.bytes,
    'ASSET_ORIGINAL_CORRUPT',
    'Stock library file',
  );
  const existingFolderOriginal = join(folder.root, 'assets', `${downloaded.sha256}.bin`);
  if (existsSync(existingFolderOriginal)) {
    await verifyRegularFileIdentity(
      existingFolderOriginal,
      downloaded.sha256,
      downloaded.bytes,
      'ASSET_ORIGINAL_CORRUPT',
      'Existing project folder original',
    );
  }
  let canonicalSourcePath: string;
  try {
    canonicalSourcePath = resolve(realpathSync(downloaded.absolutePath));
  } catch {
    throw new CommandFailure(
      'ASSET_UNSAFE_SOURCE',
      'Stock library source path is inaccessible.',
      1,
    );
  }
  const imported = await importProjectFolderAsset(folder, {
    id: asset.id,
    kind: downloaded.kind,
    displayName: asset.displayName,
    path: canonicalSourcePath,
    expectedSha256: downloaded.sha256,
    expectedBytes: downloaded.bytes,
    ...(existing === undefined && asset.descriptor?.mimeType !== undefined
      ? { mimeType: asset.descriptor.mimeType }
      : {}),
  });
  if (!imported.ok) {
    throw new CommandFailure(
      'PROJECT_FOLDER_' + imported.code.toUpperCase().replaceAll('-', '_'),
      `Project folder asset staging failed (${imported.code}).`,
      1,
    );
  }
  if (imported.value.sha256 !== downloaded.sha256 || imported.value.bytes !== downloaded.bytes) {
    throw new CommandFailure(
      'ASSET_ORIGINAL_CORRUPT',
      'Imported folder original failed integrity verification.',
      1,
    );
  }
  return {
    asset,
    alreadyInProject: existing !== undefined,
  };
}

/** Prepare legacy native SQLite schemas inside the same transaction that writes the asset. */
function ensureNativeLocalAssetSchema(database: DatabaseSync): void {
  database.exec(`CREATE TABLE IF NOT EXISTS local_assets (
    asset_id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    display_name TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    stored_path TEXT,
    created_at TEXT NOT NULL,
    descriptor_json TEXT,
    internal INTEGER NOT NULL DEFAULT 0
  )`);
  const columns = database.prepare('PRAGMA table_info(local_assets)').all() as Array<{
    readonly name: string;
  }>;
  if (!columns.some((column) => column.name === 'descriptor_json')) {
    database.exec('ALTER TABLE local_assets ADD COLUMN descriptor_json TEXT');
  }
  if (!columns.some((column) => column.name === 'internal')) {
    database.exec('ALTER TABLE local_assets ADD COLUMN internal INTEGER NOT NULL DEFAULT 0');
  }
}

/** Atomically copy/verify a downloaded stock file into native SQLite `media/originals/<sha256>.bin`. */
export async function stageStockAssetInSqliteStorage(
  sqlitePath: string,
  head: ProjectHead,
  downloaded: StockDownloadResult,
): Promise<StagedStockAsset> {
  const existing = head.bundle.visual.assets[downloaded.assetId];
  const asset = buildStockAssetRecord(downloaded, existing);
  await verifyRegularFileIdentity(
    downloaded.absolutePath,
    downloaded.sha256,
    downloaded.bytes,
    'ASSET_ORIGINAL_CORRUPT',
    'Stock library file',
  );
  const originalsDir = ensureConfinedSqliteOriginalsDir(dirname(sqlitePath));
  const destination = join(originalsDir, `${downloaded.sha256}.bin`);
  if (existsSync(destination)) {
    await verifyRegularFileIdentity(
      destination,
      downloaded.sha256,
      downloaded.bytes,
      'ASSET_ORIGINAL_CORRUPT',
      'Existing project original',
    );
  } else {
    const tempPath = join(
      originalsDir,
      `.${downloaded.sha256}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`,
    );
    let canonicalSource: string;
    try {
      canonicalSource = realpathSync(downloaded.absolutePath);
    } catch {
      throw new CommandFailure(
        'ASSET_UNSAFE_SOURCE',
        'Stock library source file could not be resolved.',
        1,
      );
    }
    try {
      const staged = await copyAndHashToTempFile(
        canonicalSource,
        tempPath,
        'ASSET_ORIGINAL_CORRUPT',
      );
      if (staged.sha256 !== downloaded.sha256 || staged.bytes !== downloaded.bytes) {
        throw new CommandFailure(
          'ASSET_ORIGINAL_CORRUPT',
          'Copied media original failed checksum or byte-size verification.',
          1,
        );
      }
      try {
        // Atomic link never overwrites an existing original if a concurrent writer beat us.
        linkSync(tempPath, destination);
      } catch (linkError) {
        if ((linkError as NodeJS.ErrnoException)?.code !== 'EEXIST') {
          throw new CommandFailure(
            'ASSET_IMPORT_FAILED',
            'Failed to publish verified media original into project storage.',
            1,
          );
        }
        await verifyRegularFileIdentity(
          destination,
          downloaded.sha256,
          downloaded.bytes,
          'ASSET_ORIGINAL_CORRUPT',
          'Existing project original',
        );
      }
    } finally {
      if (existsSync(tempPath)) {
        try {
          unlinkSync(tempPath);
        } catch {
          // ignore temp cleanup errors
        }
      }
    }
  }
  return {
    asset,
    alreadyInProject: existing !== undefined,
    sqliteOriginalPath: destination,
  };
}

/** Upsert a staged asset record into SQLite `local_assets` inside the caller's commit transaction. */
export function upsertNativeLocalAssetRow(
  database: DatabaseSync,
  asset: AssetRecordV1,
  storedPath: string,
): void {
  ensureNativeLocalAssetSchema(database);
  const existing = database
    .prepare('SELECT asset_id, sha256, bytes, internal FROM local_assets WHERE asset_id = ?')
    .get(asset.id) as unknown as LocalAssetRow | undefined;
  if (existing !== undefined) {
    if (
      existing.sha256 !== asset.sha256 ||
      existing.bytes !== asset.bytes ||
      existing.internal === 1
    ) {
      throw new CommandFailure(
        'ASSET_ID_CONFLICT',
        'This content ID is registered to different local media.',
        1,
      );
    }
    database
      .prepare(
        `UPDATE local_assets SET kind = ?, display_name = ?, stored_path = ?, descriptor_json = ?
         WHERE asset_id = ?`,
      )
      .run(
        asset.kind,
        asset.displayName,
        storedPath,
        JSON.stringify(asset.descriptor ?? null),
        asset.id,
      );
    return;
  }
  database
    .prepare(
      `INSERT INTO local_assets
         (asset_id, kind, display_name, sha256, bytes, stored_path, created_at, descriptor_json, internal)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)`,
    )
    .run(
      asset.id,
      asset.kind,
      asset.displayName,
      asset.sha256 ?? '',
      asset.bytes ?? 0,
      storedPath,
      new Date().toISOString(),
      JSON.stringify(asset.descriptor ?? null),
    );
}

/** Generate a deterministic, collision-free timeline clip ID for stock media placement. */
export function resolveDeterministicStockClipId(
  head: ProjectHead,
  requestKey: string,
  downloaded: StockDownloadResult,
): string {
  const used = new Set<string>();
  for (const comp of Object.values(head.bundle.timeline.compositions)) {
    for (const track of comp.tracks) {
      for (const clip of track.clips) used.add(clip.id);
    }
  }
  for (const comp of Object.values(head.bundle.visual.compositions)) {
    for (const track of comp.tracks) {
      for (const clip of track.clips) used.add(clip.id);
    }
  }
  for (const item of head.bundle.visual.universalTimeline?.items ?? []) {
    used.add(item.id);
  }
  for (const objectId of Object.keys(head.bundle.visual.visualObjects)) {
    used.add(objectId);
  }
  const rawBindings = head.bundle.visual.pluginData['joy.clipObjects'];
  if (typeof rawBindings === 'object' && rawBindings !== null && !Array.isArray(rawBindings)) {
    for (const [clipId, objId] of Object.entries(rawBindings)) {
      used.add(clipId);
      if (typeof objId === 'string') used.add(objId);
    }
  }
  const safeKey = requestKey
    .replace(/[^A-Za-z0-9:._-]+/gu, '-')
    .replace(/^[^A-Za-z0-9]+/u, '')
    .slice(0, 120);
  const prefix = safeKey.length > 0 ? safeKey : 'stock';
  const base = `${prefix}-stock-${downloaded.provider}-${downloaded.sha256.slice(0, 8)}`.slice(
    0,
    240,
  );
  if (!used.has(base) && !used.has(`media-controller-${base}`)) return base;
  for (let index = 1; index < 10_000; index += 1) {
    const candidate = `${base}-${index}`.slice(0, 255);
    if (!used.has(candidate) && !used.has(`media-controller-${candidate}`)) return candidate;
  }
  throw new CommandFailure('EDIT_CLIP_ID_EXHAUSTED', 'Could not allocate unique stock clip ID.', 1);
}

/** Build the next project bundle with the staged asset imported and optionally placed onto the timeline. */
export function buildStockProjectUpdateBundle(
  head: ProjectHead,
  asset: AssetRecordV1,
  downloaded: StockDownloadResult,
  placement?: StockPlacementSpec,
): {
  readonly bundle: ProjectDocumentBundle;
  readonly changed: boolean;
  readonly placement?: CompiledStockMediaInsert;
} {
  if (placement === undefined) {
    if (head.bundle.visual.assets[asset.id] !== undefined) {
      return { bundle: head.bundle, changed: false };
    }
    return {
      changed: true,
      bundle: {
        ...head.bundle,
        visual: {
          ...head.bundle.visual,
          assets: {
            ...head.bundle.visual.assets,
            [asset.id]: asset,
          },
        },
      },
    };
  }
  const clipId = resolveDeterministicStockClipId(head, placement.requestKey, downloaded);
  const compiled = compileStockMediaInsert(head, {
    asset,
    clipId,
    ...(placement.trackId === undefined ? {} : { trackId: placement.trackId }),
    ...(placement.startUs === undefined ? {} : { startUs: placement.startUs }),
    ...(placement.durationUs === undefined ? {} : { durationUs: placement.durationUs }),
  });
  return {
    bundle: compiled.bundle,
    changed: true,
    placement: compiled,
  };
}
