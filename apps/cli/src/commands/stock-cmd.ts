/* global process */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  PREPARED_EDIT_POLICY,
  ProjectFolderLegacyAdmissionError,
  ProjectHeadRequestConflictError,
  readSavedProjectHeadFromDatabase,
  SqliteProjectHeadStore,
  StaleProjectHeadError,
  withProjectFolderOperation,
  type ProjectFolderHandle,
  type ProjectHead,
} from '@joy-media/project-persistence/desktop';
import { STOCK_DOWNLOAD_ERROR } from '@joy-media/project-persistence/stock-errors';
import {
  downloadStockAssetToLibrary,
  isStockProviderId,
  listStockProvidersStatus,
  parseStockAssetId,
  removeStockProviderKey,
  searchStockAssets,
  setStockProviderKey,
  STOCK_PROVIDER_IDS,
  testStockProviderKey,
  toPublicStockAssetItem,
  toSafeStockErrorMessage,
  type StockProviderId,
  type StockProviderStatus,
  type StockSearchKind,
} from '@joy-media/project-persistence/stock-providers';
import type { AssetRecordV1 } from '@joy-media/project-schema';
import type { CliFlags } from '../cli.js';
import { FlagValidationError } from '../utils/flags.js';
import { logInfo, logLine, logStep, logSuccess, logWarn, printTable } from '../utils/logger.js';
import { openSelectedFolder, folderProfile } from '../utils/project-folder-route.js';
import {
  CommandFailure,
  emitJson,
  getDefaultSqlitePath,
  reportFailure,
  usageFailure,
} from '../utils/project-loader.js';
import { resolveAssetLibraryDirectory } from './assets-cmd.js';
import { precheckStockPlacementRequest } from './edit-cmd.js';
import {
  buildStockProjectUpdateBundle,
  stageStockAssetInFolder,
  stageStockAssetInSqliteStorage,
  STOCK_IMPORT_POLICY,
  upsertNativeLocalAssetRow,
} from './stock-project-import.js';

type PullProjectTarget =
  | { readonly kind: 'none' }
  | { readonly kind: 'folder'; readonly folder: ProjectFolderHandle; readonly projectId: string }
  | { readonly kind: 'sqlite'; readonly sqlitePath: string; readonly projectId: string };

interface PullProjectOutcome {
  readonly projectId: string;
  readonly previousRevision: string;
  readonly revision: string;
  readonly imported: boolean;
  readonly deduplicated: boolean;
  readonly placed: boolean;
  readonly trackId?: string;
  readonly clipId?: string;
  readonly startUs?: number;
  readonly durationUs?: number;
}

interface StockPullResponse {
  readonly version: 1;
  readonly kind: 'stock-pulled';
  readonly stockId: string;
  readonly provider: StockProviderId;
  readonly assetId: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly mediaKind: 'image' | 'video';
  readonly displayName: string;
  readonly mimeType: string;
  readonly width: number;
  readonly height: number;
  readonly durationUs?: number;
  readonly libraryDirectory: string;
  readonly relativePath: string;
  readonly absolutePath: string;
  readonly alreadyInLibrary: boolean;
  readonly attributionTracked?: boolean;
  readonly attribution: {
    readonly provider: StockProviderId;
    readonly author: string;
    readonly authorUrl?: string;
    readonly sourceUrl?: string;
  };
  readonly project?: PullProjectOutcome;
  readonly replayed?: boolean;
}

function stableDigestJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableDigestJson(item)).join(',')}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((k) => record[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableDigestJson(record[k])}`).join(',')}}`;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function ensureCliStockPullReceiptsTable(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS cli_stock_pull_receipts (
      project_id TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      request_digest TEXT NOT NULL,
      receipt_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (project_id, idempotency_key)
    );
  `);
}

function readCliStockPullReceipt(
  db: DatabaseSync,
  projectId: string,
  idempotencyKey: string,
  requestDigest: string,
): StockPullResponse | undefined {
  const tableExists = db
    .prepare(
      `SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'cli_stock_pull_receipts'`,
    )
    .get() as { readonly ok: number } | undefined;
  if (tableExists === undefined) return undefined;
  const row = db
    .prepare(
      `SELECT request_digest, receipt_json FROM cli_stock_pull_receipts
       WHERE project_id = ? AND idempotency_key = ?`,
    )
    .get(projectId, idempotencyKey) as
    { readonly request_digest: string; readonly receipt_json: string } | undefined;
  if (row === undefined) return undefined;
  if (row.request_digest !== requestDigest) {
    throw new CommandFailure(
      'IDEMPOTENCY_CONFLICT',
      `--idempotency-key "${idempotencyKey}" was already used with different stock pull arguments.`,
      1,
    );
  }
  const prior = JSON.parse(row.receipt_json) as StockPullResponse;
  return { ...prior, replayed: true };
}

function recordCliStockPullReceipt(
  db: DatabaseSync,
  projectId: string,
  idempotencyKey: string,
  requestDigest: string,
  receipt: StockPullResponse,
): StockPullResponse {
  const inserted = db
    .prepare(
      `INSERT OR IGNORE INTO cli_stock_pull_receipts
       (project_id, idempotency_key, request_digest, receipt_json, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(projectId, idempotencyKey, requestDigest, JSON.stringify(receipt), Date.now());
  if (inserted.changes === 0) {
    const existing = readCliStockPullReceipt(db, projectId, idempotencyKey, requestDigest);
    if (existing !== undefined) return existing;
  }
  return receipt;
}

function emitPulledResponse(response: StockPullResponse, flags: CliFlags): number {
  if (flags.json) {
    emitJson(response);
    return 0;
  }
  logSuccess(
    `${response.replayed ? 'Replayed cached pull for' : 'Downloaded'} ${response.displayName} (${response.assetId}).`,
  );
  logStep('Library path', response.absolutePath);
  logStep('Provider', response.attribution.provider);
  logStep('Author', response.attribution.author);
  if (response.project !== undefined) {
    logStep(
      'Project',
      `${response.project.projectId} @ ${response.project.revision}` +
        (response.project.deduplicated ? ' (asset already present)' : ''),
    );
    if (response.project.placed && response.project.clipId !== undefined) {
      logStep(
        'Timeline placement',
        `clip ${response.project.clipId} on ${response.project.trackId} [${response.project.startUs}us..${(response.project.startUs ?? 0) + (response.project.durationUs ?? 0)}us]`,
      );
    }
  }
  return 0;
}

function parseProviderIdOrUsage(raw: string | undefined, commandHint: string): StockProviderId {
  const normalized = raw?.trim().toLowerCase() ?? '';
  if (!isStockProviderId(normalized)) {
    throw usageFailure(
      `Unsupported stock provider "${raw ?? ''}". Choose one of: ${STOCK_PROVIDER_IDS.join(', ')}. ${commandHint}`,
    );
  }
  return normalized;
}

async function readStdinText(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function resolveStockApiKeyInput(
  flags: CliFlags,
  provider: StockProviderId,
): Promise<string> {
  const credentialLabel = provider === 'unsplash' ? 'Unsplash Access Key (Client-ID)' : 'API key';
  const fromApiKey = flags.apiKey;
  const fromKey = flags.key;
  if (fromApiKey !== undefined && fromKey !== undefined && fromApiKey !== fromKey) {
    throw usageFailure('Pass either --api-key or --key, not different values for both.');
  }
  const inlineArg = fromApiKey ?? fromKey;
  const wantsStdin = flags.keyStdin === true || inlineArg === '-';
  if (flags.keyStdin === true && inlineArg !== undefined && inlineArg !== '-') {
    throw usageFailure('Do not combine --key-stdin with --api-key or --key.');
  }
  if (wantsStdin) {
    if (process.stdin.isTTY) {
      throw usageFailure(
        '--key-stdin (or --key -) requires piped stdin, e.g. `printenv PEXELS_API_KEY | joy-media stock auth set pexels --key-stdin`.',
      );
    }
    const line = (await readStdinText())
      .split(/\r?\n/u)
      .map((part) => part.trim())
      .find((part) => part.length > 0);
    if (!line) {
      throw usageFailure(`Stdin did not contain the ${credentialLabel}.`);
    }
    return line;
  }
  const trimmed = inlineArg?.trim();
  if (!trimmed) {
    throw usageFailure(
      `Missing ${credentialLabel}. Pass --api-key <KEY>, --key <KEY>, or --key-stdin.`,
    );
  }
  return trimmed;
}

function renderProviderStatusesHuman(providers: readonly StockProviderStatus[]): void {
  printTable(
    ['Provider', 'Status', 'Source', 'Supports', 'Docs'],
    providers.map((p) => [
      p.id,
      p.configured ? 'configured' : 'missing',
      p.source,
      p.supports.join(', '),
      p.docsUrl,
    ]),
  );
}

function handleAuthList(flags: CliFlags): number {
  const providers = listStockProvidersStatus();
  if (flags.json) {
    emitJson({
      version: 1,
      kind: 'stock-auth-list',
      providers,
    });
    return 0;
  }
  renderProviderStatusesHuman(providers);
  return 0;
}

async function handleAuthSet(args: readonly string[], flags: CliFlags): Promise<number> {
  if (args.length !== 1) {
    throw usageFailure(
      'Usage: joy-media stock auth set <pexels|pixabay|unsplash|coverr> (--api-key <KEY> | --key <KEY> | --key-stdin)',
    );
  }
  const provider = parseProviderIdOrUsage(
    args[0],
    'Usage: joy-media stock auth set <provider> --key-stdin',
  );
  const apiKey = await resolveStockApiKeyInput(flags, provider);
  const status = await setStockProviderKey(provider, apiKey);
  if (flags.json) {
    emitJson({
      version: 1,
      kind: 'stock-auth-updated',
      ...status,
    });
    return 0;
  }
  logSuccess(`Saved API key for ${status.label} (${status.id}).`);
  logStep('Configured', String(status.configured));
  logStep('Source', status.source);
  logStep('Supports', status.supports.join(', '));
  return 0;
}

async function handleAuthRemove(args: readonly string[], flags: CliFlags): Promise<number> {
  if (args.length !== 1) {
    throw usageFailure(
      'Usage: joy-media stock auth remove <pexels|pixabay|unsplash|coverr> [--json]',
    );
  }
  const provider = parseProviderIdOrUsage(args[0], 'Usage: joy-media stock auth remove <provider>');
  const status = await removeStockProviderKey(provider);
  if (flags.json) {
    emitJson({
      version: 1,
      kind: 'stock-auth-removed',
      ...status,
    });
    return 0;
  }
  logSuccess(`Removed stored API key for ${status.label} (${status.id}).`);
  if (status.source === 'env') {
    logWarn(`Environment variable fallback is still active for ${status.id}.`);
  }
  return 0;
}

async function handleAuthTest(args: readonly string[], flags: CliFlags): Promise<number> {
  if (args.length > 1) {
    throw usageFailure(
      'Usage: joy-media stock auth test [pexels|pixabay|unsplash|coverr] [--json]',
    );
  }
  const targets: readonly StockProviderId[] =
    args[0] !== undefined
      ? [parseProviderIdOrUsage(args[0], 'Usage: joy-media stock auth test [provider]')]
      : listStockProvidersStatus()
          .filter((entry) => entry.configured)
          .map((entry) => entry.id);

  if (targets.length === 0) {
    const message =
      'No stock providers are configured. Set a key with "joy-media stock auth set <provider> --key-stdin".';
    if (flags.json) {
      emitJson({
        version: 1,
        kind: 'stock-auth-test',
        ok: false,
        results: [],
        error: message,
      });
    } else {
      logWarn(message);
    }
    return 1;
  }

  const results = await Promise.all(targets.map((provider) => testStockProviderKey(provider)));
  const ok = results.every((result) => result.ok);
  if (flags.json) {
    emitJson({
      version: 1,
      kind: 'stock-auth-test',
      ok,
      results,
    });
    return ok ? 0 : 1;
  }
  printTable(
    ['Provider', 'Result', 'Message'],
    results.map((r) => [r.provider, r.ok ? 'ok' : 'failed', r.message]),
  );
  return ok ? 0 : 1;
}

function parseSearchKind(raw: string | undefined): StockSearchKind {
  const value = (raw ?? 'all').trim().toLowerCase();
  if (value === 'all' || value === 'image' || value === 'video') return value;
  throw usageFailure(`Invalid --kind "${raw}". Expected one of: all, image, video.`);
}

function parseSearchProvider(raw: string | undefined): 'all' | StockProviderId {
  const value = (raw ?? 'all').trim().toLowerCase();
  if (value === 'all') return 'all';
  if (isStockProviderId(value)) return value;
  throw usageFailure(
    `Invalid --provider "${raw}". Expected "all" or one of: ${STOCK_PROVIDER_IDS.join(', ')}.`,
  );
}

async function handleStockSearch(args: readonly string[], flags: CliFlags): Promise<number> {
  const query = args.join(' ').trim() || flags.search?.trim() || '';
  if (!query) {
    throw usageFailure(
      'Usage: joy-media stock search <query> [--kind all|image|video] [--provider all|pexels|pixabay|unsplash|coverr] [--limit 12] [--page 1] [--json]',
    );
  }
  const kind = parseSearchKind(flags.kind);
  const provider = parseSearchProvider(flags.provider);
  const limit = flags.limit ?? 12;
  const page = flags.page ?? 1;

  const result = await searchStockAssets({
    query,
    kind,
    provider,
    limit,
    page,
  });

  if (flags.json) {
    emitJson({
      query: result.query,
      kind: result.kind,
      page: result.page,
      items: result.items.map((item) => toPublicStockAssetItem(item)),
      configuredProviders: result.configuredProviders,
      providerErrors: result.providerErrors,
    });
    return 0;
  }

  if (result.configuredProviders.length === 0) {
    logWarn(
      'No stock providers configured. Run "joy-media stock auth set <pexels|pixabay|unsplash|coverr> --key-stdin".',
    );
  }
  for (const err of result.providerErrors) {
    logWarn(`${err.provider}: ${err.message}`);
  }
  if (result.items.length === 0) {
    logInfo(`No stock assets matched "${result.query}".`);
    return 0;
  }
  printTable(
    ['Stock ID', 'Kind', 'Dimensions', 'Duration', 'Author', 'Title'],
    result.items.map((item) => [
      item.id,
      item.kind,
      `${item.width}x${item.height}`,
      item.durationSec === undefined ? '—' : `${item.durationSec.toFixed(1)}s`,
      item.author.slice(0, 24),
      item.title.slice(0, 36),
    ]),
  );
  logLine();
  logInfo(
    `Found ${result.items.length} item(s) across ${result.configuredProviders.join(', ') || 'no providers'} (page ${result.page}).`,
  );
  return 0;
}

async function openPullProjectTarget(flags: CliFlags): Promise<PullProjectTarget> {
  const rawProject = flags.project?.trim();
  if (flags.project !== undefined && !rawProject) {
    throw usageFailure('--project must not be empty.');
  }
  if (rawProject === undefined && flags.projectFolder === undefined) {
    return { kind: 'none' };
  }
  const catalogPath = folderProfile(flags.sqlitePath).catalogPath;
  if (flags.projectFolder !== undefined) {
    const folder = await openSelectedFolder(catalogPath, rawProject, flags.projectFolder, 'write');
    if (folder === undefined) {
      throw new CommandFailure('PROJECT_HEAD_NOT_FOUND', 'The project folder could not be opened.');
    }
    return { kind: 'folder', folder, projectId: folder.projectId };
  }
  const projectArg = rawProject!;
  const looksLikePath =
    projectArg.toLowerCase().endsWith('.joyproj') ||
    projectArg.includes('/') ||
    projectArg.includes('\\') ||
    existsSync(resolve(projectArg));
  if (looksLikePath) {
    const folder = await openSelectedFolder(catalogPath, undefined, projectArg, 'write');
    if (folder === undefined) {
      throw new CommandFailure('PROJECT_HEAD_NOT_FOUND', 'The project folder could not be opened.');
    }
    return { kind: 'folder', folder, projectId: folder.projectId };
  }
  const catalogFolder = await openSelectedFolder(catalogPath, projectArg, undefined, 'write');
  if (catalogFolder !== undefined) {
    return { kind: 'folder', folder: catalogFolder, projectId: catalogFolder.projectId };
  }
  const sqlitePath = resolve(flags.sqlitePath ?? getDefaultSqlitePath({ provision: false }));
  if (!existsSync(sqlitePath)) {
    throw new CommandFailure('PROJECT_HEAD_NOT_FOUND', 'The saved project was not found.');
  }
  return { kind: 'sqlite', sqlitePath, projectId: projectArg };
}

function readPullTargetHead(
  target: Exclude<PullProjectTarget, { readonly kind: 'none' }>,
): Promise<ProjectHead> {
  if (target.kind === 'folder') {
    return withProjectFolderOperation(target.folder, target.projectId, false, (db) =>
      readSavedProjectHeadFromDatabase(db, target.projectId),
    ).then((res) => {
      if (!res.ok) {
        throw new CommandFailure(
          'PROJECT_FOLDER_' + res.code.toUpperCase().replaceAll('-', '_'),
          res.message,
        );
      }
      if (!res.value) {
        throw new CommandFailure('PROJECT_HEAD_NOT_FOUND', 'The saved project was not found.');
      }
      return res.value;
    });
  }
  const db = new DatabaseSync(target.sqlitePath, { readOnly: true });
  db.exec('PRAGMA busy_timeout = 5000');
  try {
    const head = readSavedProjectHeadFromDatabase(db, target.projectId);
    if (!head) {
      throw new CommandFailure('PROJECT_HEAD_NOT_FOUND', 'The saved project was not found.');
    }
    return Promise.resolve(head);
  } finally {
    db.close();
  }
}

function validatePullTargetHeadPrecheck(head: ProjectHead, flags: CliFlags): void {
  if (flags.expectedRevision !== undefined && flags.expectedRevision !== head.revision) {
    throw new CommandFailure(
      'PROJECT_HEAD_STALE',
      `The project revision changed (expected "${flags.expectedRevision}", current "${head.revision}").`,
    );
  }
  if (flags.place) {
    precheckStockPlacementRequest(head, {
      ...(flags.track === undefined ? {} : { trackId: flags.track }),
      ...(flags.start === undefined ? {} : { startUs: Math.round(flags.start * 1_000_000) }),
      ...(flags.duration === undefined
        ? {}
        : { durationUs: Math.round(flags.duration * 1_000_000) }),
    });
  }
}

async function handleStockPull(args: readonly string[], flags: CliFlags): Promise<number> {
  if (args.length !== 1 || !args[0]?.trim()) {
    throw usageFailure(
      'Usage: joy-media stock pull <stockId> [--library-dir <dir>] [--project <id-or-path>] [--place] [--track <trackId>] [--start <sec>] [--duration <sec>] [--json]',
    );
  }
  const stockId = args[0].trim();
  try {
    parseStockAssetId(stockId);
  } catch (error) {
    throw usageFailure(toSafeStockErrorMessage(error, 'Invalid stock asset ID.'));
  }

  const hasProjectTarget = flags.project !== undefined || flags.projectFolder !== undefined;
  if (flags.place && !hasProjectTarget) {
    throw usageFailure('--place requires --project <id-or-path> or --project-folder <dir>.');
  }
  if (
    (flags.track !== undefined || flags.start !== undefined || flags.duration !== undefined) &&
    !flags.place
  ) {
    throw usageFailure('--track, --start, and --duration require --place.');
  }
  if (flags.expectedRevision !== undefined && !hasProjectTarget) {
    throw usageFailure(
      '--expected-revision requires --project <id-or-path> or --project-folder <dir>.',
    );
  }
  if (flags.start !== undefined && (!Number.isFinite(flags.start) || flags.start < 0)) {
    throw usageFailure('--start must be a non-negative number of seconds.');
  }
  if (flags.duration !== undefined && (!Number.isFinite(flags.duration) || flags.duration <= 0)) {
    throw usageFailure('--duration must be greater than zero seconds.');
  }
  if (
    flags.libraryDir !== undefined &&
    flags.library !== undefined &&
    flags.libraryDir !== flags.library
  ) {
    throw usageFailure('Pass either --library-dir or --library, not two different values.');
  }

  const libraryDirectory = resolveAssetLibraryDirectory(flags.libraryDir ?? flags.library);
  const startUs = flags.start === undefined ? undefined : Math.round(flags.start * 1_000_000);
  const durationUs =
    flags.duration === undefined ? undefined : Math.round(flags.duration * 1_000_000);
  const target = await openPullProjectTarget(flags);
  try {
    const pullRequestDigest =
      target.kind === 'none'
        ? undefined
        : sha256Hex(
            stableDigestJson({
              stockId,
              libraryDirectory,
              projectId: target.projectId,
              place: Boolean(flags.place),
              ...(flags.track === undefined ? {} : { track: flags.track }),
              ...(startUs === undefined ? {} : { startUs }),
              ...(durationUs === undefined ? {} : { durationUs }),
              ...(flags.expectedRevision === undefined
                ? {}
                : { expectedRevision: flags.expectedRevision }),
            }),
          );

    if (
      target.kind !== 'none' &&
      flags.idempotencyKey !== undefined &&
      pullRequestDigest !== undefined
    ) {
      const idempotencyKey = flags.idempotencyKey;
      const existingReplay =
        target.kind === 'folder'
          ? await withProjectFolderOperation(target.folder, target.projectId, false, (db) =>
              readCliStockPullReceipt(db, target.projectId, idempotencyKey, pullRequestDigest),
            ).then((res) => {
              if (!res.ok) {
                throw new CommandFailure(
                  'PROJECT_FOLDER_' + res.code.toUpperCase().replaceAll('-', '_'),
                  res.message,
                );
              }
              return res.value;
            })
          : (() => {
              const db = new DatabaseSync(target.sqlitePath, { readOnly: true });
              db.exec('PRAGMA busy_timeout = 5000');
              try {
                return readCliStockPullReceipt(
                  db,
                  target.projectId,
                  idempotencyKey,
                  pullRequestDigest,
                );
              } finally {
                db.close();
              }
            })();
      if (existingReplay !== undefined) {
        return emitPulledResponse(existingReplay, flags);
      }
    }

    let initialHead: ProjectHead | undefined;
    if (target.kind !== 'none') {
      initialHead = await readPullTargetHead(target);
      validatePullTargetHeadPrecheck(initialHead, flags);
    }
    const preDownloadRevision = initialHead?.revision;

    const downloaded = await downloadStockAssetToLibrary({
      stockId,
      libraryDirectory,
    }).catch((error: unknown) => {
      throw new CommandFailure(
        'STOCK_DOWNLOAD_FAILED',
        toSafeStockErrorMessage(error, STOCK_DOWNLOAD_ERROR),
      );
    });

    const baseResponse: Omit<StockPullResponse, 'project' | 'replayed'> = {
      version: 1,
      kind: 'stock-pulled',
      stockId: downloaded.stockId,
      provider: downloaded.provider,
      assetId: downloaded.assetId,
      sha256: downloaded.sha256,
      bytes: downloaded.bytes,
      mediaKind: downloaded.kind,
      displayName: downloaded.displayName,
      mimeType: downloaded.mimeType,
      width: downloaded.width,
      height: downloaded.height,
      ...(downloaded.durationUs === undefined ? {} : { durationUs: downloaded.durationUs }),
      libraryDirectory,
      relativePath: downloaded.relativePath,
      absolutePath: downloaded.absolutePath,
      alreadyInLibrary: downloaded.alreadyInLibrary,
      ...(downloaded.attributionTracked === undefined
        ? {}
        : { attributionTracked: downloaded.attributionTracked }),
      attribution: downloaded.attribution,
    };

    if (target.kind !== 'none') {
      const requestKey = flags.idempotencyKey ?? randomUUID();
      const placementSpec = flags.place
        ? {
            requestKey,
            ...(flags.track === undefined ? {} : { trackId: flags.track }),
            ...(startUs === undefined ? {} : { startUs }),
            ...(durationUs === undefined ? {} : { durationUs }),
          }
        : undefined;

      const commitStagedStockToDatabase = (
        db: DatabaseSync,
        expectedRev: string,
        staged: {
          readonly asset: AssetRecordV1;
          readonly alreadyInProject: boolean;
        },
        onCommitted?: (txDb: DatabaseSync) => void,
      ): StockPullResponse => {
        if (flags.idempotencyKey !== undefined && pullRequestDigest !== undefined) {
          ensureCliStockPullReceiptsTable(db);
          const replay = readCliStockPullReceipt(
            db,
            target.projectId,
            flags.idempotencyKey,
            pullRequestDigest,
          );
          if (replay !== undefined) return replay;
        }
        const currentHead = readSavedProjectHeadFromDatabase(db, target.projectId);
        if (!currentHead) {
          throw new CommandFailure('PROJECT_HEAD_NOT_FOUND', 'The saved project was not found.');
        }
        if (currentHead.revision !== expectedRev) {
          throw new StaleProjectHeadError(currentHead.revision);
        }
        const updated = buildStockProjectUpdateBundle(
          currentHead,
          staged.asset,
          downloaded,
          placementSpec,
        );
        if (!updated.changed) {
          const outcome: PullProjectOutcome = {
            projectId: target.projectId,
            previousRevision: currentHead.revision,
            revision: currentHead.revision,
            imported: true,
            deduplicated: true,
            placed: false,
          };
          const response: StockPullResponse = {
            ...baseResponse,
            project: outcome,
            ...(flags.idempotencyKey === undefined ? {} : { replayed: false }),
          };
          if (flags.idempotencyKey !== undefined && pullRequestDigest !== undefined) {
            let startedTx = false;
            try {
              db.exec('BEGIN IMMEDIATE');
              startedTx = true;
              const replayInTx = readCliStockPullReceipt(
                db,
                target.projectId,
                flags.idempotencyKey,
                pullRequestDigest,
              );
              if (replayInTx !== undefined) {
                db.exec('COMMIT');
                startedTx = false;
                return replayInTx;
              }
              const txHead = readSavedProjectHeadFromDatabase(db, target.projectId);
              if (!txHead) {
                throw new CommandFailure(
                  'PROJECT_HEAD_NOT_FOUND',
                  'The saved project was not found.',
                );
              }
              if (txHead.revision !== expectedRev) {
                throw new StaleProjectHeadError(txHead.revision);
              }
              const stored = recordCliStockPullReceipt(
                db,
                target.projectId,
                flags.idempotencyKey,
                pullRequestDigest,
                response,
              );
              db.exec('COMMIT');
              startedTx = false;
              return stored;
            } catch (txError) {
              if (startedTx) {
                try {
                  db.exec('ROLLBACK');
                } catch {
                  // ignore rollback cleanup errors
                }
              }
              if (txError instanceof StaleProjectHeadError) {
                const winner = readCliStockPullReceipt(
                  db,
                  target.projectId,
                  flags.idempotencyKey,
                  pullRequestDigest,
                );
                if (winner !== undefined) return winner;
              }
              throw txError;
            }
          }
          return response;
        }
        const store = new SqliteProjectHeadStore({ database: db });
        try {
          const policyDigest = flags.place ? PREPARED_EDIT_POLICY : STOCK_IMPORT_POLICY;
          const digestPayload = {
            projectId: target.projectId,
            assetId: staged.asset.id,
            placed: Boolean(flags.place),
            ...(updated.placement === undefined
              ? {}
              : {
                  clipId: updated.placement.clipId,
                  trackId: updated.placement.trackId,
                  startUs: updated.placement.startUs,
                  durationUs: updated.placement.durationUs,
                }),
          };
          const commitAttribution: { disposition?: 'new' | 'replay' } = {};
          let receiptResponse: StockPullResponse | undefined;
          const receipt = store.commitWithUndo(
            {
              projectId: target.projectId,
              expectedRevision: expectedRev,
              requestKey,
              policyDigest,
              operationDigest: sha256Hex(stableDigestJson(digestPayload)),
              bundle: updated.bundle,
            },
            undefined,
            commitAttribution,
            (txDb) => {
              onCommitted?.(txDb);
              const revRow = txDb
                .prepare('SELECT revision FROM project_heads WHERE project_id = ?')
                .get(target.projectId) as { readonly revision: string } | undefined;
              const resultingRevision = revRow?.revision ?? '';
              const outcome: PullProjectOutcome = {
                projectId: target.projectId,
                previousRevision: currentHead.revision,
                revision: resultingRevision,
                imported: true,
                deduplicated: staged.alreadyInProject && !flags.place,
                placed: updated.placement !== undefined,
                ...(updated.placement === undefined
                  ? {}
                  : {
                      trackId: updated.placement.trackId,
                      clipId: updated.placement.clipId,
                      startUs: updated.placement.startUs,
                      durationUs: updated.placement.durationUs,
                    }),
              };
              const fullResponse: StockPullResponse = {
                ...baseResponse,
                project: outcome,
                ...(flags.idempotencyKey === undefined ? {} : { replayed: false }),
              };
              receiptResponse =
                flags.idempotencyKey !== undefined && pullRequestDigest !== undefined
                  ? recordCliStockPullReceipt(
                      txDb,
                      target.projectId,
                      flags.idempotencyKey,
                      pullRequestDigest,
                      fullResponse,
                    )
                  : fullResponse;
            },
          );
          if (
            (commitAttribution.disposition === 'replay' || receiptResponse === undefined) &&
            flags.idempotencyKey !== undefined &&
            pullRequestDigest !== undefined
          ) {
            const persisted = readCliStockPullReceipt(
              db,
              target.projectId,
              flags.idempotencyKey,
              pullRequestDigest,
            );
            if (persisted !== undefined) return persisted;
          }
          return (
            receiptResponse ?? {
              ...baseResponse,
              project: {
                projectId: target.projectId,
                previousRevision: currentHead.revision,
                revision: receipt.resultingRevision,
                imported: true,
                deduplicated: staged.alreadyInProject && !flags.place,
                placed: updated.placement !== undefined,
                ...(updated.placement === undefined
                  ? {}
                  : {
                      trackId: updated.placement.trackId,
                      clipId: updated.placement.clipId,
                      startUs: updated.placement.startUs,
                      durationUs: updated.placement.durationUs,
                    }),
              },
              ...(flags.idempotencyKey === undefined
                ? {}
                : { replayed: commitAttribution.disposition === 'replay' }),
            }
          );
        } catch (error) {
          if (
            (error instanceof StaleProjectHeadError ||
              error instanceof ProjectHeadRequestConflictError) &&
            flags.idempotencyKey !== undefined &&
            pullRequestDigest !== undefined
          ) {
            const concurrentReplay = readCliStockPullReceipt(
              db,
              target.projectId,
              flags.idempotencyKey,
              pullRequestDigest,
            );
            if (concurrentReplay !== undefined) return concurrentReplay;
          }
          throw error;
        } finally {
          store.close();
        }
      };

      let finalResponse: StockPullResponse;
      if (target.kind === 'folder') {
        const stagedFolder = await stageStockAssetInFolder(target.folder, initialHead!, downloaded);
        const res = await withProjectFolderOperation(target.folder, target.projectId, true, (db) =>
          commitStagedStockToDatabase(db, preDownloadRevision!, stagedFolder),
        );
        if (!res.ok) {
          throw new CommandFailure(
            'PROJECT_FOLDER_' + res.code.toUpperCase().replaceAll('-', '_'),
            res.message,
          );
        }
        finalResponse = res.value;
      } else {
        const stagedSqlite = await stageStockAssetInSqliteStorage(
          target.sqlitePath,
          initialHead!,
          downloaded,
        );
        const db = new DatabaseSync(target.sqlitePath);
        db.exec('PRAGMA busy_timeout = 5000');
        try {
          finalResponse = commitStagedStockToDatabase(
            db,
            preDownloadRevision!,
            stagedSqlite,
            stagedSqlite.sqliteOriginalPath === undefined
              ? undefined
              : (txDb) => {
                  upsertNativeLocalAssetRow(
                    txDb,
                    stagedSqlite.asset,
                    stagedSqlite.sqliteOriginalPath!,
                  );
                },
          );
        } finally {
          db.close();
        }
      }
      return emitPulledResponse(finalResponse, flags);
    }

    return emitPulledResponse(baseResponse, flags);
  } finally {
    if (target.kind === 'folder') {
      await target.folder.close();
    }
  }
}

export async function handleStockCommand(args: string[], flags: CliFlags): Promise<number> {
  try {
    const [subcommand, ...rest] = args;
    switch (subcommand) {
      case 'providers':
        if (rest.length > 0) {
          throw usageFailure('Usage: joy-media stock providers [--json]');
        }
        return handleAuthList(flags);
      case 'auth': {
        const [authSub = 'list', ...authArgs] = rest;
        switch (authSub) {
          case 'list':
            if (authArgs.length > 0) {
              throw usageFailure('Usage: joy-media stock auth list [--json]');
            }
            return handleAuthList(flags);
          case 'set':
            return await handleAuthSet(authArgs, flags);
          case 'remove':
            return await handleAuthRemove(authArgs, flags);
          case 'test':
            return await handleAuthTest(authArgs, flags);
          default:
            throw usageFailure(
              `Unknown stock auth subcommand "${authSub}". Use: list, set, remove, test.`,
            );
        }
      }
      case 'search':
        return await handleStockSearch(rest, flags);
      case 'pull':
        return await handleStockPull(rest, flags);
      default:
        throw usageFailure(
          subcommand === undefined
            ? 'Usage: joy-media stock <auth|providers|search|pull> ...'
            : `Unknown stock subcommand "${subcommand}". Use: auth, providers, search, pull.`,
        );
    }
  } catch (error) {
    if (error instanceof StaleProjectHeadError) {
      return reportFailure(
        new CommandFailure(
          'PROJECT_HEAD_STALE',
          `The project revision changed (current "${error.currentRevision ?? 'unknown'}").`,
        ),
        flags.json,
        'stock',
      );
    }
    if (
      error instanceof CommandFailure ||
      error instanceof ProjectFolderLegacyAdmissionError ||
      error instanceof FlagValidationError
    ) {
      return reportFailure(error, flags.json, 'stock');
    }
    return reportFailure(
      new CommandFailure('UNEXPECTED', toSafeStockErrorMessage(error, 'Stock command failed.')),
      flags.json,
      'stock',
    );
  }
}
