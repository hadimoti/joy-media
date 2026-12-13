import { dirname, isAbsolute, normalize } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { hasLegacyProjectIdentity } from './project-folder-admission.js';
import { sameProjectFolderBinding, type ProjectFolderBinding } from './project-folder-store.js';
import { SqlitePendingFolderCommands } from './project-folder-command-pending.js';

/** Machine-local locator, never proof of the folder's contents or identity. */
export interface ProjectFolderCatalogRecord {
  readonly projectId: string;
  readonly root: string;
  readonly binding?: ProjectFolderBinding;
}
export type ProjectFolderCatalogRegistration =
  { readonly kind: 'registered' | 'existing' } | { readonly kind: 'conflict' };
export interface ProjectFolderCreateIntent {
  readonly projectId: string;
  readonly requestKeyDigest: string;
  readonly operationDigest: string;
  readonly token: string;
  readonly root: string;
  readonly revision?: string;
  readonly parentIdentity?: string;
  readonly binding?: ProjectFolderBinding;
}

/** Durable coordination only; callers must verify the backup and commit the source fence. */
export interface ProjectFolderMigrationIntent {
  readonly projectId: string;
  readonly operationId: string;
  readonly ownerToken: string;
  readonly sourceIdentity: string;
  readonly backupDigest: string;
  readonly root: string;
}

export interface ProjectFolderTrashRecord {
  readonly trashId: string;
  readonly projectId: string;
  readonly originalRoot: string;
  readonly trashedRoot: string;
  readonly manifestSha256: string;
  readonly trashedAt: string;
  readonly receiptJson: string;
  readonly migrationIntentJson?: string | null;
}

export interface ProjectLibraryIndexRecord {
  readonly projectId: string;
  readonly folderRoot: string;
  readonly title: string;
  readonly revision: string | null;
  readonly updatedAt: string | null;
  readonly coverAssetId: string | null;
  readonly coverSha256: string | null;
  readonly coverRelativePath: string | null;
  readonly lifecycleState: 'active' | 'trashed' | 'unsupported';
  readonly binding?: ProjectFolderBinding;
}

function parseBinding(value: unknown): ProjectFolderBinding | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
    const record = parsed as Record<string, unknown>;
    if (
      record.version !== 1 ||
      (record.scheme !== 'win32-ntfs-dev-ino' && record.scheme !== 'linux-ext4-dev-ino')
    )
      return undefined;
    for (const key of ['root', 'assets', 'database', 'anchor']) {
      const id = record[key];
      if (typeof id !== 'object' || id === null || Array.isArray(id)) return undefined;
      const pair = id as Record<string, unknown>;
      if (
        typeof pair.dev !== 'string' ||
        !/^[1-9][0-9]*$/u.test(pair.dev) ||
        typeof pair.ino !== 'string' ||
        !/^[1-9][0-9]*$/u.test(pair.ino) ||
        typeof pair.birthtimeNs !== 'string' ||
        !/^[1-9][0-9]*$/u.test(pair.birthtimeNs)
      )
        return undefined;
    }
    return parsed as ProjectFolderBinding;
  } catch {
    return undefined;
  }
}
export class SqliteProjectFolderCatalog {
  private readonly db: DatabaseSync;
  private readonly readOnly: boolean;
  constructor(databasePath: string, options: { readonly readOnly?: boolean } = {}) {
    this.readOnly = options.readOnly === true;
    this.db = new DatabaseSync(databasePath, { readOnly: this.readOnly, timeout: 10000 });
    if (!this.readOnly) {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        this.db.exec(
          'CREATE TABLE IF NOT EXISTS project_folder_catalog (project_id TEXT PRIMARY KEY NOT NULL, folder_root TEXT UNIQUE NOT NULL)',
        );
        this.db.exec(
          'CREATE TABLE IF NOT EXISTS project_folder_create_intents (project_id TEXT PRIMARY KEY NOT NULL, request_digest TEXT NOT NULL, operation_digest TEXT NOT NULL, token TEXT NOT NULL, folder_root TEXT UNIQUE NOT NULL, revision TEXT)',
        );
        this.db.exec(
          'CREATE TABLE IF NOT EXISTS project_folder_create_seeds (project_id TEXT PRIMARY KEY NOT NULL, request_digest TEXT NOT NULL, input_digest TEXT NOT NULL, created_at TEXT NOT NULL)',
        );
        this.db.exec(
          'CREATE TABLE IF NOT EXISTS project_folder_migration_intents (project_id TEXT PRIMARY KEY NOT NULL, operation_id TEXT UNIQUE NOT NULL, owner_token TEXT NOT NULL, source_identity TEXT NOT NULL, backup_digest TEXT NOT NULL, folder_root TEXT UNIQUE NOT NULL, phase TEXT NOT NULL, binding_json TEXT)',
        );
        this.db.exec(
          'CREATE TABLE IF NOT EXISTS project_folder_settings (setting_key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL)',
        );
        this.db.exec(
          'CREATE TABLE IF NOT EXISTS project_folder_trash (trash_id TEXT PRIMARY KEY NOT NULL, project_id TEXT NOT NULL, original_root TEXT NOT NULL, trashed_root TEXT UNIQUE NOT NULL, manifest_sha256 TEXT NOT NULL, trashed_at TEXT NOT NULL, receipt_json TEXT NOT NULL, migration_intent_json TEXT)',
        );
        this.db.exec(
          'CREATE TABLE IF NOT EXISTS project_library_index (project_id TEXT PRIMARY KEY NOT NULL, folder_root TEXT UNIQUE NOT NULL, title TEXT NOT NULL, revision TEXT, updated_at TEXT, cover_asset_id TEXT, cover_sha256 TEXT, cover_relative_path TEXT, lifecycle_state TEXT NOT NULL, binding_json TEXT)',
        );
        for (const table of ['project_folder_catalog', 'project_folder_create_intents']) {
          const columns = this.db.prepare('PRAGMA table_info(' + table + ')').all();
          if (!columns.some((column) => column['name'] === 'binding_json'))
            this.db.exec('ALTER TABLE ' + table + ' ADD COLUMN binding_json TEXT');
        }
        const createColumns = this.db
          .prepare('PRAGMA table_info(project_folder_create_intents)')
          .all();
        if (!createColumns.some((column) => column['name'] === 'parent_identity'))
          this.db.exec('ALTER TABLE project_folder_create_intents ADD COLUMN parent_identity TEXT');
        const trashColumns = this.db.prepare('PRAGMA table_info(project_folder_trash)').all();
        if (!trashColumns.some((column) => column['name'] === 'migration_intent_json')) {
          this.db.exec('ALTER TABLE project_folder_trash ADD COLUMN migration_intent_json TEXT');
        }
        this.db.exec('COMMIT');
      } catch (error) {
        try {
          if (this.db.isTransaction) this.db.exec('ROLLBACK');
        } catch {
          /* preserve original failure */
        }
        throw error;
      }
    }
  }
  /** Private persistence only; it does not authorize or dispatch a command. */
  pendingCommandRequests(): SqlitePendingFolderCommands {
    if (this.readOnly) throw new Error('Folder catalog is read-only');
    return new SqlitePendingFolderCommands(this.db);
  }
  /** Only for a verified first-time bootstrap; missing state alone does not establish that. */
  initializePendingCommandRequests(): SqlitePendingFolderCommands {
    if (this.readOnly) throw new Error('Folder catalog is read-only');
    return new SqlitePendingFolderCommands(this.db, true);
  }
  getProjectsRoot(): string | undefined {
    const table = this.db
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'project_folder_settings'",
      )
      .get();
    if (table === undefined) return undefined;
    const row = this.db
      .prepare("SELECT value FROM project_folder_settings WHERE setting_key = 'projects_root'")
      .get() as { value: string } | undefined;
    return row?.value;
  }
  setProjectsRoot(root: string): void {
    if (this.readOnly) throw new Error('Folder catalog is read-only');
    if (!isAbsolute(root) || normalize(root) !== root) throw new Error('Invalid project root');
    this.db
      .prepare(
        "INSERT INTO project_folder_settings (setting_key, value) VALUES ('projects_root', ?) ON CONFLICT(setting_key) DO UPDATE SET value = excluded.value",
      )
      .run(root);
  }
  register(record: ProjectFolderCatalogRecord): ProjectFolderCatalogRegistration {
    if (this.readOnly) throw new Error('Folder catalog is read-only');
    if (record.binding === undefined || parseBinding(JSON.stringify(record.binding)) === undefined)
      return { kind: 'conflict' };
    if (
      !record.projectId ||
      record.projectId.length > 256 ||
      /[^\u0020-\u{10ffff}]/u.test(record.projectId) ||
      !isAbsolute(record.root) ||
      normalize(record.root) !== record.root
    )
      throw new Error('Invalid folder catalog record');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (hasLegacyProjectIdentity(this.db, record.projectId)) {
        this.db.exec('COMMIT');
        return { kind: 'conflict' };
      }
      if (
        this.db
          .prepare('SELECT 1 FROM project_folder_trash WHERE project_id = ?')
          .get(record.projectId) !== undefined
      ) {
        this.db.exec('COMMIT');
        return { kind: 'conflict' };
      }
      if (
        this.db
          .prepare(
            'SELECT 1 FROM project_folder_migration_intents WHERE project_id = ? OR folder_root = ?',
          )
          .get(record.projectId, record.root) !== undefined
      ) {
        this.db.exec('COMMIT');
        return { kind: 'conflict' };
      }
      const pending = this.db
        .prepare(
          'SELECT 1 FROM project_folder_create_intents WHERE (project_id = ? OR folder_root = ?) AND revision IS NULL',
        )
        .get(record.projectId, record.root);
      const seedOnly = this.db
        .prepare(
          'SELECT 1 FROM project_folder_create_seeds s WHERE s.project_id = ? AND NOT EXISTS (SELECT 1 FROM project_folder_catalog c WHERE c.project_id = s.project_id)',
        )
        .get(record.projectId);
      if (pending !== undefined || seedOnly !== undefined) {
        this.db.exec('COMMIT');
        return { kind: 'conflict' };
      }
      const rows = this.db
        .prepare(
          'SELECT project_id, folder_root, binding_json FROM project_folder_catalog WHERE project_id = ? OR folder_root = ?',
        )
        .all(record.projectId, record.root) as {
        project_id: string;
        folder_root: string;
        binding_json: string | null;
      }[];
      const result: ProjectFolderCatalogRegistration =
        rows.length === 0
          ? { kind: 'registered' }
          : rows.length === 1 &&
              rows[0]?.project_id === record.projectId &&
              rows[0]?.folder_root === record.root &&
              parseBinding(rows[0]?.binding_json) !== undefined &&
              sameProjectFolderBinding(parseBinding(rows[0]?.binding_json)!, record.binding)
            ? { kind: 'existing' }
            : { kind: 'conflict' };
      if (result.kind === 'registered')
        this.db
          .prepare(
            'INSERT INTO project_folder_catalog (project_id, folder_root, binding_json) VALUES (?, ?, ?)',
          )
          .run(record.projectId, record.root, JSON.stringify(record.binding));
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* preserve original failure */
      }
      throw error;
    }
  }
  /** Persist the first real timestamp for an exact semantic create request. */
  reserveCreateSeed(
    projectId: string,
    requestKeyDigest: string,
    inputDigest: string,
  ):
    | { readonly kind: 'seed'; readonly createdAt: string; readonly replayed: boolean }
    | { readonly kind: 'conflict' } {
    if (this.readOnly) throw new Error('Folder catalog is read-only');
    if (
      !projectId ||
      projectId.length > 256 ||
      /[^\u0020-\u{10ffff}]/u.test(projectId) ||
      !/^[a-f0-9]{64}$/u.test(requestKeyDigest) ||
      !/^[a-f0-9]{64}$/u.test(inputDigest)
    )
      throw new Error('Invalid create seed');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (hasLegacyProjectIdentity(this.db, projectId)) {
        this.db.exec('COMMIT');
        return { kind: 'conflict' };
      }
      if (
        this.db
          .prepare('SELECT 1 FROM project_folder_trash WHERE project_id = ?')
          .get(projectId) !== undefined
      ) {
        this.db.exec('COMMIT');
        return { kind: 'conflict' };
      }
      if (
        this.db
          .prepare('SELECT 1 FROM project_folder_migration_intents WHERE project_id = ?')
          .get(projectId) !== undefined
      ) {
        this.db.exec('COMMIT');
        return { kind: 'conflict' };
      }
      const prior = this.db
        .prepare(
          'SELECT request_digest, input_digest, created_at FROM project_folder_create_seeds WHERE project_id = ?',
        )
        .get(projectId) as
        { request_digest: string; input_digest: string; created_at: string } | undefined;
      if (prior !== undefined) {
        this.db.exec('COMMIT');
        return prior.request_digest === requestKeyDigest && prior.input_digest === inputDigest
          ? { kind: 'seed', createdAt: prior.created_at, replayed: true }
          : { kind: 'conflict' };
      }
      if (
        this.db
          .prepare('SELECT 1 FROM project_folder_catalog WHERE project_id = ?')
          .get(projectId) !== undefined ||
        this.db
          .prepare('SELECT 1 FROM project_folder_create_intents WHERE project_id = ?')
          .get(projectId) !== undefined
      ) {
        this.db.exec('COMMIT');
        return { kind: 'conflict' };
      }
      const createdAt = new Date().toISOString();
      this.db
        .prepare('INSERT INTO project_folder_create_seeds VALUES (?, ?, ?, ?)')
        .run(projectId, requestKeyDigest, inputDigest, createdAt);
      this.db.exec('COMMIT');
      return { kind: 'seed', createdAt, replayed: false };
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* preserve original failure */
      }
      throw error;
    }
  }
  /** Intent remains hidden from the visible catalog until verified completion. */
  reserveCreate(intent: ProjectFolderCreateIntent): 'reserved' | 'existing' | 'conflict' {
    if (this.readOnly) throw new Error('Folder catalog is read-only');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (hasLegacyProjectIdentity(this.db, intent.projectId)) {
        this.db.exec('COMMIT');
        return 'conflict';
      }
      if (
        this.db
          .prepare('SELECT 1 FROM project_folder_trash WHERE project_id = ?')
          .get(intent.projectId) !== undefined
      ) {
        this.db.exec('COMMIT');
        return 'conflict';
      }
      if (
        this.db
          .prepare(
            'SELECT 1 FROM project_folder_migration_intents WHERE project_id = ? OR folder_root = ?',
          )
          .get(intent.projectId, intent.root) !== undefined
      ) {
        this.db.exec('COMMIT');
        return 'conflict';
      }
      const seed = this.db
        .prepare('SELECT request_digest FROM project_folder_create_seeds WHERE project_id = ?')
        .get(intent.projectId) as { request_digest: string } | undefined;
      if (seed !== undefined && seed.request_digest !== intent.requestKeyDigest) {
        this.db.exec('COMMIT');
        return 'conflict';
      }
      const prior = this.readCreateIntent(intent.projectId);
      if (prior !== undefined) {
        const matches =
          prior.requestKeyDigest === intent.requestKeyDigest &&
          prior.operationDigest === intent.operationDigest &&
          prior.parentIdentity === intent.parentIdentity &&
          prior.root === intent.root;
        this.db.exec('COMMIT');
        return matches ? 'existing' : 'conflict';
      }
      if (
        this.db
          .prepare('SELECT 1 FROM project_folder_catalog WHERE project_id = ? OR folder_root = ?')
          .get(intent.projectId, intent.root) !== undefined ||
        this.db
          .prepare('SELECT 1 FROM project_folder_create_intents WHERE folder_root = ?')
          .get(intent.root) !== undefined
      ) {
        this.db.exec('COMMIT');
        return 'conflict';
      }
      this.db
        .prepare(
          'INSERT INTO project_folder_create_intents (project_id, request_digest, operation_digest, token, folder_root, parent_identity) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .run(
          intent.projectId,
          intent.requestKeyDigest,
          intent.operationDigest,
          intent.token,
          intent.root,
          intent.parentIdentity ?? null,
        );
      this.db.exec('COMMIT');
      return 'reserved';
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* preserve original failure */
      }
      throw error;
    }
  }
  readCreateIntent(projectId: string): ProjectFolderCreateIntent | undefined {
    const row = this.db
      .prepare('SELECT * FROM project_folder_create_intents WHERE project_id = ?')
      .get(projectId) as
      | {
          project_id: string;
          request_digest: string;
          operation_digest: string;
          token: string;
          folder_root: string;
          revision: string | null;
          parent_identity?: string | null;
          binding_json: string | null;
        }
      | undefined;
    return row === undefined
      ? undefined
      : {
          projectId: row.project_id,
          requestKeyDigest: row.request_digest,
          operationDigest: row.operation_digest,
          token: row.token,
          root: row.folder_root,
          ...(typeof row.parent_identity === 'string'
            ? { parentIdentity: row.parent_identity }
            : {}),
          ...(row.revision === null ? {} : { revision: row.revision }),
          ...(parseBinding(row.binding_json) === undefined
            ? {}
            : { binding: parseBinding(row.binding_json)! }),
        };
  }
  /** Bind the operation-owned pinned skeleton before publishing folder metadata. */
  bindCreateIntent(intent: ProjectFolderCreateIntent, binding: ProjectFolderBinding): boolean {
    if (this.readOnly) throw new Error('Folder catalog is read-only');
    if (parseBinding(JSON.stringify(binding)) === undefined) return false;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const prior = this.readCreateIntent(intent.projectId);
      if (
        prior === undefined ||
        prior.token !== intent.token ||
        prior.operationDigest !== intent.operationDigest ||
        prior.requestKeyDigest !== intent.requestKeyDigest ||
        prior.root !== intent.root ||
        (prior.binding !== undefined && !sameProjectFolderBinding(prior.binding, binding))
      ) {
        this.db.exec('ROLLBACK');
        return false;
      }
      if (prior.binding === undefined)
        this.db
          .prepare('UPDATE project_folder_create_intents SET binding_json = ? WHERE project_id = ?')
          .run(JSON.stringify(binding), intent.projectId);
      this.db.exec('COMMIT');
      return true;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* preserve original failure */
      }
      throw error;
    }
  }
  completeCreate(
    intent: ProjectFolderCreateIntent,
    revision: string,
    binding: ProjectFolderBinding,
  ): boolean {
    if (parseBinding(JSON.stringify(binding)) === undefined) return false;
    if (this.readOnly) throw new Error('Folder catalog is read-only');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const prior = this.readCreateIntent(intent.projectId);
      if (
        prior === undefined ||
        prior.token !== intent.token ||
        prior.operationDigest !== intent.operationDigest ||
        prior.requestKeyDigest !== intent.requestKeyDigest ||
        prior.root !== intent.root ||
        prior.binding === undefined ||
        !sameProjectFolderBinding(prior.binding, binding) ||
        (prior.revision !== undefined && prior.revision !== revision)
      ) {
        this.db.exec('ROLLBACK');
        return false;
      }
      const rows = this.db
        .prepare(
          'SELECT project_id, folder_root, binding_json FROM project_folder_catalog WHERE project_id = ? OR folder_root = ?',
        )
        .all(intent.projectId, intent.root) as {
        project_id: string;
        folder_root: string;
        binding_json: string | null;
      }[];
      if (
        rows.length > 0 &&
        !(
          rows.length === 1 &&
          rows[0]?.project_id === intent.projectId &&
          rows[0]?.folder_root === intent.root &&
          parseBinding(rows[0]?.binding_json) !== undefined &&
          sameProjectFolderBinding(parseBinding(rows[0]?.binding_json)!, binding)
        )
      ) {
        this.db.exec('ROLLBACK');
        return false;
      }
      if (rows.length === 0)
        this.db
          .prepare(
            'INSERT INTO project_folder_catalog (project_id, folder_root, binding_json) VALUES (?, ?, ?)',
          )
          .run(intent.projectId, intent.root, JSON.stringify(binding));
      this.db
        .prepare(
          'UPDATE project_folder_create_intents SET revision = ?, binding_json = ? WHERE project_id = ?',
        )
        .run(revision, JSON.stringify(binding), intent.projectId);
      this.db.exec('COMMIT');
      return true;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* preserve original failure */
      }
      throw error;
    }
  }
  /** Reserve only after the caller has verified its backup; no source or folder is changed. */
  reserveMigration(intent: ProjectFolderMigrationIntent): 'reserved' | 'existing' | 'conflict' {
    if (this.readOnly) throw new Error('Folder catalog is read-only');
    if (
      ![intent.projectId, intent.operationId, intent.ownerToken, intent.sourceIdentity].every(
        (value) =>
          typeof value === 'string' &&
          value.length > 0 &&
          value.length <= 256 &&
          !/[^\u0020-\u{10ffff}]/u.test(value),
      ) ||
      !/^[a-f0-9]{64}$/u.test(intent.backupDigest) ||
      !isAbsolute(intent.root) ||
      normalize(intent.root) !== intent.root
    )
      throw new Error('Invalid migration intent');
    this.requireDurableMigrationCatalog();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const prior = this.db
        .prepare(
          'SELECT * FROM project_folder_migration_intents WHERE project_id = ? OR operation_id = ? OR folder_root = ?',
        )
        .all(intent.projectId, intent.operationId, intent.root);
      if (prior.length) {
        const row = prior[0];
        const same =
          prior.length === 1 &&
          this.matchesMigration(row!, intent) &&
          (row!['phase'] === 'prepared' || row!['phase'] === 'fenced'
            ? row!['binding_json'] === null
            : row!['phase'] === 'bound'
              ? parseBinding(row!['binding_json']) !== undefined
              : row!['phase'] === 'published' && this.publishedMigrationMatches(row!));
        this.db.exec('COMMIT');
        return same ? 'existing' : 'conflict';
      }
      if (
        this.db
          .prepare('SELECT 1 FROM project_folder_catalog WHERE project_id = ? OR folder_root = ?')
          .get(intent.projectId, intent.root) !== undefined ||
        this.db
          .prepare(
            'SELECT 1 FROM project_folder_create_intents WHERE project_id = ? OR folder_root = ?',
          )
          .get(intent.projectId, intent.root) !== undefined ||
        this.db
          .prepare('SELECT 1 FROM project_folder_create_seeds WHERE project_id = ?')
          .get(intent.projectId) !== undefined ||
        this.db
          .prepare('SELECT 1 FROM project_folder_trash WHERE project_id = ?')
          .get(intent.projectId) !== undefined
      ) {
        this.db.exec('COMMIT');
        return 'conflict';
      }
      this.db
        .prepare(
          "INSERT INTO project_folder_migration_intents VALUES (?, ?, ?, ?, ?, ?, 'prepared', NULL)",
        )
        .run(
          intent.projectId,
          intent.operationId,
          intent.ownerToken,
          intent.sourceIdentity,
          intent.backupDigest,
          intent.root,
        );
      this.db.exec('COMMIT');
      return 'reserved';
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* preserve original failure */
      }
      throw error;
    }
  }
  /** Unknown or malformed durable state requires recovery without changing either copy. */
  inspectMigration(
    intent: ProjectFolderMigrationIntent,
  ):
    | { readonly kind: 'prepared' | 'fenced' }
    | { readonly kind: 'bound' | 'published'; readonly binding: ProjectFolderBinding }
    | { readonly kind: 'missing' | 'conflict' | 'recovery' } {
    const exists = this.db
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'project_folder_migration_intents'",
      )
      .get();
    if (exists === undefined) return { kind: 'missing' };
    const row = this.db
      .prepare('SELECT * FROM project_folder_migration_intents WHERE project_id = ?')
      .get(intent.projectId);
    if (row === undefined) return { kind: 'missing' };
    if (!this.matchesMigration(row, intent)) return { kind: 'conflict' };
    if ((row['phase'] === 'prepared' || row['phase'] === 'fenced') && row['binding_json'] === null)
      return { kind: row['phase'] };
    const binding = parseBinding(row['binding_json']);
    if (row['phase'] === 'bound' && binding !== undefined) return { kind: 'bound', binding };
    if (
      row['phase'] === 'published' &&
      binding !== undefined &&
      this.publishedMigrationMatches(row)
    )
      return { kind: 'published', binding };
    return { kind: 'recovery' };
  }
  /** Advance only after the corresponding source fence or destination binding is verified. */
  advanceMigration(
    intent: ProjectFolderMigrationIntent,
    phase: 'fenced' | 'bound',
    binding?: ProjectFolderBinding,
  ): boolean {
    if (this.readOnly) throw new Error('Folder catalog is read-only');
    if (
      (phase !== 'fenced' && phase !== 'bound') ||
      (phase === 'fenced' && binding !== undefined) ||
      (phase === 'bound' &&
        (binding === undefined || parseBinding(JSON.stringify(binding)) === undefined))
    )
      return false;
    this.requireDurableMigrationCatalog();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db
        .prepare('SELECT * FROM project_folder_migration_intents WHERE project_id = ?')
        .get(intent.projectId);
      if (row === undefined || !this.matchesMigration(row, intent)) {
        this.db.exec('ROLLBACK');
        return false;
      }
      const oldBinding = parseBinding(row['binding_json']);
      const replay =
        row['phase'] === phase &&
        (phase === 'fenced'
          ? row['binding_json'] === null
          : oldBinding !== undefined &&
            binding !== undefined &&
            sameProjectFolderBinding(oldBinding, binding));
      const next =
        phase === 'fenced'
          ? row['phase'] === 'prepared' && row['binding_json'] === null
          : row['phase'] === 'fenced' && row['binding_json'] === null;
      if (!replay && !next) {
        this.db.exec('ROLLBACK');
        return false;
      }
      if (next)
        this.db
          .prepare(
            'UPDATE project_folder_migration_intents SET phase = ?, binding_json = ? WHERE project_id = ?',
          )
          .run(phase, binding === undefined ? null : JSON.stringify(binding), intent.projectId);
      this.db.exec('COMMIT');
      return true;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* preserve original failure */
      }
      throw error;
    }
  }
  private matchesMigration(
    row: Record<string, unknown>,
    intent: ProjectFolderMigrationIntent,
  ): boolean {
    return (
      row['project_id'] === intent.projectId &&
      row['operation_id'] === intent.operationId &&
      row['owner_token'] === intent.ownerToken &&
      row['source_identity'] === intent.sourceIdentity &&
      row['backup_digest'] === intent.backupDigest &&
      row['folder_root'] === intent.root
    );
  }
  /** Publish the exact bound intent and its receipt in one SQLite transaction. */
  completeMigration(intent: ProjectFolderMigrationIntent, binding: ProjectFolderBinding): boolean {
    if (this.readOnly) throw new Error('Folder catalog is read-only');
    if (parseBinding(JSON.stringify(binding)) === undefined) return false;
    this.requireDurableMigrationCatalog();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db
        .prepare('SELECT * FROM project_folder_migration_intents WHERE project_id = ?')
        .get(intent.projectId);
      const oldBinding = row === undefined ? undefined : parseBinding(row['binding_json']);
      if (
        row === undefined ||
        !this.matchesMigration(row, intent) ||
        oldBinding === undefined ||
        !sameProjectFolderBinding(oldBinding, binding)
      ) {
        this.db.exec('ROLLBACK');
        return false;
      }
      if (row['phase'] === 'published') {
        const replay = this.publishedMigrationMatches(row);
        this.db.exec('COMMIT');
        return replay;
      }
      if (
        row['phase'] !== 'bound' ||
        hasLegacyProjectIdentity(this.db, intent.projectId) ||
        this.db
          .prepare('SELECT 1 FROM project_folder_catalog WHERE project_id = ? OR folder_root = ?')
          .get(intent.projectId, intent.root) !== undefined
      ) {
        this.db.exec('ROLLBACK');
        return false;
      }
      this.db
        .prepare(
          'INSERT INTO project_folder_catalog (project_id, folder_root, binding_json) VALUES (?, ?, ?)',
        )
        .run(intent.projectId, intent.root, JSON.stringify(binding));
      this.db
        .prepare(
          "UPDATE project_folder_migration_intents SET phase = 'published' WHERE project_id = ?",
        )
        .run(intent.projectId);
      this.db.exec('COMMIT');
      return true;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* preserve original failure */
      }
      throw error;
    }
  }
  private publishedMigrationMatches(row: Record<string, unknown>): boolean {
    const expected = parseBinding(row['binding_json']);
    if (
      expected === undefined ||
      typeof row['project_id'] !== 'string' ||
      typeof row['folder_root'] !== 'string'
    )
      return false;
    const actual = this.get(row['project_id']);
    return (
      actual !== undefined &&
      actual.root === row['folder_root'] &&
      actual.binding !== undefined &&
      sameProjectFolderBinding(expected, actual.binding)
    );
  }
  private requireDurableMigrationCatalog(): void {
    const sync = this.db.prepare('PRAGMA synchronous').get()?.['synchronous'];
    const journal = this.db.prepare('PRAGMA journal_mode').get()?.['journal_mode'];
    if ((sync !== 2 && sync !== 3) || (journal !== 'wal' && journal !== 'delete'))
      throw new Error('Migration intent requires durable SQLite settings');
  }
  /** A reservation or trashed project is never an unbound legacy project. */
  projectDisposition(projectId: string):
    | { readonly kind: 'bound'; readonly record: ProjectFolderCatalogRecord }
    | {
        readonly kind: 'trashed';
        readonly trashId: string;
        readonly originalRoot: string;
        readonly trashedRoot: string;
      }
    | { readonly kind: 'pending' }
    | { readonly kind: 'unbound' } {
    this.db.exec('BEGIN');
    try {
      const table = (name: string) =>
        this.db
          .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?")
          .get(name) !== undefined;
      const hasCatalog = table('project_folder_catalog');
      const hasIntent = table('project_folder_create_intents');
      const hasSeed = table('project_folder_create_seeds');
      const trashRow = table('project_folder_trash')
        ? (this.db
            .prepare(
              'SELECT trash_id, original_root, trashed_root FROM project_folder_trash WHERE project_id = ? LIMIT 1',
            )
            .get(projectId) as
            | {
                readonly trash_id: string;
                readonly original_root: string;
                readonly trashed_root: string;
              }
            | undefined)
        : undefined;
      const migration = table('project_folder_migration_intents')
        ? this.db
            .prepare('SELECT * FROM project_folder_migration_intents WHERE project_id = ?')
            .get(projectId)
        : undefined;
      const intent = hasIntent
        ? (this.db
            .prepare('SELECT revision FROM project_folder_create_intents WHERE project_id = ?')
            .get(projectId) as { revision: string | null } | undefined)
        : undefined;
      const record = hasCatalog ? this.get(projectId) : undefined;
      const seed = hasSeed
        ? this.db
            .prepare('SELECT 1 FROM project_folder_create_seeds WHERE project_id = ?')
            .get(projectId)
        : undefined;
      let result: ReturnType<SqliteProjectFolderCatalog['projectDisposition']>;
      if (trashRow !== undefined) {
        result = {
          kind: 'trashed',
          trashId: trashRow.trash_id,
          originalRoot: trashRow.original_root,
          trashedRoot: trashRow.trashed_root,
        };
      } else if (
        (migration !== undefined &&
          !(
            hasCatalog &&
            migration['phase'] === 'published' &&
            this.publishedMigrationMatches(migration)
          )) ||
        (intent !== undefined && (intent.revision === null || record === undefined))
      )
        result = { kind: 'pending' };
      else if (record !== undefined) result = { kind: 'bound', record };
      else result = seed === undefined ? { kind: 'unbound' } : { kind: 'pending' };
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* preserve original failure */
      }
      throw error;
    }
  }
  get(projectId: string): ProjectFolderCatalogRecord | undefined {
    const hasBinding = this.db
      .prepare('PRAGMA table_info(project_folder_catalog)')
      .all()
      .some((column) => column['name'] === 'binding_json');
    const row = this.db
      .prepare(
        'SELECT project_id, folder_root' +
          (hasBinding ? ', binding_json' : '') +
          ' FROM project_folder_catalog WHERE project_id = ?',
      )
      .get(projectId) as
      { project_id: string; folder_root: string; binding_json?: string } | undefined;
    if (row === undefined) return undefined;
    const binding = parseBinding(row.binding_json);
    return {
      projectId: row.project_id,
      root: row.folder_root,
      ...(binding === undefined ? {} : { binding }),
    };
  }
  getMigrationIntentRecord(projectId: string):
    | {
        readonly projectId: string;
        readonly operationId: string;
        readonly ownerToken: string;
        readonly sourceIdentity: string;
        readonly backupDigest: string;
        readonly root: string;
        readonly phase: string;
        readonly binding?: ProjectFolderBinding;
      }
    | undefined {
    const exists = this.db
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'project_folder_migration_intents'",
      )
      .get();
    if (exists === undefined) return undefined;
    const row = this.db
      .prepare(
        'SELECT project_id, operation_id, owner_token, source_identity, backup_digest, folder_root, phase, binding_json FROM project_folder_migration_intents WHERE project_id = ?',
      )
      .get(projectId) as
      | {
          readonly project_id: unknown;
          readonly operation_id: unknown;
          readonly owner_token: unknown;
          readonly source_identity: unknown;
          readonly backup_digest: unknown;
          readonly folder_root: unknown;
          readonly phase: unknown;
          readonly binding_json: unknown;
        }
      | undefined;
    if (row === undefined) return undefined;
    if (
      typeof row.project_id !== 'string' ||
      typeof row.operation_id !== 'string' ||
      typeof row.owner_token !== 'string' ||
      typeof row.source_identity !== 'string' ||
      typeof row.backup_digest !== 'string' ||
      typeof row.folder_root !== 'string' ||
      typeof row.phase !== 'string'
    ) {
      return undefined;
    }
    const binding = parseBinding(row.binding_json);
    return {
      projectId: row.project_id,
      operationId: row.operation_id,
      ownerToken: row.owner_token,
      sourceIdentity: row.source_identity,
      backupDigest: row.backup_digest,
      root: row.folder_root,
      phase: row.phase,
      ...(binding === undefined ? {} : { binding }),
    };
  }
  list(): ProjectFolderCatalogRecord[] {
    const rows = this.db
      .prepare('SELECT project_id FROM project_folder_catalog ORDER BY project_id')
      .all();
    return rows.map((row) => this.get(row['project_id'] as string)!);
  }
  /** Remove a folder catalog pointer during verified migration rollback without touching folder files. */
  unregister(
    projectId: string,
    expectedRoot?: string,
    expectedBinding?: ProjectFolderBinding,
    options?: {
      readonly allowPublishedMigration?: boolean;
      readonly expectedBackupDigest?: string;
    },
  ):
    | { readonly kind: 'unregistered'; readonly root: string }
    | { readonly kind: 'missing' }
    | { readonly kind: 'conflict'; readonly existingRoot: string } {
    if (this.readOnly) throw new Error('Folder catalog is read-only');
    if (!projectId || projectId.length > 256 || /[^\u0020-\u{10ffff}]/u.test(projectId)) {
      throw new Error('Invalid folder catalog project ID');
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const table = this.db
        .prepare(
          "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'project_folder_catalog'",
        )
        .get();
      if (table === undefined) {
        this.db.exec('COMMIT');
        return { kind: 'missing' };
      }
      const intentRow = this.db
        .prepare(
          'SELECT phase, backup_digest, folder_root, binding_json FROM project_folder_migration_intents WHERE project_id = ?',
        )
        .get(projectId) as
        | {
            readonly phase: unknown;
            readonly backup_digest: unknown;
            readonly folder_root: unknown;
            readonly binding_json: unknown;
          }
        | undefined;
      if (intentRow !== undefined) {
        const intentBinding =
          typeof intentRow.binding_json === 'string'
            ? parseBinding(intentRow.binding_json)
            : undefined;
        const canUnregisterPublished =
          options?.allowPublishedMigration === true &&
          intentRow.phase === 'published' &&
          typeof intentRow.folder_root === 'string' &&
          (expectedRoot === undefined || intentRow.folder_root === expectedRoot) &&
          (options.expectedBackupDigest === undefined ||
            intentRow.backup_digest === options.expectedBackupDigest) &&
          (expectedBinding === undefined ||
            (intentBinding !== undefined &&
              sameProjectFolderBinding(intentBinding, expectedBinding)));
        if (!canUnregisterPublished) {
          this.db.exec('COMMIT');
          return { kind: 'conflict', existingRoot: this.get(projectId)?.root ?? '' };
        }
      }
      const row = this.db
        .prepare(
          'SELECT folder_root, binding_json FROM project_folder_catalog WHERE project_id = ?',
        )
        .get(projectId) as
        { readonly folder_root: string; readonly binding_json: string | null } | undefined;
      if (row === undefined) {
        this.db.exec('COMMIT');
        return { kind: 'missing' };
      }
      const binding = parseBinding(row.binding_json);
      if (
        (expectedRoot !== undefined && row.folder_root !== expectedRoot) ||
        (expectedBinding !== undefined &&
          (binding === undefined || !sameProjectFolderBinding(binding, expectedBinding)))
      ) {
        this.db.exec('COMMIT');
        return { kind: 'conflict', existingRoot: row.folder_root };
      }
      this.db.prepare('DELETE FROM project_folder_catalog WHERE project_id = ?').run(projectId);
      if (intentRow !== undefined) {
        this.db
          .prepare('DELETE FROM project_folder_migration_intents WHERE project_id = ?')
          .run(projectId);
      }
      this.db.exec('COMMIT');
      return { kind: 'unregistered', root: row.folder_root };
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Preserve original failure.
      }
      throw error;
    }
  }
  /** Atomically update a registered folder's location, binding, and optional library index row across catalog and completed intents. */
  relocate(input: {
    readonly projectId: string;
    readonly expectedOldRoot: string;
    readonly expectedOldBinding?: ProjectFolderBinding;
    readonly newRoot: string;
    readonly newBinding: ProjectFolderBinding;
    readonly libraryIndexUpdate?: {
      readonly title?: string;
      readonly revision?: string | null;
      readonly updatedAt?: string;
    };
  }):
    { readonly kind: 'relocated' } | { readonly kind: 'missing' } | { readonly kind: 'conflict' } {
    if (this.readOnly) throw new Error('Folder catalog is read-only');
    if (
      !input.projectId ||
      input.projectId.length > 256 ||
      /[^\u0020-\u{10ffff}]/u.test(input.projectId) ||
      !isAbsolute(input.expectedOldRoot) ||
      normalize(input.expectedOldRoot) !== input.expectedOldRoot ||
      !isAbsolute(input.newRoot) ||
      normalize(input.newRoot) !== input.newRoot ||
      parseBinding(JSON.stringify(input.newBinding)) === undefined
    ) {
      throw new Error('Invalid folder catalog relocate input');
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (
        this.db
          .prepare('SELECT 1 FROM project_folder_trash WHERE project_id = ?')
          .get(input.projectId) !== undefined
      ) {
        this.db.exec('COMMIT');
        return { kind: 'conflict' };
      }
      const migration = this.db
        .prepare(
          'SELECT phase, folder_root FROM project_folder_migration_intents WHERE project_id = ?',
        )
        .get(input.projectId) as
        { readonly phase: string; readonly folder_root: string } | undefined;
      if (
        migration !== undefined &&
        (migration.phase !== 'published' || migration.folder_root !== input.expectedOldRoot)
      ) {
        this.db.exec('COMMIT');
        return { kind: 'conflict' };
      }
      const createIntent = this.db
        .prepare(
          'SELECT revision, folder_root FROM project_folder_create_intents WHERE project_id = ?',
        )
        .get(input.projectId) as
        { readonly revision: string | null; readonly folder_root: string } | undefined;
      if (createIntent !== undefined && createIntent.revision === null) {
        this.db.exec('COMMIT');
        return { kind: 'conflict' };
      }
      const existing = this.db
        .prepare(
          'SELECT folder_root, binding_json FROM project_folder_catalog WHERE project_id = ?',
        )
        .get(input.projectId) as
        { readonly folder_root: string; readonly binding_json: string | null } | undefined;
      if (existing === undefined) {
        this.db.exec('COMMIT');
        return { kind: 'missing' };
      }
      const existingBinding = parseBinding(existing.binding_json);
      if (
        existing.folder_root !== input.expectedOldRoot ||
        (input.expectedOldBinding !== undefined &&
          (existingBinding === undefined ||
            !sameProjectFolderBinding(existingBinding, input.expectedOldBinding)))
      ) {
        this.db.exec('COMMIT');
        return { kind: 'conflict' };
      }
      const occupied =
        this.db
          .prepare('SELECT 1 FROM project_folder_catalog WHERE folder_root = ? AND project_id != ?')
          .get(input.newRoot, input.projectId) !== undefined ||
        this.db
          .prepare(
            'SELECT 1 FROM project_folder_create_intents WHERE folder_root = ? AND project_id != ?',
          )
          .get(input.newRoot, input.projectId) !== undefined ||
        this.db
          .prepare(
            'SELECT 1 FROM project_folder_migration_intents WHERE folder_root = ? AND project_id != ?',
          )
          .get(input.newRoot, input.projectId) !== undefined;
      if (occupied) {
        this.db.exec('COMMIT');
        return { kind: 'conflict' };
      }
      const newBindingJson = JSON.stringify(input.newBinding);
      this.db
        .prepare(
          'UPDATE project_folder_catalog SET folder_root = ?, binding_json = ? WHERE project_id = ?',
        )
        .run(input.newRoot, newBindingJson, input.projectId);
      if (createIntent !== undefined && createIntent.folder_root === input.expectedOldRoot) {
        this.db
          .prepare(
            'UPDATE project_folder_create_intents SET folder_root = ?, binding_json = ? WHERE project_id = ?',
          )
          .run(input.newRoot, newBindingJson, input.projectId);
      }
      if (migration !== undefined) {
        this.db
          .prepare(
            'UPDATE project_folder_migration_intents SET folder_root = ?, binding_json = ? WHERE project_id = ?',
          )
          .run(input.newRoot, newBindingJson, input.projectId);
      }
      const hasIndex = this.db
        .prepare(
          "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'project_library_index'",
        )
        .get();
      if (hasIndex !== undefined) {
        const indexUpdate = input.libraryIndexUpdate;
        if (indexUpdate !== undefined) {
          this.db
            .prepare(
              `UPDATE project_library_index
               SET folder_root = ?,
                   binding_json = ?,
                   title = COALESCE(?, title),
                   revision = COALESCE(?, revision),
                   updated_at = COALESCE(?, updated_at)
               WHERE project_id = ?`,
            )
            .run(
              input.newRoot,
              newBindingJson,
              indexUpdate.title ?? null,
              indexUpdate.revision ?? null,
              indexUpdate.updatedAt ?? null,
              input.projectId,
            );
        } else {
          this.db
            .prepare(
              'UPDATE project_library_index SET folder_root = ?, binding_json = ? WHERE project_id = ?',
            )
            .run(input.newRoot, newBindingJson, input.projectId);
        }
      }
      this.db.exec('COMMIT');
      return { kind: 'relocated' };
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Preserve original failure.
      }
      throw error;
    }
  }
  recordTrash(
    entry: ProjectFolderTrashRecord,
  ): { readonly kind: 'recorded' } | { readonly kind: 'conflict' } {
    if (this.readOnly) throw new Error('Folder catalog is read-only');
    if (
      !entry.trashId ||
      !entry.projectId ||
      !isAbsolute(entry.originalRoot) ||
      normalize(entry.originalRoot) !== entry.originalRoot ||
      !isAbsolute(entry.trashedRoot) ||
      normalize(entry.trashedRoot) !== entry.trashedRoot ||
      !/^[a-f0-9]{64}$/u.test(entry.manifestSha256)
    ) {
      throw new Error('Invalid project trash record');
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const migration = this.db
        .prepare(
          'SELECT project_id, operation_id, owner_token, source_identity, backup_digest, folder_root, phase, binding_json FROM project_folder_migration_intents WHERE project_id = ?',
        )
        .get(entry.projectId) as
        | {
            readonly project_id: string;
            readonly operation_id: string;
            readonly owner_token: string;
            readonly source_identity: string;
            readonly backup_digest: string;
            readonly folder_root: string;
            readonly phase: string;
            readonly binding_json: string | null;
          }
        | undefined;
      if (migration !== undefined && migration.phase !== 'published') {
        this.db.exec('COMMIT');
        return { kind: 'conflict' };
      }
      const createIntent = this.db
        .prepare('SELECT revision FROM project_folder_create_intents WHERE project_id = ?')
        .get(entry.projectId) as { readonly revision: string | null } | undefined;
      if (createIntent !== undefined && createIntent.revision === null) {
        this.db.exec('COMMIT');
        return { kind: 'conflict' };
      }
      const duplicate = this.db
        .prepare(
          'SELECT 1 FROM project_folder_trash WHERE trash_id = ? OR trashed_root = ? OR project_id = ?',
        )
        .get(entry.trashId, entry.trashedRoot, entry.projectId);
      if (duplicate !== undefined) {
        this.db.exec('COMMIT');
        return { kind: 'conflict' };
      }
      const serializedMigration =
        migration !== undefined ? JSON.stringify(migration) : (entry.migrationIntentJson ?? null);
      this.db
        .prepare('DELETE FROM project_folder_catalog WHERE project_id = ?')
        .run(entry.projectId);
      this.db
        .prepare('DELETE FROM project_library_index WHERE project_id = ?')
        .run(entry.projectId);
      if (migration !== undefined) {
        this.db
          .prepare('DELETE FROM project_folder_migration_intents WHERE project_id = ?')
          .run(entry.projectId);
      }
      if (createIntent !== undefined) {
        this.db
          .prepare('DELETE FROM project_folder_create_intents WHERE project_id = ?')
          .run(entry.projectId);
      }
      this.db
        .prepare(
          'INSERT INTO project_folder_trash (trash_id, project_id, original_root, trashed_root, manifest_sha256, trashed_at, receipt_json, migration_intent_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .run(
          entry.trashId,
          entry.projectId,
          entry.originalRoot,
          entry.trashedRoot,
          entry.manifestSha256,
          entry.trashedAt,
          entry.receiptJson,
          serializedMigration,
        );
      this.db.exec('COMMIT');
      return { kind: 'recorded' };
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Preserve original failure.
      }
      throw error;
    }
  }
  getTrash(trashId: string): ProjectFolderTrashRecord | undefined {
    const exists = this.db
      .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'project_folder_trash'")
      .get();
    if (exists === undefined) return undefined;
    const hasMigrationCol = this.db
      .prepare('PRAGMA table_info(project_folder_trash)')
      .all()
      .some((col) => col['name'] === 'migration_intent_json');
    const row = this.db
      .prepare(
        `SELECT trash_id, project_id, original_root, trashed_root, manifest_sha256, trashed_at, receipt_json${hasMigrationCol ? ', migration_intent_json' : ''} FROM project_folder_trash WHERE trash_id = ?`,
      )
      .get(trashId) as
      | {
          readonly trash_id: string;
          readonly project_id: string;
          readonly original_root: string;
          readonly trashed_root: string;
          readonly manifest_sha256: string;
          readonly trashed_at: string;
          readonly receipt_json: string;
          readonly migration_intent_json?: string | null;
        }
      | undefined;
    if (row === undefined) return undefined;
    return {
      trashId: row.trash_id,
      projectId: row.project_id,
      originalRoot: row.original_root,
      trashedRoot: row.trashed_root,
      manifestSha256: row.manifest_sha256,
      trashedAt: row.trashed_at,
      receiptJson: row.receipt_json,
      ...(row.migration_intent_json === undefined
        ? {}
        : { migrationIntentJson: row.migration_intent_json }),
    };
  }
  listTrash(): ProjectFolderTrashRecord[] {
    const exists = this.db
      .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'project_folder_trash'")
      .get();
    if (exists === undefined) return [];
    const hasMigrationCol = this.db
      .prepare('PRAGMA table_info(project_folder_trash)')
      .all()
      .some((col) => col['name'] === 'migration_intent_json');
    const rows = this.db
      .prepare(
        `SELECT trash_id, project_id, original_root, trashed_root, manifest_sha256, trashed_at, receipt_json${hasMigrationCol ? ', migration_intent_json' : ''} FROM project_folder_trash ORDER BY trashed_at DESC, trash_id ASC`,
      )
      .all() as Array<{
      readonly trash_id: string;
      readonly project_id: string;
      readonly original_root: string;
      readonly trashed_root: string;
      readonly manifest_sha256: string;
      readonly trashed_at: string;
      readonly receipt_json: string;
      readonly migration_intent_json?: string | null;
    }>;
    return rows.map((row) => ({
      trashId: row.trash_id,
      projectId: row.project_id,
      originalRoot: row.original_root,
      trashedRoot: row.trashed_root,
      manifestSha256: row.manifest_sha256,
      trashedAt: row.trashed_at,
      receiptJson: row.receipt_json,
      ...(row.migration_intent_json === undefined
        ? {}
        : { migrationIntentJson: row.migration_intent_json }),
    }));
  }
  restoreTrash(
    trashId: string,
    restoredRecord: ProjectFolderCatalogRecord,
    libraryEntry?: ProjectLibraryIndexRecord,
  ): { readonly kind: 'restored' } | { readonly kind: 'conflict' } {
    if (this.readOnly) throw new Error('Folder catalog is read-only');
    if (
      restoredRecord.binding === undefined ||
      parseBinding(JSON.stringify(restoredRecord.binding)) === undefined ||
      !isAbsolute(restoredRecord.root) ||
      normalize(restoredRecord.root) !== restoredRecord.root
    ) {
      return { kind: 'conflict' };
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const hasMigrationCol = this.db
        .prepare('PRAGMA table_info(project_folder_trash)')
        .all()
        .some((col) => col['name'] === 'migration_intent_json');
      const trashRow = this.db
        .prepare(
          `SELECT project_id${hasMigrationCol ? ', migration_intent_json' : ''} FROM project_folder_trash WHERE trash_id = ?`,
        )
        .get(trashId) as
        { readonly project_id: string; readonly migration_intent_json?: string | null } | undefined;
      if (trashRow === undefined || trashRow.project_id !== restoredRecord.projectId) {
        this.db.exec('COMMIT');
        return { kind: 'conflict' };
      }
      const occupied =
        this.db
          .prepare('SELECT 1 FROM project_folder_catalog WHERE project_id = ? OR folder_root = ?')
          .get(restoredRecord.projectId, restoredRecord.root) !== undefined ||
        this.db
          .prepare(
            'SELECT 1 FROM project_folder_create_intents WHERE project_id = ? OR folder_root = ?',
          )
          .get(restoredRecord.projectId, restoredRecord.root) !== undefined ||
        this.db
          .prepare(
            'SELECT 1 FROM project_folder_migration_intents WHERE project_id = ? OR folder_root = ?',
          )
          .get(restoredRecord.projectId, restoredRecord.root) !== undefined;
      if (occupied) {
        this.db.exec('COMMIT');
        return { kind: 'conflict' };
      }
      const bindingJson = JSON.stringify(restoredRecord.binding);
      this.db
        .prepare(
          'INSERT INTO project_folder_catalog (project_id, folder_root, binding_json) VALUES (?, ?, ?)',
        )
        .run(restoredRecord.projectId, restoredRecord.root, bindingJson);
      if (
        typeof trashRow.migration_intent_json === 'string' &&
        trashRow.migration_intent_json.length > 0
      ) {
        const parsedMigration = JSON.parse(trashRow.migration_intent_json) as {
          readonly project_id: string;
          readonly operation_id: string;
          readonly owner_token: string;
          readonly source_identity: string;
          readonly backup_digest: string;
          readonly phase: string;
        };
        if (parsedMigration.project_id === restoredRecord.projectId) {
          this.db
            .prepare(
              'INSERT INTO project_folder_migration_intents (project_id, operation_id, owner_token, source_identity, backup_digest, folder_root, phase, binding_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
            )
            .run(
              parsedMigration.project_id,
              parsedMigration.operation_id,
              parsedMigration.owner_token,
              parsedMigration.source_identity,
              parsedMigration.backup_digest,
              restoredRecord.root,
              parsedMigration.phase,
              bindingJson,
            );
        }
      }
      this.db.prepare('DELETE FROM project_folder_trash WHERE trash_id = ?').run(trashId);
      if (libraryEntry !== undefined) {
        this.db
          .prepare(
            `INSERT INTO project_library_index (project_id, folder_root, title, revision, updated_at, cover_asset_id, cover_sha256, cover_relative_path, lifecycle_state, binding_json)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(project_id) DO UPDATE SET
               folder_root = excluded.folder_root,
               title = excluded.title,
               revision = excluded.revision,
               updated_at = excluded.updated_at,
               cover_asset_id = excluded.cover_asset_id,
               cover_sha256 = excluded.cover_sha256,
               cover_relative_path = excluded.cover_relative_path,
               lifecycle_state = excluded.lifecycle_state,
               binding_json = excluded.binding_json`,
          )
          .run(
            libraryEntry.projectId,
            libraryEntry.folderRoot,
            libraryEntry.title,
            libraryEntry.revision,
            libraryEntry.updatedAt,
            libraryEntry.coverAssetId,
            libraryEntry.coverSha256,
            libraryEntry.coverRelativePath,
            libraryEntry.lifecycleState,
            bindingJson,
          );
      }
      this.db.exec('COMMIT');
      return { kind: 'restored' };
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Preserve original failure.
      }
      throw error;
    }
  }
  deleteTrashRecord(trashId: string): boolean {
    if (this.readOnly) throw new Error('Folder catalog is read-only');
    const result = this.db
      .prepare('DELETE FROM project_folder_trash WHERE trash_id = ?')
      .run(trashId);
    return Number(result.changes) > 0;
  }
  upsertLibraryIndex(entry: ProjectLibraryIndexRecord): void {
    if (this.readOnly) throw new Error('Folder catalog is read-only');
    if (
      !entry.projectId ||
      !isAbsolute(entry.folderRoot) ||
      normalize(entry.folderRoot) !== entry.folderRoot ||
      (entry.binding !== undefined && parseBinding(JSON.stringify(entry.binding)) === undefined)
    ) {
      throw new Error('Invalid project library index record');
    }
    this.db
      .prepare(
        `INSERT INTO project_library_index (project_id, folder_root, title, revision, updated_at, cover_asset_id, cover_sha256, cover_relative_path, lifecycle_state, binding_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(project_id) DO UPDATE SET
           folder_root = excluded.folder_root,
           title = excluded.title,
           revision = excluded.revision,
           updated_at = excluded.updated_at,
           cover_asset_id = excluded.cover_asset_id,
           cover_sha256 = excluded.cover_sha256,
           cover_relative_path = excluded.cover_relative_path,
           lifecycle_state = excluded.lifecycle_state,
           binding_json = excluded.binding_json`,
      )
      .run(
        entry.projectId,
        entry.folderRoot,
        entry.title,
        entry.revision,
        entry.updatedAt,
        entry.coverAssetId,
        entry.coverSha256,
        entry.coverRelativePath,
        entry.lifecycleState,
        entry.binding === undefined ? null : JSON.stringify(entry.binding),
      );
  }
  listLibraryIndex(): ProjectLibraryIndexRecord[] {
    const exists = this.db
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'project_library_index'",
      )
      .get();
    if (exists === undefined) return [];
    const rows = this.db
      .prepare(
        'SELECT project_id, folder_root, title, revision, updated_at, cover_asset_id, cover_sha256, cover_relative_path, lifecycle_state, binding_json FROM project_library_index ORDER BY project_id ASC',
      )
      .all() as Array<{
      readonly project_id: string;
      readonly folder_root: string;
      readonly title: string;
      readonly revision: string | null;
      readonly updated_at: string | null;
      readonly cover_asset_id: string | null;
      readonly cover_sha256: string | null;
      readonly cover_relative_path: string | null;
      readonly lifecycle_state: 'active' | 'trashed' | 'unsupported';
      readonly binding_json: string | null;
    }>;
    return rows.map((row) => {
      const binding = parseBinding(row.binding_json);
      return {
        projectId: row.project_id,
        folderRoot: row.folder_root,
        title: row.title,
        revision: row.revision,
        updatedAt: row.updated_at,
        coverAssetId: row.cover_asset_id,
        coverSha256: row.cover_sha256,
        coverRelativePath: row.cover_relative_path,
        lifecycleState: row.lifecycle_state,
        ...(binding === undefined ? {} : { binding }),
      };
    });
  }
  replaceLibraryIndex(
    entries: readonly ProjectLibraryIndexRecord[],
    scannedRoot: string,
  ): ProjectLibraryIndexRecord[] {
    const installed: ProjectLibraryIndexRecord[] = [];
    if (this.readOnly) throw new Error('Folder catalog is read-only');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      // Rebuild only the scanned root. Projects explicitly opened or created at
      // other locations remain registered, even if temporarily disconnected.
      const externalIds = new Set<string>();
      const removeLocator = this.db.prepare(
        'DELETE FROM project_folder_catalog WHERE project_id = ?',
      );
      for (const record of this.list()) {
        if (dirname(record.root) === scannedRoot) removeLocator.run(record.projectId);
        else externalIds.add(record.projectId);
      }
      const removeIndex = this.db.prepare('DELETE FROM project_library_index WHERE project_id = ?');
      for (const record of this.listLibraryIndex()) {
        if (dirname(record.folderRoot) === scannedRoot) removeIndex.run(record.projectId);
      }
      for (const entry of entries) {
        if (externalIds.has(entry.projectId)) continue;
        if (
          entry.binding === undefined ||
          parseBinding(JSON.stringify(entry.binding)) === undefined
        ) {
          throw new Error('Rebuilt library index entry requires a verified folder binding');
        }
        const bindingJson = JSON.stringify(entry.binding);
        this.db
          .prepare(
            'INSERT INTO project_folder_catalog (project_id, folder_root, binding_json) VALUES (?, ?, ?)',
          )
          .run(entry.projectId, entry.folderRoot, bindingJson);
        this.db
          .prepare(
            'INSERT INTO project_library_index (project_id, folder_root, title, revision, updated_at, cover_asset_id, cover_sha256, cover_relative_path, lifecycle_state, binding_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          )
          .run(
            entry.projectId,
            entry.folderRoot,
            entry.title,
            entry.revision,
            entry.updatedAt,
            entry.coverAssetId,
            entry.coverSha256,
            entry.coverRelativePath,
            entry.lifecycleState,
            bindingJson,
          );
        installed.push(entry);
      }
      this.db.exec('COMMIT');
      return installed;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Preserve original failure.
      }
      throw error;
    }
  }
  close(): void {
    this.db.close();
  }
}
