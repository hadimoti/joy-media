import { createHash, randomUUID } from 'node:crypto';
import { constants, linkSync, mkdirSync, statSync } from 'node:fs';
import {
  copyFile,
  mkdir,
  mkdtemp,
  open,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, extname, join, resolve } from 'node:path';
import {
  InvalidProjectHeadInputError,
  ProjectFolderLegacyAdmissionError,
  ProjectHeadRequestConflictError,
  ASSET_CATALOG_LOCK_WAIT_MS,
  acquireAssetCatalogLock,
  createAssetCatalogLockToken,
  readSavedProjectHead,
  readSavedProjectHeadFromDatabase,
  withProjectFolderOperation,
  importProjectFolderAsset,
  resolveNativeProjectOriginal,
  SqliteProjectHeadStore,
  StaleProjectHeadError,
} from '@joy-media/project-persistence/desktop';
import type {
  ProjectHead,
  ProjectHeadReceipt,
  ProjectFolderHandle,
} from '@joy-media/project-persistence/desktop';
import type { AssetRecordV1 } from '@joy-media/project-schema';
import type { CliFlags } from '../cli.js';
import { logSuccess, logStep } from '../utils/logger.js';
import {
  CommandFailure,
  emitJson,
  getDefaultSqlitePath,
  reportFailure,
  usageFailure,
} from '../utils/project-loader.js';
import { resolveWindowsRenderRuntime } from '../utils/windows-render-runtime.js';
import { folderProfile, openLocatedFolder } from '../utils/project-folder-route.js';
import { runHeadlessRenderer } from './render-encode.js';

import { MAX_CUBE_LUT_BYTES, parseCubeLut } from '@joy-media/renderer-pixi';
import { MAX_PNG_INPUT_BYTES, probePng, PngProbeError, type PngDescriptor } from './probe-png.js';

type ImportedDescriptor =
  PcmWaveDescriptor | PngDescriptor | H264VideoDescriptor | CubeLutDescriptor;
type ImportedKind = 'audio' | 'image' | 'video' | 'lut';

const MAX_IMPORT_BYTES = 5 * 1024 * 1024 * 1024;
const MAX_VIDEO_IMPORT_BYTES = 128 * 1024 * 1024;
const MAX_VIDEO_IMPORT_DURATION_US = 600_000_000;
const MAX_VIDEO_IMPORT_PIXELS = 33_554_432;
const MAX_WAVE_HEADER_BYTES = 1024 * 1024;
const STREAM_CHUNK_BYTES = 1024 * 1024;
const MAX_PROBE_RESULT_BYTES = 16 * 1024;
const IMPORT_POLICY = 'joy-media-cli-native-asset-import-v1';

interface PcmWaveDescriptor {
  readonly mimeType: 'audio/wav';
  readonly durationUs: number;
}

interface H264VideoDescriptor {
  readonly mimeType: 'video/mp4';
  readonly durationUs: number;
  readonly width: number;
  readonly height: number;
}

interface CubeLutDescriptor {
  readonly mimeType: 'application/x-cube';
}

interface LocalAssetRow {
  readonly asset_id: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly stored_path: string | null;
  readonly internal: number;
}

interface AssetCatalogEntry {
  readonly id: string;
  readonly projectId: string;
  readonly kind: ImportedKind;
  readonly sha256: string;
  readonly bytes: number;
  readonly descriptor: ImportedDescriptor;
  readonly tags: readonly string[];
  readonly createdAt: number;
  readonly cloudBacked: false;
  readonly relativePath: string;
  readonly displayName: string;
  readonly sortName: string;
  readonly [key: string]: unknown;
}

function isErrno(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === code;
}

function failure(code: string, message: string): CommandFailure {
  return new CommandFailure(code, message);
}

interface BigFileStats {
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly dev: bigint;
  readonly ino: bigint;
}

function sameFileVersion(left: BigFileStats, right: BigFileStats): boolean {
  return (
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs &&
    (left.ino === 0n || right.ino === 0n || (left.dev === right.dev && left.ino === right.ino))
  );
}

async function readPcmWaveDescriptor(
  file: Awaited<ReturnType<typeof open>>,
  fileBytes: bigint,
): Promise<PcmWaveDescriptor> {
  if (fileBytes < 44n || fileBytes > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw failure('ASSET_MEDIA_INVALID', 'The selected WAV file is not a valid PCM audio file.');
  }
  const bytesToRead = Math.min(Number(fileBytes), MAX_WAVE_HEADER_BYTES);
  const header = Buffer.alloc(bytesToRead);
  const { bytesRead } = await file.read(header, 0, header.length, 0);
  if (
    bytesRead < 44 ||
    header.toString('ascii', 0, 4) !== 'RIFF' ||
    header.toString('ascii', 8, 12) !== 'WAVE'
  ) {
    throw failure('ASSET_MEDIA_INVALID', 'The selected WAV file is not a valid PCM audio file.');
  }
  const declaredRiffBytes = header.readUInt32LE(4) + 8;
  if (declaredRiffBytes !== Number(fileBytes)) {
    throw failure('ASSET_MEDIA_INVALID', 'The selected WAV file has an inconsistent data length.');
  }

  let offset = 12;
  let format:
    | {
        readonly audioFormat: number;
        readonly channels: number;
        readonly sampleRate: number;
        readonly blockAlign: number;
        readonly bitsPerSample: number;
      }
    | undefined;
  let dataBytes: number | undefined;
  while (offset + 8 <= bytesRead) {
    const chunkName = header.toString('ascii', offset, offset + 4);
    const chunkBytes = header.readUInt32LE(offset + 4);
    const contentOffset = offset + 8;
    const contentEnd = contentOffset + chunkBytes;
    if (contentEnd > Number(fileBytes)) {
      throw failure('ASSET_MEDIA_INVALID', 'The selected WAV file has an incomplete data chunk.');
    }
    if (chunkName === 'fmt ') {
      if (chunkBytes < 16 || contentEnd > bytesRead || format !== undefined) {
        throw failure(
          'ASSET_MEDIA_INVALID',
          'The selected WAV file has an unsupported format header.',
        );
      }
      format = {
        audioFormat: header.readUInt16LE(contentOffset),
        channels: header.readUInt16LE(contentOffset + 2),
        sampleRate: header.readUInt32LE(contentOffset + 4),
        blockAlign: header.readUInt16LE(contentOffset + 12),
        bitsPerSample: header.readUInt16LE(contentOffset + 14),
      };
    } else if (chunkName === 'data') {
      if (dataBytes !== undefined) {
        throw failure('ASSET_MEDIA_INVALID', 'The selected WAV file has multiple data chunks.');
      }
      dataBytes = chunkBytes;
      if (contentEnd > bytesRead && offset > MAX_WAVE_HEADER_BYTES - 8) {
        throw failure('ASSET_MEDIA_INVALID', 'The selected WAV file header is too large.');
      }
    }
    const nextOffset = contentEnd + (chunkBytes & 1);
    if (nextOffset <= offset) break;
    offset = nextOffset;
    if (dataBytes !== undefined && format !== undefined) break;
  }

  if (
    format === undefined ||
    dataBytes === undefined ||
    format.audioFormat !== 1 ||
    format.channels < 1 ||
    format.channels > 32 ||
    format.sampleRate < 8_000 ||
    format.sampleRate > 192_000 ||
    ![8, 16, 24, 32].includes(format.bitsPerSample) ||
    format.blockAlign !== format.channels * (format.bitsPerSample / 8) ||
    dataBytes === 0 ||
    dataBytes % format.blockAlign !== 0
  ) {
    throw failure('ASSET_MEDIA_INVALID', 'Only bounded interleaved PCM WAV files are supported.');
  }
  const durationUs = Math.round((dataBytes / format.blockAlign / format.sampleRate) * 1_000_000);
  if (!Number.isSafeInteger(durationUs) || durationUs < 1) {
    throw failure('ASSET_MEDIA_INVALID', 'The selected WAV file has an invalid duration.');
  }
  return { mimeType: 'audio/wav', durationUs };
}

async function copyAndHashSource(
  sourcePath: string,
  temporaryPath: string,
  signal?: AbortSignal,
): Promise<{
  readonly sha256: string;
  readonly bytes: number;
  readonly descriptor: ImportedDescriptor;
  readonly kind: ImportedKind;
}> {
  const fileExtension = extname(sourcePath).toLowerCase();
  if (
    fileExtension !== '.wav' &&
    fileExtension !== '.png' &&
    fileExtension !== '.mp4' &&
    fileExtension !== '.cube'
  ) {
    throw failure(
      'ASSET_MEDIA_UNSUPPORTED',
      'Select PCM WAV audio, a supported PNG image, a playable H.264 MP4 video, or a valid 3D .cube LUT.',
    );
  }
  const kind: ImportedKind =
    fileExtension === '.wav'
      ? 'audio'
      : fileExtension === '.png'
        ? 'image'
        : fileExtension === '.mp4'
          ? 'video'
          : 'lut';
  const sizeLimit =
    kind === 'audio'
      ? MAX_IMPORT_BYTES
      : kind === 'image'
        ? MAX_PNG_INPUT_BYTES
        : kind === 'lut'
          ? MAX_CUBE_LUT_BYTES
          : MAX_VIDEO_IMPORT_BYTES;

  let source;
  let destination;
  try {
    source = await open(sourcePath, 'r');
  } catch (error) {
    if (isErrno(error, 'ENOENT') || isErrno(error, 'ENOTDIR'))
      throw failure('ASSET_NOT_FOUND', 'The selected media file could not be found.');
    throw failure('ASSET_IMPORT_FAILED', 'The selected media file could not be opened.');
  }
  try {
    const initial = (await source.stat({ bigint: true })) as BigFileStats & { isFile(): boolean };
    if (!initial.isFile()) throw failure('ASSET_MEDIA_INVALID', 'Select a regular media file.');
    if (initial.size < 1n || initial.size > BigInt(sizeLimit)) {
      throw failure(
        'ASSET_MEDIA_INVALID',
        'The selected media file is outside the supported size limit.',
      );
    }
    let initialRealPath: string;
    try {
      initialRealPath = await realpath(sourcePath);
    } catch {
      throw failure('ASSET_MEDIA_CHANGED', 'The selected media file changed during import.');
    }
    const audio = kind === 'audio' ? await readPcmWaveDescriptor(source, initial.size) : undefined;
    destination = await open(temporaryPath, 'wx');
    const hash = createHash('sha256');
    let bytes = 0;
    const stream = source.createReadStream({
      autoClose: false,
      highWaterMark: STREAM_CHUNK_BYTES,
      start: 0,
    });
    for await (const input of stream) {
      signal?.throwIfAborted();
      const chunk = Buffer.isBuffer(input) ? input : Buffer.from(input);
      bytes += chunk.byteLength;
      if (bytes > Number(initial.size) || bytes > sizeLimit) {
        throw failure('ASSET_MEDIA_CHANGED', 'The selected media file changed during import.');
      }
      hash.update(chunk);
      let offset = 0;
      while (offset < chunk.byteLength) {
        const { bytesWritten } = await destination.write(
          chunk,
          offset,
          chunk.byteLength - offset,
          null,
        );
        if (bytesWritten < 1) throw new Error('short write');
        offset += bytesWritten;
      }
    }
    await destination.sync();
    const [finalHandleInfo, finalPathInfo] = (await Promise.all([
      source.stat({ bigint: true }),
      stat(sourcePath, { bigint: true }),
    ])) as [BigFileStats, BigFileStats];
    if (
      bytes !== Number(initial.size) ||
      !sameFileVersion(initial, finalHandleInfo) ||
      !sameFileVersion(initial, finalPathInfo)
    ) {
      throw failure('ASSET_MEDIA_CHANGED', 'The selected media file changed during import.');
    }
    const sha256 = hash.digest('hex');
    let descriptor: ImportedDescriptor;
    if (audio !== undefined) descriptor = audio;
    else if (kind === 'image') descriptor = probePng(await readFile(temporaryPath));
    else if (kind === 'lut') {
      try {
        parseCubeLut(await readFile(temporaryPath));
      } catch {
        throw failure(
          'ASSET_MEDIA_INVALID',
          'The selected .cube file is not a valid 3D LUT (requires LUT_3D_SIZE and complete RGB triples).',
        );
      }
      descriptor = { mimeType: 'application/x-cube' };
    } else {
      const signature = Buffer.alloc(8);
      const signatureRead = await source.read(signature, 0, signature.length, 0);
      if (
        signatureRead.bytesRead !== signature.length ||
        signature.toString('ascii', 4, 8) !== 'ftyp'
      )
        throw failure('ASSET_MEDIA_INVALID', 'The selected MP4 file has an invalid signature.');
      descriptor = await probeH264Video(temporaryPath, signal);
      signal?.throwIfAborted();
      if ((await fileSha256(temporaryPath)) !== sha256)
        throw failure('ASSET_MEDIA_CHANGED', 'The staged MP4 changed during decoder validation.');
      // Same-size in-place rewrites can share an NTFS timestamp tick. Recheck
      // the pinned source, never a reopened path, before the final identity fence.
      const sourceHash = createHash('sha256');
      const block = Buffer.allocUnsafe(Math.min(bytes, STREAM_CHUNK_BYTES));
      for (let offset = 0; offset < bytes;) {
        signal?.throwIfAborted();
        const { bytesRead } = await source.read(
          block,
          0,
          Math.min(block.length, bytes - offset),
          offset,
        );
        if (!bytesRead)
          throw failure(
            'ASSET_MEDIA_CHANGED',
            'The selected MP4 contents changed during decoder validation.',
          );
        sourceHash.update(block.subarray(0, bytesRead));
        offset += bytesRead;
      }
      signal?.throwIfAborted();
      if (sourceHash.digest('hex') !== sha256)
        throw failure(
          'ASSET_MEDIA_CHANGED',
          'The selected MP4 contents changed during decoder validation.',
        );
      const [sourceHandleInfo, currentPathInfo, currentRealPath] = await Promise.all([
        source.stat({ bigint: true }).catch(() => undefined),
        stat(sourcePath, { bigint: true }).catch(() => undefined),
        realpath(sourcePath).catch(() => undefined),
      ]);
      if (
        sourceHandleInfo === undefined ||
        currentPathInfo === undefined ||
        currentRealPath !== initialRealPath ||
        !sameFileVersion(initial, sourceHandleInfo) ||
        !sameFileVersion(initial, currentPathInfo)
      )
        throw failure('ASSET_MEDIA_CHANGED', 'The selected media file changed during import.');
    }
    return { sha256, bytes, kind, descriptor };
  } catch (error) {
    if (signal?.aborted === true) throw signal.reason;
    if (error instanceof CommandFailure) throw error;
    if (error instanceof PngProbeError)
      throw failure(
        error.kind === 'invalid' ? 'ASSET_MEDIA_INVALID' : 'ASSET_MEDIA_UNSUPPORTED',
        error.message,
      );
    if (isErrno(error, 'ENOENT') || isErrno(error, 'ENOTDIR'))
      throw failure('ASSET_NOT_FOUND', 'The selected media file could not be found.');
    throw failure('ASSET_IMPORT_FAILED', 'The selected media file could not be imported.');
  } finally {
    await destination?.close().catch(() => undefined);
    await source.close().catch(() => undefined);
  }
}

async function probeH264Video(
  inputPath: string,
  signal?: AbortSignal,
): Promise<H264VideoDescriptor> {
  signal?.throwIfAborted();
  const runtime = resolveWindowsRenderRuntime(import.meta.url);
  if (runtime === undefined)
    throw failure(
      'ASSET_VIDEO_PROBE_UNAVAILABLE',
      'The bundled JOY Media MP4 decoder is unavailable.',
    );
  const requestPath = join(dirname(inputPath), 'request.json');
  try {
    await writeFile(
      requestPath,
      JSON.stringify({ version: 1, kind: 'probe-video', inputPath: resolve(inputPath) }),
      { flag: 'wx' },
    );
    const exit = await runHeadlessRenderer(runtime, requestPath, signal);
    signal?.throwIfAborted();
    const resultPath = join(dirname(inputPath), 'result.json');
    const resultStats = await stat(resultPath).catch(() => undefined);
    if (!resultStats?.isFile() || resultStats.size > MAX_PROBE_RESULT_BYTES)
      throw failure('ASSET_VIDEO_PROBE_FAILED', 'The bundled MP4 decoder returned no result.');
    let result: unknown;
    try {
      result = JSON.parse(await readFile(resultPath, 'utf8'));
    } catch {
      throw failure(
        'ASSET_VIDEO_PROBE_FAILED',
        'The bundled MP4 decoder returned an invalid result.',
      );
    }
    if (
      exit !== 0 ||
      !isRecord(result) ||
      result['version'] !== 1 ||
      result['kind'] !== 'probed-video' ||
      !isRecord(result['descriptor'])
    )
      throw failure(
        'ASSET_MEDIA_INVALID',
        'The selected MP4 is malformed, unsupported, or could not be fully decoded as H.264 video.',
      );
    const descriptor = result['descriptor'];
    if (
      descriptor['mimeType'] !== 'video/mp4' ||
      !Number.isSafeInteger(descriptor['durationUs']) ||
      (descriptor['durationUs'] as number) <= 0 ||
      (descriptor['durationUs'] as number) > MAX_VIDEO_IMPORT_DURATION_US ||
      !Number.isSafeInteger(descriptor['width']) ||
      !Number.isSafeInteger(descriptor['height']) ||
      (descriptor['width'] as number) <= 0 ||
      (descriptor['height'] as number) <= 0 ||
      (descriptor['width'] as number) > 8192 ||
      (descriptor['height'] as number) > 8192 ||
      (descriptor['width'] as number) * (descriptor['height'] as number) > MAX_VIDEO_IMPORT_PIXELS
    )
      throw failure(
        'ASSET_VIDEO_PROBE_FAILED',
        'The bundled MP4 decoder returned invalid metadata.',
      );
    return {
      mimeType: 'video/mp4',
      durationUs: descriptor['durationUs'] as number,
      width: descriptor['width'] as number,
      height: descriptor['height'] as number,
    };
  } catch (error) {
    if (error instanceof CommandFailure) throw error;
    if (signal?.aborted === true) throw signal.reason;
    if (isErrno(error, 'ENOENT'))
      throw failure(
        'ASSET_VIDEO_PROBE_UNAVAILABLE',
        'The bundled JOY Media MP4 decoder could not be started.',
      );
    throw failure('ASSET_VIDEO_PROBE_FAILED', 'The selected MP4 could not be checked safely.');
  }
}

async function fileSha256(filePath: string): Promise<string> {
  const file = await open(filePath, 'r');
  try {
    const hash = createHash('sha256');
    for await (const chunk of file.createReadStream({
      autoClose: false,
      highWaterMark: STREAM_CHUNK_BYTES,
    })) {
      hash.update(chunk);
    }
    return hash.digest('hex');
  } finally {
    await file.close().catch(() => undefined);
  }
}

function resolveNativeHead(databasePath: string, projectId: string): ProjectHead {
  try {
    const head = readSavedProjectHead(databasePath, projectId);
    if (head === undefined)
      throw failure('PROJECT_HEAD_NOT_FOUND', 'The native project was not found.');
    return head;
  } catch (error) {
    if (error instanceof CommandFailure) throw error;
    if (error instanceof InvalidProjectHeadInputError)
      throw usageFailure('The project ID must be an opaque native catalog ID.');
    throw failure('PROJECT_HEAD_UNREADABLE', 'The native project could not be read.');
  }
}

/** Lock writers while checking a no-op import's head so its receipt is current at return. */
function withCurrentProjectRevision<T>(
  databasePath: string,
  projectId: string,
  expectedRevision: string,
  operation: () => T,
): T {
  let database: DatabaseSync | undefined;
  let transactionStarted = false;
  try {
    database = new DatabaseSync(databasePath);
    database.exec('PRAGMA busy_timeout = 5000');
    database.exec('BEGIN IMMEDIATE');
    transactionStarted = true;
    const row = database
      .prepare('SELECT revision FROM project_heads WHERE project_id = ?')
      .get(projectId) as { readonly revision?: string } | undefined;
    const currentRevision = row?.revision ?? null;
    if (currentRevision !== expectedRevision) throw new StaleProjectHeadError(currentRevision);
    const result = operation();
    database.exec('COMMIT');
    transactionStarted = false;
    return result;
  } catch (error) {
    if (transactionStarted) database?.exec('ROLLBACK');
    if (error instanceof StaleProjectHeadError || error instanceof CommandFailure) throw error;
    throw failure('PROJECT_HEAD_UNREADABLE', 'The native project could not be rechecked.');
  } finally {
    database?.close();
  }
}

function readLibraryDirectory(databasePath: string): string {
  let database: DatabaseSync | undefined;
  try {
    database = new DatabaseSync(databasePath, { readOnly: true });
    database.exec('PRAGMA busy_timeout = 5000');
    const table = database
      .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'app_settings'")
      .get();
    if (table === undefined) return join(homedir(), 'joy-media-assets');
    const setting = database
      .prepare("SELECT value FROM app_settings WHERE key = 'asset_library_directory'")
      .get() as { readonly value?: string } | undefined;
    const selected = setting?.value?.trim();
    return selected ? resolve(selected) : join(homedir(), 'joy-media-assets');
  } catch {
    throw failure(
      'ASSET_LIBRARY_UNAVAILABLE',
      'The Desktop asset library settings could not be read.',
    );
  } finally {
    database?.close();
  }
}

function ensureLocalAssetSchema(database: DatabaseSync): void {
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
  if (!columns.some((column) => column.name === 'descriptor_json'))
    database.exec('ALTER TABLE local_assets ADD COLUMN descriptor_json TEXT');
  if (!columns.some((column) => column.name === 'internal'))
    database.exec('ALTER TABLE local_assets ADD COLUMN internal INTEGER NOT NULL DEFAULT 0');
}

function registerLocalAsset(
  databasePath: string,
  asset: AssetCatalogEntry,
  storedPath: string,
): { readonly existed: boolean } {
  const database = new DatabaseSync(databasePath);
  database.exec('PRAGMA busy_timeout = 5000');
  database.exec('BEGIN IMMEDIATE');
  try {
    ensureLocalAssetSchema(database);
    const existing = database
      .prepare(
        'SELECT asset_id, sha256, bytes, stored_path, internal FROM local_assets WHERE asset_id = ?',
      )
      .get(asset.id) as unknown as LocalAssetRow | undefined;
    if (existing !== undefined) {
      if (
        existing.sha256 !== asset.sha256 ||
        existing.bytes !== asset.bytes ||
        existing.internal === 1
      ) {
        throw failure(
          'ASSET_ID_CONFLICT',
          'This content ID is registered to different local media.',
        );
      }
      database
        .prepare(
          `UPDATE local_assets SET kind = ?, display_name = ?, stored_path = ?, descriptor_json = ?
           WHERE asset_id = ?`,
        )
        .run(asset.kind, asset.displayName, storedPath, JSON.stringify(asset.descriptor), asset.id);
      database.exec('COMMIT');
      return { existed: true };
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
        asset.sha256,
        asset.bytes,
        storedPath,
        new Date(asset.createdAt).toISOString(),
        JSON.stringify(asset.descriptor),
      );
    database.exec('COMMIT');
    return { existed: false };
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  } finally {
    database.close();
  }
}

function assetCatalogCounts(assets: readonly unknown[]) {
  const visible = assets.filter(
    (entry) =>
      typeof entry !== 'object' ||
      entry === null ||
      !('internal' in entry) ||
      entry.internal !== true,
  );
  return {
    total: visible.length,
    audio: visible.filter((entry) => isRecord(entry) && entry['kind'] === 'audio').length,
    image: visible.filter((entry) => isRecord(entry) && entry['kind'] === 'image').length,
    video: visible.filter((entry) => isRecord(entry) && entry['kind'] === 'video').length,
    lut: visible.filter((entry) => isRecord(entry) && entry['kind'] === 'lut').length,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function addToDesktopAssetLibrary(
  libraryDirectory: string,
  originalPath: string,
  asset: AssetCatalogEntry,
): Promise<void> {
  await mkdir(libraryDirectory, { recursive: true });
  const catalogPath = join(libraryDirectory, 'catalog.json');
  const lockPath = `${catalogPath}.lock`;
  const ownerToken = createAssetCatalogLockToken();
  let lockAcquired = false;
  let temporaryPath: string | undefined;
  let assetTemporaryPath: string | undefined;
  try {
    const acquired = await acquireAssetCatalogLock({
      lockPath,
      lockWaitMs: ASSET_CATALOG_LOCK_WAIT_MS,
      ownerToken,
      onAcquired: () => {
        lockAcquired = true;
      },
      writeOwnerToken: (handle, token) => handle.writeFile(token),
    });
    if (!acquired)
      throw failure('ASSET_LIBRARY_BUSY', 'The Desktop asset library is busy; retry the import.');
    let catalog: Record<string, unknown> & { assets: unknown[] };
    let previousCatalog: Buffer | undefined;
    try {
      previousCatalog = await readFile(catalogPath);
      const parsed: unknown = JSON.parse(previousCatalog.toString('utf8'));
      if (!isRecord(parsed) || !Array.isArray(parsed['assets']))
        throw failure(
          'ASSET_CATALOG_INVALID',
          'The Desktop asset catalog is malformed and was left unchanged.',
        );
      catalog = parsed as Record<string, unknown> & { assets: unknown[] };
    } catch (error) {
      if (error instanceof CommandFailure) throw error;
      if (!isErrno(error, 'ENOENT'))
        throw failure(
          'ASSET_CATALOG_INVALID',
          'The Desktop asset catalog could not be read and was left unchanged.',
        );
      catalog = { version: 1, assets: [] };
    }

    const matching = catalog.assets.filter((entry) => isRecord(entry) && entry['id'] === asset.id);
    if (
      matching.some(
        (entry) =>
          !isRecord(entry) || entry['sha256'] !== asset.sha256 || entry['bytes'] !== asset.bytes,
      )
    )
      throw failure(
        'ASSET_ID_CONFLICT',
        'This content ID is registered to different library media.',
      );
    if (matching.length > 1)
      throw failure(
        'ASSET_CATALOG_INVALID',
        'The Desktop asset catalog has duplicate content IDs.',
      );

    const folder = join(libraryDirectory, asset.kind);
    const relativePath = `${asset.kind}/${asset.id}`;
    const storedAsset = join(folder, asset.id);
    await mkdir(folder, { recursive: true });
    try {
      const existingHash = await fileSha256(storedAsset);
      if (existingHash !== asset.sha256)
        throw failure('ASSET_ORIGINAL_CORRUPT', 'A stored media file failed its checksum.');
    } catch (error) {
      if (error instanceof CommandFailure) throw error;
      if (!isErrno(error, 'ENOENT'))
        throw failure(
          'ASSET_LIBRARY_UNAVAILABLE',
          'The Desktop asset library file could not be checked.',
        );
      const stagedAssetPath = `${storedAsset}.${process.pid}.${randomUUID()}.tmp`;
      assetTemporaryPath = stagedAssetPath;
      await copyFile(originalPath, stagedAssetPath, constants.COPYFILE_EXCL);
      try {
        await rename(stagedAssetPath, storedAsset);
        assetTemporaryPath = undefined;
      } catch (error2) {
        if (!isErrno(error2, 'EEXIST') && !isErrno(error2, 'EPERM')) throw error2;
        const competingHash = await fileSha256(storedAsset).catch(() => undefined);
        if (competingHash !== asset.sha256) throw error2;
        await unlink(stagedAssetPath).catch(() => undefined);
        assetTemporaryPath = undefined;
      }
    }

    const existingEntry = matching[0];
    const entry: Record<string, unknown> = {
      ...(isRecord(existingEntry) ? existingEntry : {}),
      ...asset,
      tags:
        isRecord(existingEntry) && Array.isArray(existingEntry['tags'])
          ? existingEntry['tags']
          : asset.tags,
      createdAt:
        isRecord(existingEntry) && typeof existingEntry['createdAt'] === 'number'
          ? existingEntry['createdAt']
          : asset.createdAt,
      relativePath,
    };
    if (isRecord(entry)) {
      delete entry['internal'];
      delete entry['internalAssetIds'];
    }
    const assets =
      matching.length === 0
        ? [...catalog.assets, entry]
        : catalog.assets.map((candidate) =>
            isRecord(candidate) && candidate['id'] === asset.id ? entry : candidate,
          );
    const nextCatalog = { ...catalog, counts: assetCatalogCounts(assets), assets };
    if (previousCatalog !== undefined) {
      const backup = `${catalogPath}.joy-media-backup`;
      try {
        await copyFile(catalogPath, backup, constants.COPYFILE_EXCL);
      } catch (error) {
        if (!isErrno(error, 'EEXIST')) throw error;
      }
    }
    temporaryPath = `${catalogPath}.${process.pid}.${randomUUID()}.tmp`;
    const handle = await open(temporaryPath, 'wx');
    try {
      await handle.writeFile(JSON.stringify(nextCatalog, null, 2));
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporaryPath, catalogPath);
    temporaryPath = undefined;
  } catch (error) {
    if (error instanceof CommandFailure) throw error;
    throw failure('ASSET_LIBRARY_UNAVAILABLE', 'The Desktop asset library could not be updated.');
  } finally {
    if (temporaryPath !== undefined) await unlink(temporaryPath).catch(() => undefined);
    if (assetTemporaryPath !== undefined) await unlink(assetTemporaryPath).catch(() => undefined);
    if (lockAcquired) {
      const currentOwner = await readFile(lockPath, 'utf8').catch(() => undefined);
      if (currentOwner === ownerToken) await unlink(lockPath).catch(() => undefined);
    }
  }
}

function changedBundle(head: ProjectHead, asset: AssetRecordV1): ProjectHead['bundle'] {
  return {
    ...head.bundle,
    visual: {
      ...head.bundle.visual,
      assets: { ...head.bundle.visual.assets, [asset.id]: asset },
    },
  };
}

async function restoreNativeOriginal(
  databasePath: string,
  head: ProjectHead,
  asset: AssetRecordV1,
  staged: string,
): Promise<boolean> {
  const prior = resolveNativeProjectOriginal(databasePath, asset);
  if (prior.status !== 'ready' && prior.status !== 'missing')
    throw failure(
      'ASSET_ORIGINAL_UNAVAILABLE',
      'This saved asset has no usable native original binding.',
    );
  let previousFile: BigFileStats | undefined;
  if (prior.status === 'ready') {
    previousFile = statSync(prior.path, { bigint: true });
    if ((await fileSha256(prior.path)) !== asset.sha256)
      throw failure('ASSET_ORIGINAL_CORRUPT', 'The stored original failed its checksum.');
  }
  return withCurrentProjectRevision(databasePath, head.projectId, head.revision, () => {
    const current = resolveNativeProjectOriginal(databasePath, asset);
    if (current.status === 'ready') {
      const witness = statSync(current.path, { bigint: true });
      if (previousFile === undefined || !sameFileVersion(previousFile, witness))
        throw failure(
          'ASSET_RELINK_RETRY',
          'The original changed during restore. Inspect it and retry.',
        );
      return false;
    }
    if (current.status !== 'missing')
      throw failure('ASSET_ORIGINAL_UNAVAILABLE', 'The original binding changed before restore.');
    const directory = join(dirname(databasePath), 'media', 'originals');
    try {
      mkdirSync(directory, { recursive: true });
      linkSync(staged, join(directory, asset.sha256 + '.bin'));
    } catch (error) {
      if (isErrno(error, 'EEXIST'))
        throw failure(
          'ASSET_RELINK_RETRY',
          'An original appeared during restore. Inspect it and retry.',
        );
      throw failure('ASSET_IMPORT_FAILED', 'The matching original could not be restored.');
    }
    return true;
  });
}

async function importFolderMedia(
  folder: ProjectFolderHandle,
  projectId: string,
  source: string,
  targetAssetId: string | undefined,
  flags: CliFlags,
): Promise<number> {
  const first = await withProjectFolderOperation(folder, projectId, false, (db) =>
    readSavedProjectHeadFromDatabase(db, projectId),
  );
  if (!first.ok)
    throw failure('PROJECT_FOLDER_' + first.code.toUpperCase().replaceAll('-', '_'), first.message);
  const head = first.value;
  if (!head) throw failure('PROJECT_HEAD_NOT_FOUND', 'The saved project was not found.');
  if (flags.expectedRevision !== undefined && flags.expectedRevision !== head.revision)
    throw failure('PROJECT_HEAD_STALE', 'The project revision changed before the asset operation.');
  const directory = await mkdtemp(join(tmpdir(), 'joy-cli-folder-import-'));
  try {
    const path = resolve(source);
    const staged = join(
      directory,
      extname(path).toLowerCase() === '.mp4' ? 'input.mp4' : 'input.bin',
    );
    const copied = await copyAndHashSource(path, staged, flags.machine?.signal);
    const assetId = `joylib-${copied.sha256}`;
    const previous = head.bundle.visual.assets[assetId];
    if (targetAssetId !== undefined) {
      const intended = head.bundle.visual.assets[targetAssetId];
      if (
        targetAssetId !== assetId ||
        intended?.kind !== copied.kind ||
        intended.sha256 !== copied.sha256 ||
        intended.bytes !== copied.bytes
      )
        throw failure(
          'ASSET_RELINK_MISMATCH',
          'The selected file does not match the saved original.',
        );
    }
    if (
      previous &&
      (previous.kind !== copied.kind ||
        previous.sha256 !== copied.sha256 ||
        previous.bytes !== copied.bytes)
    )
      throw failure(
        'ASSET_ID_CONFLICT',
        'This project already has conflicting metadata for this content ID.',
      );
    const displayName = targetAssetId
      ? head.bundle.visual.assets[targetAssetId]!.displayName
      : basename(path).slice(0, 255) || 'Media file';
    const imported = await importProjectFolderAsset(folder, {
      id: assetId,
      kind: copied.kind,
      displayName,
      path: staged,
      expectedSha256: copied.sha256,
      expectedBytes: copied.bytes,
      ...(copied.kind === 'lut' ? { mimeType: 'application/x-cube' } : {}),
    });
    if (!imported.ok)
      throw failure(
        'PROJECT_FOLDER_' + imported.code.toUpperCase().replaceAll('-', '_'),
        imported.message,
      );
    const asset: AssetRecordV1 = {
      id: assetId,
      kind: copied.kind,
      displayName,
      sha256: copied.sha256,
      bytes: copied.bytes,
      descriptor: copied.descriptor,
    };
    const result = await withProjectFolderOperation(folder, projectId, true, (db) => {
      const store = new SqliteProjectHeadStore({ database: db });
      try {
        const current = store.readHead(projectId);
        if (!current || current.revision !== head.revision)
          throw new StaleProjectHeadError(current?.revision ?? null);
        if (targetAssetId || (previous && JSON.stringify(previous) === JSON.stringify(asset)))
          return { revision: head.revision, deduplicated: true };
        const operation = { projectId, baseRevision: head.revision, asset, policy: IMPORT_POLICY };
        const receipt = store.commitWithUndo({
          projectId,
          expectedRevision: head.revision,
          requestKey: flags.idempotencyKey ?? randomUUID(),
          policyDigest: IMPORT_POLICY,
          operationDigest: createHash('sha256').update(JSON.stringify(operation)).digest('hex'),
          bundle: changedBundle(head, asset),
        });
        return { revision: receipt.resultingRevision, deduplicated: false };
      } finally {
        store.close();
      }
    });
    if (!result.ok)
      throw failure(
        'PROJECT_FOLDER_' + result.code.toUpperCase().replaceAll('-', '_'),
        result.message,
      );
    const response = {
      version: 1,
      kind: targetAssetId ? 'asset-relinked' : 'asset-imported',
      projectId,
      assetId,
      mediaKind: copied.kind,
      displayName,
      sha256: copied.sha256,
      bytes: copied.bytes,
      descriptor: copied.descriptor,
      ...(copied.kind === 'lut' ? { lutReference: `asset:${assetId}:${copied.sha256}` } : {}),
      revision: result.value.revision,
      deduplicated: result.value.deduplicated,
    };
    if (flags.json) emitJson(response);
    else {
      logSuccess(`Imported ${displayName} into ${projectId} as ${assetId}.`);
      logStep('Saved revision', response.revision);
    }
    return 0;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function handleAssetsImport(args: string[], flags: CliFlags): Promise<number> {
  const json = flags.json;
  let staged: string | undefined;
  let stagedDirectory: string | undefined;
  try {
    const signal = flags.machine?.signal;
    signal?.throwIfAborted();
    const relink = args[0] === 'relink';
    const source = relink ? args[2] : args[1];
    const targetAssetId = relink ? args[1] : undefined;
    if (
      (!relink && args[0] !== 'import') ||
      args.length !== (relink ? 3 : 2) ||
      source === undefined ||
      (relink && (targetAssetId === undefined || !/^joylib-[a-f0-9]{64}$/u.test(targetAssetId))) ||
      flags.project === undefined ||
      flags.project.trim() === '' ||
      flags.library !== undefined ||
      flags.kind !== undefined
    ) {
      throw usageFailure(
        relink
          ? 'Usage: joy-media assets relink <content-id> <local.wav|local.png|local.mp4|local.cube> --project <catalog-id>.'
          : 'Usage: joy-media assets import <local.wav|local.png|local.mp4|local.cube> --project <catalog-id> [--sqlite-path <path>] [--json].',
      );
    }
    const projectId = flags.project.trim();
    const folder = await openLocatedFolder(
      folderProfile(flags.sqlitePath).catalogPath,
      projectId,
      'write',
    );
    if (folder) {
      try {
        return await importFolderMedia(folder, projectId, source, targetAssetId, flags);
      } finally {
        await folder.close();
      }
    }
    let databasePath: string;
    try {
      databasePath = await realpath(flags.sqlitePath ?? getDefaultSqlitePath({ provision: false }));
    } catch (error) {
      if (isErrno(error, 'ENOENT') || isErrno(error, 'ENOTDIR'))
        throw failure('PROJECT_HEAD_NOT_FOUND', 'The native project was not found.');
      throw failure('PROJECT_HEAD_UNREADABLE', 'The native project could not be read.');
    }
    const head = resolveNativeHead(databasePath, projectId);
    if (flags.expectedRevision !== undefined && flags.expectedRevision !== head.revision) {
      if (json)
        emitJson({
          type: 'error',
          code: 'PROJECT_HEAD_STALE',
          currentRevision: head.revision,
          message: 'The project revision changed before the asset operation.',
        });
      else logStep('Project revision changed', head.revision);
      return 1;
    }
    const intendedAsset =
      targetAssetId === undefined ? undefined : head.bundle.visual.assets[targetAssetId];
    if (relink && intendedAsset === undefined)
      throw failure('ASSET_NOT_FOUND', 'This content ID is not attached to the saved project.');
    const sourcePath = resolve(source);
    const userDataDirectory = dirname(databasePath);
    const originalDirectory = join(userDataDirectory, 'media', 'originals');
    stagedDirectory = await mkdtemp(join(userDataDirectory, 'asset-import-'));
    const temporaryPath = join(
      stagedDirectory,
      extname(sourcePath).toLowerCase() === '.mp4' ? 'input.mp4' : 'input.bin',
    );
    staged = temporaryPath;

    let copied: Awaited<ReturnType<typeof copyAndHashSource>>;
    try {
      copied = await copyAndHashSource(sourcePath, temporaryPath, signal);
      signal?.throwIfAborted();
    } catch (error) {
      await unlink(temporaryPath).catch(() => undefined);
      if (signal?.aborted === true) throw signal.reason;
      if (error instanceof CommandFailure) throw error;
      throw failure('ASSET_IMPORT_FAILED', 'The selected media file could not be imported.');
    }
    const assetId = `joylib-${copied.sha256}`;
    if (relink) {
      if (
        assetId !== targetAssetId ||
        intendedAsset?.kind !== copied.kind ||
        intendedAsset.sha256 !== copied.sha256 ||
        intendedAsset.bytes !== copied.bytes
      ) {
        throw failure(
          'ASSET_RELINK_MISMATCH',
          'The selected file does not match the saved original.',
        );
      }
      const restored = await restoreNativeOriginal(
        databasePath,
        head,
        intendedAsset,
        temporaryPath,
      );
      if (json)
        emitJson({
          version: 1,
          kind: 'asset-relinked',
          projectId,
          assetId,
          mediaKind: intendedAsset.kind,
          displayName: intendedAsset.displayName,
          sha256: copied.sha256,
          bytes: copied.bytes,
          descriptor: intendedAsset.descriptor,
          revision: head.revision,
          restored,
        });
      else
        logSuccess(
          restored ? 'Restored the verified native original.' : 'The original already matches.',
        );
      return 0;
    }
    const displayName = basename(sourcePath).slice(0, 255) || 'Media file';
    const createdAt = Date.now();
    const localEntry: AssetCatalogEntry = {
      id: assetId,
      projectId: '',
      kind: copied.kind,
      sha256: copied.sha256,
      bytes: copied.bytes,
      descriptor: copied.descriptor,
      tags: [],
      createdAt,
      cloudBacked: false,
      relativePath: `${copied.kind}/${assetId}`,
      displayName,
      sortName: displayName.toLowerCase(),
    };
    const projectAsset: AssetRecordV1 = {
      id: assetId,
      kind: copied.kind,
      displayName,
      sha256: copied.sha256,
      bytes: copied.bytes,
      descriptor: copied.descriptor,
    };
    const previousAsset = head.bundle.visual.assets[assetId];
    if (
      previousAsset !== undefined &&
      (previousAsset.sha256 !== copied.sha256 || previousAsset.bytes !== copied.bytes)
    ) {
      await unlink(temporaryPath).catch(() => undefined);
      throw failure(
        'ASSET_ID_CONFLICT',
        'This project already has conflicting metadata for this content ID.',
      );
    }
    const originalPath = join(originalDirectory, `${copied.sha256}.bin`);
    signal?.throwIfAborted();
    try {
      await mkdir(originalDirectory, { recursive: true });
    } catch {
      await unlink(temporaryPath).catch(() => undefined);
      throw failure('ASSET_IMPORT_FAILED', 'The Desktop media original could not be stored.');
    }
    try {
      const existingHash = await fileSha256(originalPath);
      signal?.throwIfAborted();
      if (existingHash !== copied.sha256)
        throw failure('ASSET_ORIGINAL_CORRUPT', 'A stored media file failed its checksum.');
      await unlink(temporaryPath).catch(() => undefined);
    } catch (error) {
      if (error instanceof CommandFailure) {
        await unlink(temporaryPath).catch(() => undefined);
        throw error;
      }
      if (!isErrno(error, 'ENOENT'))
        throw failure('ASSET_IMPORT_FAILED', 'The Desktop media original could not be checked.');
      signal?.throwIfAborted();
      try {
        await rename(temporaryPath, originalPath);
      } catch (renameError) {
        if (!isErrno(renameError, 'EEXIST') && !isErrno(renameError, 'EPERM'))
          throw failure('ASSET_IMPORT_FAILED', 'The Desktop media original could not be stored.');
        const competingHash = await fileSha256(originalPath).catch(() => undefined);
        if (competingHash !== copied.sha256)
          throw failure('ASSET_ORIGINAL_CORRUPT', 'A stored media file failed its checksum.');
        await unlink(temporaryPath).catch(() => undefined);
      }
    }

    const libraryDirectory = readLibraryDirectory(databasePath);
    signal?.throwIfAborted();
    const localRegistration = registerLocalAsset(databasePath, localEntry, originalPath);
    // The original and local registration are content-addressed. If the library stays locked,
    // they remain reusable by a later retry instead of being rewritten or globally cleaned up.
    await addToDesktopAssetLibrary(libraryDirectory, originalPath, localEntry);
    const assetChanged =
      previousAsset === undefined ||
      previousAsset.kind !== projectAsset.kind ||
      previousAsset.displayName !== projectAsset.displayName ||
      previousAsset.sha256 !== projectAsset.sha256 ||
      previousAsset.bytes !== projectAsset.bytes ||
      JSON.stringify(previousAsset.descriptor) !== JSON.stringify(projectAsset.descriptor);
    let receipt: ProjectHeadReceipt | undefined;
    if (assetChanged) {
      let store: SqliteProjectHeadStore | undefined;
      try {
        store = new SqliteProjectHeadStore(databasePath);
        const operation = {
          projectId,
          baseRevision: head.revision,
          asset: projectAsset,
          policy: IMPORT_POLICY,
        };
        receipt = store.commitWithUndo({
          projectId,
          expectedRevision: head.revision,
          requestKey: randomUUID(),
          policyDigest: IMPORT_POLICY,
          operationDigest: createHash('sha256').update(JSON.stringify(operation)).digest('hex'),
          bundle: changedBundle(head, projectAsset),
        });
      } catch (error) {
        if (error instanceof ProjectFolderLegacyAdmissionError) throw error;
        if (error instanceof StaleProjectHeadError)
          throw failure(
            'PROJECT_HEAD_STALE',
            'The project changed during media import; retry against the latest revision.',
          );
        if (error instanceof ProjectHeadRequestConflictError)
          throw failure('PROJECT_HEAD_CONFLICT', 'The native project rejected the media import.');
        if (error instanceof InvalidProjectHeadInputError)
          throw failure('PROJECT_HEAD_INVALID', 'The native project rejected the media metadata.');
        throw failure(
          'PROJECT_HEAD_SAVE_FAILED',
          'The media was stored but the project revision could not be saved.',
        );
      } finally {
        store?.close();
      }
    } else {
      try {
        withCurrentProjectRevision(databasePath, projectId, head.revision, () => undefined);
      } catch (error) {
        if (error instanceof StaleProjectHeadError)
          throw failure(
            'PROJECT_HEAD_STALE',
            'The project changed during media import; retry against the latest revision.',
          );
        throw error;
      }
    }
    const revision = receipt?.resultingRevision ?? head.revision;
    const result = {
      version: 1,
      kind: 'asset-imported',
      projectId,
      assetId,
      mediaKind: copied.kind,
      displayName,
      sha256: copied.sha256,
      bytes: copied.bytes,
      descriptor: copied.descriptor,
      ...(copied.kind === 'lut' ? { lutReference: `asset:${assetId}:${copied.sha256}` } : {}),
      revision,
      deduplicated: localRegistration.existed && !assetChanged,
    };
    if (json) emitJson(result);
    else {
      logSuccess(`Imported ${displayName} into ${projectId} as ${assetId}.`);
      logStep('Saved revision', revision);
    }
    return 0;
  } catch (error) {
    if (flags.machine?.signal.aborted === true) throw flags.machine.signal.reason;
    if (args[0] === 'relink' && error instanceof StaleProjectHeadError && json) {
      emitJson({ type: 'error', code: error.code, currentRevision: error.currentRevision });
      return 1;
    }
    return reportFailure(error, json, args[0] === 'relink' ? 'assets relink' : 'assets import');
  } finally {
    if (staged !== undefined) await unlink(staged).catch(() => undefined);
    if (stagedDirectory !== undefined)
      await rm(stagedDirectory, { recursive: true, force: true }).catch(() => undefined);
  }
}
