import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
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
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import {
  buildTimelineCompact,
  createJoyMcpServer,
  JOY_MCP_ERROR_CODES,
  JOY_MCP_HOST_VERSION,
  JOY_MCP_MAX_MESSAGE_BYTES,
  JOY_MCP_OPERATION_KINDS,
  JoyMcpError,
  scrubMcpSecrets,
  validateConfinedPathSyntax,
  type CompactGroundingBudgetTier,
  type JoyMcpEditBatchItemReceipt,
  type JoyMcpEditReceipt,
  type JoyMcpGeometrySidecarCapability,
  type JoyMcpHostAdapter,
  type JoyMcpJobCancelReceipt,
  type JoyMcpOperation,
  type JoyMcpProjectInspection,
  type JoyMcpProjectQuery,
  type JoyMcpProjectSnapshot,
  type JoyMcpRenderReceipt,
  type JoyMcpSceneWriteHtmlInput,
  type JoyMcpSceneWriteHtmlResult,
  type JoyMcpStockProviderId,
  type JoyMcpStockProviderStatus,
  type JoyMcpTargetKind,
  type JoyMcpTargetsDiscoveryResult,
  type JoyMcpUndoReceipt,
} from '@joy-media/agent-tools';
import { ScenePlacementError } from '@joy-media/commands';
import type { ProjectDocumentBundle } from '@joy-media/project-persistence';
import {
  openProjectFolder,
  openProjectFolderDiscover,
  PREPARED_EDIT_POLICY,
  ProjectHeadRequestConflictError,
  readSavedProjectHeadFromDatabase,
  SqliteProjectHeadStore,
  StaleProjectHeadError,
  type ProjectFolderHandle,
  type ProjectHead,
} from '@joy-media/project-persistence/desktop';
import { STOCK_DOWNLOAD_ERROR } from '@joy-media/project-persistence/stock-errors';
import {
  downloadStockAssetToLibrary,
  listStockProvidersStatus,
  parseStockAssetId,
  searchStockAssets,
  toPublicStockAssetItem,
  toSafeStockErrorMessage,
} from '@joy-media/project-persistence/stock-providers';
import {
  CONTENT_FONT_CATALOG,
  normalizeUniversalTimeline,
  type AgentHtmlSceneRecordV1,
  type JsonValue,
  type JoyProjectV1,
} from '@joy-media/project-schema';
import { resolveAssetLibraryDirectory } from '../commands/assets-cmd.js';
import { compileMcpEditorOperation, precheckStockPlacementRequest } from '../commands/edit-cmd.js';
import {
  buildStockProjectUpdateBundle,
  stageStockAssetInFolder,
  stageStockAssetInSqliteStorage,
  upsertNativeLocalAssetRow,
} from '../commands/stock-project-import.js';
import {
  deliverOrStatusFilmJob,
  FilmRenderCommandError,
  runWorkprintRender,
  submitMasterRenderJob,
  WORKPRINT_IN_APP_STAGE_LIMIT_MS,
} from '../commands/film-render.js';
import {
  executeScenePlacementWithIntakeStore,
  precheckScenePlacementReplayOrRevision,
  resolveScenePlacementIntakeOutsideTx,
  SceneIdempotencyConflictFailure,
  SceneRevisionConflictFailure,
  type SceneIntakeCommitReceipt,
  type ScenePlacementOperationSpec,
} from '../commands/scene-intake-store.js';
import {
  discoverGeometrySidecar,
  toMcpGeometrySidecarCapability,
} from '../scene-sidecar/discovery.js';
import { getDefaultSqlitePath } from '../utils/config.js';
import { listFolderLocations, locateFolderProject } from '../utils/project-folder-route.js';
import { projectInspectClipsAndObjects } from '../utils/project-inspect-projection.js';
import { CommandFailure } from '../utils/project-loader.js';
import {
  DEFAULT_SQLITE_BUSY_TIMEOUT_MS,
  ensureWalJournalModeIfNeeded,
  isSqliteBusyError,
  runWithSqliteBusyRetrySync,
} from '../utils/sqlite-busy-retry.js';
import {
  controlStrataVram,
  createCliWanGpMcpClient,
  downloadVerifiedWanGpFile,
  extractWanGpFinalMediaIds,
  extractWanGpJobProgress,
  MAX_GENERATED_IMAGE_BYTES,
  MAX_GENERATED_VIDEO_BYTES,
  probeStrataServer,
  probeWanGpServer,
  readCliLocalBridgesConfig,
  type BridgeFetch,
} from '../commands/bridges-cmd.js';
import {
  resolveSafeOutputPath,
  runGenerateWorkflow,
  suggestGeneratedExtension,
} from '../commands/generate-cmd.js';
import { HeadlessRenderError, renderSavedProjectArtifact } from './headless-project-render.js';

export interface JoyStdioMcpHostOptions {
  readonly sqlitePath?: string | undefined;
  readonly allowedProjectRoots?: readonly string[] | undefined;
  readonly allowedOutputRoots?: readonly string[] | undefined;
  readonly hostVersion?: string | undefined;
  readonly bridgeConfigPath?: string | undefined;
  readonly bridgeFetch?: BridgeFetch | undefined;
}

interface ActiveRenderJob {
  readonly jobId: string;
  readonly projectId: string;
  readonly outputPath: string;
  readonly controller: AbortController;
  readonly completionPromise: Promise<void>;
  readonly isFilmJob?: boolean;
  status: 'running' | 'completed' | 'canceled' | 'failed';
}

interface TrackedGenerationJob {
  readonly jobId: string;
  readonly kind: 'video' | 'image';
  readonly plannedOutputPath?: string | undefined;
  readonly strataRestoreAction?: 'load' | 'vram-restore' | undefined;
  readonly createdAt: number;
}

const MAX_TRACKED_GENERATION_JOBS = 128;

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(',')}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((k) => record[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson(record[k])}`).join(',')}}`;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export const JOY_MCP_MAX_UNDO_DEPTH = 32;

function pruneMcpUndoStack(txDb: DatabaseSync, projectId: string): void {
  txDb
    .prepare(
      `DELETE FROM mcp_undo_stack
       WHERE project_id = ? AND undone = 1`,
    )
    .run(projectId);
  txDb
    .prepare(
      `DELETE FROM mcp_undo_stack
       WHERE project_id = ?
         AND undone = 0
         AND seq NOT IN (
           SELECT seq FROM mcp_undo_stack
           WHERE project_id = ? AND undone = 0
           ORDER BY seq DESC
           LIMIT ?
         )`,
    )
    .run(projectId, projectId, JOY_MCP_MAX_UNDO_DEPTH);
}

function computeContiguousMcpUndoDepth(
  txDb: DatabaseSync,
  projectId: string,
  headRevision: string,
): number {
  const rows = txDb
    .prepare(
      `SELECT applied_revision, base_revision FROM mcp_undo_stack
       WHERE project_id = ? AND undone = 0
       ORDER BY seq DESC
       LIMIT ?`,
    )
    .all(projectId, JOY_MCP_MAX_UNDO_DEPTH) as Array<{
    readonly applied_revision: string;
    readonly base_revision: string;
  }>;
  let cursor = headRevision;
  let depth = 0;
  for (const row of rows) {
    if (row.applied_revision !== cursor) break;
    depth += 1;
    cursor = row.base_revision;
  }
  return depth;
}

function readMcpOperationReplay<T extends { readonly replayed?: boolean }>(
  db: DatabaseSync,
  projectId: string,
  toolName: 'joy_edit' | 'joy_undo' | 'joy_scene_write_html',
  idempotencyKey: string,
  requestDigest: string,
  contextLabel: string,
): T | undefined {
  const tableExists = db
    .prepare(
      `SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'mcp_operation_receipts'`,
    )
    .get() as { readonly ok: number } | undefined;
  if (tableExists === undefined) return undefined;
  const existingRow = db
    .prepare(
      `SELECT request_digest, receipt_json FROM mcp_operation_receipts
       WHERE project_id = ? AND tool_name = ? AND idempotency_key = ?`,
    )
    .get(projectId, toolName, idempotencyKey) as
    { readonly request_digest: string; readonly receipt_json: string } | undefined;
  if (existingRow === undefined) return undefined;
  if (existingRow.request_digest !== requestDigest) {
    throw new JoyMcpError(
      JOY_MCP_ERROR_CODES.IDEMPOTENCY_CONFLICT,
      `idempotencyKey "${idempotencyKey}" was already used with different ${contextLabel} arguments.`,
      'tool',
      -32002,
    );
  }
  const prior = JSON.parse(existingRow.receipt_json) as T;
  return { ...prior, replayed: true };
}

function checkProjectHead(
  head: ProjectHead | undefined,
  projectId: string,
  expectedRevision: string,
): ProjectHead {
  if (head === undefined) {
    throw new JoyMcpError(
      JOY_MCP_ERROR_CODES.PROJECT_NOT_FOUND,
      `Project "${projectId}" was not found.`,
      'tool',
      -32002,
    );
  }
  if (head.revision !== expectedRevision) {
    throw new JoyMcpError(
      JOY_MCP_ERROR_CODES.REVISION_CONFLICT,
      `Expected revision "${expectedRevision}", but current saved revision is "${head.revision}".`,
      'tool',
      -32002,
      { expectedRevision, actualRevision: head.revision },
    );
  }
  return head;
}

function collectBundleEntityIds(bundle: ProjectDocumentBundle): {
  readonly trackIds: Set<string>;
  readonly clipIds: Set<string>;
  readonly objectIds: Set<string>;
} {
  const trackIds = new Set<string>();
  const clipIds = new Set<string>();
  const tlComp = bundle.timeline.compositions[bundle.timeline.rootCompositionId];
  const rootComp = bundle.visual.compositions[bundle.visual.rootCompositionId];
  for (const track of tlComp?.tracks ?? rootComp?.tracks ?? []) {
    trackIds.add(track.id);
    for (const clip of track.clips) {
      clipIds.add(clip.id);
    }
  }
  const objectIds = new Set<string>(Object.keys(bundle.visual.visualObjects));
  return { trackIds, clipIds, objectIds };
}

function summarizeBatchItemReceipt(
  index: number,
  operation: JoyMcpOperation,
  beforeBundle: ProjectDocumentBundle,
  afterBundle: ProjectDocumentBundle,
): JoyMcpEditBatchItemReceipt {
  const before = collectBundleEntityIds(beforeBundle);
  const after = collectBundleEntityIds(afterBundle);
  const addedTrackIds = [...after.trackIds].filter((id) => !before.trackIds.has(id));
  const addedClipIds = [...after.clipIds].filter((id) => !before.clipIds.has(id));
  const addedObjectIds = [...after.objectIds].filter((id) => !before.objectIds.has(id));
  const opRecord = operation as unknown as Record<string, unknown>;
  const trackId =
    addedTrackIds.length === 1
      ? addedTrackIds[0]
      : typeof opRecord.trackId === 'string'
        ? opRecord.trackId
        : undefined;
  const clipId =
    addedClipIds.length === 1
      ? addedClipIds[0]
      : typeof opRecord.clipId === 'string'
        ? opRecord.clipId
        : undefined;
  const objectId =
    addedObjectIds.length === 1
      ? addedObjectIds[0]
      : typeof opRecord.objectId === 'string'
        ? opRecord.objectId
        : undefined;
  return {
    index,
    operationKind: operation.kind,
    ...(trackId === undefined ? {} : { trackId }),
    ...(clipId === undefined ? {} : { clipId }),
    ...(objectId === undefined ? {} : { objectId }),
  };
}

function commitMcpEditTransaction(params: {
  readonly headDb: DatabaseSync;
  readonly store: SqliteProjectHeadStore;
  readonly projectId: string;
  readonly head: ProjectHead;
  readonly expectedRevision: string;
  readonly idempotencyKey: string;
  readonly requestDigest: string;
  readonly operationKind: string;
  readonly operationDigest: string;
  readonly bundle: ProjectDocumentBundle;
  readonly extraReceiptFields?: Omit<
    Partial<JoyMcpEditReceipt>,
    'projectId' | 'previousRevision' | 'revision' | 'receiptId' | 'operationKind' | 'replayed'
  >;
  readonly beforeReceiptInsert?: (txDb: DatabaseSync) => void;
}): JoyMcpEditReceipt {
  const baseBundleJson = JSON.stringify(params.head.bundle);
  const attribution: { disposition?: 'new' | 'replay' } = {};
  let receiptOut: JoyMcpEditReceipt | undefined;
  const readReplay = () =>
    readMcpOperationReplay<JoyMcpEditReceipt>(
      params.headDb,
      params.projectId,
      'joy_edit',
      params.idempotencyKey,
      params.requestDigest,
      'joy_edit',
    );
  try {
    params.store.commitWithUndo(
      {
        projectId: params.projectId,
        requestKey: `mcp-edit:${params.idempotencyKey}`,
        expectedRevision: params.expectedRevision,
        bundle: params.bundle,
        policyDigest: PREPARED_EDIT_POLICY,
        operationDigest: params.operationDigest,
      },
      undefined,
      attribution,
      (txDb) => {
        params.beforeReceiptInsert?.(txDb);
        const row = txDb
          .prepare('SELECT revision FROM project_heads WHERE project_id = ?')
          .get(params.projectId) as { readonly revision: string } | undefined;
        const resultingRevision = row?.revision ?? '';
        const receipt: JoyMcpEditReceipt = {
          projectId: params.projectId,
          previousRevision: params.expectedRevision,
          revision: resultingRevision,
          receiptId: `rcpt-${resultingRevision}`,
          operationKind: params.operationKind,
          ...params.extraReceiptFields,
          replayed: false,
        };
        const inserted = txDb
          .prepare(
            `INSERT OR IGNORE INTO mcp_operation_receipts
             (project_id, tool_name, idempotency_key, request_digest, receipt_json, created_at)
             VALUES (?, 'joy_edit', ?, ?, ?, ?)`,
          )
          .run(
            params.projectId,
            params.idempotencyKey,
            params.requestDigest,
            JSON.stringify(receipt),
            Date.now(),
          );
        if (inserted.changes === 0) {
          throw new Error('Edit receipt already exists.');
        }
        receiptOut = receipt;
        txDb
          .prepare(
            `INSERT INTO mcp_undo_stack
             (project_id, applied_revision, base_revision, base_bundle_json, undone)
             VALUES (?, ?, ?, ?, 0)`,
          )
          .run(params.projectId, resultingRevision, params.head.revision, baseBundleJson);
        pruneMcpUndoStack(txDb, params.projectId);
      },
    );
  } catch (error) {
    // The head store compares the full serialized bundle. The MCP request digest
    // is authoritative when concurrent identical imports prepared different metadata.
    const replay = readReplay();
    if (replay !== undefined) return replay;
    if (error instanceof ProjectHeadRequestConflictError) {
      throw new JoyMcpError(
        JOY_MCP_ERROR_CODES.IDEMPOTENCY_CONFLICT,
        'The idempotency key is already associated with a different edit.',
        'tool',
        -32002,
      );
    }
    if (error instanceof StaleProjectHeadError) {
      const actualRevision = params.store.readHead(params.projectId)?.revision ?? null;
      throw new JoyMcpError(
        JOY_MCP_ERROR_CODES.REVISION_CONFLICT,
        `Concurrent edit conflict: expected "${params.expectedRevision}", actual is "${actualRevision}".`,
        'tool',
        -32002,
        { expectedRevision: params.expectedRevision, actualRevision },
      );
    }
    throw error;
  }
  if (attribution.disposition === 'replay' || receiptOut === undefined) {
    const replay = readReplay();
    if (replay !== undefined) return replay;
    throw new Error('Persisted edit receipt is missing.');
  }
  return receiptOut;
}

function canonicalRootPath(rawRoot: string): string {
  const resolved = resolve(rawRoot);
  if (!existsSync(resolved)) {
    mkdirSync(resolved, { recursive: true });
  }
  const st = lstatSync(resolved);
  if (st.isSymbolicLink()) {
    throw new JoyMcpError(
      JOY_MCP_ERROR_CODES.MCP_PATH_CONFINEMENT_VIOLATION,
      `Configured MCP root must not be a symlink: "${resolved}".`,
      'protocol',
      -32602,
    );
  }
  return realpathSync.native(resolved);
}

function isPathInsideRoot(candidatePath: string, rootPath: string, allowEqual: boolean): boolean {
  const rel = relative(rootPath, candidatePath);
  if (rel === '') return allowEqual;
  if (isAbsolute(rel)) return false;
  const firstSegment = rel.split(/[\\/]+/u)[0];
  return firstSegment !== '..';
}

function assertNoSymlinkSegments(startRoot: string, targetPath: string): string {
  const rel = relative(startRoot, targetPath);
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new JoyMcpError(
      JOY_MCP_ERROR_CODES.MCP_PATH_CONFINEMENT_VIOLATION,
      `Path escapes configured confinement root.`,
      'protocol',
      -32602,
    );
  }
  const segments = rel === '' ? [] : rel.split(/[\\/]+/u).filter(Boolean);
  let cursor = startRoot;
  let deepestExisting = startRoot;

  for (const segment of segments) {
    if (segment === '.' || segment === '..') {
      throw new JoyMcpError(
        JOY_MCP_ERROR_CODES.MCP_PATH_CONFINEMENT_VIOLATION,
        'Traversal segments are not permitted.',
        'protocol',
        -32602,
      );
    }
    cursor = join(cursor, segment);
    try {
      const stat = lstatSync(cursor);
      if (stat.isSymbolicLink()) {
        throw new JoyMcpError(
          JOY_MCP_ERROR_CODES.MCP_PATH_CONFINEMENT_VIOLATION,
          'Symlinks and junctions are not permitted in confined MCP paths.',
          'protocol',
          -32602,
        );
      }
      deepestExisting = cursor;
    } catch (error) {
      if (error instanceof JoyMcpError) throw error;
      const errCode = (error as NodeJS.ErrnoException).code;
      if (errCode !== 'ENOENT') {
        throw new JoyMcpError(
          JOY_MCP_ERROR_CODES.MCP_PATH_CONFINEMENT_VIOLATION,
          `Path validation failed (${errCode ?? 'IO'}).`,
          'protocol',
          -32602,
        );
      }
      // Remaining segments do not exist yet; verify deepest existing ancestor is confined,
      // and continue checking just in case.
      break;
    }
  }

  const realExisting = realpathSync.native(deepestExisting);
  if (!isPathInsideRoot(realExisting, startRoot, true)) {
    throw new JoyMcpError(
      JOY_MCP_ERROR_CODES.MCP_PATH_CONFINEMENT_VIOLATION,
      'Resolved path escapes configured confinement root.',
      'protocol',
      -32602,
    );
  }
  const remainder = relative(deepestExisting, targetPath);
  const canonicalTarget = remainder === '' ? realExisting : join(realExisting, remainder);
  if (
    canonicalTarget.toLowerCase().endsWith('.joyproj') === false &&
    parse(canonicalTarget).base === ''
  ) {
    throw new JoyMcpError(
      JOY_MCP_ERROR_CODES.MCP_PATH_CONFINEMENT_VIOLATION,
      'Invalid target path.',
      'protocol',
      -32602,
    );
  }
  return canonicalTarget;
}

function resolveConfinedNodePath(
  rawPath: string,
  allowedRoots: readonly string[],
  rootKind: 'project' | 'output',
): string {
  validateConfinedPathSyntax(rawPath, allowedRoots, rootKind);
  if (allowedRoots.length === 0) {
    throw new JoyMcpError(
      JOY_MCP_ERROR_CODES.MCP_PATH_CONFINEMENT_VIOLATION,
      `No ${rootKind} confinement roots are configured.`,
      'protocol',
      -32602,
    );
  }
  const candidate = isAbsolute(rawPath) ? normalize(rawPath) : resolve(allowedRoots[0]!, rawPath);

  for (const root of allowedRoots) {
    const allowEqual = rootKind === 'project';
    if (isPathInsideRoot(candidate, root, allowEqual)) {
      const confined = assertNoSymlinkSegments(root, candidate);
      if (rootKind === 'output') {
        if (confined === root) {
          throw new JoyMcpError(
            JOY_MCP_ERROR_CODES.MCP_PATH_CONFINEMENT_VIOLATION,
            'Output path must specify a file inside the output root.',
            'protocol',
            -32602,
          );
        }
        const segments = relative(root, confined).split(/[\\/]+/u);
        if (segments.some((seg) => seg.toLowerCase().endsWith('.joyproj'))) {
          throw new JoyMcpError(
            JOY_MCP_ERROR_CODES.MCP_PATH_CONFINEMENT_VIOLATION,
            'Render outputs cannot be written inside a .joyproj folder.',
            'protocol',
            -32602,
          );
        }
      }
      return confined;
    }
  }

  throw new JoyMcpError(
    JOY_MCP_ERROR_CODES.MCP_PATH_CONFINEMENT_VIOLATION,
    `Path escapes configured ${rootKind} confinement roots.`,
    'protocol',
    -32602,
  );
}

const MCP_TABLE_NAMES = [
  'mcp_opened_folders',
  'mcp_operation_receipts',
  'mcp_undo_stack',
  'mcp_render_jobs',
] as const;

function ensureHostSqlite(sqlitePath: string): DatabaseSync {
  mkdirSync(dirname(sqlitePath), { recursive: true });
  return runWithSqliteBusyRetrySync(() => {
    const db = new DatabaseSync(sqlitePath, { timeout: DEFAULT_SQLITE_BUSY_TIMEOUT_MS });
    try {
      db.exec(`PRAGMA busy_timeout = ${DEFAULT_SQLITE_BUSY_TIMEOUT_MS};`);
      ensureWalJournalModeIfNeeded(db);
      ensureMcpTables(db);
      return db;
    } catch (error) {
      try {
        db.close();
      } catch {
        // ignore close cleanup errors
      }
      throw error;
    }
  });
}

function ensureMcpTables(db: DatabaseSync): void {
  const existing = db
    .prepare(
      `SELECT count(*) AS count FROM sqlite_master WHERE type = 'table' AND name IN (${MCP_TABLE_NAMES.map(() => '?').join(',')})`,
    )
    .get(...MCP_TABLE_NAMES) as { readonly count?: number } | undefined;
  if (Number(existing?.count ?? 0) === MCP_TABLE_NAMES.length) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS mcp_opened_folders (
      project_id TEXT PRIMARY KEY,
      folder_root TEXT NOT NULL
    );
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
    CREATE TABLE IF NOT EXISTS mcp_render_jobs (
      job_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      request_digest TEXT NOT NULL,
      status TEXT NOT NULL,
      receipt_json TEXT NOT NULL,
      error_code TEXT,
      error_message TEXT,
      created_at INTEGER NOT NULL,
      UNIQUE (project_id, idempotency_key)
    );
  `);
}

function buildSnapshot(
  head: ProjectHead,
  sourceKind: JoyMcpProjectSnapshot['sourceKind'],
): JoyMcpProjectSnapshot {
  const { visual, timeline } = head.bundle;
  const rootComp = visual.compositions[visual.rootCompositionId];
  const tlComp = timeline.compositions[timeline.rootCompositionId];
  const tracks = tlComp?.tracks ?? rootComp?.tracks ?? [];
  const audioTracksCount = tracks.filter(
    (track) => track.family === 'audio' || track.kind === 'audio',
  ).length;
  const visualTracksCount = tracks.length - audioTracksCount;
  const clipsCount = tracks.reduce((sum, track) => sum + track.clips.length, 0);
  const fps =
    rootComp && rootComp.frameRate.den > 0
      ? Math.round((rootComp.frameRate.num / rootComp.frameRate.den) * 1000) / 1000
      : 30;
  return {
    projectId: head.projectId,
    title: visual.title,
    revision: head.revision,
    sourceKind,
    summary: {
      width: rootComp?.width ?? 1920,
      height: rootComp?.height ?? 1080,
      fps,
      durationUs: rootComp?.durationUs ?? 0,
      tracksCount: tracks.length,
      visualTracksCount,
      audioTracksCount,
      clipsCount,
      captionsCount: Object.keys(visual.captionDocuments).length,
      scenesCount: Object.keys(visual.sceneDocuments ?? {}).length,
      assetsCount: Object.keys(visual.assets).length,
      visualObjectsCount: Object.keys(visual.visualObjects).length,
    },
  };
}

const MAX_COMPACT_WAV_BYTES = 16 * 1024 * 1024;
const MAX_HTML_SCENE_FILE_BYTES = 4 * 1024 * 1024;
const MAX_HTML_SCENE_TOTAL_BYTES = 12 * 1024 * 1024;
const MAX_HTML_SCENE_SIDECARS = 32;

const LOWER_SHA256_RE = /^[0-9a-f]{64}$/u;

function readPlacedWavSourcesForCompact(
  head: ProjectHead,
  hostDb: DatabaseSync,
  allowedProjectRoots: readonly string[],
  projectPath?: string,
): Array<{
  readonly label?: string;
  readonly wavBytes: Uint8Array;
  readonly sourceStartUs?: number;
  readonly durationUs?: number;
  readonly compositionStartUs?: number;
}> {
  const { visual, timeline } = head.bundle;
  const tlComp = timeline.compositions[timeline.rootCompositionId];
  const rootComp = visual.compositions[visual.rootCompositionId];
  const tracks = tlComp?.tracks ?? rootComp?.tracks ?? [];
  const results: Array<{
    readonly label?: string;
    readonly wavBytes: Uint8Array;
    readonly sourceStartUs?: number;
    readonly durationUs?: number;
    readonly compositionStartUs?: number;
  }> = [];

  const canonicalProjectRoot =
    projectPath !== undefined && existsSync(projectPath)
      ? (() => {
          try {
            const st = lstatSync(projectPath);
            if (st.isSymbolicLink() || !st.isDirectory()) return undefined;
            return realpathSync.native(projectPath);
          } catch {
            return undefined;
          }
        })()
      : undefined;

  const resolveWavPath = (asset: {
    readonly id: string;
    readonly sha256?: string;
    readonly bytes?: number;
  }): string | undefined => {
    // 1. `.joyproj` folder project: strictly resolve `<projectPath>/assets/<sha256>.bin`
    //    with non-symlink & canonical root confinement checks; NEVER query `local_assets` on folderDb.
    if (projectPath !== undefined) {
      if (canonicalProjectRoot === undefined) return undefined;
      if (typeof asset.sha256 !== 'string' || !LOWER_SHA256_RE.test(asset.sha256)) {
        return undefined;
      }
      const assetsDir = join(canonicalProjectRoot, 'assets');
      try {
        if (!existsSync(assetsDir)) return undefined;
        const dirStat = lstatSync(assetsDir);
        if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return undefined;
        const realAssetsDir = realpathSync.native(assetsDir);
        if (!isPathInsideRoot(realAssetsDir, canonicalProjectRoot, false)) return undefined;

        const binPath = join(realAssetsDir, `${asset.sha256}.bin`);
        if (!existsSync(binPath)) return undefined;
        const fileStat = lstatSync(binPath);
        if (fileStat.isSymbolicLink() || !fileStat.isFile()) return undefined;
        const realBinPath = realpathSync.native(binPath);
        if (!isPathInsideRoot(realBinPath, canonicalProjectRoot, false)) return undefined;
        if (asset.bytes !== undefined && fileStat.size !== asset.bytes) return undefined;
        return realBinPath;
      } catch {
        return undefined;
      }
    }

    // 2. Native SQLite catalog project: query `stored_path` (never `original_path`) with
    //    `internal = 0` from trusted `hostDb`, verifying sha256/bytes and confined non-symlink path.
    try {
      const table = hostDb
        .prepare(`SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'local_assets'`)
        .get() as { readonly ok?: number } | undefined;
      if (table === undefined) return undefined;
      const row = hostDb
        .prepare(
          `SELECT stored_path, sha256, bytes, internal
           FROM local_assets
           WHERE asset_id = ? AND internal = 0
           LIMIT 1`,
        )
        .get(asset.id) as
        | {
            readonly stored_path?: string | null;
            readonly sha256?: string | null;
            readonly bytes?: number | null;
            readonly internal?: number | null;
          }
        | undefined;
      if (
        row === undefined ||
        row.internal !== 0 ||
        typeof row.stored_path !== 'string' ||
        row.stored_path.trim().length === 0
      ) {
        return undefined;
      }
      if (typeof asset.sha256 === 'string' && row.sha256 !== asset.sha256) {
        return undefined;
      }
      if (typeof asset.bytes === 'number' && row.bytes !== asset.bytes) {
        return undefined;
      }
      validateConfinedPathSyntax(row.stored_path, allowedProjectRoots, 'project');
      const confined = resolveConfinedNodePath(row.stored_path, allowedProjectRoots, 'project');
      if (!existsSync(confined)) return undefined;
      const fileStat = lstatSync(confined);
      if (fileStat.isSymbolicLink() || !fileStat.isFile()) return undefined;
      if (typeof asset.bytes === 'number' && fileStat.size !== asset.bytes) return undefined;
      return confined;
    } catch {
      return undefined;
    }
  };

  for (const track of tracks) {
    if (results.length >= 2) break;
    const isAudio = track.family === 'audio' || track.kind === 'audio';
    for (const clip of track.clips) {
      if (results.length >= 2) break;
      if (clip.kind !== 'video') continue;
      const asset = visual.assets[clip.assetId];
      if (!asset) continue;
      if (!isAudio && asset.kind !== 'audio') continue;
      const isWavName =
        asset.displayName.toLowerCase().endsWith('.wav') ||
        asset.descriptor?.mimeType?.toLowerCase().includes('wav') === true;
      if (!isWavName) continue;
      const filePath = resolveWavPath(asset);
      if (!filePath || !existsSync(filePath)) continue;
      try {
        const st = lstatSync(filePath);
        if (
          st.isSymbolicLink() ||
          !st.isFile() ||
          st.size < 44 ||
          st.size > MAX_COMPACT_WAV_BYTES
        ) {
          continue;
        }
        const bytes = readFileSync(filePath);
        results.push({
          label: asset.displayName,
          wavBytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
          sourceStartUs: clip.sourceInUs,
          durationUs: clip.durationUs,
          compositionStartUs: clip.startUs,
        });
      } catch {
        // ignore unreadable audio files during read-only inspection
      }
    }
  }
  return results;
}

function collectMissingHtmlAssets(
  html: string,
  inlineFiles: Readonly<Record<string, string>>,
): readonly string[] {
  const missing: string[] = [];
  const seen = new Set<string>();
  const refRe = /(?:src|href)\s*=\s*["']([^"']+)["']/giu;
  let match: RegExpExecArray | null;
  while ((match = refRe.exec(html)) !== null) {
    const raw = (match[1] ?? '').trim();
    if (
      raw.length === 0 ||
      raw.startsWith('#') ||
      raw.startsWith('data:') ||
      raw.startsWith('blob:') ||
      /^[a-z][a-z0-9+.-]*:/iu.test(raw) ||
      raw.startsWith('//')
    ) {
      continue;
    }
    const cleaned = raw.split(/[?#]/u)[0]?.replace(/^\.\//u, '').replace(/^\/+/u, '') ?? '';
    if (cleaned.length === 0 || seen.has(cleaned)) continue;
    seen.add(cleaned);
    if (!Object.hasOwn(inlineFiles, cleaned)) {
      missing.push(cleaned);
    }
  }
  return missing;
}

function normalizeRelativeSidecarPath(rawPath: string, contextLabel: string): string {
  const normalized = rawPath.trim().replace(/\\/gu, '/').replace(/^\/+/u, '');
  if (
    normalized.length === 0 ||
    normalized.includes('\0') ||
    normalized.includes(':') ||
    normalized.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')
  ) {
    throw new JoyMcpError(
      JOY_MCP_ERROR_CODES.MCP_PATH_CONFINEMENT_VIOLATION,
      `Invalid relative sidecar path "${rawPath}" in ${contextLabel}.`,
      'protocol',
      -32602,
    );
  }
  return normalized;
}

function loadConfinedHtmlSceneFromDisk(
  rawSceneSourcePath: string,
  allowedProjectRoots: readonly string[],
): {
  readonly html: string;
  readonly entryPath: string;
  readonly inlineFiles: Record<string, string>;
  readonly manifestTitle?: string;
  readonly manifestSceneId?: string;
  readonly manifestFps?: number;
  readonly manifestTransparentBackground?: boolean;
} {
  const resolvedSrc = resolveConfinedNodePath(rawSceneSourcePath, allowedProjectRoots, 'project');
  if (!existsSync(resolvedSrc)) {
    throw new JoyMcpError(
      JOY_MCP_ERROR_CODES.OPERATION_VALIDATION_FAILED,
      `HTML scene path does not exist: "${resolvedSrc}".`,
      'tool',
      -32002,
    );
  }
  const srcStat = lstatSync(resolvedSrc);
  if (srcStat.isSymbolicLink()) {
    throw new JoyMcpError(
      JOY_MCP_ERROR_CODES.MCP_PATH_CONFINEMENT_VIOLATION,
      'scene.importAndPlace rejects symlinks.',
      'protocol',
      -32602,
    );
  }
  const canonicalSrc = realpathSync.native(resolvedSrc);
  const assertRegularBounded = (
    targetPath: string,
    label: string,
    canonicalRoot?: string,
  ): number => {
    const st = lstatSync(targetPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new JoyMcpError(
        JOY_MCP_ERROR_CODES.MCP_PATH_CONFINEMENT_VIOLATION,
        `scene.importAndPlace rejects symlinks and non-regular ${label} files.`,
        'protocol',
        -32602,
      );
    }
    if (st.size > MAX_HTML_SCENE_FILE_BYTES) {
      throw new JoyMcpError(
        JOY_MCP_ERROR_CODES.OPERATION_VALIDATION_FAILED,
        `scene.importAndPlace ${label} file exceeds ${MAX_HTML_SCENE_FILE_BYTES} byte limit.`,
        'tool',
        -32002,
      );
    }
    if (canonicalRoot !== undefined) {
      const realFile = realpathSync.native(targetPath);
      if (!isPathInsideRoot(realFile, canonicalRoot, false)) {
        throw new JoyMcpError(
          JOY_MCP_ERROR_CODES.MCP_PATH_CONFINEMENT_VIOLATION,
          `scene.importAndPlace ${label} path escapes scene directory.`,
          'protocol',
          -32602,
        );
      }
    }
    return st.size;
  };

  let entryPath = 'index.html';
  let entryHtmlPath: string | undefined;
  let manifestTitle: string | undefined;
  let manifestSceneId: string | undefined;
  let manifestFps: number | undefined;
  let manifestTransparentBackground: boolean | undefined;
  const inlineFiles: Record<string, string> = {};

  if (srcStat.isDirectory()) {
    const defaultIndex = join(resolvedSrc, 'index.html');
    if (existsSync(defaultIndex)) {
      assertRegularBounded(defaultIndex, 'entry', canonicalSrc);
      entryHtmlPath = defaultIndex;
    }
    const manifestPath = join(resolvedSrc, 'scene.json');
    if (existsSync(manifestPath)) {
      assertRegularBounded(manifestPath, 'manifest', canonicalSrc);
      try {
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
        if (typeof manifest['title'] === 'string' && manifest['title'].trim().length > 0) {
          manifestTitle = manifest['title'].trim();
        }
        if (typeof manifest['id'] === 'string' && manifest['id'].trim().length > 0) {
          manifestSceneId = manifest['id'].trim();
        }
        if (
          typeof manifest['fps'] === 'number' &&
          Number.isFinite(manifest['fps']) &&
          manifest['fps'] > 0
        ) {
          manifestFps = manifest['fps'];
        }
        if (typeof manifest['transparentBackground'] === 'boolean') {
          manifestTransparentBackground = manifest['transparentBackground'];
        }
        if (typeof manifest['entry'] === 'string' && manifest['entry'].trim().length > 0) {
          const relEntry = normalizeRelativeSidecarPath(manifest['entry'], 'scene.json');
          const candidate = resolve(resolvedSrc, relEntry);
          if (existsSync(candidate)) {
            assertRegularBounded(candidate, 'entry', canonicalSrc);
            entryHtmlPath = candidate;
            entryPath = relEntry;
          }
        }
      } catch (err) {
        if (err instanceof JoyMcpError) throw err;
      }
    }

    let sidecarCount = 0;
    let sidecarTotalBytes = 0;
    const collectSidecars = (dirPath: string, relPrefix: string, depth: number): void => {
      if (depth > 3 || sidecarCount >= MAX_HTML_SCENE_SIDECARS) return;
      const entries = readdirSync(dirPath, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name),
      );
      for (const item of entries) {
        if (sidecarCount >= MAX_HTML_SCENE_SIDECARS) break;
        if (item.isSymbolicLink()) continue;
        const full = join(dirPath, item.name);
        const relPath = relPrefix.length > 0 ? `${relPrefix}/${item.name}` : item.name;
        if (item.isDirectory()) {
          const realDir = realpathSync.native(full);
          if (!isPathInsideRoot(realDir, canonicalSrc, false)) continue;
          collectSidecars(full, relPath, depth + 1);
          continue;
        }
        if (!item.isFile() || !/\.(?:html?|css|m?js|json|svg)$/iu.test(item.name)) continue;
        const st = lstatSync(full);
        if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_HTML_SCENE_FILE_BYTES) continue;
        if (sidecarTotalBytes + st.size > MAX_HTML_SCENE_TOTAL_BYTES) continue;
        const realFile = realpathSync.native(full);
        if (!isPathInsideRoot(realFile, canonicalSrc, false)) continue;
        inlineFiles[relPath] = readFileSync(full, 'utf8');
        sidecarTotalBytes += st.size;
        sidecarCount += 1;
      }
    };
    collectSidecars(resolvedSrc, '', 0);
  } else if (srcStat.isFile() && /\.(?:html?|htm)$/iu.test(resolvedSrc)) {
    entryHtmlPath = resolvedSrc;
  }

  if (entryHtmlPath === undefined) {
    throw new JoyMcpError(
      JOY_MCP_ERROR_CODES.OPERATION_VALIDATION_FAILED,
      `scene.importAndPlace requires an HTML scene file or openfilm-0.1 directory with index.html ("${resolvedSrc}").`,
      'tool',
      -32002,
    );
  }
  assertRegularBounded(entryHtmlPath, 'entry', srcStat.isDirectory() ? canonicalSrc : undefined);
  const html = readFileSync(entryHtmlPath, 'utf8');
  inlineFiles[entryPath] = html;
  return {
    html,
    entryPath,
    inlineFiles,
    ...(manifestTitle === undefined ? { manifestTitle: basename(resolvedSrc) } : { manifestTitle }),
    ...(manifestSceneId === undefined ? {} : { manifestSceneId }),
    ...(manifestFps === undefined ? {} : { manifestFps }),
    ...(manifestTransparentBackground === undefined ? {} : { manifestTransparentBackground }),
  };
}

function applyHtmlSceneToBundle(
  head: ProjectHead,
  params: {
    readonly sceneId: string;
    readonly title: string;
    readonly entryPath: string;
    readonly html: string;
    readonly inlineFiles: Readonly<Record<string, string>>;
    readonly width?: number;
    readonly height?: number;
    readonly fps?: number;
    readonly startUs: number;
    readonly durationUs: number;
    readonly trackId?: string;
    readonly transparentBackground?: boolean;
    readonly placeOnTimeline: boolean;
    readonly idPrefix: string;
    readonly clipIdOverride?: string;
  },
): {
  readonly bundle: ProjectDocumentBundle;
  readonly sceneId: string;
  readonly clipId: string;
  readonly visualObjectId?: string;
  readonly trackId?: string;
  readonly contentRevision: number;
  readonly missingAssets: readonly string[];
} {
  const bundle = structuredClone(head.bundle);
  const { visual, timeline } = bundle;
  const compId = visual.rootCompositionId;
  const tlComp = timeline.compositions[compId];
  const visComp = visual.compositions[compId];
  if (tlComp === undefined || visComp === undefined) {
    throw new JoyMcpError(
      JOY_MCP_ERROR_CODES.OPERATION_VALIDATION_FAILED,
      'Project root composition is unavailable.',
      'tool',
      -32002,
    );
  }

  const visualWithHtmlScenes = visual as JoyProjectV1 & {
    readonly agentHtmlScenes?: Readonly<Record<string, AgentHtmlSceneRecordV1>>;
  };
  const existingScenes = (visualWithHtmlScenes.agentHtmlScenes ?? {}) as Record<
    string,
    AgentHtmlSceneRecordV1
  >;
  const priorScene = existingScenes[params.sceneId];
  const compFps = visComp.frameRate.den > 0 ? visComp.frameRate.num / visComp.frameRate.den : 30;
  const width = params.width ?? priorScene?.width ?? visComp.width;
  const height = params.height ?? priorScene?.height ?? visComp.height;
  const fps = params.fps ?? priorScene?.fps ?? compFps;
  const transparentBackground =
    params.transparentBackground ?? priorScene?.transparentBackground ?? true;
  const priorRev = priorScene?.contentRevision ?? 0;
  const contentRevision = Number.isSafeInteger(priorRev) && priorRev > 0 ? priorRev + 1 : 1;
  const nowIso = new Date().toISOString();

  const mergedInlineFiles: Record<string, string> = {
    ...params.inlineFiles,
    [params.entryPath]: params.html,
  };

  const sceneRecord: AgentHtmlSceneRecordV1 = {
    id: params.sceneId,
    title: params.title,
    runtime: 'openfilm-0.1',
    entryPath: params.entryPath,
    inlineFiles: mergedInlineFiles,
    width,
    height,
    fps,
    durationUs: params.durationUs,
    transparentBackground,
    contentRevision,
    updatedAtIso: nowIso,
  };

  const nextAgentHtmlScenes: Record<string, AgentHtmlSceneRecordV1> = {
    ...existingScenes,
    [params.sceneId]: sceneRecord,
  };

  const missingAssets = collectMissingHtmlAssets(params.html, mergedInlineFiles);

  const existingObj = Object.values(visual.visualObjects).find(
    (obj) => obj.kind === 'html-scene' && obj.agentSceneId === params.sceneId,
  );
  const existingClipObjects =
    typeof visual.pluginData['joy.clipObjects'] === 'object' &&
    visual.pluginData['joy.clipObjects'] !== null &&
    !Array.isArray(visual.pluginData['joy.clipObjects'])
      ? { ...(visual.pluginData['joy.clipObjects'] as Record<string, string>) }
      : {};
  const existingClipId =
    existingObj === undefined
      ? undefined
      : Object.entries(existingClipObjects).find(([, oid]) => oid === existingObj.id)?.[0];

  const shouldPlaceClip =
    params.placeOnTimeline &&
    (existingObj === undefined || existingClipId === undefined || params.trackId !== undefined);

  if (!shouldPlaceClip) {
    const updatedVisual = {
      ...visual,
      agentHtmlScenes: nextAgentHtmlScenes,
      updatedAt: nowIso,
    };
    return {
      bundle: { ...bundle, visual: updatedVisual },
      sceneId: params.sceneId,
      clipId: existingClipId ?? '',
      ...(existingObj === undefined ? {} : { visualObjectId: existingObj.id }),
      contentRevision,
      missingAssets,
    };
  }

  const isAudioTrack = (t: { readonly family?: string; readonly kind?: string }): boolean =>
    t.family === 'audio' || t.kind === 'audio';

  const tlTracks = [...tlComp.tracks];
  const visTracks = [...visComp.tracks];
  const deckRows = [...(visual.timelineTrackDeck?.rows ?? [])];

  let targetTlTrack =
    params.trackId !== undefined && params.trackId !== 'new-visual-track'
      ? tlTracks.find((t) => t.id === params.trackId)
      : params.trackId === 'new-visual-track'
        ? undefined
        : tlTracks.find((t) => !isAudioTrack(t));

  if (targetTlTrack === undefined) {
    const newTrackId =
      params.trackId !== undefined && params.trackId !== 'new-visual-track'
        ? params.trackId
        : `track-scene-${params.idPrefix}`;
    const maxVisualOrder = tlTracks.reduce((max, t) => {
      if (isAudioTrack(t)) return max;
      return Math.max(max, t.order);
    }, -1);
    const visualCount = tlTracks.filter((t) => !isAudioTrack(t)).length;
    const newOrder = maxVisualOrder + 1;
    const newName = `V${visualCount + 1}`;
    const createdTlTrack = {
      id: newTrackId,
      kind: 'video' as const,
      family: 'visual' as const,
      name: newName,
      order: newOrder,
      enabled: true,
      locked: false,
      clips: [],
    };
    tlTracks.push(createdTlTrack);
    visTracks.push({ ...createdTlTrack, clips: [] });
    deckRows.push({
      compositionId: compId,
      trackId: newTrackId,
      family: 'visual',
      name: newName,
      order: newOrder,
      enabled: true,
      locked: false,
    });
    targetTlTrack = createdTlTrack;
  } else {
    if (isAudioTrack(targetTlTrack)) {
      throw new JoyMcpError(
        JOY_MCP_ERROR_CODES.OPERATION_VALIDATION_FAILED,
        `Track "${targetTlTrack.id}" is an audio track and cannot hold an html-scene clip.`,
        'tool',
        -32002,
      );
    }
    const visTrackCheck = visTracks.find((t) => t.id === targetTlTrack!.id);
    const deckLocked = deckRows.some(
      (r) => r.compositionId === compId && r.trackId === targetTlTrack!.id && r.locked === true,
    );
    if (targetTlTrack.locked === true || visTrackCheck?.locked === true || deckLocked) {
      throw new JoyMcpError(
        JOY_MCP_ERROR_CODES.OPERATION_VALIDATION_FAILED,
        `Unlock track "${targetTlTrack.id}" before placing an html-scene clip.`,
        'tool',
        -32002,
      );
    }
  }

  const targetTrackId = targetTlTrack.id;
  const clipId = params.clipIdOverride ?? `clip-scene-${params.idPrefix}`;
  const objectId = `obj-scene-${params.idPrefix}`;
  const assetId = `scene-asset-${params.sceneId.replace(/[^A-Za-z0-9._-]/gu, '-')}`;
  const htmlBytes = Buffer.byteLength(params.html, 'utf8');
  const htmlSha256 = sha256Hex(params.html);

  const nextAssets = {
    ...visual.assets,
    ...(Object.hasOwn(visual.assets, assetId)
      ? {}
      : {
          [assetId]: {
            id: assetId,
            kind: 'other' as const,
            displayName: params.title,
            mimeType: 'text/html',
            bytes: htmlBytes,
            sha256: htmlSha256,
          },
        }),
  };

  const nextVisualObjects = {
    ...visual.visualObjects,
    [objectId]: {
      id: objectId,
      kind: 'html-scene' as const,
      transform: {
        x: 0,
        y: 0,
        scaleX: 1,
        scaleY: 1,
        rotationDeg: 0,
        opacity: 1,
        crop: { left: 0, top: 0, right: 0, bottom: 0 },
      },
      agentSceneId: params.sceneId,
    },
  };

  const tlClip = {
    id: clipId,
    kind: 'video' as const,
    assetId,
    startUs: params.startUs,
    durationUs: params.durationUs,
    sourceInUs: 0,
  };

  const nextTlTracks = tlTracks.map((t) =>
    t.id === targetTrackId ? { ...t, clips: [...t.clips, tlClip] } : t,
  );
  const hasVisTrack = visTracks.some((t) => t.id === targetTrackId);
  const nextVisTracks = hasVisTrack
    ? visTracks.map((t) =>
        t.id === targetTrackId ? { ...t, clips: [...t.clips, { ...tlClip }] } : t,
      )
    : [
        ...visTracks,
        {
          id: targetTrackId,
          kind: 'video' as const,
          family: 'visual' as const,
          name: targetTlTrack.name ?? targetTrackId,
          order: targetTlTrack.order,
          enabled: targetTlTrack.enabled,
          locked: targetTlTrack.locked === true,
          clips: [{ ...tlClip }],
        },
      ];

  const existingElementKinds =
    typeof visual.pluginData['joy.timelineElementKinds'] === 'object' &&
    visual.pluginData['joy.timelineElementKinds'] !== null &&
    !Array.isArray(visual.pluginData['joy.timelineElementKinds'])
      ? { ...(visual.pluginData['joy.timelineElementKinds'] as Record<string, JsonValue>) }
      : {};
  existingClipObjects[clipId] = objectId;
  existingElementKinds[clipId] = 'html-scene';

  const normalizedUt = normalizeUniversalTimeline(visual).document;
  const nextItems = [
    ...normalizedUt.items,
    {
      id: clipId,
      compositionId: compId,
      trackId: targetTrackId,
      elementKind: 'html-scene' as const,
      startUs: params.startUs,
      durationUs: params.durationUs,
      source: { kind: 'object' as const, id: objectId },
      withinTrackOrder: normalizedUt.items.filter(
        (item) => item.compositionId === compId && item.trackId === targetTrackId,
      ).length,
    },
  ];

  const endUs = params.startUs + params.durationUs;
  const nextTlDuration = Math.max(tlComp.durationUs, endUs);
  const nextVisDuration = Math.max(visComp.durationUs, endUs);

  const nextTimeline = {
    ...timeline,
    compositions: {
      ...timeline.compositions,
      [compId]: {
        ...tlComp,
        durationUs: nextTlDuration,
        tracks: nextTlTracks,
      },
    },
  };
  const nextVisual = {
    ...visual,
    assets: nextAssets,
    visualObjects: nextVisualObjects,
    agentHtmlScenes: nextAgentHtmlScenes,
    compositions: {
      ...visual.compositions,
      [compId]: {
        ...visComp,
        durationUs: nextVisDuration,
        tracks: nextVisTracks,
      },
    },
    pluginData: {
      ...visual.pluginData,
      ['joy.clipObjects']: existingClipObjects,
      ['joy.timelineElementKinds']: existingElementKinds,
    },
    universalTimeline: {
      ...normalizedUt,
      items: nextItems,
    },
    ...(deckRows.length > 0
      ? { timelineTrackDeck: { schemaVersion: 1 as const, rows: deckRows } }
      : {}),
    updatedAt: nowIso,
  };

  return {
    bundle: {
      ...bundle,
      timeline: nextTimeline,
      visual: nextVisual,
    },
    sceneId: params.sceneId,
    clipId,
    visualObjectId: objectId,
    trackId: targetTrackId,
    contentRevision,
    missingAssets,
  };
}

function buildInspection(
  head: ProjectHead,
  sourceKind: JoyMcpProjectSnapshot['sourceKind'],
  geometryCapability: JoyMcpGeometrySidecarCapability,
  compactOptions?: {
    readonly budgetTier?: CompactGroundingBudgetTier;
    readonly hostDb: DatabaseSync;
    readonly allowedProjectRoots: readonly string[];
    readonly projectPath?: string;
  },
): JoyMcpProjectInspection {
  const { visual, timeline } = head.bundle;
  const rootComp = visual.compositions[visual.rootCompositionId];
  const tlComp = timeline.compositions[timeline.rootCompositionId];
  const tracksSource = tlComp?.tracks ?? rootComp?.tracks ?? [];
  const snapshot = buildSnapshot(head, sourceKind);
  const tracks = tracksSource.map((track) => ({
    id: track.id,
    name: track.name ?? track.id,
    family: (track.family === 'audio' || track.kind === 'audio' ? 'audio' : 'visual') as
      'visual' | 'audio',
    enabled: track.enabled,
    locked: track.locked === true,
    clipCount: track.clips.length,
  }));
  const { clips, visualObjects } = projectInspectClipsAndObjects(
    visual,
    tracksSource,
    tlComp?.id ?? visual.rootCompositionId,
  );
  const captionClipByDoc = new Map<string, string>();
  for (const comp of Object.values(visual.compositions)) {
    for (const track of comp.tracks) {
      for (const clip of track.clips) {
        if (clip.kind === 'caption') {
          captionClipByDoc.set(clip.captionDocumentId, clip.id);
        }
      }
    }
  }
  const captions = Object.values(visual.captionDocuments).map((doc) => {
    const clipId = captionClipByDoc.get(doc.id);
    return {
      documentId: doc.id,
      ...(clipId === undefined ? {} : { clipId }),
      segmentCount: doc.segments.length,
    };
  });
  const scenes = Object.values(visual.sceneDocuments ?? {}).map((scene) => ({
    sceneId: scene.id,
    nodeCount: Object.keys(scene.nodes).length,
  }));
  const assets = Object.values(visual.assets).map((asset) => ({
    id: asset.id,
    kind: asset.kind,
    displayName: asset.displayName,
  }));

  const fonts = CONTENT_FONT_CATALOG.map((font) => ({
    id: font.family
      .toLowerCase()
      .replace(/[^a-z0-9]+/gu, '-')
      .replace(/^-|-$/gu, ''),
    family: font.family,
    label: font.label,
    rtlCapable: font.scripts.includes('Persian') || font.scripts.includes('Arabic'),
  }));

  const inspection: JoyMcpProjectInspection = {
    ...snapshot,
    composition: {
      id: rootComp?.id ?? visual.rootCompositionId,
      width: snapshot.summary.width,
      height: snapshot.summary.height,
      fps: snapshot.summary.fps,
      durationUs: snapshot.summary.durationUs,
    },
    tracks,
    clips,
    visualObjects,
    captions,
    scenes,
    assets,
    capabilities: {
      supportedOperations: [...JOY_MCP_OPERATION_KINDS],
      renderPresets: ['png', 'rgba', 'mp4', 'prores'],
      supports3dScenes: true,
      supportsHtmlScenes: true,
      geometry: geometryCapability,
    },
    sidecars: {
      geometry: geometryCapability,
    },
    fonts,
  };

  if (compactOptions === undefined) return inspection;

  const objectTextById = new Map<string, string>();
  for (const obj of visualObjects) {
    if (typeof obj.text === 'string' && obj.text.trim().length > 0) {
      objectTextById.set(obj.id, obj.text);
    }
  }
  const clipsByTrack = new Map<
    string,
    Array<{
      readonly id: string;
      readonly startUs: number;
      readonly durationUs: number;
      readonly kind: string;
      readonly label?: string;
    }>
  >();
  for (const clip of clips) {
    const list = clipsByTrack.get(clip.trackId) ?? [];
    const label =
      clip.visualObjectId !== undefined ? objectTextById.get(clip.visualObjectId) : undefined;
    list.push({
      id: clip.id,
      startUs: clip.startUs,
      durationUs: clip.durationUs,
      kind: clip.kind,
      ...(label === undefined ? {} : { label }),
    });
    clipsByTrack.set(clip.trackId, list);
  }
  const wavSources = readPlacedWavSourcesForCompact(
    head,
    compactOptions.hostDb,
    compactOptions.allowedProjectRoots,
    compactOptions.projectPath,
  );
  const compactGrounding = buildTimelineCompact(
    {
      projectId: head.projectId,
      revision: head.revision,
      width: snapshot.summary.width,
      height: snapshot.summary.height,
      fps: rootComp?.frameRate ?? { num: Math.round(snapshot.summary.fps * 1000), den: 1000 },
      durationUs: snapshot.summary.durationUs,
      tracks: tracks.map((t) => ({
        id: t.id,
        kind: t.family,
        label: t.name,
        clips: clipsByTrack.get(t.id) ?? [],
      })),
      markers: visual.markers.map((m) => ({
        id: m.id,
        timeUs: m.timeUs,
        label: m.label,
      })),
      ...(wavSources.length > 0 ? { wavSources } : {}),
    },
    { budgetTier: compactOptions.budgetTier ?? 'standard' },
  );

  return {
    ...inspection,
    compactGrounding,
  };
}

function formatSceneReceiptForMcp(receipt: SceneIntakeCommitReceipt): JoyMcpEditReceipt {
  return {
    projectId: receipt.projectId,
    previousRevision: receipt.previousRevision,
    revision: receipt.revision,
    receiptId: receipt.receiptId,
    operationKind: receipt.operationKind,
    sceneId: receipt.sceneId,
    clipId: receipt.clipId,
    objectId: receipt.objectId,
    trackId: receipt.trackId,
    ...(receipt.sourceSha256 === undefined ? {} : { sourceSha256: receipt.sourceSha256 }),
    ...(receipt.mode === undefined ? {} : { mode: receipt.mode }),
    ...(receipt.substitutedPreset === undefined
      ? {}
      : { substitutedPreset: receipt.substitutedPreset }),
    ...(receipt.fallbackReason === undefined ? {} : { fallbackReason: receipt.fallbackReason }),
    ...(receipt.probesAttempted === undefined ? {} : { probesAttempted: receipt.probesAttempted }),
    ...(receipt.capabilityTier === undefined ? {} : { capabilityTier: receipt.capabilityTier }),
    replayed: receipt.replayed,
  };
}

function buildTargetsDiscovery(
  head: ProjectHead,
  kind: Exclude<JoyMcpTargetKind, 'stock'>,
  offset: number,
  limit: number,
): JoyMcpTargetsDiscoveryResult {
  const { visual, timeline } = head.bundle;
  const tlComp = timeline.compositions[timeline.rootCompositionId];
  const rootComp = visual.compositions[visual.rootCompositionId];
  const tracksSource = tlComp?.tracks ?? rootComp?.tracks ?? [];
  const compId = tlComp?.id ?? visual.rootCompositionId;
  const include = (targetKind: Exclude<JoyMcpTargetKind, 'all' | 'stock'>): boolean =>
    kind === 'all' || kind === targetKind;

  const captionClipByDoc = new Map<string, string>();
  for (const comp of Object.values(visual.compositions)) {
    for (const track of comp.tracks) {
      for (const clip of track.clips) {
        if (clip.kind === 'caption') {
          captionClipByDoc.set(clip.captionDocumentId, clip.id);
        }
      }
    }
  }

  const allTracks = include('tracks')
    ? tracksSource.map((track) => ({
        id: track.id,
        compositionId: compId,
        name: track.name ?? track.id,
        family: (track.family === 'audio' || track.kind === 'audio' ? 'audio' : 'visual') as
          'visual' | 'audio',
        enabled: track.enabled,
        locked: track.locked === true,
      }))
    : [];
  const projected =
    include('clips') || include('objects')
      ? projectInspectClipsAndObjects(visual, tracksSource, compId)
      : undefined;
  const allClips = include('clips') ? (projected?.clips ?? []) : [];
  const allObjects = include('objects') ? (projected?.visualObjects ?? []) : [];
  const allMarkers = include('markers')
    ? visual.markers.map((marker) => ({
        id: marker.id,
        label: marker.label,
        timeUs: marker.timeUs,
      }))
    : [];
  const allCaptions = include('captions')
    ? Object.values(visual.captionDocuments).map((doc) => {
        const clipId = captionClipByDoc.get(doc.id);
        return {
          ...(clipId === undefined ? {} : { clipId }),
          documentId: doc.id,
          segments: doc.segments.map((seg) => ({
            id: seg.id,
            startUs: seg.startUs,
            endUs: seg.endUs,
            text:
              seg.textOverride ??
              seg.wordIds
                .map((wordId) => doc.words[wordId]?.text ?? '')
                .filter(Boolean)
                .join(' '),
          })),
        };
      })
    : [];
  const allScenes = include('scenes')
    ? Object.values(visual.sceneDocuments ?? {}).map((scene) => ({
        sceneId: scene.id,
        nodes: Object.values(scene.nodes).map((node) => ({
          id: node.id,
          name: node.name,
          kind: node.camera ? 'camera' : node.meshId ? 'mesh' : 'group',
        })),
      }))
    : [];
  const allAssets = include('assets')
    ? Object.values(visual.assets).map((asset) => ({
        id: asset.id,
        kind: asset.kind,
        displayName: asset.displayName,
      }))
    : [];

  const slicedTracks = allTracks.slice(offset, offset + limit);
  const slicedClips = allClips.slice(offset, offset + limit);
  const slicedObjects = allObjects.slice(offset, offset + limit);
  const slicedMarkers = allMarkers.slice(offset, offset + limit);
  const slicedCaptions = allCaptions.slice(offset, offset + limit);
  const slicedScenes = allScenes.slice(offset, offset + limit);
  const slicedAssets = allAssets.slice(offset, offset + limit);
  const hasMore =
    allTracks.length > offset + limit ||
    allClips.length > offset + limit ||
    allObjects.length > offset + limit ||
    allMarkers.length > offset + limit ||
    allCaptions.length > offset + limit ||
    allScenes.length > offset + limit ||
    allAssets.length > offset + limit;

  return {
    projectId: head.projectId,
    revision: head.revision,
    kind,
    offset,
    limit,
    tracks: slicedTracks,
    clips: slicedClips,
    objects: slicedObjects,
    markers: slicedMarkers,
    captions: slicedCaptions,
    scenes: slicedScenes,
    ...(include('assets') ? { assets: slicedAssets } : {}),
    ...(hasMore ? { nextOffset: offset + limit } : {}),
  };
}

function translateHostError(error: unknown): never {
  if (error instanceof JoyMcpError) throw error;
  if (error instanceof SceneIdempotencyConflictFailure) {
    throw new JoyMcpError(
      JOY_MCP_ERROR_CODES.IDEMPOTENCY_CONFLICT,
      scrubMcpSecrets(error.message),
      'tool',
      -32002,
    );
  }
  if (error instanceof SceneRevisionConflictFailure) {
    throw new JoyMcpError(
      JOY_MCP_ERROR_CODES.REVISION_CONFLICT,
      scrubMcpSecrets(error.message),
      'tool',
      -32002,
      { expectedRevision: error.expectedRevision, actualRevision: error.actualRevision },
    );
  }
  if (error instanceof ScenePlacementError) {
    throw new JoyMcpError(
      JOY_MCP_ERROR_CODES.OPERATION_VALIDATION_FAILED,
      scrubMcpSecrets(error.message),
      'tool',
      -32002,
      { reasonCode: error.code },
    );
  }
  if (error instanceof CommandFailure) {
    const mappedCode =
      error.code === 'SCENE_PATH_CONFINEMENT_VIOLATION' || error.code === 'SCENE_PATH_UNSAFE'
        ? JOY_MCP_ERROR_CODES.MCP_PATH_CONFINEMENT_VIOLATION
        : JOY_MCP_ERROR_CODES.OPERATION_VALIDATION_FAILED;
    throw new JoyMcpError(
      mappedCode,
      scrubMcpSecrets(error.message),
      mappedCode === JOY_MCP_ERROR_CODES.MCP_PATH_CONFINEMENT_VIOLATION ? 'protocol' : 'tool',
      -32002,
      { reasonCode: error.code },
    );
  }
  if (error instanceof FilmRenderCommandError) {
    if (error.code === 'REVISION_CONFLICT') {
      throw new JoyMcpError(
        JOY_MCP_ERROR_CODES.REVISION_CONFLICT,
        scrubMcpSecrets(error.message),
        'tool',
        -32002,
        error.details,
      );
    }
    if (error.code === 'IDEMPOTENCY_CONFLICT') {
      throw new JoyMcpError(
        JOY_MCP_ERROR_CODES.IDEMPOTENCY_CONFLICT,
        scrubMcpSecrets(error.message),
        'tool',
        -32002,
      );
    }
    if (error.code === 'JOB_NOT_FOUND') {
      throw new JoyMcpError(
        JOY_MCP_ERROR_CODES.JOB_NOT_FOUND,
        scrubMcpSecrets(error.message),
        'tool',
        -32002,
      );
    }
    if (error.code === 'DATABASE_LOCKED') {
      throw new JoyMcpError(
        JOY_MCP_ERROR_CODES.DATABASE_LOCKED,
        scrubMcpSecrets(error.message),
        'tool',
        -32002,
        { retryable: true, sqliteCode: 'SQLITE_BUSY', ...(error.details ?? {}) },
      );
    }
    if (error.code === 'JOB_CANCELED') {
      throw new JoyMcpError(
        JOY_MCP_ERROR_CODES.JOB_CANCELED,
        scrubMcpSecrets(error.message),
        'tool',
        -32002,
      );
    }
    if (
      error.code === 'WORKPRINT_RANGE_EXCEEDED' ||
      error.code === 'RENDER_PIXEL_CEILING_EXCEEDED' ||
      error.code === 'USAGE'
    ) {
      throw new JoyMcpError(
        JOY_MCP_ERROR_CODES.OPERATION_VALIDATION_FAILED,
        scrubMcpSecrets(error.message),
        'tool',
        -32002,
        { reasonCode: error.code },
      );
    }
    throw new JoyMcpError(
      JOY_MCP_ERROR_CODES.RENDER_FAILED,
      scrubMcpSecrets(error.message),
      'tool',
      -32002,
      { reasonCode: error.code },
    );
  }
  if (error instanceof HeadlessRenderError) {
    if (error.code === 'RENDER_CANCELED') {
      throw new JoyMcpError(
        JOY_MCP_ERROR_CODES.JOB_CANCELED,
        scrubMcpSecrets(error.message),
        'tool',
        -32002,
      );
    }
    throw new JoyMcpError(
      JOY_MCP_ERROR_CODES.RENDER_FAILED,
      scrubMcpSecrets(error.message),
      'tool',
      -32002,
    );
  }
  if (isSqliteBusyError(error)) {
    throw new JoyMcpError(
      JOY_MCP_ERROR_CODES.DATABASE_LOCKED,
      'SQLite catalog or project database is temporarily locked (SQLITE_BUSY). Retry shortly.',
      'tool',
      -32002,
      { retryable: true, sqliteCode: 'SQLITE_BUSY' },
    );
  }
  const msg = error instanceof Error ? error.message : String(error);
  throw new JoyMcpError(
    JOY_MCP_ERROR_CODES.OPERATION_VALIDATION_FAILED,
    scrubMcpSecrets(msg),
    'tool',
    -32002,
  );
}

export function createNodeJoyMcpAdapter(options: JoyStdioMcpHostOptions = {}): JoyMcpHostAdapter {
  const sqlitePath = resolve(options.sqlitePath ?? getDefaultSqlitePath({ provision: true }));
  const rawProjectRoots =
    options.allowedProjectRoots && options.allowedProjectRoots.length > 0
      ? options.allowedProjectRoots
      : [dirname(sqlitePath)];
  const rawOutputRoots =
    options.allowedOutputRoots && options.allowedOutputRoots.length > 0
      ? options.allowedOutputRoots
      : [join(dirname(sqlitePath), 'mcp-outputs')];

  const baseProjectRoots = rawProjectRoots.map((root) => canonicalRootPath(root));
  const allowedOutputRoots = rawOutputRoots.map((root) => canonicalRootPath(root));
  const resolveEffectiveProjectRoots = (): readonly string[] => {
    const roots = [...baseProjectRoots];
    try {
      for (const rec of listFolderLocations(sqlitePath)) {
        if (!rec.root) continue;
        const candidate = resolve(rec.root);
        if (!existsSync(candidate)) continue;
        const st = lstatSync(candidate);
        if (st.isSymbolicLink() || !st.isDirectory()) continue;
        const real = realpathSync.native(candidate);
        if (!roots.includes(real)) roots.push(real);
      }
    } catch {
      // Unreadable or absent catalog falls back strictly to configured roots.
    }
    return roots;
  };
  const activeJobs = new Map<string, ActiveRenderJob>();
  const trackedGenerationJobs = new Map<string, TrackedGenerationJob>();

  const recordTrackedGenerationJob = (entry: TrackedGenerationJob): void => {
    if (trackedGenerationJobs.has(entry.jobId)) {
      trackedGenerationJobs.delete(entry.jobId);
    }
    while (trackedGenerationJobs.size >= MAX_TRACKED_GENERATION_JOBS) {
      const oldestKey = trackedGenerationJobs.keys().next().value;
      if (oldestKey === undefined) break;
      trackedGenerationJobs.delete(oldestKey);
    }
    trackedGenerationJobs.set(entry.jobId, entry);
  };

  const restoreStrataForGenerationJob = async (
    jobId: string,
    strataCfg: ReturnType<typeof readCliLocalBridgesConfig>['config']['strata'],
  ): Promise<boolean> => {
    const tracked = trackedGenerationJobs.get(jobId);
    if (!tracked?.strataRestoreAction) return false;
    const action = tracked.strataRestoreAction;
    // Clear action before awaiting so concurrent/repeated polls only restore once.
    trackedGenerationJobs.set(jobId, { ...tracked, strataRestoreAction: undefined });
    try {
      const restored = await controlStrataVram(strataCfg, action, {
        fetchFn: options.bridgeFetch,
      });
      return restored.ok;
    } catch {
      return false;
    }
  };

  const resolveConfinedGenerationProjectDir = (
    projectId: string | undefined,
    projectPath: string | undefined,
  ): string | undefined => {
    const readRoots = [...resolveEffectiveProjectRoots(), ...allowedOutputRoots];
    if (projectPath !== undefined) {
      return resolveConfinedNodePath(projectPath, readRoots, 'project');
    }
    if (projectId === undefined) return undefined;
    const hostDb = ensureHostSqlite(sqlitePath);
    try {
      const mapped = hostDb
        .prepare('SELECT folder_root FROM mcp_opened_folders WHERE project_id = ?')
        .get(projectId) as { readonly folder_root?: string } | undefined;
      const catalogFolder = locateFolderProject(sqlitePath, projectId);
      const candidateFolder = mapped?.folder_root ?? catalogFolder;
      if (candidateFolder !== undefined) {
        return resolveConfinedNodePath(candidateFolder, readRoots, 'project');
      }
      const headTable = hostDb
        .prepare(
          `SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'project_heads'`,
        )
        .get() as { readonly ok?: number } | undefined;
      if (headTable !== undefined) {
        const headRow = hostDb
          .prepare('SELECT 1 AS ok FROM project_heads WHERE project_id = ? LIMIT 1')
          .get(projectId) as { readonly ok?: number } | undefined;
        if (headRow !== undefined) {
          return dirname(sqlitePath);
        }
      }
    } finally {
      hostDb.close();
    }
    throw new JoyMcpError(
      JOY_MCP_ERROR_CODES.PROJECT_NOT_FOUND,
      `Project "${projectId}" was not found in the catalog or opened folders.`,
      'tool',
      -32002,
    );
  };

  const assertConfinedGenerationOutputPath = (rawOutputPath: string): string => {
    const confined = resolveConfinedNodePath(rawOutputPath, allowedOutputRoots, 'output');
    if (
      confined
        .split(/[\\/]+/u)
        .some((seg) => seg.length > 0 && seg.toLowerCase().endsWith('.joyproj'))
    ) {
      throw new JoyMcpError(
        JOY_MCP_ERROR_CODES.MCP_PATH_CONFINEMENT_VIOLATION,
        'Generated outputs cannot be written inside a .joyproj folder.',
        'protocol',
        -32602,
      );
    }
    const safeCheck = resolveSafeOutputPath(confined, {
      allowedRoots: allowedOutputRoots,
      forbidJoyproj: true,
    });
    if (!safeCheck.ok) {
      throw new JoyMcpError(
        JOY_MCP_ERROR_CODES.MCP_PATH_CONFINEMENT_VIOLATION,
        safeCheck.message,
        'protocol',
        -32602,
      );
    }
    return safeCheck.outputPath;
  };

  interface ReadOnlyProjectHeadStore {
    readHead(id: string): ProjectHead | undefined;
  }

  async function withProjectStore<T>(
    query: { readonly projectId?: string; readonly projectPath?: string },
    mode: 'read-only',
    fn: (ctx: {
      readonly projectId: string;
      readonly projectPath?: string;
      readonly headDb: DatabaseSync;
      readonly hostDb: DatabaseSync;
      readonly store: ReadOnlyProjectHeadStore;
    }) => Promise<T> | T,
  ): Promise<T>;
  async function withProjectStore<T>(
    query: { readonly projectId?: string; readonly projectPath?: string },
    mode: 'write',
    fn: (ctx: {
      readonly projectId: string;
      readonly projectPath?: string;
      readonly folder?: ProjectFolderHandle;
      readonly headDb: DatabaseSync;
      readonly hostDb: DatabaseSync;
      readonly store: SqliteProjectHeadStore;
    }) => Promise<T> | T,
  ): Promise<T>;
  async function withProjectStore<T>(
    query: { readonly projectId?: string; readonly projectPath?: string },
    mode: 'read-only' | 'write',
    fn:
      | ((ctx: {
          readonly projectId: string;
          readonly projectPath?: string;
          readonly headDb: DatabaseSync;
          readonly hostDb: DatabaseSync;
          readonly store: ReadOnlyProjectHeadStore;
        }) => Promise<T> | T)
      | ((ctx: {
          readonly projectId: string;
          readonly projectPath?: string;
          readonly folder?: ProjectFolderHandle;
          readonly headDb: DatabaseSync;
          readonly hostDb: DatabaseSync;
          readonly store: SqliteProjectHeadStore;
        }) => Promise<T> | T),
  ): Promise<T> {
    const hostDb = ensureHostSqlite(sqlitePath);
    let openedFolder: ProjectFolderHandle | undefined;
    let folderDb: DatabaseSync | undefined;

    try {
      let resolvedFolderPath: string | undefined;
      let projectId = query.projectId;

      if (query.projectPath !== undefined) {
        const confined = resolveConfinedNodePath(
          query.projectPath,
          resolveEffectiveProjectRoots(),
          'project',
        );
        const discovered = await openProjectFolderDiscover(confined, mode);
        if (!discovered.ok) {
          if (discovered.code === 'busy') {
            throw new JoyMcpError(
              JOY_MCP_ERROR_CODES.DATABASE_LOCKED,
              scrubMcpSecrets(discovered.message),
              'tool',
              -32002,
              { retryable: true, sqliteCode: 'SQLITE_BUSY', reasonCode: discovered.code },
            );
          }
          throw new JoyMcpError(
            JOY_MCP_ERROR_CODES.PROJECT_NOT_FOUND,
            scrubMcpSecrets(discovered.message),
            'tool',
            -32002,
          );
        }
        openedFolder = discovered.value;
        resolvedFolderPath = openedFolder.root;
        if (projectId !== undefined && projectId !== openedFolder.projectId) {
          throw new JoyMcpError(
            JOY_MCP_ERROR_CODES.PROJECT_NOT_FOUND,
            `Project folder contains "${openedFolder.projectId}", not "${projectId}".`,
            'tool',
            -32002,
          );
        }
        projectId = openedFolder.projectId;
        hostDb
          .prepare(
            `INSERT INTO mcp_opened_folders (project_id, folder_root)
             VALUES (?, ?)
             ON CONFLICT(project_id) DO UPDATE SET folder_root = excluded.folder_root`,
          )
          .run(projectId, resolvedFolderPath);
      } else if (projectId !== undefined) {
        const mapped = hostDb
          .prepare('SELECT folder_root FROM mcp_opened_folders WHERE project_id = ?')
          .get(projectId) as { readonly folder_root?: string } | undefined;
        const catalogFolder = locateFolderProject(sqlitePath, projectId);
        const candidateFolder = mapped?.folder_root ?? catalogFolder;
        if (candidateFolder !== undefined) {
          const confined = resolveConfinedNodePath(
            candidateFolder,
            resolveEffectiveProjectRoots(),
            'project',
          );
          const opened = await openProjectFolder(confined, projectId, mode);
          if (!opened.ok) {
            if (opened.code === 'busy') {
              throw new JoyMcpError(
                JOY_MCP_ERROR_CODES.DATABASE_LOCKED,
                scrubMcpSecrets(opened.message),
                'tool',
                -32002,
                { retryable: true, sqliteCode: 'SQLITE_BUSY', reasonCode: opened.code },
              );
            }
            throw new JoyMcpError(
              JOY_MCP_ERROR_CODES.PROJECT_NOT_FOUND,
              scrubMcpSecrets(opened.message),
              'tool',
              -32002,
            );
          }
          openedFolder = opened.value;
          resolvedFolderPath = openedFolder.root;
        }
      }

      if (projectId === undefined) {
        throw new JoyMcpError(
          JOY_MCP_ERROR_CODES.MCP_INVALID_ARGUMENTS,
          'Missing projectId or projectPath.',
          'protocol',
          -32602,
        );
      }

      if (openedFolder !== undefined) {
        if (mode === 'read-only') {
          const immutableUri = `${pathToFileURL(openedFolder.databasePath).href}?immutable=1`;
          folderDb = new DatabaseSync(immutableUri, { readOnly: true });
          const readOnlyStore: ReadOnlyProjectHeadStore = {
            readHead: (id: string) => readSavedProjectHeadFromDatabase(folderDb!, id),
          };
          return await (
            fn as (ctx: {
              readonly projectId: string;
              readonly projectPath?: string;
              readonly headDb: DatabaseSync;
              readonly hostDb: DatabaseSync;
              readonly store: ReadOnlyProjectHeadStore;
            }) => Promise<T> | T
          )({
            projectId,
            ...(resolvedFolderPath === undefined ? {} : { projectPath: resolvedFolderPath }),
            headDb: folderDb,
            hostDb,
            store: readOnlyStore,
          });
        }

        folderDb = new DatabaseSync(openedFolder.databasePath, {
          timeout: DEFAULT_SQLITE_BUSY_TIMEOUT_MS,
        });
        folderDb.exec(`PRAGMA busy_timeout = ${DEFAULT_SQLITE_BUSY_TIMEOUT_MS};`);
        runWithSqliteBusyRetrySync(() => ensureMcpTables(folderDb!));
        const store = new SqliteProjectHeadStore({ database: folderDb });
        return await fn({
          projectId,
          ...(resolvedFolderPath === undefined ? {} : { projectPath: resolvedFolderPath }),
          folder: openedFolder,
          headDb: folderDb,
          hostDb,
          store,
        });
      }

      const store = new SqliteProjectHeadStore({ database: hostDb });
      return await fn({
        projectId,
        headDb: hostDb,
        hostDb,
        store,
      });
    } finally {
      try {
        folderDb?.close();
      } catch {
        // ignore close cleanup errors
      }
      if (openedFolder !== undefined && !openedFolder.closed) {
        await openedFolder.close();
      }
      try {
        hostDb.close();
      } catch {
        // ignore close cleanup errors
      }
    }
  }

  return {
    hostVersion: options.hostVersion ?? JOY_MCP_HOST_VERSION,
    available: true,
    platform: process.platform,
    get allowedProjectRoots(): readonly string[] {
      return resolveEffectiveProjectRoots();
    },
    allowedOutputRoots,

    resolveConfinedPath(rawPath: string, rootKind: 'project' | 'output'): string {
      return resolveConfinedNodePath(
        rawPath,
        rootKind === 'project' ? resolveEffectiveProjectRoots() : allowedOutputRoots,
        rootKind,
      );
    },

    async getGeometrySidecarCapability(): Promise<JoyMcpGeometrySidecarCapability> {
      const discovery = await discoverGeometrySidecar({
        projectRoots: [...resolveEffectiveProjectRoots(), ...allowedOutputRoots],
      });
      return toMcpGeometrySidecarCapability(discovery);
    },

    async getStockProvidersStatus(): Promise<readonly JoyMcpStockProviderStatus[]> {
      return listStockProvidersStatus();
    },

    async openProject(query: JoyMcpProjectQuery): Promise<JoyMcpProjectSnapshot> {
      try {
        return await withProjectStore(query, 'read-only', ({ projectId, projectPath, store }) => {
          const head = store.readHead(projectId);
          if (head === undefined) {
            throw new JoyMcpError(
              JOY_MCP_ERROR_CODES.PROJECT_NOT_FOUND,
              `Project "${projectId}" was not found.`,
              'tool',
              -32002,
            );
          }
          return buildSnapshot(head, projectPath ? 'joyproj-folder' : 'sqlite-native');
        });
      } catch (error) {
        translateHostError(error);
      }
    },

    async inspectProject(query: JoyMcpProjectQuery): Promise<JoyMcpProjectInspection> {
      try {
        const effectiveProjectRoots = resolveEffectiveProjectRoots();
        const geometryDiscovery = await discoverGeometrySidecar({
          projectRoots: [...effectiveProjectRoots, ...allowedOutputRoots],
        });
        const geometryCapability = toMcpGeometrySidecarCapability(geometryDiscovery);
        return await withProjectStore(
          query,
          'read-only',
          ({ projectId, projectPath, hostDb, store }) => {
            const head = store.readHead(projectId);
            if (head === undefined) {
              throw new JoyMcpError(
                JOY_MCP_ERROR_CODES.PROJECT_NOT_FOUND,
                `Project "${projectId}" was not found.`,
                'tool',
                -32002,
              );
            }
            return buildInspection(
              head,
              projectPath ? 'joyproj-folder' : 'sqlite-native',
              geometryCapability,
              query.compact === true
                ? {
                    ...(query.budgetTier === undefined ? {} : { budgetTier: query.budgetTier }),
                    hostDb,
                    allowedProjectRoots: effectiveProjectRoots,
                    ...(projectPath === undefined ? {} : { projectPath }),
                  }
                : undefined,
            );
          },
        );
      } catch (error) {
        translateHostError(error);
      }
    },

    async discoverTargets(
      query: JoyMcpProjectQuery & {
        readonly kind: JoyMcpTargetKind;
        readonly offset: number;
        readonly limit: number;
        readonly query?: string;
        readonly mediaKind?: 'all' | 'image' | 'video';
        readonly provider?: 'all' | JoyMcpStockProviderId;
        readonly page?: number;
      },
    ): Promise<JoyMcpTargetsDiscoveryResult> {
      try {
        if (query.kind === 'stock') {
          const result = await searchStockAssets({
            query: query.query ?? '',
            kind: query.mediaKind ?? 'all',
            provider: query.provider ?? 'all',
            limit: query.limit,
            page: query.page ?? 1,
          });
          return {
            kind: 'stock',
            query: result.query,
            mediaKind: result.kind,
            page: result.page,
            items: result.items.map((item) => toPublicStockAssetItem(item)),
            configuredProviders: result.configuredProviders,
            providerErrors: result.providerErrors,
          };
        }
        const projectTargetKind = query.kind;
        return await withProjectStore(query, 'read-only', ({ projectId, store }) => {
          const head = store.readHead(projectId);
          if (head === undefined) {
            throw new JoyMcpError(
              JOY_MCP_ERROR_CODES.PROJECT_NOT_FOUND,
              `Project "${projectId}" was not found.`,
              'tool',
              -32002,
            );
          }
          return buildTargetsDiscovery(head, projectTargetKind, query.offset, query.limit);
        });
      } catch (error) {
        translateHostError(error);
      }
    },

    async applyEdit(input): Promise<JoyMcpEditReceipt> {
      try {
        if (input.operation.kind.startsWith('scene.')) {
          const effectiveRoots = resolveEffectiveProjectRoots();
          if (input.operation.kind === 'scene.importAndPlace') {
            const htmlOp = input.operation as Extract<
              JoyMcpOperation,
              { readonly kind: 'scene.importAndPlace' }
            >;
            const rawHtmlPath =
              htmlOp.sceneDir ?? htmlOp.htmlPath ?? htmlOp.filePath ?? htmlOp.path;
            const isHtmlSceneOp =
              htmlOp.html !== undefined || htmlOp.files !== undefined || rawHtmlPath !== undefined;
            if (isHtmlSceneOp) {
              const loaded =
                htmlOp.html === undefined && rawHtmlPath !== undefined
                  ? loadConfinedHtmlSceneFromDisk(rawHtmlPath, effectiveRoots)
                  : undefined;
              const entryPath = htmlOp.entryPath ?? loaded?.entryPath ?? 'index.html';
              const htmlContent = htmlOp.html ?? loaded?.html;
              if (htmlContent === undefined || htmlContent.trim().length === 0) {
                throw new JoyMcpError(
                  JOY_MCP_ERROR_CODES.OPERATION_VALIDATION_FAILED,
                  'scene.importAndPlace requires non-empty html or a valid confined HTML scene path.',
                  'tool',
                  -32002,
                );
              }
              const inlineFiles: Record<string, string> = {
                ...(loaded?.inlineFiles ?? {}),
                [entryPath]: htmlContent,
              };
              if (htmlOp.files !== undefined) {
                for (const [relPath, fileBody] of Object.entries(htmlOp.files)) {
                  const safeRel = normalizeRelativeSidecarPath(relPath, 'scene.importAndPlace');
                  inlineFiles[safeRel] = fileBody;
                }
              }
              const idPrefix =
                input.idempotencyKey.replace(/[^A-Za-z0-9_-]/gu, '').slice(-10) ||
                randomUUID().slice(0, 8);
              const sceneId = htmlOp.sceneId ?? loaded?.manifestSceneId ?? `scene-${idPrefix}`;
              const title = htmlOp.title ?? loaded?.manifestTitle ?? sceneId;
              const targetTrackId =
                htmlOp.trackId ??
                (htmlOp.targetTrack === 'new-visual-track'
                  ? 'new-visual-track'
                  : htmlOp.targetTrack);
              return await withProjectStore(
                { projectId: input.projectId },
                'write',
                ({ projectId, headDb, store }) => {
                  const savedHead = store.readHead(projectId);
                  const requestDigest = sha256Hex(
                    stableJson({
                      expectedRevision: input.expectedRevision,
                      operation: input.operation,
                    }),
                  );
                  const replay = readMcpOperationReplay<JoyMcpEditReceipt>(
                    headDb,
                    projectId,
                    'joy_edit',
                    input.idempotencyKey,
                    requestDigest,
                    'joy_edit',
                  );
                  if (replay !== undefined) return replay;

                  const head = checkProjectHead(savedHead, projectId, input.expectedRevision);
                  const resolvedFps = htmlOp.fps ?? loaded?.manifestFps;
                  const resolvedTransparent =
                    htmlOp.transparentBackground ?? loaded?.manifestTransparentBackground;
                  const applied = applyHtmlSceneToBundle(head, {
                    sceneId,
                    title,
                    entryPath,
                    html: htmlContent,
                    inlineFiles,
                    ...(htmlOp.width === undefined ? {} : { width: htmlOp.width }),
                    ...(htmlOp.height === undefined ? {} : { height: htmlOp.height }),
                    ...(resolvedFps === undefined ? {} : { fps: resolvedFps }),
                    startUs: htmlOp.startUs,
                    durationUs: htmlOp.durationUs,
                    ...(targetTrackId === undefined ? {} : { trackId: targetTrackId }),
                    ...(resolvedTransparent === undefined
                      ? {}
                      : { transparentBackground: resolvedTransparent }),
                    placeOnTimeline: true,
                    idPrefix,
                    ...(htmlOp.clipId === undefined ? {} : { clipIdOverride: htmlOp.clipId }),
                  });
                  return commitMcpEditTransaction({
                    headDb,
                    store,
                    projectId,
                    head,
                    expectedRevision: input.expectedRevision,
                    idempotencyKey: input.idempotencyKey,
                    requestDigest,
                    operationKind: input.operation.kind,
                    operationDigest: sha256Hex(stableJson(input.operation)),
                    bundle: applied.bundle,
                    extraReceiptFields: {
                      sceneId: applied.sceneId,
                      clipId: applied.clipId,
                      ...(applied.visualObjectId === undefined
                        ? {}
                        : { objectId: applied.visualObjectId }),
                      ...(applied.trackId === undefined ? {} : { trackId: applied.trackId }),
                      mode: 'imported',
                    },
                  });
                },
              );
            }
          }
          const op = input.operation as unknown as ScenePlacementOperationSpec;
          if (op.kind === 'scene.importAndPlace') {
            if (typeof op.glbPath === 'string') {
              validateConfinedPathSyntax(op.glbPath, effectiveRoots, 'project');
            }
            if (typeof op.scultaSource === 'string') {
              validateConfinedPathSyntax(op.scultaSource, effectiveRoots, 'project');
            }
          }
          const needsAsyncIntake =
            op.kind === 'scene.importAndPlace' &&
            (op.scultaSource !== undefined ||
              op.scultaInlineSource !== undefined ||
              op.presetFallback !== undefined);
          let resolvedIntake:
            Awaited<ReturnType<typeof resolveScenePlacementIntakeOutsideTx>> | undefined;
          if (needsAsyncIntake) {
            const replayCheck = await withProjectStore(
              { projectId: input.projectId },
              'read-only',
              ({ projectId, headDb, store }) =>
                precheckScenePlacementReplayOrRevision({
                  projectId,
                  headDb,
                  store: store as unknown as SqliteProjectHeadStore,
                  toolName: 'joy_edit',
                  idempotencyKey: input.idempotencyKey,
                  expectedRevision: input.expectedRevision,
                  operation: op,
                }),
            );
            if (replayCheck.kind === 'replay') {
              return formatSceneReceiptForMcp(replayCheck.receipt);
            }
            resolvedIntake = await resolveScenePlacementIntakeOutsideTx({
              operation: op,
              allowedGlbRoots: effectiveRoots,
              projectRoots: [...effectiveRoots, ...allowedOutputRoots],
            });
          }
          return await withProjectStore(
            { projectId: input.projectId },
            'write',
            ({ projectId, projectPath, headDb, store }) => {
              const receipt = executeScenePlacementWithIntakeStore({
                projectId,
                store,
                headDb,
                storageRoot: projectPath ?? dirname(sqlitePath),
                ...(projectPath === undefined ? {} : { projectFolderRoot: projectPath }),
                allowedGlbRoots: effectiveRoots,
                toolName: 'joy_edit',
                idempotencyKey: input.idempotencyKey,
                expectedRevision: input.expectedRevision,
                operation: op,
                ...(resolvedIntake?.preloadedGlb === undefined
                  ? {}
                  : { preloadedGlb: resolvedIntake.preloadedGlb }),
                ...(resolvedIntake?.sidecarMetadata === undefined
                  ? {}
                  : { sidecarMetadata: resolvedIntake.sidecarMetadata }),
              });
              pruneMcpUndoStack(headDb, projectId);
              return formatSceneReceiptForMcp(receipt);
            },
          );
        }
        if (input.operation.kind === 'stock.importAndPlace') {
          const op = input.operation as Extract<
            JoyMcpOperation,
            { readonly kind: 'stock.importAndPlace' }
          >;
          try {
            parseStockAssetId(op.stockId);
          } catch (error) {
            throw new JoyMcpError(
              JOY_MCP_ERROR_CODES.OPERATION_VALIDATION_FAILED,
              toSafeStockErrorMessage(error, 'Invalid stock asset ID.'),
              'tool',
              -32002,
            );
          }
          const requestDigest = sha256Hex(
            stableJson({
              expectedRevision: input.expectedRevision,
              operation: op,
            }),
          );
          const precheck = await withProjectStore(
            { projectId: input.projectId },
            'read-only',
            ({ projectId, headDb, store }) => {
              const savedHead = store.readHead(projectId);
              const replay = readMcpOperationReplay<JoyMcpEditReceipt>(
                headDb,
                projectId,
                'joy_edit',
                input.idempotencyKey,
                requestDigest,
                'joy_edit',
              );
              if (replay !== undefined) return { kind: 'replay' as const, receipt: replay };
              const head = checkProjectHead(savedHead, projectId, input.expectedRevision);
              precheckStockPlacementRequest(head, {
                ...(op.trackId === undefined ? {} : { trackId: op.trackId }),
                ...(op.startUs === undefined ? {} : { startUs: op.startUs }),
                ...(op.durationUs === undefined ? {} : { durationUs: op.durationUs }),
              });
              return { kind: 'proceed' as const, preDownloadRevision: head.revision };
            },
          );
          if (precheck.kind === 'replay') {
            return precheck.receipt;
          }

          let downloaded: Awaited<ReturnType<typeof downloadStockAssetToLibrary>>;
          try {
            downloaded = await downloadStockAssetToLibrary({
              stockId: op.stockId,
              libraryDirectory: resolveAssetLibraryDirectory(),
            });
          } catch (error) {
            throw new JoyMcpError(
              JOY_MCP_ERROR_CODES.OPERATION_VALIDATION_FAILED,
              toSafeStockErrorMessage(error, STOCK_DOWNLOAD_ERROR),
              'tool',
              -32002,
            );
          }

          return await withProjectStore(
            { projectId: input.projectId },
            'write',
            async ({ projectId, folder, headDb, store }) => {
              const savedHead = store.readHead(projectId);
              const replay = readMcpOperationReplay<JoyMcpEditReceipt>(
                headDb,
                projectId,
                'joy_edit',
                input.idempotencyKey,
                requestDigest,
                'joy_edit',
              );
              if (replay !== undefined) return replay;

              const head = checkProjectHead(savedHead, projectId, precheck.preDownloadRevision);
              let staged: Awaited<ReturnType<typeof stageStockAssetInFolder>>;
              try {
                staged =
                  folder !== undefined
                    ? await stageStockAssetInFolder(folder, head, downloaded)
                    : await stageStockAssetInSqliteStorage(sqlitePath, head, downloaded);
              } catch (error) {
                throw new JoyMcpError(
                  JOY_MCP_ERROR_CODES.OPERATION_VALIDATION_FAILED,
                  'Failed to stage verified stock asset into project storage.',
                  'tool',
                  -32002,
                  error instanceof CommandFailure && error.code === 'ASSET_UNSAFE_SOURCE'
                    ? { reasonCode: 'ASSET_UNSAFE_SOURCE' }
                    : undefined,
                );
              }

              const updated = buildStockProjectUpdateBundle(head, staged.asset, downloaded, {
                requestKey: `mcp-edit-${input.idempotencyKey}`,
                ...(op.trackId === undefined ? {} : { trackId: op.trackId }),
                ...(op.startUs === undefined ? {} : { startUs: op.startUs }),
                ...(op.durationUs === undefined ? {} : { durationUs: op.durationUs }),
              });

              const attribution = {
                provider: downloaded.attribution.provider,
                author: downloaded.attribution.author,
                ...(downloaded.attribution.authorUrl === undefined
                  ? {}
                  : { authorUrl: downloaded.attribution.authorUrl }),
                ...(downloaded.attribution.sourceUrl === undefined
                  ? {}
                  : { sourceUrl: downloaded.attribution.sourceUrl }),
              };
              try {
                return commitMcpEditTransaction({
                  headDb,
                  store,
                  projectId,
                  head,
                  expectedRevision: precheck.preDownloadRevision,
                  idempotencyKey: input.idempotencyKey,
                  requestDigest,
                  operationKind: op.kind,
                  operationDigest: sha256Hex(stableJson(op)),
                  bundle: updated.bundle,
                  extraReceiptFields: {
                    assetId: staged.asset.id,
                    ...(updated.placement === undefined
                      ? {}
                      : {
                          clipId: updated.placement.clipId,
                          trackId: updated.placement.trackId,
                        }),
                    sourceSha256: downloaded.sha256,
                    ...(downloaded.attributionTracked === undefined
                      ? {}
                      : { attributionTracked: downloaded.attributionTracked }),
                    attribution,
                  },
                  ...(folder === undefined && staged.sqliteOriginalPath !== undefined
                    ? {
                        beforeReceiptInsert: (txDb) =>
                          upsertNativeLocalAssetRow(txDb, staged.asset, staged.sqliteOriginalPath!),
                      }
                    : {}),
                });
              } catch (error) {
                if (error instanceof JoyMcpError) throw error;
                throw new JoyMcpError(
                  JOY_MCP_ERROR_CODES.OPERATION_VALIDATION_FAILED,
                  'Failed to commit stock import and timeline placement.',
                  'tool',
                  -32002,
                );
              }
            },
          );
        }
        return await withProjectStore(
          { projectId: input.projectId },
          'write',
          ({ projectId, headDb, store }) => {
            const savedHead = store.readHead(projectId);
            const requestDigest = sha256Hex(
              stableJson({
                expectedRevision: input.expectedRevision,
                operation: input.operation,
              }),
            );
            const existingRow = readMcpOperationReplay<JoyMcpEditReceipt>(
              headDb,
              projectId,
              'joy_edit',
              input.idempotencyKey,
              requestDigest,
              'joy_edit',
            );
            if (existingRow !== undefined) return existingRow;

            const head = checkProjectHead(savedHead, projectId, input.expectedRevision);
            const nextBundle = compileMcpEditorOperation(
              head,
              input.operation,
              input.idempotencyKey,
            );
            const summary = summarizeBatchItemReceipt(0, input.operation, head.bundle, nextBundle);
            return commitMcpEditTransaction({
              headDb,
              store,
              projectId,
              head,
              expectedRevision: input.expectedRevision,
              idempotencyKey: input.idempotencyKey,
              requestDigest,
              operationKind: input.operation.kind,
              operationDigest: sha256Hex(stableJson(input.operation)),
              bundle: nextBundle,
              extraReceiptFields: {
                ...(summary.clipId === undefined ? {} : { clipId: summary.clipId }),
                ...(summary.objectId === undefined ? {} : { objectId: summary.objectId }),
                ...(summary.trackId === undefined ? {} : { trackId: summary.trackId }),
              },
            });
          },
        );
      } catch (error) {
        if (
          input.operation.kind === 'stock.importAndPlace' &&
          !(error instanceof JoyMcpError) &&
          !(error instanceof CommandFailure)
        ) {
          throw new JoyMcpError(
            JOY_MCP_ERROR_CODES.OPERATION_VALIDATION_FAILED,
            toSafeStockErrorMessage(error, 'Stock import and placement failed.'),
            'tool',
            -32002,
          );
        }
        translateHostError(error);
      }
    },

    async applyEditBatch(input): Promise<JoyMcpEditReceipt> {
      try {
        if (input.operations.length === 1) {
          const singleOp = input.operations[0]!;
          if (singleOp.kind.startsWith('scene.') || singleOp.kind === 'stock.importAndPlace') {
            const receipt = await this.applyEdit({
              projectId: input.projectId,
              expectedRevision: input.expectedRevision,
              idempotencyKey: input.idempotencyKey,
              operation: singleOp,
            });
            const singleItem: JoyMcpEditBatchItemReceipt = {
              index: 0,
              operationKind: receipt.operationKind,
              ...(receipt.assetId === undefined ? {} : { assetId: receipt.assetId }),
              ...(receipt.sceneId === undefined ? {} : { sceneId: receipt.sceneId }),
              ...(receipt.clipId === undefined ? {} : { clipId: receipt.clipId }),
              ...(receipt.objectId === undefined ? {} : { objectId: receipt.objectId }),
              ...(receipt.trackId === undefined ? {} : { trackId: receipt.trackId }),
            };
            return {
              ...receipt,
              appliedCount: 1,
              results: [singleItem],
            };
          }
        } else {
          for (let index = 0; index < input.operations.length; index++) {
            const op = input.operations[index]!;
            if (op.kind.startsWith('scene.') || op.kind === 'stock.importAndPlace') {
              throw new JoyMcpError(
                JOY_MCP_ERROR_CODES.OPERATION_VALIDATION_FAILED,
                `operations[${index}]: Operation kind "${op.kind}" cannot be combined in a multi-operation batch; submit it as a standalone joy_edit call.`,
                'tool',
                -32002,
                { operationIndex: index, operationKind: op.kind },
              );
            }
          }
        }
        return await withProjectStore(
          { projectId: input.projectId },
          'write',
          ({ projectId, headDb, store }) => {
            const savedHead = store.readHead(projectId);
            const requestDigest = sha256Hex(
              stableJson({
                expectedRevision: input.expectedRevision,
                operations: input.operations,
              }),
            );
            const existingRow = readMcpOperationReplay<JoyMcpEditReceipt>(
              headDb,
              projectId,
              'joy_edit',
              input.idempotencyKey,
              requestDigest,
              'joy_edit',
            );
            if (existingRow !== undefined) return existingRow;

            const head = checkProjectHead(savedHead, projectId, input.expectedRevision);
            let workingHead: ProjectHead = head;
            const results: JoyMcpEditBatchItemReceipt[] = [];
            const visualObjectRefs = new Map<string, string>();
            for (let index = 0; index < input.operations.length; index++) {
              const rawOp = input.operations[index]!;
              let op: JoyMcpOperation = rawOp;
              if (
                (rawOp.kind === 'motion.setKeyframe' || rawOp.kind === 'motion.removeKeyframe') &&
                rawOp.binding.ownerRef !== undefined &&
                rawOp.binding.ownerRef.kind === 'visual-object'
              ) {
                const resolvedOwnerId = visualObjectRefs.get(rawOp.binding.ownerRef.ref);
                if (resolvedOwnerId === undefined) {
                  throw new JoyMcpError(
                    JOY_MCP_ERROR_CODES.OPERATION_VALIDATION_FAILED,
                    `operations[${index}]: Unresolved binding.ownerRef "${rawOp.binding.ownerRef.ref}" in operations[].`,
                    'tool',
                    -32002,
                    {
                      operationIndex: index,
                      operationKind: rawOp.kind,
                      reasonCode: 'EDIT_MOTION_TARGET_MISSING',
                    },
                  );
                }
                const { ownerRef: _omittedRef, ...bindingRest } = rawOp.binding;
                op = {
                  ...rawOp,
                  binding: { ...bindingRest, ownerId: resolvedOwnerId },
                } as JoyMcpOperation;
              }
              const prevBundle = workingHead.bundle;
              let nextBundle: ProjectDocumentBundle;
              try {
                nextBundle = compileMcpEditorOperation(
                  workingHead,
                  op,
                  `${input.idempotencyKey}-op${index}`,
                );
              } catch (error) {
                if (error instanceof JoyMcpError) {
                  throw new JoyMcpError(
                    error.code,
                    `operations[${index}]: ${error.message}`,
                    error.kind,
                    error.rpcCode,
                    { ...(error.details ?? {}), operationIndex: index, operationKind: op.kind },
                  );
                }
                if (error instanceof CommandFailure) {
                  throw new JoyMcpError(
                    JOY_MCP_ERROR_CODES.OPERATION_VALIDATION_FAILED,
                    `operations[${index}]: ${error.message}`,
                    'tool',
                    -32002,
                    {
                      operationIndex: index,
                      operationKind: op.kind,
                      reasonCode: error.code,
                    },
                  );
                }
                const message = error instanceof Error ? error.message : String(error);
                throw new JoyMcpError(
                  JOY_MCP_ERROR_CODES.OPERATION_VALIDATION_FAILED,
                  `operations[${index}]: ${message}`,
                  'tool',
                  -32002,
                  { operationIndex: index, operationKind: op.kind },
                );
              }
              const itemReceipt = summarizeBatchItemReceipt(index, op, prevBundle, nextBundle);
              const outputRef = (
                rawOp as { readonly outputRef?: { readonly kind?: string; readonly ref?: string } }
              ).outputRef;
              if (
                outputRef?.kind === 'visual-object' &&
                typeof outputRef.ref === 'string' &&
                itemReceipt.objectId !== undefined
              ) {
                visualObjectRefs.set(outputRef.ref, itemReceipt.objectId);
              }
              results.push(itemReceipt);
              workingHead = { ...workingHead, bundle: nextBundle };
            }
            const singleItem = results.length === 1 ? results[0] : undefined;
            return commitMcpEditTransaction({
              headDb,
              store,
              projectId,
              head,
              expectedRevision: input.expectedRevision,
              idempotencyKey: input.idempotencyKey,
              requestDigest,
              operationKind: input.operations.length === 1 ? input.operations[0]!.kind : 'batch',
              operationDigest: sha256Hex(stableJson(input.operations)),
              bundle: workingHead.bundle,
              extraReceiptFields: {
                appliedCount: input.operations.length,
                results,
                ...(singleItem?.clipId === undefined ? {} : { clipId: singleItem.clipId }),
                ...(singleItem?.objectId === undefined ? {} : { objectId: singleItem.objectId }),
                ...(singleItem?.trackId === undefined ? {} : { trackId: singleItem.trackId }),
              },
            });
          },
        );
      } catch (error) {
        translateHostError(error);
      }
    },

    async undoEdit(input): Promise<JoyMcpUndoReceipt> {
      try {
        return await withProjectStore(
          { projectId: input.projectId },
          'write',
          ({ projectId, headDb, store }) => {
            const requestDigest = sha256Hex(
              stableJson({ expectedRevision: input.expectedRevision }),
            );
            const readReplay = () =>
              readMcpOperationReplay<JoyMcpUndoReceipt>(
                headDb,
                projectId,
                'joy_undo',
                input.idempotencyKey,
                requestDigest,
                'joy_undo',
              );
            const existing = readReplay();
            if (existing !== undefined) return existing;

            const head = store.readHead(projectId);
            if (head === undefined) {
              throw new JoyMcpError(
                JOY_MCP_ERROR_CODES.PROJECT_NOT_FOUND,
                `Project "${projectId}" was not found.`,
                'tool',
                -32002,
              );
            }
            if (head.revision !== input.expectedRevision) {
              const replay = readReplay();
              if (replay !== undefined) return replay;
              throw new JoyMcpError(
                JOY_MCP_ERROR_CODES.REVISION_CONFLICT,
                `Expected revision "${input.expectedRevision}", but current saved revision is "${head.revision}".`,
                'tool',
                -32002,
                { expectedRevision: input.expectedRevision, actualRevision: head.revision },
              );
            }

            const stackRow = headDb
              .prepare(
                `SELECT seq, base_revision, base_bundle_json FROM mcp_undo_stack
                 WHERE project_id = ? AND applied_revision = ? AND undone = 0
                 ORDER BY seq DESC LIMIT 1`,
              )
              .get(projectId, input.expectedRevision) as
              | {
                  readonly seq: number;
                  readonly base_revision: string;
                  readonly base_bundle_json: string;
                }
              | undefined;

            let baseRevision: string | undefined = stackRow?.base_revision;
            let baseBundle: ProjectDocumentBundle | undefined =
              stackRow === undefined
                ? undefined
                : (JSON.parse(stackRow.base_bundle_json) as ProjectDocumentBundle);

            if (baseBundle === undefined || baseRevision === undefined) {
              const hasActiveMcpUndoHistory =
                headDb
                  .prepare(
                    'SELECT 1 AS ok FROM mcp_undo_stack WHERE project_id = ? AND undone = 0 LIMIT 1',
                  )
                  .get(projectId) !== undefined;
              const priorUndoReceipts = headDb
                .prepare(
                  `SELECT receipt_json FROM mcp_operation_receipts
                   WHERE project_id = ? AND tool_name = 'joy_undo'`,
                )
                .all(projectId) as Array<{ readonly receipt_json: string }>;
              const isPriorUndoRevision = priorUndoReceipts.some((row) => {
                try {
                  return (
                    (JSON.parse(row.receipt_json) as { readonly revision?: unknown }).revision ===
                    input.expectedRevision
                  );
                } catch {
                  return false;
                }
              });
              if (!hasActiveMcpUndoHistory && !isPriorUndoRevision) {
                const nativeUndo = store.readUndoHead(projectId, input.expectedRevision);
                if (nativeUndo !== undefined) {
                  baseRevision = nativeUndo.revision;
                  baseBundle = nativeUndo.bundle;
                }
              }
            }

            if (baseBundle === undefined || baseRevision === undefined) {
              const replay = readReplay();
              if (replay !== undefined) return replay;
              throw new JoyMcpError(
                JOY_MCP_ERROR_CODES.OPERATION_VALIDATION_FAILED,
                `No undo snapshot is available for revision "${input.expectedRevision}".`,
                'tool',
                -32002,
              );
            }

            const attribution: { disposition?: 'new' | 'replay' } = {};
            let receiptOut: JoyMcpUndoReceipt | undefined;
            try {
              store.commitWithUndo(
                {
                  projectId,
                  requestKey: `mcp-undo:${input.idempotencyKey}`,
                  expectedRevision: input.expectedRevision,
                  bundle: baseBundle,
                  policyDigest: 'joy-media-mcp-undo-v1',
                  operationDigest: sha256Hex(`undo:${input.expectedRevision}:${baseRevision}`),
                },
                undefined,
                attribution,
                (txDb) => {
                  const row = txDb
                    .prepare('SELECT revision FROM project_heads WHERE project_id = ?')
                    .get(projectId) as { readonly revision: string } | undefined;
                  const resultingRevision = row?.revision ?? '';
                  if (stackRow !== undefined) {
                    txDb
                      .prepare('UPDATE mcp_undo_stack SET undone = 1 WHERE seq = ?')
                      .run(stackRow.seq);
                    txDb
                      .prepare(
                        `UPDATE mcp_undo_stack
                         SET applied_revision = ?
                         WHERE seq = (
                           SELECT seq FROM mcp_undo_stack
                           WHERE project_id = ? AND applied_revision = ? AND undone = 0
                           ORDER BY seq DESC LIMIT 1
                         )`,
                      )
                      .run(resultingRevision, projectId, baseRevision);
                  }
                  const remainingUndoDepth = computeContiguousMcpUndoDepth(
                    txDb,
                    projectId,
                    resultingRevision,
                  );
                  const receipt: JoyMcpUndoReceipt = {
                    projectId,
                    previousRevision: input.expectedRevision,
                    revision: resultingRevision,
                    undoneRevision: input.expectedRevision,
                    restoredRevision: baseRevision,
                    receiptId: `undo-${resultingRevision}`,
                    replayed: false,
                    remainingUndoDepth,
                  };
                  const inserted = txDb
                    .prepare(
                      `INSERT OR IGNORE INTO mcp_operation_receipts
                       (project_id, tool_name, idempotency_key, request_digest, receipt_json, created_at)
                       VALUES (?, 'joy_undo', ?, ?, ?, ?)`,
                    )
                    .run(
                      projectId,
                      input.idempotencyKey,
                      requestDigest,
                      JSON.stringify(receipt),
                      Date.now(),
                    );
                  if (inserted.changes === 0) {
                    // Roll back the head change before resolving the already-persisted receipt.
                    throw new Error('Undo receipt already exists.');
                  }
                  receiptOut = receipt;
                },
              );
            } catch (error) {
              const replay = readReplay();
              if (replay !== undefined) return replay;
              if (error instanceof StaleProjectHeadError) {
                const actualRevision = store.readHead(projectId)?.revision ?? null;
                throw new JoyMcpError(
                  JOY_MCP_ERROR_CODES.REVISION_CONFLICT,
                  `Concurrent undo conflict: expected "${input.expectedRevision}", actual is "${actualRevision}".`,
                  'tool',
                  -32002,
                  { expectedRevision: input.expectedRevision, actualRevision },
                );
              }
              throw error;
            }
            if (attribution.disposition === 'replay' || receiptOut === undefined) {
              const replay = readReplay();
              if (replay !== undefined) return replay;
              throw new Error('Persisted undo receipt is missing.');
            }
            return receiptOut;
          },
        );
      } catch (error) {
        translateHostError(error);
      }
    },

    async renderProject(input): Promise<JoyMcpRenderReceipt> {
      try {
        if (input.deliver === true && input.jobId !== undefined) {
          await withProjectStore(
            { projectId: input.projectId },
            'read-only',
            ({ projectId, store }) => {
              const head = store.readHead(projectId);
              if (head === undefined) {
                throw new JoyMcpError(
                  JOY_MCP_ERROR_CODES.PROJECT_NOT_FOUND,
                  `Project "${projectId}" was not found.`,
                  'tool',
                  -32002,
                );
              }
              if (
                input.expectedRevision !== undefined &&
                head.revision !== input.expectedRevision
              ) {
                throw new JoyMcpError(
                  JOY_MCP_ERROR_CODES.REVISION_CONFLICT,
                  `Expected revision "${input.expectedRevision}", but current saved revision is "${head.revision}".`,
                  'tool',
                  -32002,
                  { expectedRevision: input.expectedRevision, actualRevision: head.revision },
                );
              }
            },
          );
          const delivered = await deliverOrStatusFilmJob({
            sqlitePath,
            jobId: input.jobId,
            deliver: true,
            ...(input.maxWaitMs === undefined ? {} : { maxWaitMs: input.maxWaitMs }),
            ...(input.expectedRevision === undefined
              ? {}
              : { expectedRevision: input.expectedRevision }),
          });
          if (delivered.projectId !== input.projectId) {
            throw new JoyMcpError(
              JOY_MCP_ERROR_CODES.JOB_NOT_FOUND,
              `Render job "${input.jobId}" does not belong to project "${input.projectId}".`,
              'tool',
              -32002,
            );
          }
          if ('outputSha256' in delivered) {
            const confinedOut = resolveConfinedNodePath(
              delivered.outputPath,
              allowedOutputRoots,
              'output',
            );
            const outputBytes = existsSync(confinedOut)
              ? (await import('node:fs')).statSync(confinedOut).size
              : undefined;
            const receipt: JoyMcpRenderReceipt = {
              jobId: delivered.jobId,
              status: 'completed',
              projectId: delivered.projectId,
              revision: delivered.revision,
              preset: 'master',
              format: 'mp4',
              outputPath: confinedOut,
              outputSha256: delivered.outputSha256,
              sha256: delivered.sha256,
              ...(outputBytes === undefined ? {} : { bytes: outputBytes }),
              dimensions: delivered.dimensions,
              frameCount: delivered.frameCount,
              rate: delivered.rate,
              durationUs: delivered.durationUs,
              videoEndPtsUs: delivered.videoEndPtsUs,
              audioChannels: delivered.audioChannels,
              audioSampleRate: delivered.audioSampleRate,
              audioPeakDb: delivered.audioPeakDb,
              avSyncOffsetUs: delivered.avSyncOffsetUs,
              primingCompensationUs: delivered.primingCompensationUs,
              avSyncWithinOneFrame: delivered.avSyncWithinOneFrame,
              samplePts: delivered.samplePts,
              coverage: delivered.coverage,
              checkedFrames: delivered.checkedFrames,
              contactSheetPath: delivered.contactSheetPath,
              seamFrames: delivered.seamFrames,
              textCrops: delivered.textCrops,
              compositor: delivered.compositor,
              encoder: delivered.encoder,
              maxQueueDepth: delivered.maxQueueDepth,
              requestDigest: delivered.requestDigest,
              elapsedMs: delivered.elapsedMs,
              replayed: delivered.replayed,
            };
            runWithSqliteBusyRetrySync(() => {
              const db = ensureHostSqlite(sqlitePath);
              try {
                db.prepare(
                  "UPDATE mcp_render_jobs SET status = 'completed', receipt_json = ? WHERE job_id = ?",
                ).run(JSON.stringify(receipt), delivered.jobId);
              } finally {
                db.close();
              }
            });
            const active = activeJobs.get(delivered.jobId);
            if (active !== undefined) {
              active.status = 'completed';
              activeJobs.delete(delivered.jobId);
            }
            return receipt;
          }
          throw new JoyMcpError(
            JOY_MCP_ERROR_CODES.RENDER_FAILED,
            `Master job "${input.jobId}" did not reach decoded delivery.`,
            'tool',
            -32002,
          );
        }

        if (input.expectedRevision === undefined || input.idempotencyKey === undefined) {
          throw new JoyMcpError(
            JOY_MCP_ERROR_CODES.MCP_INVALID_ARGUMENTS,
            'joy_render requires expectedRevision and idempotencyKey unless deliver=true with jobId.',
            'protocol',
            -32602,
          );
        }
        const expectedRevision = input.expectedRevision;
        const idempotencyKey = input.idempotencyKey;

        const confinedOut = resolveConfinedNodePath(
          input.outputPath ?? '',
          allowedOutputRoots,
          'output',
        );
        const isFilmPreset = input.preset === 'workprint' || input.preset === 'master';
        const requestDigest = sha256Hex(
          stableJson(
            isFilmPreset
              ? {
                  expectedRevision,
                  preset: input.preset,
                  format: input.format,
                  outputPath: confinedOut,
                  startUs: input.startUs ?? null,
                  endUs: input.endUs ?? null,
                  width: input.width ?? null,
                  height: input.height ?? null,
                  quality: input.quality ?? null,
                  rate: input.rate ?? null,
                  proofFrameIndex: input.proofFrameIndex ?? null,
                  strictRange: input.strictRange === true,
                }
              : {
                  expectedRevision,
                  preset: input.preset,
                  format: input.format,
                  outputPath: confinedOut,
                  timeUs: input.timeUs ?? 0,
                },
          ),
        );

        const loaded = await withProjectStore(
          { projectId: input.projectId },
          'read-only',
          ({ projectId, projectPath, hostDb, store }) => {
            const existingJob = hostDb
              .prepare(
                `SELECT status, request_digest, receipt_json, error_code, error_message
                 FROM mcp_render_jobs WHERE project_id = ? AND idempotency_key = ?`,
              )
              .get(projectId, idempotencyKey) as
              | {
                  readonly status: string;
                  readonly request_digest: string;
                  readonly receipt_json: string;
                  readonly error_code: string | null;
                  readonly error_message: string | null;
                }
              | undefined;
            if (existingJob !== undefined) {
              if (existingJob.request_digest !== requestDigest) {
                throw new JoyMcpError(
                  JOY_MCP_ERROR_CODES.IDEMPOTENCY_CONFLICT,
                  `idempotencyKey "${input.idempotencyKey}" was already used with different joy_render arguments.`,
                  'tool',
                  -32002,
                );
              }
              if (existingJob.status === 'canceled') {
                throw new JoyMcpError(
                  JOY_MCP_ERROR_CODES.JOB_CANCELED,
                  existingJob.error_message ?? 'Render job was canceled.',
                  'tool',
                  -32002,
                );
              }
              if (existingJob.status === 'failed') {
                throw new JoyMcpError(
                  JOY_MCP_ERROR_CODES.RENDER_FAILED,
                  existingJob.error_message ?? 'Render job failed.',
                  'tool',
                  -32002,
                );
              }
              const parsed = JSON.parse(existingJob.receipt_json) as JoyMcpRenderReceipt;
              return { replay: { ...parsed, replayed: true } as JoyMcpRenderReceipt };
            }

            const head = store.readHead(projectId);
            if (head === undefined) {
              throw new JoyMcpError(
                JOY_MCP_ERROR_CODES.PROJECT_NOT_FOUND,
                `Project "${projectId}" was not found.`,
                'tool',
                -32002,
              );
            }
            if (head.revision !== input.expectedRevision) {
              throw new JoyMcpError(
                JOY_MCP_ERROR_CODES.REVISION_CONFLICT,
                `Expected revision "${input.expectedRevision}", but current saved revision is "${head.revision}".`,
                'tool',
                -32002,
                { expectedRevision: input.expectedRevision, actualRevision: head.revision },
              );
            }

            if (isFilmPreset) {
              return {
                head,
                projectPath,
                jobId: '',
                initialReceipt: undefined as unknown as JoyMcpRenderReceipt,
              };
            }

            const jobId = `job-${randomUUID().replace(/-/g, '').slice(0, 16)}`;
            const initialReceipt: JoyMcpRenderReceipt = {
              jobId,
              status: 'running',
              projectId,
              revision: head.revision,
              preset: input.preset,
              format: input.format,
              outputPath: confinedOut,
              replayed: false,
            };
            hostDb
              .prepare(
                `INSERT INTO mcp_render_jobs
                 (job_id, project_id, idempotency_key, request_digest, status, receipt_json, created_at)
                 VALUES (?, ?, ?, ?, 'running', ?, ?)`,
              )
              .run(
                jobId,
                projectId,
                idempotencyKey,
                requestDigest,
                JSON.stringify(initialReceipt),
                Date.now(),
              );
            return { head, projectPath, jobId, initialReceipt };
          },
        );

        if ('replay' in loaded && loaded.replay !== undefined) {
          return loaded.replay;
        }

        if (input.preset === 'workprint') {
          const wp = await runWorkprintRender({
            sqlitePath,
            projectId: loaded.head.projectId,
            ...(loaded.projectPath === undefined ? {} : { projectFolder: loaded.projectPath }),
            outputPath: confinedOut,
            expectedRevision: loaded.head.revision,
            quality: input.quality ?? 'standard',
            ...(input.startUs === undefined ? {} : { startSec: input.startUs / 1_000_000 }),
            ...(input.endUs === undefined ? {} : { endSec: input.endUs / 1_000_000 }),
            ...(input.width === undefined ? {} : { width: input.width }),
            ...(input.height === undefined ? {} : { height: input.height }),
            ...(input.rate === undefined ? {} : { rateSpec: input.rate }),
            ...(input.proofFrameIndex === undefined
              ? {}
              : { proofFrameIndex: input.proofFrameIndex }),
            ...(input.strictRange === undefined ? {} : { strictRange: input.strictRange }),
            stageLimitMs: WORKPRINT_IN_APP_STAGE_LIMIT_MS,
          });
          const wpBytes = existsSync(wp.workprintPath)
            ? (await import('node:fs')).statSync(wp.workprintPath).size
            : undefined;
          const wpReceipt: JoyMcpRenderReceipt = {
            jobId: wp.jobId,
            status: 'completed',
            projectId: wp.projectId,
            revision: wp.revision,
            preset: 'workprint',
            format: 'mp4',
            outputPath: wp.workprintPath,
            workprintPath: wp.workprintPath,
            workprintSha256: wp.workprintSha256,
            sha256: wp.workprintSha256,
            ...(wpBytes === undefined ? {} : { bytes: wpBytes }),
            contactSheetPath: wp.contactSheetPath,
            seamFrames: wp.seamFrames,
            textCrops: wp.textCrops,
            audioPeakDb: wp.audioPeakDb,
            proofFrame: wp.proofFrame,
            frameCount: wp.frameCount,
            rate: wp.rate,
            durationUs: wp.durationUs,
            elapsedMs: wp.elapsedMs,
            omittedSeams: wp.omittedSeams,
            dimensions: wp.dimensions,
            videoEndPtsUs: wp.videoEndPtsUs,
            audioChannels: wp.audioChannels,
            audioSampleRate: wp.audioSampleRate,
            avSyncOffsetUs: wp.avSyncOffsetUs,
            primingCompensationUs: wp.primingCompensationUs,
            avSyncWithinOneFrame: wp.avSyncWithinOneFrame,
            compositor: wp.compositor,
            encoder: wp.encoder,
            maxQueueDepth: wp.maxQueueDepth,
            excerptOnly: wp.excerptOnly,
            coveredRangeUs: wp.coveredRangeUs,
            programSeamInventory: wp.programSeamInventory,
            requestDigest,
            replayed: wp.replayed,
          };
          runWithSqliteBusyRetrySync(() => {
            const db = ensureHostSqlite(sqlitePath);
            try {
              db.prepare(
                `INSERT OR REPLACE INTO mcp_render_jobs
                 (job_id, project_id, idempotency_key, request_digest, status, receipt_json, created_at)
                 VALUES (?, ?, ?, ?, 'completed', ?, ?)`,
              ).run(
                wpReceipt.jobId,
                loaded.head.projectId,
                idempotencyKey,
                requestDigest,
                JSON.stringify(wpReceipt),
                Date.now(),
              );
            } finally {
              db.close();
            }
          });
          return wpReceipt;
        }

        if (input.preset === 'master') {
          const submitted = await submitMasterRenderJob({
            sqlitePath,
            projectId: loaded.head.projectId,
            ...(loaded.projectPath === undefined ? {} : { projectFolder: loaded.projectPath }),
            outputPath: confinedOut,
            expectedRevision: loaded.head.revision,
            idempotencyKey,
            ...(input.startUs === undefined ? {} : { startSec: input.startUs / 1_000_000 }),
            ...(input.endUs === undefined ? {} : { endSec: input.endUs / 1_000_000 }),
            ...(input.width === undefined ? {} : { width: input.width }),
            ...(input.height === undefined ? {} : { height: input.height }),
            ...(input.rate === undefined ? {} : { rateSpec: input.rate }),
            ...(input.proofFrameIndex === undefined
              ? {}
              : { proofFrameIndex: input.proofFrameIndex }),
          });
          const masterReceipt: JoyMcpRenderReceipt = {
            jobId: submitted.jobId,
            status: submitted.status,
            projectId: submitted.projectId,
            revision: submitted.revision,
            preset: 'master',
            format: 'mp4',
            outputPath: submitted.outputPath,
            requestDigest: submitted.requestDigest,
            replayed: submitted.replayed,
            ...(submitted.errorCode === undefined ? {} : { errorCode: submitted.errorCode }),
            ...(submitted.errorMessage === undefined
              ? {}
              : { errorMessage: submitted.errorMessage }),
          };
          runWithSqliteBusyRetrySync(() => {
            const db = ensureHostSqlite(sqlitePath);
            try {
              db.prepare(
                `INSERT OR REPLACE INTO mcp_render_jobs
                 (job_id, project_id, idempotency_key, request_digest, status, receipt_json, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?)`,
              ).run(
                masterReceipt.jobId,
                loaded.head.projectId,
                idempotencyKey,
                requestDigest,
                masterReceipt.status,
                JSON.stringify(masterReceipt),
                Date.now(),
              );
            } finally {
              db.close();
            }
          });
          if (masterReceipt.status === 'running') {
            activeJobs.set(masterReceipt.jobId, {
              jobId: masterReceipt.jobId,
              projectId: loaded.head.projectId,
              outputPath: confinedOut,
              controller: new AbortController(),
              completionPromise: Promise.resolve(),
              isFilmJob: true,
              status: 'running',
            });
          }
          return masterReceipt;
        }

        const { head, projectPath, jobId, initialReceipt } = loaded;
        const controller = new AbortController();

        const updateJobRow = (
          status: 'completed' | 'canceled' | 'failed',
          receipt: JoyMcpRenderReceipt,
          errorCode?: string,
          errorMessage?: string,
        ) => {
          const db = ensureHostSqlite(sqlitePath);
          try {
            db.prepare(
              `UPDATE mcp_render_jobs
               SET status = ?, receipt_json = ?, error_code = ?, error_message = ?
               WHERE job_id = ?`,
            ).run(status, JSON.stringify(receipt), errorCode ?? null, errorMessage ?? null, jobId);
          } finally {
            db.close();
          }
        };

        const runRender = async (): Promise<JoyMcpRenderReceipt> => {
          try {
            const result = await renderSavedProjectArtifact({
              project: head.bundle.visual,
              bundle: head.bundle,
              ...(projectPath === undefined ? {} : { projectFolderRoot: projectPath }),
              projectId: head.projectId,
              revision: head.revision,
              preset: input.preset,
              format: input.format,
              outputPath: confinedOut,
              ...(input.timeUs === undefined ? {} : { timeUs: input.timeUs }),
              ...(input.async === true ? { asyncYieldMs: 120 } : {}),
              abortSignal: controller.signal,
            });
            const completedReceipt: JoyMcpRenderReceipt = {
              jobId,
              status: 'completed',
              projectId: head.projectId,
              revision: head.revision,
              preset: input.preset,
              format: input.format,
              outputPath: result.outputPath,
              bytes: result.bytes,
              sha256: result.sha256,
              replayed: false,
            };
            const jobEntry = activeJobs.get(jobId);
            if (jobEntry !== undefined) jobEntry.status = 'completed';
            updateJobRow('completed', completedReceipt);
            return completedReceipt;
          } catch (error) {
            const jobEntry = activeJobs.get(jobId);
            const isCanceled =
              controller.signal.aborted ||
              (error instanceof HeadlessRenderError && error.code === 'RENDER_CANCELED');
            const status = isCanceled ? 'canceled' : 'failed';
            if (jobEntry !== undefined) jobEntry.status = status;
            const message = scrubMcpSecrets(error instanceof Error ? error.message : String(error));
            updateJobRow(
              status,
              initialReceipt,
              isCanceled ? JOY_MCP_ERROR_CODES.JOB_CANCELED : JOY_MCP_ERROR_CODES.RENDER_FAILED,
              message,
            );
            throw error;
          }
        };

        if (input.async === true) {
          const completionPromise = runRender().then(
            () => undefined,
            () => undefined,
          );
          activeJobs.set(jobId, {
            jobId,
            projectId: head.projectId,
            outputPath: confinedOut,
            controller,
            completionPromise,
            status: 'running',
          });
          return initialReceipt;
        }

        const completionPromiseRef: ActiveRenderJob = {
          jobId,
          projectId: head.projectId,
          outputPath: confinedOut,
          controller,
          completionPromise: Promise.resolve(),
          status: 'running',
        };
        activeJobs.set(jobId, completionPromiseRef);
        try {
          return await runRender();
        } finally {
          activeJobs.delete(jobId);
        }
      } catch (error) {
        translateHostError(error);
      }
    },

    async writeHtmlScene(input: JoyMcpSceneWriteHtmlInput): Promise<JoyMcpSceneWriteHtmlResult> {
      try {
        return await withProjectStore(
          { projectId: input.projectId },
          'write',
          ({ projectId, headDb, store }) => {
            const requestDigest = sha256Hex(
              stableJson({
                expectedRevision: input.expectedRevision,
                sceneId: input.sceneId ?? null,
                title: input.title,
                entryPath: input.entryPath ?? 'index.html',
                htmlSha256: sha256Hex(input.html),
                files: input.files ?? null,
                width: input.width ?? null,
                height: input.height ?? null,
                fps: input.fps ?? null,
                startUs: input.startUs ?? 0,
                durationUs: input.durationUs,
                trackId: input.trackId ?? null,
                transparentBackground: input.transparentBackground ?? true,
                placeOnTimeline: input.placeOnTimeline ?? true,
              }),
            );
            const readReplay = () =>
              readMcpOperationReplay<JoyMcpSceneWriteHtmlResult>(
                headDb,
                projectId,
                'joy_scene_write_html',
                input.idempotencyKey,
                requestDigest,
                'joy_scene_write_html',
              );
            const existing = readReplay();
            if (existing !== undefined) return existing;

            const savedHead = store.readHead(projectId);
            const head = checkProjectHead(savedHead, projectId, input.expectedRevision);
            const entryPath = input.entryPath ?? 'index.html';
            const inlineFiles: Record<string, string> = { [entryPath]: input.html };
            if (input.files !== undefined) {
              for (const [relPath, fileBody] of Object.entries(input.files)) {
                const safeRel = normalizeRelativeSidecarPath(relPath, 'joy_scene_write_html');
                inlineFiles[safeRel] = fileBody;
              }
            }
            const idPrefix =
              input.idempotencyKey.replace(/[^A-Za-z0-9_-]/gu, '').slice(-10) ||
              randomUUID().slice(0, 8);
            const sceneId = input.sceneId ?? `scene-${idPrefix}`;
            const applied = applyHtmlSceneToBundle(head, {
              sceneId,
              title: input.title,
              entryPath,
              html: input.html,
              inlineFiles,
              ...(input.width === undefined ? {} : { width: input.width }),
              ...(input.height === undefined ? {} : { height: input.height }),
              ...(input.fps === undefined ? {} : { fps: input.fps }),
              startUs: input.startUs ?? 0,
              durationUs: input.durationUs,
              ...(input.trackId === undefined ? {} : { trackId: input.trackId }),
              ...(input.transparentBackground === undefined
                ? {}
                : { transparentBackground: input.transparentBackground }),
              placeOnTimeline: input.placeOnTimeline !== false,
              idPrefix,
            });

            const baseBundleJson = JSON.stringify(head.bundle);
            const attribution: { disposition?: 'new' | 'replay' } = {};
            let resultOut: JoyMcpSceneWriteHtmlResult | undefined;
            try {
              store.commitWithUndo(
                {
                  projectId,
                  requestKey: `mcp-html-scene:${input.idempotencyKey}`,
                  expectedRevision: input.expectedRevision,
                  bundle: applied.bundle,
                  policyDigest: PREPARED_EDIT_POLICY,
                  operationDigest: requestDigest,
                },
                undefined,
                attribution,
                (txDb) => {
                  const row = txDb
                    .prepare('SELECT revision FROM project_heads WHERE project_id = ?')
                    .get(projectId) as { readonly revision: string } | undefined;
                  const resultingRevision = row?.revision ?? '';
                  const result: JoyMcpSceneWriteHtmlResult = {
                    sceneId: applied.sceneId,
                    clipId: applied.clipId,
                    ...(applied.visualObjectId === undefined
                      ? {}
                      : { visualObjectId: applied.visualObjectId }),
                    ...(applied.trackId === undefined ? {} : { trackId: applied.trackId }),
                    revision: resultingRevision,
                    contentRevision: applied.contentRevision,
                    replayed: false,
                    consoleErrors: [],
                    missingAssets: applied.missingAssets,
                    orphanedOverrideSelectors: [],
                  };
                  const inserted = txDb
                    .prepare(
                      `INSERT OR IGNORE INTO mcp_operation_receipts
                       (project_id, tool_name, idempotency_key, request_digest, receipt_json, created_at)
                       VALUES (?, 'joy_scene_write_html', ?, ?, ?, ?)`,
                    )
                    .run(
                      projectId,
                      input.idempotencyKey,
                      requestDigest,
                      JSON.stringify(result),
                      Date.now(),
                    );
                  if (inserted.changes === 0) {
                    throw new Error('HTML scene receipt already exists.');
                  }
                  txDb
                    .prepare(
                      `INSERT INTO mcp_undo_stack
                       (project_id, applied_revision, base_revision, base_bundle_json, undone)
                       VALUES (?, ?, ?, ?, 0)`,
                    )
                    .run(projectId, resultingRevision, head.revision, baseBundleJson);
                  pruneMcpUndoStack(txDb, projectId);
                  resultOut = result;
                },
              );
            } catch (error) {
              const replay = readReplay();
              if (replay !== undefined) return replay;
              if (error instanceof ProjectHeadRequestConflictError) {
                throw new JoyMcpError(
                  JOY_MCP_ERROR_CODES.IDEMPOTENCY_CONFLICT,
                  `idempotencyKey "${input.idempotencyKey}" was already used with different joy_scene_write_html arguments.`,
                  'tool',
                  -32002,
                );
              }
              if (error instanceof StaleProjectHeadError) {
                const actualRevision = store.readHead(projectId)?.revision ?? null;
                throw new JoyMcpError(
                  JOY_MCP_ERROR_CODES.REVISION_CONFLICT,
                  `Concurrent edit conflict: expected "${input.expectedRevision}", actual is "${actualRevision}".`,
                  'tool',
                  -32002,
                  { expectedRevision: input.expectedRevision, actualRevision },
                );
              }
              throw error;
            }
            if (attribution.disposition === 'replay' || resultOut === undefined) {
              const replay = readReplay();
              if (replay !== undefined) return replay;
              throw new Error('Persisted HTML scene receipt is missing.');
            }
            return resultOut;
          },
        );
      } catch (error) {
        translateHostError(error);
      }
    },

    async cancelJob({ jobId }): Promise<JoyMcpJobCancelReceipt> {
      try {
        const active = activeJobs.get(jobId);
        if (active !== undefined) {
          if (active.status === 'canceled') {
            return {
              jobId,
              status: 'canceled',
              outputPath: active.outputPath,
              partialFilePresent: false,
              alreadyCanceled: true,
            };
          }
          if (active.status === 'completed') {
            throw new JoyMcpError(
              JOY_MCP_ERROR_CODES.JOB_NOT_CANCELLABLE,
              `Job "${jobId}" has already completed.`,
              'tool',
              -32002,
            );
          }
          if (active.isFilmJob === true) {
            await deliverOrStatusFilmJob({ sqlitePath, jobId, cancel: true });
          } else {
            active.controller.abort();
            await active.completionPromise;
          }
          active.status = 'canceled';
          if (active.isFilmJob === true) {
            const db = ensureHostSqlite(sqlitePath);
            try {
              db.prepare("UPDATE mcp_render_jobs SET status = 'canceled' WHERE job_id = ?").run(
                jobId,
              );
            } finally {
              db.close();
            }
          }
          const partialStillThere = existsSync(active.outputPath);
          if (partialStillThere) {
            throw new JoyMcpError(
              JOY_MCP_ERROR_CODES.RENDER_FAILED,
              `Canceled job "${jobId}" left an output artifact behind.`,
              'tool',
              -32002,
            );
          }
          return {
            jobId,
            status: 'canceled',
            outputPath: active.outputPath,
            partialFilePresent: false,
          };
        }

        const db = ensureHostSqlite(sqlitePath);
        try {
          const row = db
            .prepare('SELECT status, receipt_json FROM mcp_render_jobs WHERE job_id = ?')
            .get(jobId) as { readonly status: string; readonly receipt_json: string } | undefined;
          if (row === undefined) {
            throw new JoyMcpError(
              JOY_MCP_ERROR_CODES.JOB_NOT_FOUND,
              `Render job "${jobId}" was not found.`,
              'tool',
              -32002,
            );
          }
          const receipt = JSON.parse(row.receipt_json) as JoyMcpRenderReceipt;
          if (row.status === 'canceled') {
            return {
              jobId,
              status: 'canceled',
              outputPath: receipt.outputPath,
              partialFilePresent: false,
              alreadyCanceled: true,
            };
          }
          if (row.status === 'completed') {
            throw new JoyMcpError(
              JOY_MCP_ERROR_CODES.JOB_NOT_CANCELLABLE,
              `Job "${jobId}" has already completed.`,
              'tool',
              -32002,
            );
          }
          db.prepare("UPDATE mcp_render_jobs SET status = 'canceled' WHERE job_id = ?").run(jobId);
          if (jobId.startsWith('film-')) {
            await deliverOrStatusFilmJob({ sqlitePath, jobId, cancel: true });
          }
          return {
            jobId,
            status: 'canceled',
            outputPath: receipt.outputPath,
            partialFilePresent: false,
          };
        } finally {
          db.close();
        }
      } catch (error) {
        translateHostError(error);
      }
    },

    async bridgesStatus(input): Promise<Record<string, unknown>> {
      const loaded = readCliLocalBridgesConfig(options.bridgeConfigPath);
      const probes =
        input.probe === true
          ? {
              strata: await probeStrataServer(loaded.config.strata, {
                fetchFn: options.bridgeFetch,
              }),
              wangp: await probeWanGpServer(loaded.config.wangp, {
                fetchFn: options.bridgeFetch,
              }),
            }
          : undefined;
      return {
        ok: true,
        configPath: loaded.path,
        configExists: loaded.exists,
        degraded: loaded.degraded,
        ...(loaded.issues.length > 0 ? { issues: loaded.issues } : {}),
        strata: loaded.config.strata,
        wangp: loaded.config.wangp,
        ...(probes ? { probes } : {}),
      };
    },

    async generationModels(input): Promise<Record<string, unknown>> {
      const loaded = readCliLocalBridgesConfig(options.bridgeConfigPath);
      const probed = await probeWanGpServer(loaded.config.wangp, {
        limit: input.limit ?? 100,
        fetchFn: options.bridgeFetch,
      });
      if (!probed.ok) {
        throw new JoyMcpError(
          JOY_MCP_ERROR_CODES.JOY_HOST_UNAVAILABLE,
          probed.message ?? `WanGP bridge unavailable (${probed.code ?? 'PROBE_FAILED'}).`,
          'tool',
          -32002,
        );
      }
      const kind = input.kind ?? 'all';
      const search = input.search?.trim().toLowerCase();
      const filterItems = (
        items: readonly {
          readonly id: string;
          readonly displayName: string;
          readonly mediaKind: 'video' | 'image';
          readonly isTemplate: boolean;
          readonly supportsImageConditioning: boolean;
          readonly pricingSource: 'free-local';
        }[],
      ) =>
        items.filter((item) => {
          if (kind !== 'all' && item.mediaKind !== kind) return false;
          if (
            search &&
            !item.id.toLowerCase().includes(search) &&
            !item.displayName.toLowerCase().includes(search)
          ) {
            return false;
          }
          return true;
        });
      const models = filterItems(probed.models ?? []);
      const templates = filterItems(probed.templates ?? []);
      return {
        ok: true,
        providerId: 'wangp',
        mcpUrl: probed.mcpUrl,
        endpointKind: probed.endpointKind,
        localOnly: probed.localOnly,
        pricingSource: 'free-local',
        models,
        templates,
        modelCount: models.length,
        templateCount: templates.length,
      };
    },

    async generationSubmit(input): Promise<Record<string, unknown>> {
      const readRoots = [...resolveEffectiveProjectRoots(), ...allowedOutputRoots];
      const confinedStartImagePath =
        input.startImagePath !== undefined
          ? resolveConfinedNodePath(input.startImagePath, readRoots, 'project')
          : undefined;
      const confinedProjectDir = resolveConfinedGenerationProjectDir(
        input.projectId,
        input.projectPath,
      );
      let confinedOutputPath: string | undefined;
      if (input.outputPath !== undefined) {
        confinedOutputPath = assertConfinedGenerationOutputPath(input.outputPath);
      } else {
        // Validate the default output directory inside allowedOutputRoots and outside .joyproj.
        assertConfinedGenerationOutputPath(
          join(allowedOutputRoots[0]!, 'generated', `.joy-gen-probe-${input.kind}`),
        );
      }

      const result = await runGenerateWorkflow({
        providerId: input.providerId ?? 'wangp',
        kind: input.kind,
        prompt: input.prompt,
        modelId: input.modelId,
        templateId: input.templateId,
        projectDir: confinedProjectDir,
        sqlitePath,
        aspectRatio: input.aspectRatio,
        resolution: input.resolution,
        durationSeconds: input.durationSeconds,
        fps: input.fps,
        seed: input.seed,
        steps: input.steps,
        negativePrompt: input.negativePrompt,
        startImagePath: confinedStartImagePath,
        outputPath: confinedOutputPath,
        allowedStartImageRoots: readRoots,
        allowedOutputRoots,
        forbidJoyprojOutput: true,
        idempotencyKey: input.idempotencyKey,
        awaitCompletion: input.awaitCompletion ?? false,
        deferStrataRestore: true,
        configPath: options.bridgeConfigPath,
        fetchFn: options.bridgeFetch,
      });
      if (!result.ok) {
        const isPathError =
          result.code === 'PATH_CONFINEMENT_VIOLATION' ||
          result.code === 'INVALID_START_IMAGE' ||
          result.code === 'INVALID_OUTPUT_PATH' ||
          result.code === 'START_IMAGE_SYMLINK_REFUSED' ||
          result.code === 'OUTPUT_SYMLINK_REFUSED';
        throw new JoyMcpError(
          isPathError
            ? JOY_MCP_ERROR_CODES.MCP_PATH_CONFINEMENT_VIOLATION
            : result.code === 'ENDPOINT_REFUSED'
              ? JOY_MCP_ERROR_CODES.MCP_INVALID_ARGUMENTS
              : JOY_MCP_ERROR_CODES.OPERATION_VALIDATION_FAILED,
          result.message,
          isPathError ? 'protocol' : 'tool',
          isPathError ? -32602 : -32002,
          result.details ? { code: result.code, details: result.details } : { code: result.code },
        );
      }
      if (result.status === 'running') {
        recordTrackedGenerationJob({
          jobId: result.jobId,
          kind: input.kind,
          plannedOutputPath: confinedOutputPath,
          strataRestoreAction: result.strataRestoreAction,
          createdAt: Date.now(),
        });
      }
      return { ...result };
    },

    async generationStatus(input): Promise<Record<string, unknown>> {
      const explicitOutputPath =
        input.outputPath !== undefined
          ? assertConfinedGenerationOutputPath(input.outputPath)
          : undefined;
      const loaded = readCliLocalBridgesConfig(options.bridgeConfigPath);
      const created = createCliWanGpMcpClient(loaded.config.wangp, {
        fetchFn: options.bridgeFetch,
      });
      if (!created.ok) {
        throw new JoyMcpError(
          JOY_MCP_ERROR_CODES.MCP_INVALID_ARGUMENTS,
          created.message,
          'tool',
          -32002,
          { code: created.code },
        );
      }
      const { client } = created;
      try {
        await client.initialize();
        const action = input.action ?? (input.jobId ? 'get' : 'list');
        if (action === 'cancel') {
          const res = await client.callTool('wangp_session', {
            action: 'cancel_job',
            arguments: { job_id: input.jobId },
          });
          if (res.isError) {
            throw new JoyMcpError(
              JOY_MCP_ERROR_CODES.JOB_NOT_CANCELLABLE,
              res.text || `Failed to cancel WanGP job "${input.jobId}".`,
              'tool',
              -32002,
            );
          }
          const strataRestored = input.jobId
            ? await restoreStrataForGenerationJob(input.jobId, loaded.config.strata)
            : false;
          if (input.jobId) trackedGenerationJobs.delete(input.jobId);
          return {
            ok: true,
            providerId: 'wangp',
            action: 'cancel',
            jobId: input.jobId,
            status: 'cancelled',
            ...(strataRestored ? { strataRestored: true } : {}),
            result: res.parsed ?? res.text,
          };
        }
        if (action === 'list') {
          const res = await client.callTool('wangp_session', {
            action: 'list_jobs',
            arguments: { limit: input.limit ?? 20 },
          });
          if (res.isError) {
            throw new JoyMcpError(
              JOY_MCP_ERROR_CODES.JOY_HOST_UNAVAILABLE,
              res.text || 'Failed to list WanGP jobs.',
              'tool',
              -32002,
            );
          }
          const parsedObj =
            res.parsed && typeof res.parsed === 'object' && !Array.isArray(res.parsed)
              ? (res.parsed as Record<string, unknown>)
              : undefined;
          const jobs = Array.isArray(res.parsed)
            ? res.parsed
            : Array.isArray(parsedObj?.jobs)
              ? parsedObj.jobs
              : [];
          return {
            ok: true,
            providerId: 'wangp',
            action: 'list',
            jobs,
          };
        }
        const jobId = input.jobId!;
        const res = await client.callTool('wangp_session', {
          action: 'get_job',
          arguments: { job_id: jobId, event_limit: 0 },
        });
        if (res.isError) {
          throw new JoyMcpError(
            JOY_MCP_ERROR_CODES.JOB_NOT_FOUND,
            res.text || `WanGP job "${jobId}" was not found.`,
            'tool',
            -32002,
          );
        }
        const info = extractWanGpJobProgress(res.parsed);
        const finals = extractWanGpFinalMediaIds(res.parsed);
        const tracked = trackedGenerationJobs.get(jobId);
        const isDone =
          info.status === 'done' || info.status === 'succeeded' || info.status === 'completed';
        const isTerminal =
          isDone ||
          info.status === 'failed' ||
          info.status === 'error' ||
          info.status === 'cancelled' ||
          info.status === 'canceled';

        let materialized:
          | {
              readonly outputPath: string;
              readonly sha256: string;
              readonly bytes: number;
              readonly mediaId: string;
            }
          | undefined;
        let strataRestored = false;
        try {
          if (isDone && finals.length > 0 && input.downloadOnComplete !== false) {
            const finalItem = finals[0]!;
            const dlRes = await client.callTool('wangp_session', {
              action: 'create_file_download',
              arguments: { source: finalItem.mediaId, include_sha256: true },
            });
            if (dlRes.isError) {
              throw new JoyMcpError(
                JOY_MCP_ERROR_CODES.OPERATION_VALIDATION_FAILED,
                dlRes.text || 'WanGP create_file_download failed.',
                'tool',
                -32002,
              );
            }
            const dlObj =
              dlRes.parsed && typeof dlRes.parsed === 'object' && !Array.isArray(dlRes.parsed)
                ? (dlRes.parsed as Record<string, unknown>)
                : {};
            const downloadUrl =
              typeof dlObj.download_url === 'string' && dlObj.download_url.trim().length > 0
                ? dlObj.download_url.trim()
                : typeof dlObj.url === 'string' && dlObj.url.trim().length > 0
                  ? dlObj.url.trim()
                  : undefined;
            const expectedSha256 =
              typeof dlObj.sha256 === 'string' && dlObj.sha256.trim().length > 0
                ? dlObj.sha256.trim()
                : undefined;
            if (!downloadUrl) {
              throw new JoyMcpError(
                JOY_MCP_ERROR_CODES.OPERATION_VALIDATION_FAILED,
                'WanGP create_file_download did not return a download_url.',
                'tool',
                -32002,
              );
            }
            const inferredKind: 'video' | 'image' =
              tracked?.kind ??
              (finalItem.filename && /\.(?:mp4|webm|mov|mkv)$/iu.test(finalItem.filename)
                ? 'video'
                : 'image');
            const maxBytes =
              inferredKind === 'video' ? MAX_GENERATED_VIDEO_BYTES : MAX_GENERATED_IMAGE_BYTES;
            const downloaded = await downloadVerifiedWanGpFile(downloadUrl, client.pinnedOrigin, {
              expectedSha256,
              maxBytes,
              headers: client.getAuthHeaders(),
              fetchFn: options.bridgeFetch,
            });
            const effectiveKind: 'video' | 'image' =
              tracked?.kind ??
              (downloaded.contentType.toLowerCase().includes('video') ? 'video' : inferredKind);
            const ext = suggestGeneratedExtension(
              effectiveKind,
              downloaded.contentType,
              finalItem.filename,
            );
            const safeJob = jobId.replace(/[^A-Za-z0-9._-]+/gu, '-').slice(0, 48) || 'output';
            const rawTarget =
              explicitOutputPath ??
              tracked?.plannedOutputPath ??
              join(allowedOutputRoots[0]!, 'generated', `wangp-${effectiveKind}-${safeJob}${ext}`);
            const targetPath = assertConfinedGenerationOutputPath(rawTarget);
            mkdirSync(dirname(targetPath), { recursive: true });
            const verifiedTarget = assertConfinedGenerationOutputPath(targetPath);
            const partPath = `${verifiedTarget}.${process.pid}.${Date.now().toString(36)}.part`;
            try {
              writeFileSync(partPath, downloaded.bytes);
              renameSync(partPath, verifiedTarget);
            } catch (writeErr) {
              try {
                unlinkSync(partPath);
              } catch {
                // ignore cleanup failure
              }
              throw writeErr;
            }
            materialized = {
              outputPath: verifiedTarget,
              sha256: downloaded.sha256,
              bytes: downloaded.bytes.byteLength,
              mediaId: finalItem.mediaId,
            };
          }
        } finally {
          if (isTerminal) {
            strataRestored = await restoreStrataForGenerationJob(jobId, loaded.config.strata);
          }
        }

        return {
          ok: true,
          providerId: 'wangp',
          action: 'get',
          jobId,
          ...info,
          finals,
          ...(materialized ?? {}),
          ...(strataRestored ? { strataRestored: true } : {}),
          raw: res.parsed ?? res.text,
        };
      } catch (error) {
        if (error instanceof JoyMcpError) throw error;
        throw new JoyMcpError(
          JOY_MCP_ERROR_CODES.JOY_HOST_UNAVAILABLE,
          error instanceof Error ? error.message : String(error),
          'tool',
          -32002,
        );
      }
    },
  };
}

type FrameMode = 'ndjson' | 'content-length';

const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

function decodeUtf8Strict(slice: Buffer): string {
  return UTF8_DECODER.decode(slice);
}

const CONTENT_LENGTH_PREFIX_RE = /^\s*content-length\s*:/iu;
const CONTENT_LENGTH_HEADER_RE = /^content-length\s*:\s*(\d+)\s*$/iu;

export async function serveStdioMcp(
  input: NodeJS.ReadableStream,
  output: NodeJS.WritableStream,
  options: JoyStdioMcpHostOptions = {},
): Promise<void> {
  const adapter = createNodeJoyMcpAdapter(options);
  const server = createJoyMcpServer(adapter, {
    advertiseUnavailableSceneTools: true,
    advertiseUnavailableBridgeTools: true,
  });

  let buffer: Buffer = Buffer.alloc(0);
  let writeChain = Promise.resolve();
  let handshakeChain = Promise.resolve();
  const inFlight = new Set<Promise<void>>();

  const writeFrame = (payload: string, mode: FrameMode): void => {
    writeChain = writeChain.then(
      () =>
        new Promise<void>((resolveWrite, rejectWrite) => {
          const text =
            mode === 'content-length'
              ? `Content-Length: ${Buffer.byteLength(payload, 'utf8')}\r\n\r\n${payload}`
              : `${payload}\n`;
          output.write(text, 'utf8', (err) => {
            if (err) rejectWrite(err);
            else resolveWrite();
          });
        }),
    );
  };

  const dispatchMessage = (rawMessage: string, mode: FrameMode): void => {
    const runTask = async () => {
      try {
        const response = await server.handleRawMessage(rawMessage);
        if (response !== null) {
          writeFrame(JSON.stringify(response), mode);
        }
      } catch {
        const fallback = {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32603, message: 'Internal error' },
        };
        writeFrame(JSON.stringify(fallback), mode);
      }
    };

    if (server.getState() !== 'ready') {
      const chained = handshakeChain.then(runTask);
      handshakeChain = chained;
      inFlight.add(chained);
      void chained.finally(() => inFlight.delete(chained));
    } else {
      const task = handshakeChain.then(runTask);
      inFlight.add(task);
      void task.finally(() => inFlight.delete(task));
    }
  };

  const drainBuffer = (): void => {
    while (buffer.length > 0) {
      // Skip leading blank lines for ndjson streams
      while (buffer.length > 0 && (buffer[0] === 0x0a || buffer[0] === 0x0d)) {
        buffer = buffer.subarray(1);
      }
      if (buffer.length === 0) break;

      const probeText = buffer.subarray(0, Math.min(buffer.length, 64)).toString('utf8');
      if (CONTENT_LENGTH_PREFIX_RE.test(probeText)) {
        let sepIndex = buffer.indexOf('\r\n\r\n');
        let sepLength = 4;
        if (sepIndex < 0) {
          sepIndex = buffer.indexOf('\n\n');
          sepLength = 2;
        }
        if (sepIndex < 0) {
          if (buffer.length > 16_384) {
            buffer = Buffer.alloc(0);
            writeFrame(
              JSON.stringify({
                jsonrpc: '2.0',
                id: null,
                error: {
                  code: -32600,
                  message: 'Malformed MCP Content-Length header.',
                  data: { code: JOY_MCP_ERROR_CODES.MCP_INVALID_ARGUMENTS },
                },
              }),
              'content-length',
            );
          }
          break;
        }
        const headerBlock = buffer.subarray(0, sepIndex).toString('utf8');
        let contentLength: number | undefined;
        for (const line of headerBlock.split(/\r?\n/u)) {
          const match = CONTENT_LENGTH_HEADER_RE.exec(line.trim());
          if (match?.[1] !== undefined) {
            contentLength = Number.parseInt(match[1], 10);
          }
        }
        if (
          contentLength === undefined ||
          !Number.isSafeInteger(contentLength) ||
          contentLength < 0
        ) {
          buffer = buffer.subarray(sepIndex + sepLength);
          writeFrame(
            JSON.stringify({
              jsonrpc: '2.0',
              id: null,
              error: {
                code: -32600,
                message: 'Invalid Content-Length header.',
                data: { code: JOY_MCP_ERROR_CODES.MCP_INVALID_ARGUMENTS },
              },
            }),
            'content-length',
          );
          continue;
        }
        if (contentLength > JOY_MCP_MAX_MESSAGE_BYTES) {
          const totalNeeded = sepIndex + sepLength + contentLength;
          buffer = buffer.length >= totalNeeded ? buffer.subarray(totalNeeded) : Buffer.alloc(0);
          writeFrame(
            JSON.stringify({
              jsonrpc: '2.0',
              id: null,
              error: {
                code: -32600,
                message: 'MCP message exceeds 4 MiB limit.',
                data: { code: JOY_MCP_ERROR_CODES.MCP_MESSAGE_TOO_LARGE },
              },
            }),
            'content-length',
          );
          continue;
        }
        const bodyStart = sepIndex + sepLength;
        const bodyEnd = bodyStart + contentLength;
        if (buffer.length < bodyEnd) break;
        const bodySlice = buffer.subarray(bodyStart, bodyEnd);
        buffer = buffer.subarray(bodyEnd);
        let bodyText: string;
        try {
          bodyText = decodeUtf8Strict(bodySlice);
        } catch {
          writeFrame(
            JSON.stringify({
              jsonrpc: '2.0',
              id: null,
              error: { code: -32700, message: 'Parse error' },
            }),
            'content-length',
          );
          continue;
        }
        dispatchMessage(bodyText, 'content-length');
        continue;
      }

      const newlineIndex = buffer.indexOf(0x0a);
      if (newlineIndex < 0) {
        if (buffer.length > JOY_MCP_MAX_MESSAGE_BYTES) {
          buffer = Buffer.alloc(0);
          writeFrame(
            JSON.stringify({
              jsonrpc: '2.0',
              id: null,
              error: {
                code: -32600,
                message: 'MCP message exceeds 4 MiB limit.',
                data: { code: JOY_MCP_ERROR_CODES.MCP_MESSAGE_TOO_LARGE },
              },
            }),
            'ndjson',
          );
        }
        break;
      }
      const rawSlice = buffer.subarray(0, newlineIndex);
      buffer = buffer.subarray(newlineIndex + 1);
      if (rawSlice.byteLength > JOY_MCP_MAX_MESSAGE_BYTES) {
        writeFrame(
          JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: {
              code: -32600,
              message: 'MCP message exceeds 4 MiB limit.',
              data: { code: JOY_MCP_ERROR_CODES.MCP_MESSAGE_TOO_LARGE },
            },
          }),
          'ndjson',
        );
        continue;
      }
      let decodedLine: string;
      try {
        decodedLine = decodeUtf8Strict(rawSlice);
      } catch {
        writeFrame(
          JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32700, message: 'Parse error' },
          }),
          'ndjson',
        );
        continue;
      }
      const lineText = decodedLine.replace(/\r$/u, '');
      if (lineText.trim().length === 0) continue;
      dispatchMessage(lineText, 'ndjson');
    }
  };

  await new Promise<void>((resolveStream, rejectStream) => {
    input.on('data', (chunk: Buffer | Uint8Array | string) => {
      const piece =
        typeof chunk === 'string'
          ? Buffer.from(chunk, 'utf8')
          : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      buffer = buffer.length === 0 ? piece : Buffer.concat([buffer, piece]);
      drainBuffer();
    });
    input.on('end', () => {
      if (buffer.length > 0) {
        const rawTail = buffer;
        buffer = Buffer.alloc(0);
        if (rawTail.byteLength > JOY_MCP_MAX_MESSAGE_BYTES) {
          writeFrame(
            JSON.stringify({
              jsonrpc: '2.0',
              id: null,
              error: {
                code: -32600,
                message: 'MCP message exceeds 4 MiB limit.',
                data: { code: JOY_MCP_ERROR_CODES.MCP_MESSAGE_TOO_LARGE },
              },
            }),
            'ndjson',
          );
        } else {
          try {
            const trailing = decodeUtf8Strict(rawTail).trim();
            if (trailing.length > 0 && !CONTENT_LENGTH_PREFIX_RE.test(trailing)) {
              dispatchMessage(trailing, 'ndjson');
            }
          } catch {
            writeFrame(
              JSON.stringify({
                jsonrpc: '2.0',
                id: null,
                error: { code: -32700, message: 'Parse error' },
              }),
              'ndjson',
            );
          }
        }
      }
      resolveStream();
    });
    input.on('error', rejectStream);
  });

  while (inFlight.size > 0) {
    await Promise.allSettled([...inFlight]);
  }
  await writeChain;
}
