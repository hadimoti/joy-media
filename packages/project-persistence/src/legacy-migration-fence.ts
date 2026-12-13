import {
  ensureSessionMigrationTables,
  readMigrationSessions,
  SESSION_MIGRATION_TABLES,
} from './joy-code-session-store.js';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import {
  syncVerifiedPreMigrationBackupForFence,
  verifyPreMigrationSqliteBackup,
} from './sqlite-backup.js';

/**
 * Low-level source fence. The caller must hold a write transaction, derive every
 * referenced asset ID from all applicable legacy formats, and commit the fence
 * before publishing a catalog pointer. This primitive is not a migration API.
 */
export interface LegacyMigrationFenceInput {
  readonly projectId: string;
  readonly ownerToken: string;
  readonly backupDir: string;
  readonly expectedManifestSha256: string;
  readonly assetIds: readonly string[];
}

const PROJECTS = 'joy_legacy_migration_fences';
const ASSETS = 'joy_legacy_migration_fence_assets';
const tables = {
  project_documents: {
    key: 'project_id',
    columns: ['project_id', 'revision_id', 'document_json', 'look_instances_json', 'updated_at'],
    primaryKey: ['project_id'],
  },
  snapshots: {
    key: 'project_id',
    columns: ['project_id', 'revision', 'schema_version', 'payload', 'checksum'],
    primaryKey: ['project_id', 'revision'],
  },
  transactions: {
    key: 'project_id',
    columns: ['project_id', 'revision', 'payload', 'checksum'],
    primaryKey: ['project_id', 'revision'],
  },
  local_assets: {
    key: 'asset_id',
    columns: [
      'asset_id',
      'kind',
      'display_name',
      'sha256',
      'bytes',
      'stored_path',
      'created_at',
      'internal',
      'descriptor_json',
    ],
    primaryKey: ['asset_id'],
  },
} as const;

const projectTableSql = `CREATE TABLE ${PROJECTS} (project_id TEXT PRIMARY KEY NOT NULL, owner_token TEXT NOT NULL, backup_manifest_sha256 TEXT NOT NULL)`;
const assetTableSql = `CREATE TABLE ${ASSETS} (project_id TEXT NOT NULL, asset_id TEXT NOT NULL, PRIMARY KEY (project_id, asset_id))`;
const triggerSql = Object.entries(tables).flatMap(([table, definition]) =>
  (['INSERT', 'UPDATE', 'DELETE'] as const).map((action) => {
    const name = `joy_legacy_fence_${table}_${action.toLowerCase()}`;
    const targetTable = table === 'local_assets' ? ASSETS : PROJECTS;
    const targetColumn = definition.key;
    const matches = (side: 'OLD' | 'NEW') =>
      `EXISTS (SELECT 1 FROM ${targetTable} WHERE ${targetColumn} = ${side}.${definition.key})`;
    const condition =
      action === 'INSERT'
        ? matches('NEW')
        : action === 'DELETE'
          ? matches('OLD')
          : `${matches('OLD')} OR ${matches('NEW')}`;
    return {
      name,
      table,
      sql: `CREATE TRIGGER ${name} BEFORE ${action} ON ${table} WHEN ${condition} BEGIN SELECT RAISE(ABORT, 'JOY_LEGACY_PROJECT_FENCED'); END`,
    };
  }),
);

function quoteIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

function schemaSql(db: DatabaseSync, type: string, name: string): string | undefined {
  const row = db
    .prepare('SELECT sql FROM sqlite_schema WHERE type = ? AND name = ?')
    .get(type, name);
  return typeof row?.['sql'] === 'string' ? row['sql'] : undefined;
}

function qualifySchema(db: DatabaseSync): void {
  for (const [table, expected] of Object.entries(tables)) {
    const columns = db.prepare(`PRAGMA table_xinfo(${quoteIdentifier(table)})`).all();
    const names = columns.map((column) => column['name']);
    if (
      columns.length !== expected.columns.length ||
      expected.columns.some((name) => !names.includes(name)) ||
      columns.some(
        (column) =>
          column['hidden'] !== 0 ||
          column['type'] !==
            (['revision', 'schema_version', 'bytes', 'internal'].includes(String(column['name']))
              ? 'INTEGER'
              : 'TEXT'),
      )
    ) {
      throw new Error(`Unsupported legacy schema for ${table}.`);
    }
    const primaryKey = columns
      .filter((column) => Number(column['pk']) > 0)
      .sort((left, right) => Number(left['pk']) - Number(right['pk']))
      .map((column) => column['name']);
    if (JSON.stringify(primaryKey) !== JSON.stringify(expected.primaryKey)) {
      throw new Error(`Unsupported primary key for ${table}.`);
    }
    const unique = db
      .prepare(`PRAGMA index_list(${quoteIdentifier(table)})`)
      .all()
      .filter((index) => index['unique'] === 1);
    if (unique.length !== 1 || unique[0]?.['origin'] !== 'pk' || unique[0]?.['partial'] !== 0) {
      throw new Error(`Unsupported unique index for ${table}.`);
    }
    const indexName = unique[0]['name'];
    if (typeof indexName !== 'string') throw new Error(`Unsupported index for ${table}.`);
    const indexColumns = db
      .prepare(`PRAGMA index_xinfo(${quoteIdentifier(indexName)})`)
      .all()
      .filter((column) => column['key'] === 1);
    if (
      JSON.stringify(indexColumns.map((column) => column['name'])) !==
        JSON.stringify(expected.primaryKey) ||
      indexColumns.some((column) => column['coll'] !== 'BINARY' || column['desc'] !== 0)
    ) {
      throw new Error(`Unsupported primary-key collation for ${table}.`);
    }
  }

  const sourceTables = db
    .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all();
  for (const row of sourceTables) {
    const name = row['name'];
    if (typeof name !== 'string') throw new Error('Unsupported legacy table.');
    const columns = db.prepare(`PRAGMA table_xinfo(${quoteIdentifier(name)})`).all();
    if (
      columns.some((column) => String(column['name']).toLowerCase() === 'project_id') &&
      !Object.hasOwn(tables, name) &&
      name !== PROJECTS &&
      name !== ASSETS
    ) {
      throw new Error(`Unsupported project table ${name}.`);
    }
    const foreignKeys = db.prepare(`PRAGMA foreign_key_list(${quoteIdentifier(name)})`).all();
    if (
      foreignKeys.some(
        (key) =>
          typeof key['table'] === 'string' &&
          (Object.hasOwn(tables, key['table']) ||
            key['table'] === PROJECTS ||
            key['table'] === ASSETS),
      )
    ) {
      throw new Error(`Unsupported foreign key in ${name}.`);
    }
  }
}

function sameRows(
  left: DatabaseSync,
  right: DatabaseSync,
  table: string,
  key: string,
  value: string,
): boolean {
  const sql = `SELECT * FROM ${quoteIdentifier(table)} WHERE ${quoteIdentifier(key)} = ? ORDER BY rowid`;
  return (
    JSON.stringify(left.prepare(sql).all(value)) === JSON.stringify(right.prepare(sql).all(value))
  );
}

function matchesWholeBackup(source: DatabaseSync, snapshot: DatabaseSync): boolean {
  const schema =
    "SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name";
  if (
    JSON.stringify(source.prepare(schema).all()) !== JSON.stringify(snapshot.prepare(schema).all())
  )
    return false;
  const tablesToCompare = source
    .prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'table' ORDER BY name")
    .all();
  for (const table of tablesToCompare) {
    const name = table['name'];
    const sql = table['sql'];
    if (
      typeof name !== 'string' ||
      typeof sql !== 'string' ||
      /\bWITHOUT\s+ROWID\b|^CREATE\s+VIRTUAL\s+TABLE\b/iu.test(sql)
    ) {
      throw new Error('Unsupported legacy table for backup comparison.');
    }
    const select = `SELECT * FROM ${quoteIdentifier(name)} ORDER BY rowid`;
    const left = source.prepare(select).iterate();
    const right = snapshot.prepare(select).iterate();
    while (true) {
      const a = left.next();
      const b = right.next();
      if (a.done || b.done) {
        if (a.done !== b.done) return false;
        break;
      }
      if (JSON.stringify(a.value) !== JSON.stringify(b.value)) return false;
    }
  }
  return true;
}

function requireDocumentAssets(
  snapshot: DatabaseSync,
  projectId: string,
  assetIds: readonly string[],
): void {
  const row = snapshot
    .prepare('SELECT document_json FROM project_documents WHERE project_id = ?')
    .get(projectId);
  if (typeof row?.['document_json'] !== 'string')
    throw new Error('Unsupported or missing legacy project document.');
  let document: unknown;
  try {
    document = JSON.parse(row['document_json']);
  } catch {
    throw new Error('Invalid legacy project document.');
  }
  if (typeof document !== 'object' || document === null || Array.isArray(document))
    throw new Error('Invalid legacy project document.');
  const project = document as Record<string, unknown>;
  if (
    project['id'] !== projectId ||
    typeof project['assets'] !== 'object' ||
    project['assets'] === null ||
    Array.isArray(project['assets'])
  ) {
    throw new Error('Unsupported legacy project document identity or assets.');
  }
  for (const [id, value] of Object.entries(project['assets'])) {
    if (
      typeof value !== 'object' ||
      value === null ||
      Array.isArray(value) ||
      (value as Record<string, unknown>)['id'] !== id ||
      !assetIds.includes(id)
    ) {
      throw new Error('Legacy project asset is invalid or missing from the fence.');
    }
  }
}

/** Install within the caller's existing SQLite transaction; it never removes a fence. */
export function installLegacyMigrationFence(
  db: DatabaseSync,
  input: LegacyMigrationFenceInput,
): { readonly replayed: boolean } {
  if (!db.isTransaction) throw new Error('Legacy fence requires an active write transaction.');
  const sync = db.prepare('PRAGMA synchronous').get()?.['synchronous'];
  const journalMode = db.prepare('PRAGMA journal_mode').get()?.['journal_mode'];
  if ((sync !== 2 && sync !== 3) || (journalMode !== 'wal' && journalMode !== 'delete')) {
    throw new Error('Legacy fence requires a durable synchronous and journal mode.');
  }
  if (
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/u.test(input.projectId) ||
    input.ownerToken.length === 0 ||
    input.ownerToken.length > 256 ||
    !/^[a-f0-9]{64}$/u.test(input.expectedManifestSha256) ||
    input.assetIds.some(
      (id) =>
        typeof id !== 'string' ||
        id.length === 0 ||
        id.length > 1024 ||
        [...id].some((character) => character.charCodeAt(0) < 32),
    ) ||
    new Set(input.assetIds).size !== input.assetIds.length
  ) {
    throw new Error('Invalid legacy fence input.');
  }
  const backup = verifyPreMigrationSqliteBackup(input.backupDir, {
    expectedManifestSha256: input.expectedManifestSha256,
  });
  syncVerifiedPreMigrationBackupForFence(backup);
  db.exec('SAVEPOINT joy_legacy_fence_install');
  try {
    // A deferred transaction must acquire SQLite's writer lock before comparing the snapshot.
    db.exec('UPDATE project_documents SET project_id = project_id WHERE 0');
    qualifySchema(db);

    const snapshot = new DatabaseSync(`${pathToFileURL(backup.snapshotDbPath).href}?immutable=1`, {
      readOnly: true,
    });
    try {
      qualifySchema(snapshot);
      requireDocumentAssets(snapshot, input.projectId, input.assetIds);
      const hasPriorFence =
        schemaSql(db, 'table', PROJECTS) !== undefined &&
        db.prepare(`SELECT 1 FROM ${PROJECTS} WHERE project_id = ?`).get(input.projectId) !==
          undefined;
      if (!hasPriorFence && !matchesWholeBackup(db, snapshot)) {
        throw new Error('The source differs from its verified backup.');
      }
      for (const [table, definition] of Object.entries(tables)) {
        if (schemaSql(db, 'table', table) !== schemaSql(snapshot, 'table', table)) {
          throw new Error(`Legacy schema differs from verified backup for ${table}.`);
        }
        const ids = table === 'local_assets' ? input.assetIds : [input.projectId];
        for (const id of ids) {
          if (!sameRows(db, snapshot, table, definition.key, id)) {
            throw new Error(`Legacy ${table} changed since the verified backup.`);
          }
        }
      }
    } finally {
      snapshot.close();
    }

    const existingProjects = schemaSql(db, 'table', PROJECTS);
    const existingAssets = schemaSql(db, 'table', ASSETS);
    const existingTriggers = db
      .prepare("SELECT name, tbl_name, sql FROM sqlite_schema WHERE type = 'trigger'")
      .all();
    for (const trigger of existingTriggers) {
      const expected = triggerSql.find((item) => item.name === trigger['name']);
      if (
        expected === undefined ||
        expected.table !== trigger['tbl_name'] ||
        expected.sql !== trigger['sql']
      ) {
        throw new Error('Unsupported trigger in legacy database.');
      }
    }
    if ((existingProjects === undefined) !== (existingAssets === undefined))
      throw new Error('Incomplete legacy fence schema.');
    if (existingProjects === undefined) {
      if (
        existingTriggers.some((trigger) => triggerSql.some((item) => item.name === trigger['name']))
      ) {
        throw new Error('Incomplete legacy fence triggers.');
      }
      db.exec(projectTableSql);
      db.exec(assetTableSql);
      for (const trigger of triggerSql) db.exec(trigger.sql);
    } else {
      if (
        existingProjects !== projectTableSql ||
        existingAssets !== assetTableSql ||
        triggerSql.some((trigger) => schemaSql(db, 'trigger', trigger.name) !== trigger.sql)
      ) {
        throw new Error('Unsupported or incomplete legacy fence schema.');
      }
      if (
        db
          .prepare(
            `SELECT 1 FROM ${ASSETS} a WHERE NOT EXISTS (SELECT 1 FROM ${PROJECTS} p WHERE p.project_id = a.project_id) LIMIT 1`,
          )
          .get() !== undefined
      ) {
        throw new Error('Incomplete legacy fence ownership.');
      }
    }

    const previous = db
      .prepare(`SELECT owner_token, backup_manifest_sha256 FROM ${PROJECTS} WHERE project_id = ?`)
      .get(input.projectId);
    const sortedAssets = [...input.assetIds].sort();
    if (previous !== undefined) {
      const priorAssets = db
        .prepare(`SELECT asset_id FROM ${ASSETS} WHERE project_id = ? ORDER BY asset_id`)
        .all(input.projectId)
        .map((row) => row['asset_id'])
        .sort();
      if (
        previous['owner_token'] !== input.ownerToken ||
        previous['backup_manifest_sha256'] !== input.expectedManifestSha256 ||
        JSON.stringify(priorAssets) !== JSON.stringify(sortedAssets)
      ) {
        throw new Error('Legacy project already has a different owner or fence.');
      }
      syncVerifiedPreMigrationBackupForFence(
        verifyPreMigrationSqliteBackup(input.backupDir, {
          expectedManifestSha256: input.expectedManifestSha256,
        }),
      );
      db.exec('RELEASE joy_legacy_fence_install');
      return { replayed: true };
    }
    db.prepare(`INSERT INTO ${PROJECTS} VALUES (?, ?, ?)`).run(
      input.projectId,
      input.ownerToken,
      input.expectedManifestSha256,
    );
    const insertAsset = db.prepare(`INSERT INTO ${ASSETS} VALUES (?, ?)`);
    for (const assetId of sortedAssets) insertAsset.run(input.projectId, assetId);
    syncVerifiedPreMigrationBackupForFence(
      verifyPreMigrationSqliteBackup(input.backupDir, {
        expectedManifestSha256: input.expectedManifestSha256,
      }),
    );
    db.exec('RELEASE joy_legacy_fence_install');
    return { replayed: false };
  } catch (error) {
    db.exec('ROLLBACK TO joy_legacy_fence_install');
    db.exec('RELEASE joy_legacy_fence_install');
    throw error;
  }
}

export type LegacyMigrationFenceErrorCode =
  | 'BACKUP_FAILED'
  | 'DURABILITY_UNSUPPORTED'
  | 'DIVERGED'
  | 'CONFLICT'
  | 'UNSAFE_SCHEMA'
  | 'TX_REQUIRED'
  | 'INVALID_INPUT';

export class LegacyMigrationFenceError extends Error {
  readonly code: LegacyMigrationFenceErrorCode;

  constructor(code: LegacyMigrationFenceErrorCode, message: string) {
    super(message);
    this.name = 'LegacyMigrationFenceError';
    this.code = code;
  }
}

export type LegacyFenceMigrationState = 'fenced' | 'migrated' | 'rolled-back' | 'diverged';

export interface LegacyProjectFenceInput {
  readonly projectId: string;
  readonly ownerToken: string;
  readonly backupDir: string;
  readonly expectedManifestSha256: string;
  readonly sourceFormat: 'project_heads' | 'project_documents' | 'snapshots';
  readonly preFenceSourceSha256: string;
  readonly assetIds: readonly string[];
  readonly fencedAt?: string;
}

export interface LegacyProjectFenceMetadata {
  readonly projectId: string;
  readonly ownerToken: string;
  readonly backupManifestSha256: string;
  readonly sourceFormat: 'project_heads' | 'project_documents' | 'snapshots';
  readonly preFenceSourceSha256: string;
  readonly preFenceDigest: string;
  readonly postFenceDigest: string;
  readonly fencedAt: string;
  readonly migrationState: LegacyFenceMigrationState;
  readonly updatedAt: string;
}

export const LEGACY_PROJECT_FENCE_METADATA_TABLE = 'joy_legacy_migration_fence_metadata';

const CANDIDATE_PROJECT_TABLES = [
  ...SESSION_MIGRATION_TABLES,
  'project_documents',
  'snapshots',
  'transactions',
  'project_heads',
  'project_head_receipts',
  'project_head_retired_requests',
  'project_head_command_history',
  'project_head_tombstones',
  'project_head_undo',
  'project_lifecycle_v1',
] as const;

const FENCE_PROTECTED_TABLES = [...CANDIDATE_PROJECT_TABLES, 'local_assets'] as const;

const fenceMetadataTableSql = `CREATE TABLE ${LEGACY_PROJECT_FENCE_METADATA_TABLE} (
  project_id TEXT PRIMARY KEY NOT NULL,
  owner_token TEXT NOT NULL,
  backup_manifest_sha256 TEXT NOT NULL,
  source_format TEXT NOT NULL,
  pre_fence_source_sha256 TEXT NOT NULL,
  pre_fence_digest TEXT NOT NULL,
  post_fence_digest TEXT NOT NULL,
  fenced_at TEXT NOT NULL,
  migration_state TEXT NOT NULL,
  updated_at TEXT NOT NULL
)`;

function buildFenceTriggerSpec(table: (typeof FENCE_PROTECTED_TABLES)[number]) {
  const keyCol = table === 'local_assets' ? 'asset_id' : 'project_id';
  const targetTable = table === 'local_assets' ? ASSETS : PROJECTS;
  return (['INSERT', 'UPDATE', 'DELETE'] as const).map((action) => {
    const name = `joy_legacy_fence_${table}_${action.toLowerCase()}`;
    const matches = (side: 'OLD' | 'NEW') =>
      `EXISTS (SELECT 1 FROM ${targetTable} WHERE ${keyCol} = ${side}.${keyCol})`;
    const condition =
      action === 'INSERT'
        ? matches('NEW')
        : action === 'DELETE'
          ? matches('OLD')
          : `${matches('OLD')} OR ${matches('NEW')}`;
    return {
      name,
      table,
      sql: `CREATE TRIGGER ${name} BEFORE ${action} ON ${table} WHEN ${condition} BEGIN SELECT RAISE(ABORT, 'JOY_LEGACY_PROJECT_FENCED'); END`,
    };
  });
}

function tableColumnsLower(db: DatabaseSync, table: string): readonly string[] {
  return (
    db.prepare(`PRAGMA table_xinfo(${quoteIdentifier(table)})`).all() as Array<{ name: string }>
  ).map((col) => col.name.toLowerCase());
}

function presentFenceProtectedTables(
  db: DatabaseSync,
): Array<(typeof FENCE_PROTECTED_TABLES)[number]> {
  const present: Array<(typeof FENCE_PROTECTED_TABLES)[number]> = [];
  for (const table of FENCE_PROTECTED_TABLES) {
    const sql = schemaSql(db, 'table', table);
    if (sql === undefined) continue;
    const expectedKey = table === 'local_assets' ? 'asset_id' : 'project_id';
    if (!tableColumnsLower(db, table).includes(expectedKey)) {
      throw new LegacyMigrationFenceError(
        'UNSAFE_SCHEMA',
        `Legacy table "${table}" is missing required key column "${expectedKey}".`,
      );
    }
    present.push(table);
  }
  return present;
}

function validateFenceSafetyOnDatabase(
  db: DatabaseSync,
): Array<(typeof FENCE_PROTECTED_TABLES)[number]> {
  const present = presentFenceProtectedTables(db);
  if (present.length === 0) {
    throw new LegacyMigrationFenceError(
      'UNSAFE_SCHEMA',
      'Legacy database has no supported project tables.',
    );
  }
  const sourceTables = db
    .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all() as Array<{ readonly name: unknown }>;
  for (const row of sourceTables) {
    const name = row.name;
    if (typeof name !== 'string') {
      throw new LegacyMigrationFenceError('UNSAFE_SCHEMA', 'Malformed SQLite table metadata.');
    }
    const fks = db.prepare(`PRAGMA foreign_key_list(${quoteIdentifier(name)})`).all() as Array<{
      readonly table?: unknown;
    }>;
    if (
      fks.some(
        (fk) =>
          typeof fk.table === 'string' &&
          ((present as readonly string[]).includes(fk.table) ||
            fk.table === PROJECTS ||
            fk.table === ASSETS ||
            fk.table === LEGACY_PROJECT_FENCE_METADATA_TABLE),
      )
    ) {
      throw new LegacyMigrationFenceError(
        'UNSAFE_SCHEMA',
        `Unsupported foreign key reference against protected legacy table in "${name}".`,
      );
    }
  }
  return present;
}

/** Deterministic SHA-256 over fenced project rows, asset rows, fence tables, and triggers. */
export function computeLegacyProjectFenceDigest(
  db: DatabaseSync,
  projectId: string,
  assetIds: readonly string[],
  profile: 'current' | 'before-session-fences' = 'current',
): string {
  readMigrationSessions(db, projectId);
  const present = presentFenceProtectedTables(db).filter(
    (table) => profile === 'current' || !SESSION_MIGRATION_TABLES.some((name) => name === table),
  );
  const sortedAssets = [...new Set(assetIds)].sort();
  const tableData: Array<{
    readonly table: string;
    readonly schema: string | undefined;
    readonly rows: unknown[];
  }> = [];
  for (const table of present) {
    const schema = schemaSql(db, 'table', table);
    let rows: unknown[] = [];
    if (table === 'local_assets') {
      const stmt = db.prepare(
        `SELECT * FROM ${quoteIdentifier(table)} WHERE asset_id = ? ORDER BY rowid`,
      );
      rows = sortedAssets.map((assetId) => ({ assetId, rows: stmt.all(assetId) }));
    } else {
      rows = db
        .prepare(`SELECT * FROM ${quoteIdentifier(table)} WHERE project_id = ? ORDER BY rowid`)
        .all(projectId);
    }
    tableData.push({ table, schema, rows });
  }

  const fenceRow =
    schemaSql(db, 'table', PROJECTS) !== undefined
      ? db.prepare(`SELECT * FROM ${PROJECTS} WHERE project_id = ?`).get(projectId)
      : undefined;
  const fenceAssets =
    schemaSql(db, 'table', ASSETS) !== undefined
      ? db
          .prepare(`SELECT asset_id FROM ${ASSETS} WHERE project_id = ? ORDER BY asset_id`)
          .all(projectId)
      : [];
  const triggers = db
    .prepare(
      `SELECT name, tbl_name, sql FROM sqlite_schema WHERE type = 'trigger' AND tbl_name IN (${present
        .map(() => '?')
        .join(', ')}) ORDER BY tbl_name, name`,
    )
    .all(...present);

  return createHash('sha256')
    .update(
      JSON.stringify({ projectId, sortedAssets, tableData, fenceRow, fenceAssets, triggers }),
      'utf8',
    )
    .digest('hex');
}

function readLegacyProjectFenceMetadataRow(
  db: DatabaseSync,
  projectId: string,
): LegacyProjectFenceMetadata | undefined {
  if (schemaSql(db, 'table', LEGACY_PROJECT_FENCE_METADATA_TABLE) === undefined) return undefined;
  const row = db
    .prepare(
      `SELECT project_id, owner_token, backup_manifest_sha256, source_format, pre_fence_source_sha256,
              pre_fence_digest, post_fence_digest, fenced_at, migration_state, updated_at
         FROM ${LEGACY_PROJECT_FENCE_METADATA_TABLE}
        WHERE project_id = ?`,
    )
    .get(projectId) as
    | {
        readonly project_id: unknown;
        readonly owner_token: unknown;
        readonly backup_manifest_sha256: unknown;
        readonly source_format: unknown;
        readonly pre_fence_source_sha256: unknown;
        readonly pre_fence_digest: unknown;
        readonly post_fence_digest: unknown;
        readonly fenced_at: unknown;
        readonly migration_state: unknown;
        readonly updated_at: unknown;
      }
    | undefined;
  if (row === undefined) return undefined;
  if (
    typeof row.project_id !== 'string' ||
    typeof row.owner_token !== 'string' ||
    typeof row.backup_manifest_sha256 !== 'string' ||
    (row.source_format !== 'project_heads' &&
      row.source_format !== 'project_documents' &&
      row.source_format !== 'snapshots') ||
    typeof row.pre_fence_source_sha256 !== 'string' ||
    typeof row.pre_fence_digest !== 'string' ||
    typeof row.post_fence_digest !== 'string' ||
    typeof row.fenced_at !== 'string' ||
    (row.migration_state !== 'fenced' &&
      row.migration_state !== 'migrated' &&
      row.migration_state !== 'rolled-back' &&
      row.migration_state !== 'diverged') ||
    typeof row.updated_at !== 'string'
  ) {
    return undefined;
  }
  return {
    projectId: row.project_id,
    ownerToken: row.owner_token,
    backupManifestSha256: row.backup_manifest_sha256,
    sourceFormat: row.source_format,
    preFenceSourceSha256: row.pre_fence_source_sha256,
    preFenceDigest: row.pre_fence_digest,
    postFenceDigest: row.post_fence_digest,
    fencedAt: row.fenced_at,
    migrationState: row.migration_state,
    updatedAt: row.updated_at,
  };
}

/**
 * Install durable post-backup migration fence for migrated legacy v1.1.2 projects (PORT-02 Part 2).
 * Must run inside an active write transaction only AFTER verified backup & directory sync succeed.
 * Leaves unrelated projects, provider profiles, secrets, and media files untouched.
 */
export function installLegacyProjectSourceFence(
  db: DatabaseSync,
  input: LegacyProjectFenceInput,
): { readonly replayed: boolean; readonly metadata: LegacyProjectFenceMetadata } {
  if (!db.isTransaction) {
    throw new LegacyMigrationFenceError(
      'TX_REQUIRED',
      'Legacy migration fence requires an active write transaction.',
    );
  }
  const sync = db.prepare('PRAGMA synchronous').get()?.['synchronous'];
  const journalMode = db.prepare('PRAGMA journal_mode').get()?.['journal_mode'];
  if ((sync !== 2 && sync !== 3) || (journalMode !== 'wal' && journalMode !== 'delete')) {
    throw new LegacyMigrationFenceError(
      'DURABILITY_UNSUPPORTED',
      'Legacy migration fence requires a durable synchronous and journal mode.',
    );
  }
  if (
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/u.test(input.projectId) ||
    input.ownerToken.length === 0 ||
    input.ownerToken.length > 256 ||
    !/^[a-f0-9]{64}$/u.test(input.expectedManifestSha256) ||
    !/^[a-f0-9]{64}$/u.test(input.preFenceSourceSha256)
  ) {
    throw new LegacyMigrationFenceError(
      'INVALID_INPUT',
      'Invalid legacy project fence parameters.',
    );
  }

  let backup;
  try {
    backup = verifyPreMigrationSqliteBackup(input.backupDir, {
      expectedManifestSha256: input.expectedManifestSha256,
    });
    syncVerifiedPreMigrationBackupForFence(backup);
  } catch (error) {
    const code = (error as { code?: string })?.code;
    throw new LegacyMigrationFenceError(
      code === 'BACKUP_DURABILITY_UNSUPPORTED' || code === 'BACKUP_DURABILITY_FAILED'
        ? 'DURABILITY_UNSUPPORTED'
        : 'BACKUP_FAILED',
      error instanceof Error ? error.message : String(error),
    );
  }

  db.exec('SAVEPOINT joy_legacy_project_fence');
  try {
    const present = validateFenceSafetyOnDatabase(db);
    // Escalate transaction to exclusive writer lock before snapshot comparison.
    const lockTable = present[0]!;
    db.exec(`UPDATE ${quoteIdentifier(lockTable)} SET rowid = rowid WHERE 0`);

    const sortedAssets = [...new Set(input.assetIds)].sort();
    const expectedTriggerSpecs = present.flatMap((table) => buildFenceTriggerSpec(table));

    const existingMetadata = readLegacyProjectFenceMetadataRow(db, input.projectId);
    const hasPriorFenceRow =
      schemaSql(db, 'table', PROJECTS) !== undefined &&
      db.prepare(`SELECT 1 FROM ${PROJECTS} WHERE project_id = ?`).get(input.projectId) !==
        undefined;

    if (hasPriorFenceRow || existingMetadata !== undefined) {
      if (
        !hasPriorFenceRow ||
        existingMetadata === undefined ||
        existingMetadata.ownerToken !== input.ownerToken ||
        existingMetadata.backupManifestSha256 !== input.expectedManifestSha256
      ) {
        throw new LegacyMigrationFenceError(
          'CONFLICT',
          `Legacy project "${input.projectId}" already carries a different or incomplete migration fence.`,
        );
      }
      const missingOrAltered = expectedTriggerSpecs.some(
        (spec) => schemaSql(db, 'trigger', spec.name) !== spec.sql,
      );
      const recomputedDigest = computeLegacyProjectFenceDigest(db, input.projectId, sortedAssets);
      if (missingOrAltered || recomputedDigest !== existingMetadata.postFenceDigest) {
        throw new LegacyMigrationFenceError(
          'DIVERGED',
          `Legacy project "${input.projectId}" diverged after fence installation.`,
        );
      }
      db.exec('RELEASE joy_legacy_project_fence');
      return { replayed: true, metadata: existingMetadata };
    }

    const existingTriggers = db
      .prepare("SELECT name, tbl_name, sql FROM sqlite_schema WHERE type = 'trigger'")
      .all() as Array<{
      readonly name: unknown;
      readonly tbl_name: unknown;
      readonly sql: unknown;
    }>;

    const snapshot = new DatabaseSync(`${pathToFileURL(backup.snapshotDbPath).href}?immutable=1`, {
      readOnly: true,
    });
    try {
      if (
        JSON.stringify(readMigrationSessions(db, input.projectId)) !==
        JSON.stringify(readMigrationSessions(snapshot, input.projectId))
      ) {
        throw new LegacyMigrationFenceError(
          'DIVERGED',
          'Joy Code session rows changed after verified backup.',
        );
      }
      for (const trig of existingTriggers) {
        if (
          typeof trig.tbl_name !== 'string' ||
          !(present as readonly string[]).includes(trig.tbl_name)
        ) {
          continue;
        }
        const trigName = String(trig.name);
        if (trigName.startsWith('joy_legacy_fence_')) {
          const expected = expectedTriggerSpecs.find((spec) => spec.name === trigName);
          if (expected === undefined || expected.sql !== trig.sql) {
            throw new LegacyMigrationFenceError(
              'CONFLICT',
              `Legacy table "${trig.tbl_name}" already has an incompatible fence trigger "${trigName}".`,
            );
          }
          continue;
        }
        if (
          typeof trig.sql !== 'string' ||
          /JOY_LEGACY_PROJECT_FENCED|disposable[_\s]fence/iu.test(trig.sql) ||
          schemaSql(snapshot, 'trigger', trigName) !== trig.sql
        ) {
          throw new LegacyMigrationFenceError(
            'CONFLICT',
            `Legacy table "${trig.tbl_name}" already has an incompatible trigger "${trigName}".`,
          );
        }
      }

      for (const table of present) {
        if (schemaSql(db, 'table', table) !== schemaSql(snapshot, 'table', table)) {
          throw new LegacyMigrationFenceError(
            'DIVERGED',
            `Legacy schema for "${table}" changed after verified pre-migration backup.`,
          );
        }
        if (table === 'local_assets') {
          for (const assetId of sortedAssets) {
            if (!sameRows(db, snapshot, table, 'asset_id', assetId)) {
              throw new LegacyMigrationFenceError(
                'DIVERGED',
                `Legacy asset "${assetId}" changed in source DB after verified pre-migration backup.`,
              );
            }
          }
        } else if (!sameRows(db, snapshot, table, 'project_id', input.projectId)) {
          throw new LegacyMigrationFenceError(
            'DIVERGED',
            `Legacy project "${input.projectId}" rows in "${table}" changed after verified pre-migration backup.`,
          );
        }
      }
    } finally {
      snapshot.close();
    }

    const preFenceDigest = computeLegacyProjectFenceDigest(db, input.projectId, sortedAssets);

    const existingProjectsSchema = schemaSql(db, 'table', PROJECTS);
    const existingAssetsSchema = schemaSql(db, 'table', ASSETS);
    const existingMetadataSchema = schemaSql(db, 'table', LEGACY_PROJECT_FENCE_METADATA_TABLE);
    if (existingProjectsSchema === undefined) {
      db.exec(projectTableSql);
    } else if (existingProjectsSchema !== projectTableSql) {
      throw new LegacyMigrationFenceError(
        'UNSAFE_SCHEMA',
        'Incompatible legacy fence table schema.',
      );
    }
    if (existingAssetsSchema === undefined) {
      db.exec(assetTableSql);
    } else if (existingAssetsSchema !== assetTableSql) {
      throw new LegacyMigrationFenceError(
        'UNSAFE_SCHEMA',
        'Incompatible legacy fence assets schema.',
      );
    }
    if (existingMetadataSchema === undefined) {
      db.exec(fenceMetadataTableSql);
    } else if (existingMetadataSchema !== fenceMetadataTableSql) {
      throw new LegacyMigrationFenceError(
        'UNSAFE_SCHEMA',
        'Incompatible legacy fence metadata schema.',
      );
    }

    // Fence even the first session write when the source has never opened
    // Joy Code. Create these tables only after the immutable snapshot check.
    ensureSessionMigrationTables(db);
    for (const spec of validateFenceSafetyOnDatabase(db).flatMap(buildFenceTriggerSpec)) {
      if (schemaSql(db, 'trigger', spec.name) === undefined) {
        db.exec(spec.sql);
      }
    }

    db.prepare(
      `INSERT INTO ${PROJECTS} (project_id, owner_token, backup_manifest_sha256) VALUES (?, ?, ?)`,
    ).run(input.projectId, input.ownerToken, input.expectedManifestSha256);
    const insertAsset = db.prepare(
      `INSERT OR IGNORE INTO ${ASSETS} (project_id, asset_id) VALUES (?, ?)`,
    );
    for (const assetId of sortedAssets) {
      insertAsset.run(input.projectId, assetId);
    }

    const postFenceDigest = computeLegacyProjectFenceDigest(db, input.projectId, sortedAssets);
    const fencedAt = input.fencedAt ?? new Date().toISOString();
    const metadata: LegacyProjectFenceMetadata = {
      projectId: input.projectId,
      ownerToken: input.ownerToken,
      backupManifestSha256: input.expectedManifestSha256,
      sourceFormat: input.sourceFormat,
      preFenceSourceSha256: input.preFenceSourceSha256,
      preFenceDigest,
      postFenceDigest,
      fencedAt,
      migrationState: 'fenced',
      updatedAt: fencedAt,
    };

    db.prepare(
      `INSERT INTO ${LEGACY_PROJECT_FENCE_METADATA_TABLE}
         (project_id, owner_token, backup_manifest_sha256, source_format, pre_fence_source_sha256,
          pre_fence_digest, post_fence_digest, fenced_at, migration_state, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      metadata.projectId,
      metadata.ownerToken,
      metadata.backupManifestSha256,
      metadata.sourceFormat,
      metadata.preFenceSourceSha256,
      metadata.preFenceDigest,
      metadata.postFenceDigest,
      metadata.fencedAt,
      metadata.migrationState,
      metadata.updatedAt,
    );

    syncVerifiedPreMigrationBackupForFence(
      verifyPreMigrationSqliteBackup(input.backupDir, {
        expectedManifestSha256: input.expectedManifestSha256,
      }),
    );

    db.exec('RELEASE joy_legacy_project_fence');
    return { replayed: false, metadata };
  } catch (error) {
    try {
      db.exec('ROLLBACK TO joy_legacy_project_fence');
      db.exec('RELEASE joy_legacy_project_fence');
    } catch {
      // Preserve primary failure.
    }
    throw error;
  }
}

export function readLegacyProjectFenceMetadata(
  sourceDbPath: string,
  projectId: string,
): LegacyProjectFenceMetadata | undefined {
  if (!existsSync(sourceDbPath)) return undefined;
  if (existsSync(`${sourceDbPath}-wal`) && !existsSync(`${sourceDbPath}-shm`)) {
    return undefined;
  }
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(sourceDbPath, { readOnly: true });
    return readLegacyProjectFenceMetadataRow(db, projectId);
  } catch {
    return undefined;
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close error.
    }
  }
}

export function verifyLegacyProjectFenceIntegrity(
  sourceDbPath: string,
  expected: {
    readonly projectId: string;
    readonly expectedManifestSha256: string;
    readonly ownerToken?: string;
    readonly expectedPostFenceDigest?: string;
    readonly expectedAssetIds: readonly string[];
    readonly rollbackSessions?: ReturnType<typeof readMigrationSessions>;
  },
):
  | {
      readonly ok: true;
      readonly metadata: LegacyProjectFenceMetadata;
      readonly historical?: boolean;
    }
  | { readonly ok: false; readonly reason: string; readonly currentDigest?: string } {
  if (!existsSync(sourceDbPath)) {
    return { ok: false, reason: `Legacy source database "${sourceDbPath}" no longer exists.` };
  }
  if (existsSync(`${sourceDbPath}-wal`) && !existsSync(`${sourceDbPath}-shm`)) {
    return {
      ok: false,
      reason: `Legacy source database "${sourceDbPath}" has an unrecovered WAL sidecar without -shm.`,
    };
  }
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(sourceDbPath, { readOnly: true });
    const present = presentFenceProtectedTables(db);
    const fenceRow =
      schemaSql(db, 'table', PROJECTS) !== undefined
        ? (db
            .prepare(
              `SELECT owner_token, backup_manifest_sha256 FROM ${PROJECTS} WHERE project_id = ?`,
            )
            .get(expected.projectId) as
            { readonly owner_token: unknown; readonly backup_manifest_sha256: unknown } | undefined)
        : undefined;
    const metadata = readLegacyProjectFenceMetadataRow(db, expected.projectId);
    if (fenceRow === undefined || metadata === undefined) {
      return {
        ok: false,
        reason: `Legacy migration fence was removed or bypassed for project "${expected.projectId}".`,
      };
    }
    if (
      fenceRow.backup_manifest_sha256 !== expected.expectedManifestSha256 ||
      metadata.backupManifestSha256 !== expected.expectedManifestSha256 ||
      (expected.ownerToken !== undefined &&
        (fenceRow.owner_token !== expected.ownerToken ||
          metadata.ownerToken !== expected.ownerToken))
    ) {
      return {
        ok: false,
        reason: `Legacy migration fence ownership or manifest digest drifted for project "${expected.projectId}".`,
      };
    }
    // Only rollback may recognize a pre-session fence. Its exact old digest
    // must match and unfenced source sessions must equal the verified backup.
    const historical =
      expected.rollbackSessions !== undefined &&
      computeLegacyProjectFenceDigest(
        db,
        expected.projectId,
        expected.expectedAssetIds,
        'before-session-fences',
      ) === metadata.postFenceDigest;
    if (
      historical &&
      JSON.stringify(readMigrationSessions(db, expected.projectId)) !==
        JSON.stringify(expected.rollbackSessions)
    )
      return { ok: false, reason: 'Legacy sessions changed since the verified backup.' };
    for (const table of present) {
      if (historical && SESSION_MIGRATION_TABLES.some((name) => name === table)) continue;
      for (const spec of buildFenceTriggerSpec(table)) {
        if (schemaSql(db, 'trigger', spec.name) !== spec.sql) {
          return {
            ok: false,
            reason: `Legacy migration fence trigger "${spec.name}" is missing or was modified by a non-cooperating writer.`,
          };
        }
      }
    }
    const currentDigest = computeLegacyProjectFenceDigest(
      db,
      expected.projectId,
      expected.expectedAssetIds,
      historical ? 'before-session-fences' : 'current',
    );
    if (
      currentDigest !== metadata.postFenceDigest ||
      (expected.expectedPostFenceDigest !== undefined &&
        currentDigest !== expected.expectedPostFenceDigest)
    ) {
      return {
        ok: false,
        reason: `Non-cooperating writer modified legacy project "${expected.projectId}" after backup/fence verification.`,
        currentDigest,
      };
    }
    return { ok: true, metadata, historical };
  } catch (error) {
    return {
      ok: false,
      reason: `Failed to verify legacy migration fence: ${error instanceof Error ? error.message : String(error)}`,
    };
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close error.
    }
  }
}

export function updateLegacyProjectFenceState(
  db: DatabaseSync,
  input: {
    readonly projectId: string;
    readonly ownerToken: string;
    readonly expectedPostFenceDigest: string;
    readonly migrationState: LegacyFenceMigrationState;
    readonly updatedAt?: string;
  },
): boolean {
  if (!db.isTransaction) {
    throw new LegacyMigrationFenceError(
      'TX_REQUIRED',
      'Fence state update requires an active write transaction.',
    );
  }
  const existing = readLegacyProjectFenceMetadataRow(db, input.projectId);
  if (
    existing === undefined ||
    existing.ownerToken !== input.ownerToken ||
    existing.postFenceDigest !== input.expectedPostFenceDigest
  ) {
    return false;
  }
  const updatedAt = input.updatedAt ?? new Date().toISOString();
  const result = db
    .prepare(
      `UPDATE ${LEGACY_PROJECT_FENCE_METADATA_TABLE}
          SET migration_state = ?, updated_at = ?
        WHERE project_id = ? AND owner_token = ? AND post_fence_digest = ?`,
    )
    .run(
      input.migrationState,
      updatedAt,
      input.projectId,
      input.ownerToken,
      input.expectedPostFenceDigest,
    );
  return result.changes === 1;
}
