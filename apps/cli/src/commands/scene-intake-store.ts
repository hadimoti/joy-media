import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  normalize,
  parse,
  relative,
  resolve,
  sep,
} from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  applyScenePlacementToBundle,
  compileSceneImportAndPlace,
  compileScenePlaceExisting,
  compileScenePlacePreset,
  type CompiledScenePlacement,
  type ScenePlacementCameraSpec,
  type ScenePlacementLightingSpec,
  type ScenePresetId,
} from '@joy-media/commands';
import {
  PREPARED_EDIT_POLICY,
  type SqliteProjectHeadStore,
  StaleProjectHeadError,
  type ProjectHead,
} from '@joy-media/project-persistence/desktop';
import {
  buildBuiltinMitPresetGlb,
  generatePropWithScultaOrFallback,
} from '../scene-sidecar/sculta.js';
import {
  type GeometryNetworkIsolation,
  type GeometrySidecarTier,
} from '../scene-sidecar/discovery.js';
import { MAX_SCULTA_SOURCE_BYTES } from '../scene-sidecar/local-runner.js';
import {
  importGlbToSceneDocument,
  isBuiltinMitScenePresetId,
  type ExtractedGlbImageBlob,
  type GlbImportResult,
  type SceneClipPlaybackMode,
  type SceneClipTakeV1,
} from '@joy-media/project-schema';
import { CommandFailure } from '../utils/project-loader.js';

export const DEFAULT_MAX_GLB_INTAKE_BYTES = 128 * 1024 * 1024;
const TEMP_STAGE_SUFFIX = '.scene-stage.tmp';
const HEX_64_RE = /^[0-9a-f]{64}$/iu;
const URI_SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]{1,}:/u;

export interface ConfinedGlbReadResult {
  readonly canonicalPath: string;
  readonly bytes: Uint8Array;
  readonly sha256: string;
  readonly byteLength: number;
}

export interface StagedCasBlobsResult {
  readonly casDir: string;
  readonly stagedPaths: readonly string[];
  readonly folderTexturePaths: readonly string[];
}

export interface ScenePlacementOperationSpec {
  readonly kind: 'scene.importAndPlace' | 'scene.placeScene' | 'scene.placePreset';
  readonly glbPath?: string;
  readonly scultaSource?: string;
  readonly scultaInlineSource?: string;
  readonly presetFallback?: ScenePresetId | string;
  readonly expectedSha256?: string;
  readonly sceneId?: string;
  readonly presetId?: ScenePresetId | string;
  readonly compositionId?: string;
  readonly targetTrack: string;
  readonly startUs: number;
  readonly durationUs: number;
  readonly sourceInUs?: number;
  readonly camera?: ScenePlacementCameraSpec;
  readonly lighting?: ScenePlacementLightingSpec;
  readonly activeCameraNodeId?: string;
  readonly take?: SceneClipTakeV1;
  readonly playbackMode?: SceneClipPlaybackMode;
  readonly loopDurationUs?: number;
  readonly clipId?: string;
  readonly newTrackId?: string;
  readonly newTrackName?: string;
}

export interface ScenePlacementSidecarMetadata {
  readonly mode: 'generated' | 'preset-fallback';
  readonly substitutedPreset: string | null;
  readonly fallbackReason: string | null;
  readonly probesAttempted: number;
  readonly capabilityTier: GeometrySidecarTier;
  readonly networkIsolation: GeometryNetworkIsolation;
}

export interface SceneIntakeCommitReceipt {
  readonly schemaVersion: 1;
  readonly kind: 'scene-import-glb' | 'scene-place-preset' | 'scene-place';
  readonly operationKind: 'scene.importAndPlace' | 'scene.placePreset' | 'scene.placeScene';
  readonly projectId: string;
  readonly previousRevision: string;
  readonly revision: string;
  readonly receiptId: string;
  readonly sceneId: string;
  readonly clipId: string;
  readonly objectId: string;
  readonly trackId: string;
  readonly sourceSha256?: string;
  readonly mode?: 'generated' | 'preset-fallback';
  readonly substitutedPreset?: string | null;
  readonly fallbackReason?: string | null;
  readonly probesAttempted?: number;
  readonly capabilityTier?: GeometrySidecarTier;
  readonly networkIsolation?: GeometryNetworkIsolation;
  readonly losses: GlbImportResult['resourceReport'] | null;
  readonly replayed: boolean;
}

export class SceneRevisionConflictFailure extends Error {
  readonly code = 'REVISION_CONFLICT' as const;
  constructor(
    readonly expectedRevision: string,
    readonly actualRevision: string | null,
    message: string,
  ) {
    super(message);
    this.name = 'SceneRevisionConflictFailure';
  }
}

export class SceneIdempotencyConflictFailure extends Error {
  readonly code = 'IDEMPOTENCY_CONFLICT' as const;
  constructor(message: string) {
    super(message);
    this.name = 'SceneIdempotencyConflictFailure';
  }
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(',')}]`;
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec)
    .filter((k) => rec[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson(rec[k])}`).join(',')}}`;
}

function sha256Hex(value: Uint8Array | string): string {
  return typeof value === 'string'
    ? createHash('sha256').update(value, 'utf8').digest('hex')
    : createHash('sha256').update(value).digest('hex');
}

function isWindowsDrivePrefix(rawPath: string): boolean {
  return /^[A-Za-z]:[\\/]/u.test(rawPath);
}

function isInsideCanonicalRoot(candidatePath: string, canonicalRoot: string): boolean {
  const rel = relative(canonicalRoot, candidatePath);
  if (rel === '') return true;
  if (isAbsolute(rel)) return false;
  return rel.split(/[\\/]+/u)[0] !== '..';
}

function assertLexicallyConfinedFilePath(rawPath: string): void {
  if (rawPath.trim().length === 0 || rawPath.length > 4096) {
    throw new CommandFailure(
      'SCENE_PATH_UNSAFE',
      'GLB path must be a non-empty path <= 4096 characters.',
      2,
    );
  }
  if (rawPath.includes('\0') || /[\r\n]/u.test(rawPath)) {
    throw new CommandFailure(
      'SCENE_PATH_UNSAFE',
      'GLB path contains forbidden control characters.',
      2,
    );
  }
  if (
    rawPath.startsWith('\\\\') ||
    rawPath.startsWith('//') ||
    /^\\\\[?.][\\/]/u.test(rawPath) ||
    /^\/\/[?.]\//u.test(rawPath)
  ) {
    throw new CommandFailure('SCENE_PATH_UNSAFE', 'UNC and device paths are not permitted.', 2);
  }
  if (/^[A-Za-z]:(?![\\/])/u.test(rawPath)) {
    throw new CommandFailure('SCENE_PATH_UNSAFE', 'Drive-relative paths are not permitted.', 2);
  }
  if (URI_SCHEME_RE.test(rawPath) && !isWindowsDrivePrefix(rawPath)) {
    throw new CommandFailure(
      'SCENE_PATH_UNSAFE',
      'Remote URLs and URI schemes are not permitted for GLB intake.',
      2,
    );
  }
  const segments = rawPath.split(/[\\/]+/u);
  if (segments.some((segment) => segment === '..')) {
    throw new CommandFailure(
      'SCENE_PATH_UNSAFE',
      'Path traversal ("..") is not permitted in GLB paths.',
      2,
    );
  }
}

function assertNoSymlinksAlongPath(
  baseRoot: string,
  targetPath: string,
  notFoundCode = 'SCENE_GLB_NOT_FOUND',
  label = 'GLB',
): string {
  const canonicalRoot = realpathSync.native(baseRoot);
  const rel = relative(canonicalRoot, resolve(canonicalRoot, relative(baseRoot, targetPath)));
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new CommandFailure(
      'SCENE_PATH_CONFINEMENT_VIOLATION',
      `${label} path escapes allowed confinement root.`,
      2,
    );
  }
  const parts = rel === '' ? [] : rel.split(/[\\/]+/u).filter(Boolean);
  let cursor = canonicalRoot;
  for (const part of parts) {
    if (part === '.' || part === '..') {
      throw new CommandFailure(
        'SCENE_PATH_CONFINEMENT_VIOLATION',
        'Traversal segments are forbidden.',
        2,
      );
    }
    cursor = join(cursor, part);
    let st;
    try {
      st = lstatSync(cursor);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      throw new CommandFailure(
        code === 'ENOENT' ? notFoundCode : 'SCENE_PATH_UNSAFE',
        `${label} path could not be accessed (${code ?? 'IO'}).`,
        2,
      );
    }
    if (st.isSymbolicLink()) {
      throw new CommandFailure(
        'SCENE_PATH_UNSAFE',
        `Symlinks and junctions are not permitted along ${label} paths.`,
        2,
      );
    }
  }
  const realLeaf = realpathSync.native(cursor);
  if (!isInsideCanonicalRoot(realLeaf, canonicalRoot)) {
    throw new CommandFailure(
      'SCENE_PATH_CONFINEMENT_VIOLATION',
      `Resolved ${label} path escapes allowed root.`,
      2,
    );
  }
  return realLeaf;
}

function assertAncestorsNotSymlinks(
  resolvedPath: string,
  notFoundCode = 'SCENE_GLB_NOT_FOUND',
  label = 'GLB',
): string {
  const root = parse(resolvedPath).root;
  const rel = relative(root, resolvedPath);
  const parts = rel.split(/[\\/]+/u).filter(Boolean);
  let cursor = root;
  for (const part of parts) {
    cursor = join(cursor, part);
    let st;
    try {
      st = lstatSync(cursor);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      throw new CommandFailure(
        code === 'ENOENT' ? notFoundCode : 'SCENE_PATH_UNSAFE',
        `${label} path could not be accessed (${code ?? 'IO'}).`,
        2,
      );
    }
    if (st.isSymbolicLink()) {
      throw new CommandFailure(
        'SCENE_PATH_UNSAFE',
        `Symlinks and junctions are not permitted in ${label} intake.`,
        2,
      );
    }
  }
  return realpathSync.native(cursor);
}

interface ConfinedRegularFileReadResult {
  readonly canonicalPath: string;
  readonly bytes: Uint8Array;
  readonly sha256: string;
  readonly byteLength: number;
}

function readConfinedRegularFile(
  rawFilePath: string,
  options: {
    readonly allowedRoots?: readonly string[];
    readonly expectedSha256?: string;
    readonly maxBytes: number;
    readonly label: string;
    readonly notFoundCode: string;
    readonly invalidCode: string;
    readonly tooLargeCode: string;
  },
): ConfinedRegularFileReadResult {
  assertLexicallyConfinedFilePath(rawFilePath);
  const maxBytes = options.maxBytes;

  let expectedDigest: string | undefined;
  if (options.expectedSha256 !== undefined) {
    if (!HEX_64_RE.test(options.expectedSha256)) {
      throw new CommandFailure(
        'SCENE_GLB_DIGEST_INVALID',
        'expectedSha256 must be a 64-character hex digest.',
        2,
      );
    }
    expectedDigest = options.expectedSha256.toLowerCase();
  }

  let canonicalPath: string;
  if (options.allowedRoots !== undefined) {
    if (options.allowedRoots.length === 0) {
      throw new CommandFailure(
        'SCENE_PATH_CONFINEMENT_VIOLATION',
        'No allowed project roots are configured.',
        2,
      );
    }
    let matched: string | undefined;
    for (const root of options.allowedRoots) {
      const rootResolved = resolve(root);
      const rootStat = lstatSync(rootResolved, { throwIfNoEntry: false });
      if (rootStat === undefined || rootStat.isSymbolicLink()) continue;
      const canonicalRoot = realpathSync.native(rootResolved);
      const candidate = isAbsolute(rawFilePath)
        ? normalize(rawFilePath)
        : resolve(canonicalRoot, rawFilePath);
      if (isInsideCanonicalRoot(candidate, canonicalRoot)) {
        matched = assertNoSymlinksAlongPath(
          canonicalRoot,
          candidate,
          options.notFoundCode,
          options.label,
        );
        break;
      }
    }
    if (matched === undefined) {
      throw new CommandFailure(
        'SCENE_PATH_CONFINEMENT_VIOLATION',
        `${options.label} path escapes configured allowed project roots.`,
        2,
      );
    }
    canonicalPath = matched;
  } else {
    canonicalPath = assertAncestorsNotSymlinks(
      resolve(rawFilePath),
      options.notFoundCode,
      options.label,
    );
  }

  const preStat = lstatSync(canonicalPath);
  if (preStat.isSymbolicLink() || !preStat.isFile()) {
    throw new CommandFailure(
      options.invalidCode,
      `${options.label} input must be a regular non-symlink file.`,
      2,
    );
  }
  if (preStat.size <= 0 || preStat.size > maxBytes) {
    throw new CommandFailure(
      options.tooLargeCode,
      `${options.label} byte size (${preStat.size}) must be within 1..${maxBytes} bytes.`,
      2,
    );
  }

  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  const fd = openSync(canonicalPath, openFlags);
  let bytes: Uint8Array;
  try {
    const postStat = fstatSync(fd);
    if (
      !postStat.isFile() ||
      postStat.dev !== preStat.dev ||
      postStat.ino !== preStat.ino ||
      postStat.size !== preStat.size ||
      postStat.mtimeMs !== preStat.mtimeMs
    ) {
      throw new CommandFailure(
        'SCENE_PATH_UNSAFE',
        `${options.label} source changed or redirected while opening.`,
        2,
      );
    }
    const buf = Buffer.allocUnsafe(postStat.size);
    let offset = 0;
    while (offset < buf.length) {
      const read = readSync(fd, buf, offset, buf.length - offset, offset);
      if (read === 0) break;
      offset += read;
    }
    if (offset !== postStat.size) {
      throw new CommandFailure(
        options.invalidCode,
        `${options.label} read truncated before reaching expected file length.`,
        2,
      );
    }
    bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  } finally {
    closeSync(fd);
  }

  const sha256 = sha256Hex(bytes);
  if (expectedDigest !== undefined && sha256 !== expectedDigest) {
    throw new CommandFailure(
      'SCENE_GLB_DIGEST_MISMATCH',
      `GLB SHA-256 mismatch: expected ${expectedDigest}, got ${sha256}.`,
      2,
    );
  }

  return {
    canonicalPath,
    bytes,
    sha256,
    byteLength: bytes.byteLength,
  };
}

/**
 * Confined, symlink-safe GLB file reader executed strictly OUTSIDE any SQLite write transaction.
 */
export function readConfinedGlbFile(
  rawGlbPath: string,
  options: {
    readonly allowedRoots?: readonly string[];
    readonly expectedSha256?: string;
    readonly maxBytes?: number;
  } = {},
): ConfinedGlbReadResult {
  return readConfinedRegularFile(rawGlbPath, {
    ...(options.allowedRoots === undefined ? {} : { allowedRoots: options.allowedRoots }),
    ...(options.expectedSha256 === undefined ? {} : { expectedSha256: options.expectedSha256 }),
    maxBytes: options.maxBytes ?? DEFAULT_MAX_GLB_INTAKE_BYTES,
    label: 'GLB',
    notFoundCode: 'SCENE_GLB_NOT_FOUND',
    invalidCode: 'SCENE_GLB_INVALID',
    tooLargeCode: 'SCENE_GLB_TOO_LARGE',
  });
}

/**
 * Confined, symlink-safe UTF-8 text file reader executed strictly OUTSIDE any SQLite write transaction.
 */
export function readConfinedTextFile(
  rawTextPath: string,
  options: {
    readonly allowedRoots?: readonly string[];
    readonly maxBytes?: number;
  } = {},
): {
  readonly canonicalPath: string;
  readonly text: string;
  readonly sha256: string;
  readonly byteLength: number;
} {
  const res = readConfinedRegularFile(rawTextPath, {
    ...(options.allowedRoots === undefined ? {} : { allowedRoots: options.allowedRoots }),
    maxBytes: options.maxBytes ?? MAX_SCULTA_SOURCE_BYTES,
    label: 'Sculta source',
    notFoundCode: 'SCENE_SCULTA_SOURCE_NOT_FOUND',
    invalidCode: 'SIDECAR_INVALID_OUTPUT',
    tooLargeCode: 'SIDECAR_INVALID_OUTPUT',
  });
  const text = Buffer.from(res.bytes.buffer, res.bytes.byteOffset, res.bytes.byteLength).toString(
    'utf8',
  );
  return {
    canonicalPath: res.canonicalPath,
    text,
    sha256: res.sha256,
    byteLength: res.byteLength,
  };
}

function writeCasBlobAtomically(
  targetPath: string,
  bytes: Uint8Array,
  expectedSha256: string,
  tempPaths: string[],
): void {
  mkdirSync(dirname(targetPath), { recursive: true });
  if (existsSync(targetPath)) {
    const existingStat = lstatSync(targetPath);
    if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
      throw new CommandFailure(
        'SCENE_CAS_CORRUPT',
        `CAS path "${basename(targetPath)}" is unsafe or not a file.`,
      );
    }
    const existingHash = sha256Hex(new Uint8Array(readFileSync(targetPath)));
    if (existingHash !== expectedSha256) {
      throw new CommandFailure(
        'SCENE_CAS_CORRUPT',
        `Existing CAS blob "${basename(targetPath)}" failed checksum.`,
      );
    }
    return;
  }

  const tmpPath = `${targetPath}.${process.pid}.${randomUUID()}${TEMP_STAGE_SUFFIX}`;
  tempPaths.push(tmpPath);
  const fd = openSync(
    tmpPath,
    fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY,
    0o644,
  );
  try {
    writeFileSync(fd, bytes);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }

  try {
    linkSync(tmpPath, targetPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EXDEV' || code === 'EPERM') {
      try {
        renameSync(tmpPath, targetPath);
      } catch (renameErr) {
        if ((renameErr as NodeJS.ErrnoException).code !== 'EEXIST') throw renameErr;
      }
    } else if (code !== 'EEXIST') {
      throw error;
    }
    const existingStat = lstatSync(targetPath);
    if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
      throw new CommandFailure(
        'SCENE_CAS_CORRUPT',
        `CAS path "${basename(targetPath)}" is unsafe.`,
      );
    }
    const existingHash = sha256Hex(new Uint8Array(readFileSync(targetPath)));
    if (existingHash !== expectedSha256) {
      throw new CommandFailure(
        'SCENE_CAS_CORRUPT',
        `Existing CAS blob "${basename(targetPath)}" failed checksum.`,
      );
    }
  }
}

function cleanupTempFiles(tempPaths: readonly string[]): void {
  for (const tmp of tempPaths) {
    try {
      unlinkSync(tmp);
    } catch {
      // Best-effort cleanup of abandoned staging files only.
    }
  }
}

/**
 * Remove only abandoned temp staging files (`*.scene-stage.tmp`), leaving every
 * committed or undo-reachable CAS blob intact.
 */
export function sweepAbandonedSceneStagingTemps(storageRoot: string): number {
  const casDir = join(storageRoot, 'scene-cas');
  if (!existsSync(casDir)) return 0;
  let removed = 0;
  for (const entry of readdirSync(casDir, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith(TEMP_STAGE_SUFFIX)) {
      try {
        unlinkSync(join(casDir, entry.name));
        removed += 1;
      } catch {
        // Ignore locked/raced temp file.
      }
    }
  }
  return removed;
}

/**
 * Stage GLB extracted textures into content-addressed storage before committing the project head.
 */
export function stageSceneEmbeddedImagesToCas(
  storageRoot: string,
  embeddedImages: readonly ExtractedGlbImageBlob[],
  options: { readonly projectFolderRoot?: string; readonly injectAbortAfterStage?: boolean } = {},
): StagedCasBlobsResult {
  const casDir = join(storageRoot, 'scene-cas');
  mkdirSync(casDir, { recursive: true });
  sweepAbandonedSceneStagingTemps(storageRoot);

  const stagedPaths: string[] = [];
  const folderTexturePaths: string[] = [];
  const tempPaths: string[] = [];

  try {
    for (const img of embeddedImages) {
      const actualDigest = sha256Hex(img.bytes);
      if (actualDigest !== img.sha256) {
        throw new CommandFailure(
          'SCENE_CAS_DIGEST_MISMATCH',
          'Embedded GLB image digest verification failed.',
        );
      }
      const ext = img.mimeType === 'image/png' ? 'png' : 'jpg';
      const casPath = join(casDir, `${img.sha256}.${ext}`);
      writeCasBlobAtomically(casPath, img.bytes, img.sha256, tempPaths);
      stagedPaths.push(casPath);

      if (options.projectFolderRoot !== undefined) {
        const folderRel = img.relativePath.split('/').join(sep);
        const folderTarget = join(options.projectFolderRoot, folderRel);
        writeCasBlobAtomically(folderTarget, img.bytes, img.sha256, tempPaths);
        folderTexturePaths.push(folderTarget);
      }
    }
    if (options.injectAbortAfterStage) {
      throw new CommandFailure('SCENE_STAGING_ABORTED', 'Injected staging abort before commit.');
    }
    return { casDir, stagedPaths, folderTexturePaths };
  } finally {
    cleanupTempFiles(tempPaths);
  }
}

export function ensureSceneReceiptTables(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS mcp_operation_receipts (
      project_id TEXT NOT NULL,
      tool_name TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      request_digest TEXT NOT NULL,
      receipt_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (project_id, tool_name, idempotency_key)
    );
    CREATE TABLE IF NOT EXISTS mcp_undo_stack (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id TEXT NOT NULL,
      applied_revision TEXT NOT NULL,
      base_revision TEXT NOT NULL,
      base_bundle_json TEXT NOT NULL,
      undone INTEGER NOT NULL DEFAULT 0
    );
  `);
}

export function precheckScenePlacementReplayOrRevision(input: {
  readonly projectId: string;
  readonly headDb: DatabaseSync;
  readonly store: Pick<SqliteProjectHeadStore, 'readHead'>;
  readonly toolName: string;
  readonly idempotencyKey: string;
  readonly expectedRevision: string;
  readonly operation: ScenePlacementOperationSpec;
}):
  | { readonly kind: 'replay'; readonly receipt: SceneIntakeCommitReceipt }
  | { readonly kind: 'proceed'; readonly requestDigest: string } {
  const requestDigest = sha256Hex(
    stableJson({
      expectedRevision: input.expectedRevision,
      operation: input.operation,
    }),
  );

  const tableExists = input.headDb
    .prepare(
      `SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'mcp_operation_receipts'`,
    )
    .get() as { readonly ok: number } | undefined;

  if (tableExists !== undefined) {
    const existingRow = input.headDb
      .prepare(
        `SELECT request_digest, receipt_json FROM mcp_operation_receipts
         WHERE project_id = ? AND tool_name = ? AND idempotency_key = ?`,
      )
      .get(input.projectId, input.toolName, input.idempotencyKey) as
      { readonly request_digest: string; readonly receipt_json: string } | undefined;

    if (existingRow !== undefined) {
      if (existingRow.request_digest !== requestDigest) {
        throw new SceneIdempotencyConflictFailure(
          `idempotencyKey "${input.idempotencyKey}" was already used with different ${input.operation.kind} arguments or expectedSha256.`,
        );
      }
      const prior = JSON.parse(existingRow.receipt_json) as SceneIntakeCommitReceipt;
      return { kind: 'replay', receipt: { ...prior, replayed: true } };
    }
  }

  const head = input.store.readHead(input.projectId);
  if (head === undefined) {
    throw new CommandFailure('PROJECT_NOT_FOUND', `Project "${input.projectId}" was not found.`, 2);
  }
  if (head.revision !== input.expectedRevision) {
    throw new SceneRevisionConflictFailure(
      input.expectedRevision,
      head.revision,
      `Expected revision "${input.expectedRevision}", but current saved revision is "${head.revision}".`,
    );
  }

  return { kind: 'proceed', requestDigest };
}

export async function resolveScenePlacementIntakeOutsideTx(input: {
  readonly operation: ScenePlacementOperationSpec;
  readonly allowedGlbRoots?: readonly string[];
  readonly projectRoots?: readonly (string | undefined)[];
  readonly explicitScultaBin?: string;
  readonly remainingBudgetMs?: number;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<{
  readonly preloadedGlb?: { readonly bytes: Uint8Array; readonly sha256: string };
  readonly sidecarMetadata?: ScenePlacementSidecarMetadata;
}> {
  const op = input.operation;
  if (op.kind !== 'scene.importAndPlace') {
    return {};
  }

  if (op.presetFallback !== undefined && !isBuiltinMitScenePresetId(op.presetFallback)) {
    throw new CommandFailure(
      'SCENE_PRESET_INVALID',
      `Unknown built-in MIT preset fallback "${op.presetFallback}".`,
      2,
    );
  }

  if (op.scultaSource !== undefined && op.scultaInlineSource !== undefined) {
    throw new CommandFailure(
      'SCENE_SCULTA_CONFLICT',
      'Specify either scultaSource or scultaInlineSource, not both.',
      2,
    );
  }

  if (
    op.glbPath !== undefined &&
    (op.scultaSource !== undefined || op.scultaInlineSource !== undefined)
  ) {
    throw new CommandFailure(
      'SCENE_SOURCE_CONFLICT',
      'Specify either glbPath or scultaSource/scultaInlineSource, not both.',
      2,
    );
  }

  if (op.scultaSource !== undefined || op.scultaInlineSource !== undefined) {
    const sourceText =
      op.scultaInlineSource !== undefined
        ? op.scultaInlineSource
        : readConfinedTextFile(op.scultaSource!, {
            ...(input.allowedGlbRoots === undefined ? {} : { allowedRoots: input.allowedGlbRoots }),
            maxBytes: MAX_SCULTA_SOURCE_BYTES,
          }).text;

    const genRes = await generatePropWithScultaOrFallback({
      sourceText,
      ...(op.presetFallback === undefined ? {} : { presetFallback: op.presetFallback }),
      ...(input.explicitScultaBin === undefined ? {} : { explicitBin: input.explicitScultaBin }),
      ...(op.sceneId === undefined ? {} : { sceneId: op.sceneId }),
      ...(input.remainingBudgetMs === undefined
        ? {}
        : { remainingBudgetMs: input.remainingBudgetMs }),
      ...(input.env === undefined ? {} : { env: input.env }),
      ...(input.projectRoots === undefined ? {} : { projectRoots: input.projectRoots }),
    });

    if (!genRes.ok) {
      throw new CommandFailure(genRes.errorCode, genRes.error, 2);
    }

    if (
      op.expectedSha256 !== undefined &&
      genRes.mode === 'generated' &&
      genRes.sha256.toLowerCase() !== op.expectedSha256.toLowerCase()
    ) {
      throw new CommandFailure(
        'SCENE_GLB_DIGEST_MISMATCH',
        `GLB SHA-256 mismatch: expected ${op.expectedSha256.toLowerCase()}, got ${genRes.sha256}.`,
        2,
      );
    }

    return {
      preloadedGlb: { bytes: genRes.glbBytes, sha256: genRes.sha256 },
      sidecarMetadata: {
        mode: genRes.mode,
        substitutedPreset: genRes.substitutedPreset,
        fallbackReason: genRes.fallbackReason,
        probesAttempted: genRes.probesAttempted,
        capabilityTier: genRes.capabilityTier,
        networkIsolation: genRes.networkIsolation,
      },
    };
  }

  if (op.glbPath === undefined && op.presetFallback !== undefined) {
    if (!isBuiltinMitScenePresetId(op.presetFallback)) {
      throw new CommandFailure(
        'SCENE_PRESET_INVALID',
        `Unknown built-in MIT preset fallback "${op.presetFallback}".`,
        2,
      );
    }
    const built = buildBuiltinMitPresetGlb(op.presetFallback, {
      ...(op.sceneId === undefined ? {} : { sceneId: op.sceneId }),
    });
    return {
      preloadedGlb: { bytes: built.glbBytes, sha256: built.sha256 },
      sidecarMetadata: {
        mode: 'preset-fallback',
        substitutedPreset: op.presetFallback,
        fallbackReason: 'No GLB or sculta source provided; substituted built-in MIT preset.',
        probesAttempted: 0,
        capabilityTier: 'unavailable',
        networkIsolation: 'none',
      },
    };
  }

  if (op.glbPath !== undefined && op.presetFallback !== undefined) {
    try {
      const readRes = readConfinedGlbFile(op.glbPath, {
        ...(input.allowedGlbRoots === undefined ? {} : { allowedRoots: input.allowedGlbRoots }),
        ...(op.expectedSha256 === undefined ? {} : { expectedSha256: op.expectedSha256 }),
      });
      return {
        preloadedGlb: { bytes: readRes.bytes, sha256: readRes.sha256 },
      };
    } catch (error) {
      if (
        error instanceof CommandFailure &&
        error.code === 'SCENE_GLB_NOT_FOUND' &&
        isBuiltinMitScenePresetId(op.presetFallback)
      ) {
        const built = buildBuiltinMitPresetGlb(op.presetFallback, {
          ...(op.sceneId === undefined ? {} : { sceneId: op.sceneId }),
        });
        return {
          preloadedGlb: { bytes: built.glbBytes, sha256: built.sha256 },
          sidecarMetadata: {
            mode: 'preset-fallback',
            substitutedPreset: op.presetFallback,
            fallbackReason: error.message,
            probesAttempted: 0,
            capabilityTier: 'unavailable',
            networkIsolation: 'none',
          },
        };
      }
      throw error;
    }
  }

  return {};
}

export function executeScenePlacementWithIntakeStore(input: {
  readonly projectId: string;
  readonly store: SqliteProjectHeadStore;
  readonly headDb: DatabaseSync;
  readonly storageRoot: string;
  readonly projectFolderRoot?: string;
  readonly allowedGlbRoots?: readonly string[];
  readonly toolName: string;
  readonly idempotencyKey: string;
  readonly expectedRevision: string;
  readonly operation: ScenePlacementOperationSpec;
  readonly preloadedGlb?: { readonly bytes: Uint8Array; readonly sha256: string };
  readonly sidecarMetadata?: ScenePlacementSidecarMetadata;
  readonly requestDigestOverride?: string;
  readonly onBeforeCommit?: (context: { readonly compilation: CompiledScenePlacement }) => void;
}): SceneIntakeCommitReceipt {
  ensureSceneReceiptTables(input.headDb);

  const requestDigest =
    input.requestDigestOverride ??
    sha256Hex(
      stableJson({
        expectedRevision: input.expectedRevision,
        operation: input.operation,
      }),
    );

  // 1. Check durable idempotency receipt BEFORE touching any potentially moved/deleted intake file.
  const existingRow = input.headDb
    .prepare(
      `SELECT request_digest, receipt_json FROM mcp_operation_receipts
       WHERE project_id = ? AND tool_name = ? AND idempotency_key = ?`,
    )
    .get(input.projectId, input.toolName, input.idempotencyKey) as
    { readonly request_digest: string; readonly receipt_json: string } | undefined;

  if (existingRow !== undefined) {
    if (existingRow.request_digest !== requestDigest) {
      throw new SceneIdempotencyConflictFailure(
        `idempotencyKey "${input.idempotencyKey}" was already used with different ${input.operation.kind} arguments or expectedSha256.`,
      );
    }
    const prior = JSON.parse(existingRow.receipt_json) as SceneIntakeCommitReceipt;
    return { ...prior, replayed: true };
  }

  // 2. Read current project head and check CAS revision before doing heavy decode work.
  const head: ProjectHead | undefined = input.store.readHead(input.projectId);
  if (head === undefined) {
    throw new CommandFailure('PROJECT_NOT_FOUND', `Project "${input.projectId}" was not found.`, 2);
  }
  if (head.revision !== input.expectedRevision) {
    throw new SceneRevisionConflictFailure(
      input.expectedRevision,
      head.revision,
      `Expected revision "${input.expectedRevision}", but current saved revision is "${head.revision}".`,
    );
  }

  // 3. Perform GLB intake + decoding + placement compilation + CAS staging OUTSIDE SQLite write TX.
  const op = input.operation;
  let importedGlb: GlbImportResult | undefined;
  let sourceSha256: string | undefined;

  const commonArgs = {
    timeline: head.bundle.timeline,
    project: head.bundle.visual,
    ...(op.compositionId === undefined ? {} : { compositionId: op.compositionId }),
    targetTrack: op.targetTrack,
    startUs: op.startUs,
    durationUs: op.durationUs,
    ...(op.sourceInUs === undefined ? {} : { sourceInUs: op.sourceInUs }),
    ...(op.camera === undefined ? {} : { camera: op.camera }),
    ...(op.lighting === undefined ? {} : { lighting: op.lighting }),
    ...(op.take === undefined ? {} : { take: op.take }),
    ...(op.playbackMode === undefined ? {} : { playbackMode: op.playbackMode }),
    ...(op.loopDurationUs === undefined ? {} : { loopDurationUs: op.loopDurationUs }),
    ...(op.clipId === undefined ? {} : { clipId: op.clipId }),
    ...(op.newTrackId === undefined ? {} : { newTrackId: op.newTrackId }),
    ...(op.newTrackName === undefined ? {} : { newTrackName: op.newTrackName }),
  };

  let compilation: CompiledScenePlacement;
  if (op.kind === 'scene.importAndPlace') {
    let intakeBytes: Uint8Array;
    if (input.preloadedGlb !== undefined) {
      intakeBytes = input.preloadedGlb.bytes;
      sourceSha256 = input.preloadedGlb.sha256;
    } else {
      if (op.glbPath === undefined) {
        throw new CommandFailure(
          'SCENE_GLB_REQUIRED',
          'glbPath is required for scene.importAndPlace.',
          2,
        );
      }
      const readRes = readConfinedGlbFile(op.glbPath, {
        ...(input.allowedGlbRoots === undefined ? {} : { allowedRoots: input.allowedGlbRoots }),
        ...(op.expectedSha256 === undefined ? {} : { expectedSha256: op.expectedSha256 }),
      });
      intakeBytes = readRes.bytes;
      sourceSha256 = readRes.sha256;
    }
    importedGlb = importGlbToSceneDocument(intakeBytes, {
      ...(op.sceneId === undefined ? {} : { sceneId: op.sceneId }),
      // Stage once inside compileSceneImportAndPlace so cameras/lights are never duplicated.
      staging: { camera: 'imported', lighting: 'none' },
    });
    compilation = compileSceneImportAndPlace({
      ...commonArgs,
      imported: importedGlb,
      ...(op.sceneId === undefined ? {} : { sceneId: op.sceneId }),
    });
    if (importedGlb.embeddedImages.length > 0) {
      stageSceneEmbeddedImagesToCas(input.storageRoot, importedGlb.embeddedImages, {
        ...(input.projectFolderRoot === undefined
          ? {}
          : { projectFolderRoot: input.projectFolderRoot }),
      });
    } else {
      sweepAbandonedSceneStagingTemps(input.storageRoot);
    }
  } else if (op.kind === 'scene.placeScene') {
    if (op.sceneId === undefined) {
      throw new CommandFailure('SCENE_ID_REQUIRED', 'sceneId is required for scene.placeScene.', 2);
    }
    compilation = compileScenePlaceExisting({
      ...commonArgs,
      sceneId: op.sceneId,
      ...(op.activeCameraNodeId === undefined ? {} : { activeCameraNodeId: op.activeCameraNodeId }),
    });
  } else {
    if (op.presetId === undefined) {
      throw new CommandFailure(
        'SCENE_PRESET_REQUIRED',
        'presetId is required for scene.placePreset.',
        2,
      );
    }
    compilation = compileScenePlacePreset({
      ...commonArgs,
      presetId: op.presetId,
      ...(op.sceneId === undefined ? {} : { sceneId: op.sceneId }),
    });
  }

  const nextBundle = applyScenePlacementToBundle(head.bundle, compilation);
  const baseBundleJson = JSON.stringify(head.bundle);
  const operationDigest = sha256Hex(stableJson(op));

  input.onBeforeCommit?.({ compilation });

  // 4. Commit atomically with SQLite CAS check (`expectedRevision`), undo snapshot, and receipt.
  let receiptOut: SceneIntakeCommitReceipt | undefined;
  try {
    const committed = input.store.commitWithUndo(
      {
        projectId: input.projectId,
        requestKey: `${input.toolName}:${input.idempotencyKey}`,
        expectedRevision: input.expectedRevision,
        bundle: nextBundle,
        policyDigest: PREPARED_EDIT_POLICY,
        operationDigest,
      },
      undefined,
      undefined,
      (txDb) => {
        const row = txDb
          .prepare('SELECT revision FROM project_heads WHERE project_id = ?')
          .get(input.projectId) as { readonly revision: string } | undefined;
        const resultingRevision = row?.revision ?? '';
        const receiptKind =
          op.kind === 'scene.importAndPlace'
            ? 'scene-import-glb'
            : op.kind === 'scene.placePreset'
              ? 'scene-place-preset'
              : 'scene-place';
        const sidecarFields =
          input.sidecarMetadata === undefined
            ? {}
            : {
                mode: input.sidecarMetadata.mode,
                substitutedPreset: input.sidecarMetadata.substitutedPreset,
                fallbackReason: input.sidecarMetadata.fallbackReason,
                probesAttempted: input.sidecarMetadata.probesAttempted,
                capabilityTier: input.sidecarMetadata.capabilityTier,
                networkIsolation: input.sidecarMetadata.networkIsolation,
              };
        const receipt: SceneIntakeCommitReceipt = {
          schemaVersion: 1,
          kind: receiptKind,
          operationKind: op.kind,
          projectId: input.projectId,
          previousRevision: input.expectedRevision,
          revision: resultingRevision,
          receiptId: `rcpt-${resultingRevision}`,
          sceneId: compilation.sceneId,
          clipId: compilation.clipId,
          objectId: compilation.objectId,
          trackId: compilation.trackId,
          ...(sourceSha256 === undefined ? {} : { sourceSha256 }),
          ...sidecarFields,
          losses: importedGlb === undefined ? null : importedGlb.resourceReport,
          replayed: false,
        };
        receiptOut = receipt;
        txDb
          .prepare(
            `INSERT INTO mcp_undo_stack
             (project_id, applied_revision, base_revision, base_bundle_json, undone)
             VALUES (?, ?, ?, ?, 0)`,
          )
          .run(input.projectId, resultingRevision, head.revision, baseBundleJson);
        txDb
          .prepare(
            `INSERT INTO mcp_operation_receipts
             (project_id, tool_name, idempotency_key, request_digest, receipt_json, created_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(
            input.projectId,
            input.toolName,
            input.idempotencyKey,
            requestDigest,
            JSON.stringify(receipt),
            Date.now(),
          );
      },
    );

    if (receiptOut !== undefined) return receiptOut;
    const sidecarFieldsFallback =
      input.sidecarMetadata === undefined
        ? {}
        : {
            mode: input.sidecarMetadata.mode,
            substitutedPreset: input.sidecarMetadata.substitutedPreset,
            fallbackReason: input.sidecarMetadata.fallbackReason,
            probesAttempted: input.sidecarMetadata.probesAttempted,
            capabilityTier: input.sidecarMetadata.capabilityTier,
            networkIsolation: input.sidecarMetadata.networkIsolation,
          };
    return {
      schemaVersion: 1,
      kind:
        op.kind === 'scene.importAndPlace'
          ? 'scene-import-glb'
          : op.kind === 'scene.placePreset'
            ? 'scene-place-preset'
            : 'scene-place',
      operationKind: op.kind,
      projectId: input.projectId,
      previousRevision: committed.baseRevision ?? input.expectedRevision,
      revision: committed.resultingRevision,
      receiptId: `rcpt-${committed.resultingRevision}`,
      sceneId: compilation.sceneId,
      clipId: compilation.clipId,
      objectId: compilation.objectId,
      trackId: compilation.trackId,
      ...(sourceSha256 === undefined ? {} : { sourceSha256 }),
      ...sidecarFieldsFallback,
      losses: importedGlb === undefined ? null : importedGlb.resourceReport,
      replayed: false,
    };
  } catch (error) {
    if (error instanceof StaleProjectHeadError) {
      const actualRevision = input.store.readHead(input.projectId)?.revision ?? null;
      throw new SceneRevisionConflictFailure(
        input.expectedRevision,
        actualRevision,
        `Concurrent edit conflict: expected "${input.expectedRevision}", actual is "${actualRevision}".`,
      );
    }
    throw error;
  }
}
