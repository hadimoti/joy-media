import { isAbsolute, normalize } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { hasLegacyProjectIdentity } from './project-folder-admission.js';
import { sameProjectFolderBinding, type ProjectFolderBinding } from './project-folder-store.js';

/** Machine-local locator, never proof of the folder's contents or identity. */
export interface ProjectFolderCatalogRecord { readonly projectId: string; readonly root: string; readonly binding?: ProjectFolderBinding }
export type ProjectFolderCatalogRegistration = { readonly kind: 'registered' | 'existing' } | { readonly kind: 'conflict' };
export interface ProjectFolderCreateIntent {
  readonly projectId: string;
  readonly requestKeyDigest: string;
  readonly operationDigest: string;
  readonly token: string;
  readonly root: string;
  readonly revision?: string;
  readonly binding?: ProjectFolderBinding;
}

function parseBinding(value: unknown): ProjectFolderBinding | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
    const record = parsed as Record<string, unknown>;
    if (record.version !== 1 || (record.scheme !== 'win32-ntfs-dev-ino' && record.scheme !== 'linux-ext4-dev-ino')) return undefined;
    for (const key of ['root', 'assets', 'database', 'anchor']) {
      const id = record[key];
      if (typeof id !== 'object' || id === null || Array.isArray(id)) return undefined;
      const pair = id as Record<string, unknown>;
      if (typeof pair.dev !== 'string' || !/^[1-9][0-9]*$/u.test(pair.dev) ||
          typeof pair.ino !== 'string' || !/^[1-9][0-9]*$/u.test(pair.ino) ||
          typeof pair.birthtimeNs !== 'string' || !/^[1-9][0-9]*$/u.test(pair.birthtimeNs)) return undefined;
    }
    return parsed as ProjectFolderBinding;
  } catch { return undefined; }
}
export class SqliteProjectFolderCatalog {
  private readonly db: DatabaseSync;
  private readonly readOnly: boolean;
  constructor(databasePath: string, options: { readonly readOnly?: boolean } = {}) {
    this.readOnly = options.readOnly === true;
    this.db = new DatabaseSync(databasePath, { readOnly: this.readOnly });
    if (!this.readOnly) {
      this.db.exec('CREATE TABLE IF NOT EXISTS project_folder_catalog (project_id TEXT PRIMARY KEY NOT NULL, folder_root TEXT UNIQUE NOT NULL)');
      this.db.exec('CREATE TABLE IF NOT EXISTS project_folder_create_intents (project_id TEXT PRIMARY KEY NOT NULL, request_digest TEXT NOT NULL, operation_digest TEXT NOT NULL, token TEXT NOT NULL, folder_root TEXT UNIQUE NOT NULL, revision TEXT)');
      this.db.exec('CREATE TABLE IF NOT EXISTS project_folder_create_seeds (project_id TEXT PRIMARY KEY NOT NULL, request_digest TEXT NOT NULL, input_digest TEXT NOT NULL, created_at TEXT NOT NULL)');
      this.db.exec('CREATE TABLE IF NOT EXISTS project_folder_settings (setting_key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL)');
      for (const table of ['project_folder_catalog', 'project_folder_create_intents']) {
        const columns = this.db.prepare('PRAGMA table_info(' + table + ')').all();
        if (!columns.some(column => column['name'] === 'binding_json'))
          this.db.exec('ALTER TABLE ' + table + ' ADD COLUMN binding_json TEXT');
      }
    }
  }
  getProjectsRoot(): string | undefined {
    const table = this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'project_folder_settings'").get();
    if (table === undefined) return undefined;
    const row = this.db.prepare("SELECT value FROM project_folder_settings WHERE setting_key = 'projects_root'").get() as { value: string } | undefined;
    return row?.value;
  }
  setProjectsRoot(root: string): void {
    if (this.readOnly) throw new Error('Folder catalog is read-only');
    if (!isAbsolute(root) || normalize(root) !== root) throw new Error('Invalid project root');
    this.db.prepare("INSERT INTO project_folder_settings (setting_key, value) VALUES ('projects_root', ?) ON CONFLICT(setting_key) DO UPDATE SET value = excluded.value").run(root);
  }
  register(record: ProjectFolderCatalogRecord): ProjectFolderCatalogRegistration {
    if (this.readOnly) throw new Error('Folder catalog is read-only');
    if (record.binding === undefined || parseBinding(JSON.stringify(record.binding)) === undefined) return { kind: 'conflict' };
    if (!record.projectId || record.projectId.length > 256 || /[\u0000-\u001f]/u.test(record.projectId) ||
        !isAbsolute(record.root) || normalize(record.root) !== record.root) throw new Error('Invalid folder catalog record');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (hasLegacyProjectIdentity(this.db, record.projectId)) { this.db.exec('COMMIT'); return { kind: 'conflict' }; }
      const pending = this.db.prepare('SELECT 1 FROM project_folder_create_intents WHERE (project_id = ? OR folder_root = ?) AND revision IS NULL')
        .get(record.projectId, record.root);
      const seedOnly = this.db.prepare('SELECT 1 FROM project_folder_create_seeds s WHERE s.project_id = ? AND NOT EXISTS (SELECT 1 FROM project_folder_catalog c WHERE c.project_id = s.project_id)')
        .get(record.projectId);
      if (pending !== undefined || seedOnly !== undefined) { this.db.exec('COMMIT'); return { kind: 'conflict' }; }
      const rows = this.db.prepare('SELECT project_id, folder_root, binding_json FROM project_folder_catalog WHERE project_id = ? OR folder_root = ?')
        .all(record.projectId, record.root) as { project_id: string; folder_root: string; binding_json: string | null }[];
      const result: ProjectFolderCatalogRegistration = rows.length === 0 ? { kind: 'registered' } :
        rows.length === 1 && rows[0]?.project_id === record.projectId && rows[0]?.folder_root === record.root &&
        parseBinding(rows[0]?.binding_json) !== undefined && sameProjectFolderBinding(parseBinding(rows[0]?.binding_json)!, record.binding) ?
          { kind: 'existing' } : { kind: 'conflict' };
      if (result.kind === 'registered') this.db.prepare('INSERT INTO project_folder_catalog (project_id, folder_root, binding_json) VALUES (?, ?, ?)').run(record.projectId, record.root, JSON.stringify(record.binding));
      this.db.exec('COMMIT');
      return result;
    } catch (error) { try { this.db.exec('ROLLBACK'); } catch {} throw error; }
  }
  /** Persist the first real timestamp for an exact semantic create request. */
  reserveCreateSeed(projectId: string, requestKeyDigest: string, inputDigest: string):
    { readonly kind: 'seed'; readonly createdAt: string; readonly replayed: boolean } | { readonly kind: 'conflict' } {
    if (this.readOnly) throw new Error('Folder catalog is read-only');
    if (!projectId || projectId.length > 256 || /[\u0000-\u001f]/u.test(projectId) ||
        !/^[a-f0-9]{64}$/u.test(requestKeyDigest) || !/^[a-f0-9]{64}$/u.test(inputDigest))
      throw new Error('Invalid create seed');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (hasLegacyProjectIdentity(this.db, projectId)) { this.db.exec('COMMIT'); return { kind: 'conflict' }; }
      const prior = this.db.prepare('SELECT request_digest, input_digest, created_at FROM project_folder_create_seeds WHERE project_id = ?')
        .get(projectId) as { request_digest: string; input_digest: string; created_at: string } | undefined;
      if (prior !== undefined) {
        this.db.exec('COMMIT');
        return prior.request_digest === requestKeyDigest && prior.input_digest === inputDigest
          ? { kind: 'seed', createdAt: prior.created_at, replayed: true } : { kind: 'conflict' };
      }
      if (this.db.prepare('SELECT 1 FROM project_folder_catalog WHERE project_id = ?').get(projectId) !== undefined ||
          this.db.prepare('SELECT 1 FROM project_folder_create_intents WHERE project_id = ?').get(projectId) !== undefined) {
        this.db.exec('COMMIT'); return { kind: 'conflict' };
      }
      const createdAt = new Date().toISOString();
      this.db.prepare('INSERT INTO project_folder_create_seeds VALUES (?, ?, ?, ?)')
        .run(projectId, requestKeyDigest, inputDigest, createdAt);
      this.db.exec('COMMIT');
      return { kind: 'seed', createdAt, replayed: false };
    } catch (error) { try { this.db.exec('ROLLBACK'); } catch {} throw error; }
  }
  /** Intent remains hidden from the visible catalog until verified completion. */
  reserveCreate(intent: ProjectFolderCreateIntent): 'reserved' | 'existing' | 'conflict' {
    if (this.readOnly) throw new Error('Folder catalog is read-only');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (hasLegacyProjectIdentity(this.db, intent.projectId)) { this.db.exec('COMMIT'); return 'conflict'; }
      const seed = this.db.prepare('SELECT request_digest FROM project_folder_create_seeds WHERE project_id = ?')
        .get(intent.projectId) as { request_digest: string } | undefined;
      if (seed !== undefined && seed.request_digest !== intent.requestKeyDigest) {
        this.db.exec('COMMIT'); return 'conflict';
      }
      const prior = this.readCreateIntent(intent.projectId);
      if (prior !== undefined) {
        const matches = prior.requestKeyDigest === intent.requestKeyDigest &&
          prior.operationDigest === intent.operationDigest && prior.root === intent.root;
        this.db.exec('COMMIT');
        return matches ? 'existing' : 'conflict';
      }
      if (this.db.prepare('SELECT 1 FROM project_folder_catalog WHERE project_id = ? OR folder_root = ?').get(intent.projectId, intent.root) !== undefined ||
          this.db.prepare('SELECT 1 FROM project_folder_create_intents WHERE folder_root = ?').get(intent.root) !== undefined) {
        this.db.exec('COMMIT'); return 'conflict';
      }
      this.db.prepare('INSERT INTO project_folder_create_intents (project_id, request_digest, operation_digest, token, folder_root) VALUES (?, ?, ?, ?, ?)')
        .run(intent.projectId, intent.requestKeyDigest, intent.operationDigest, intent.token, intent.root);
      this.db.exec('COMMIT'); return 'reserved';
    } catch (error) { try { this.db.exec('ROLLBACK'); } catch {} throw error; }
  }
  readCreateIntent(projectId: string): ProjectFolderCreateIntent | undefined {
    const row = this.db.prepare('SELECT project_id, request_digest, operation_digest, token, folder_root, revision, binding_json FROM project_folder_create_intents WHERE project_id = ?')
      .get(projectId) as { project_id: string; request_digest: string; operation_digest: string; token: string; folder_root: string; revision: string | null; binding_json: string | null } | undefined;
    return row === undefined ? undefined : { projectId: row.project_id, requestKeyDigest: row.request_digest,
      operationDigest: row.operation_digest, token: row.token, root: row.folder_root,
      ...(row.revision === null ? {} : { revision: row.revision }),
      ...(parseBinding(row.binding_json) === undefined ? {} : { binding: parseBinding(row.binding_json)! }) };
  }
  /** Bind the operation-owned pinned skeleton before publishing folder metadata. */
  bindCreateIntent(intent: ProjectFolderCreateIntent, binding: ProjectFolderBinding): boolean {
    if (this.readOnly) throw new Error('Folder catalog is read-only');
    if (parseBinding(JSON.stringify(binding)) === undefined) return false;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const prior = this.readCreateIntent(intent.projectId);
      if (prior === undefined || prior.token !== intent.token || prior.operationDigest !== intent.operationDigest ||
          prior.requestKeyDigest !== intent.requestKeyDigest || prior.root !== intent.root ||
          (prior.binding !== undefined && !sameProjectFolderBinding(prior.binding, binding))) {
        this.db.exec('ROLLBACK'); return false;
      }
      if (prior.binding === undefined)
        this.db.prepare('UPDATE project_folder_create_intents SET binding_json = ? WHERE project_id = ?')
          .run(JSON.stringify(binding), intent.projectId);
      this.db.exec('COMMIT'); return true;
    } catch (error) { try { this.db.exec('ROLLBACK'); } catch {} throw error; }
  }
  completeCreate(intent: ProjectFolderCreateIntent, revision: string, binding: ProjectFolderBinding): boolean {
    if (parseBinding(JSON.stringify(binding)) === undefined) return false;
    if (this.readOnly) throw new Error('Folder catalog is read-only');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const prior = this.readCreateIntent(intent.projectId);
      if (prior === undefined || prior.token !== intent.token || prior.operationDigest !== intent.operationDigest ||
          prior.requestKeyDigest !== intent.requestKeyDigest || prior.root !== intent.root ||
          prior.binding === undefined || !sameProjectFolderBinding(prior.binding, binding) ||
          (prior.revision !== undefined && prior.revision !== revision)) { this.db.exec('ROLLBACK'); return false; }
      const rows = this.db.prepare('SELECT project_id, folder_root, binding_json FROM project_folder_catalog WHERE project_id = ? OR folder_root = ?')
        .all(intent.projectId, intent.root) as { project_id: string; folder_root: string; binding_json: string | null }[];
      if (rows.length > 0 && !(rows.length === 1 && rows[0]?.project_id === intent.projectId && rows[0]?.folder_root === intent.root && parseBinding(rows[0]?.binding_json) !== undefined && sameProjectFolderBinding(parseBinding(rows[0]?.binding_json)!, binding))) {
        this.db.exec('ROLLBACK'); return false;
      }
      if (rows.length === 0) this.db.prepare('INSERT INTO project_folder_catalog (project_id, folder_root, binding_json) VALUES (?, ?, ?)').run(intent.projectId, intent.root, JSON.stringify(binding));
      this.db.prepare('UPDATE project_folder_create_intents SET revision = ?, binding_json = ? WHERE project_id = ?').run(revision, JSON.stringify(binding), intent.projectId);
      this.db.exec('COMMIT'); return true;
    } catch (error) { try { this.db.exec('ROLLBACK'); } catch {} throw error; }
  }
  /** A reservation is never an unbound legacy project, even before locator publication. */
  projectDisposition(projectId: string):
    | { readonly kind: 'bound'; readonly record: ProjectFolderCatalogRecord }
    | { readonly kind: 'pending' }
    | { readonly kind: 'unbound' } {
    this.db.exec('BEGIN');
    try {
      const table = (name: string) => this.db.prepare(
        "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?",
      ).get(name) !== undefined;
      const hasCatalog = table('project_folder_catalog');
      const hasIntent = table('project_folder_create_intents');
      const hasSeed = table('project_folder_create_seeds');
      const intent = hasIntent ? this.db.prepare(
        'SELECT revision FROM project_folder_create_intents WHERE project_id = ?',
      ).get(projectId) as { revision: string | null } | undefined : undefined;
      const record = hasCatalog ? this.get(projectId) : undefined;
      const seed = hasSeed ? this.db.prepare(
        'SELECT 1 FROM project_folder_create_seeds WHERE project_id = ?',
      ).get(projectId) : undefined;
      let result: ReturnType<SqliteProjectFolderCatalog['projectDisposition']>;
      if (intent !== undefined && (intent.revision === null || record === undefined))
        result = { kind: 'pending' };
      else if (record !== undefined) result = { kind: 'bound', record };
      else result = seed === undefined ? { kind: 'unbound' } : { kind: 'pending' };
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* preserve original failure */ }
      throw error;
    }
  }
  get(projectId: string): ProjectFolderCatalogRecord | undefined {
    const hasBinding = this.db.prepare('PRAGMA table_info(project_folder_catalog)').all()
      .some(column => column['name'] === 'binding_json');
    const row = this.db.prepare('SELECT project_id, folder_root' + (hasBinding ? ', binding_json' : '') +
      ' FROM project_folder_catalog WHERE project_id = ?').get(projectId) as { project_id: string; folder_root: string; binding_json?: string } | undefined;
    if (row === undefined) return undefined;
    const binding = parseBinding(row.binding_json);
    return { projectId: row.project_id, root: row.folder_root, ...(binding === undefined ? {} : { binding }) };
  }
  list(): ProjectFolderCatalogRecord[] {
    const rows = this.db.prepare('SELECT project_id FROM project_folder_catalog ORDER BY project_id').all();
    return rows.map(row => this.get(row['project_id'] as string)!);
  }
  /** Remove a folder catalog pointer during verified migration rollback without touching folder files. */
  unregister(
    projectId: string,
    expectedRoot?: string,
  ):
    | { readonly kind: 'unregistered'; readonly root: string }
    | { readonly kind: 'missing' }
    | { readonly kind: 'conflict'; readonly existingRoot: string } {
    if (this.readOnly) throw new Error('Folder catalog is read-only');
    if (!projectId || projectId.length > 256 || /[\u0000-\u001f]/u.test(projectId)) {
      throw new Error('Invalid folder catalog project ID');
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const table = this.db
        .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'project_folder_catalog'")
        .get();
      if (table === undefined) {
        this.db.exec('COMMIT');
        return { kind: 'missing' };
      }
      const row = this.db
        .prepare('SELECT folder_root FROM project_folder_catalog WHERE project_id = ?')
        .get(projectId) as { readonly folder_root: string } | undefined;
      if (row === undefined) {
        this.db.exec('COMMIT');
        return { kind: 'missing' };
      }
      if (expectedRoot !== undefined && row.folder_root !== expectedRoot) {
        this.db.exec('COMMIT');
        return { kind: 'conflict', existingRoot: row.folder_root };
      }
      this.db.prepare('DELETE FROM project_folder_catalog WHERE project_id = ?').run(projectId);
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
  close(): void { this.db.close(); }
}
