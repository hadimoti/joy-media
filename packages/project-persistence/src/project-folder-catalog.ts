import { isAbsolute, normalize } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/** Machine-local locator, never proof of the folder's contents or identity. */
export interface ProjectFolderCatalogRecord { readonly projectId: string; readonly root: string }
export type ProjectFolderCatalogRegistration = { readonly kind: 'registered' | 'existing' } | { readonly kind: 'conflict' };
export interface ProjectFolderCreateIntent {
  readonly projectId: string;
  readonly requestKeyDigest: string;
  readonly operationDigest: string;
  readonly token: string;
  readonly root: string;
  readonly revision?: string;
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
    if (!record.projectId || record.projectId.length > 256 || /[\u0000-\u001f]/u.test(record.projectId) ||
        !isAbsolute(record.root) || normalize(record.root) !== record.root) throw new Error('Invalid folder catalog record');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const pending = this.db.prepare('SELECT 1 FROM project_folder_create_intents WHERE (project_id = ? OR folder_root = ?) AND revision IS NULL')
        .get(record.projectId, record.root);
      const seedOnly = this.db.prepare('SELECT 1 FROM project_folder_create_seeds s WHERE s.project_id = ? AND NOT EXISTS (SELECT 1 FROM project_folder_catalog c WHERE c.project_id = s.project_id)')
        .get(record.projectId);
      if (pending !== undefined || seedOnly !== undefined) { this.db.exec('COMMIT'); return { kind: 'conflict' }; }
      const rows = this.db.prepare('SELECT project_id, folder_root FROM project_folder_catalog WHERE project_id = ? OR folder_root = ?')
        .all(record.projectId, record.root) as { project_id: string; folder_root: string }[];
      const result: ProjectFolderCatalogRegistration = rows.length === 0 ? { kind: 'registered' } :
        rows.length === 1 && rows[0]?.project_id === record.projectId && rows[0]?.folder_root === record.root ?
          { kind: 'existing' } : { kind: 'conflict' };
      if (result.kind === 'registered') this.db.prepare('INSERT INTO project_folder_catalog VALUES (?, ?)').run(record.projectId, record.root);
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
    const row = this.db.prepare('SELECT project_id, request_digest, operation_digest, token, folder_root, revision FROM project_folder_create_intents WHERE project_id = ?')
      .get(projectId) as { project_id: string; request_digest: string; operation_digest: string; token: string; folder_root: string; revision: string | null } | undefined;
    return row === undefined ? undefined : { projectId: row.project_id, requestKeyDigest: row.request_digest,
      operationDigest: row.operation_digest, token: row.token, root: row.folder_root,
      ...(row.revision === null ? {} : { revision: row.revision }) };
  }
  completeCreate(intent: ProjectFolderCreateIntent, revision: string): boolean {
    if (this.readOnly) throw new Error('Folder catalog is read-only');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const prior = this.readCreateIntent(intent.projectId);
      if (prior === undefined || prior.token !== intent.token || prior.operationDigest !== intent.operationDigest ||
          prior.requestKeyDigest !== intent.requestKeyDigest || prior.root !== intent.root ||
          (prior.revision !== undefined && prior.revision !== revision)) { this.db.exec('ROLLBACK'); return false; }
      const rows = this.db.prepare('SELECT project_id, folder_root FROM project_folder_catalog WHERE project_id = ? OR folder_root = ?')
        .all(intent.projectId, intent.root) as { project_id: string; folder_root: string }[];
      if (rows.length > 0 && !(rows.length === 1 && rows[0]?.project_id === intent.projectId && rows[0]?.folder_root === intent.root)) {
        this.db.exec('ROLLBACK'); return false;
      }
      if (rows.length === 0) this.db.prepare('INSERT INTO project_folder_catalog VALUES (?, ?)').run(intent.projectId, intent.root);
      this.db.prepare('UPDATE project_folder_create_intents SET revision = ? WHERE project_id = ?').run(revision, intent.projectId);
      this.db.exec('COMMIT'); return true;
    } catch (error) { try { this.db.exec('ROLLBACK'); } catch {} throw error; }
  }
  get(projectId: string): ProjectFolderCatalogRecord | undefined {
    const row = this.db.prepare('SELECT project_id, folder_root FROM project_folder_catalog WHERE project_id = ?').get(projectId) as { project_id: string; folder_root: string } | undefined;
    return row === undefined ? undefined : { projectId: row.project_id, root: row.folder_root };
  }
  list(): ProjectFolderCatalogRecord[] {
    const rows = this.db.prepare('SELECT project_id, folder_root FROM project_folder_catalog ORDER BY project_id').all() as { project_id: string; folder_root: string }[];
    return rows.map(row => ({ projectId: row.project_id, root: row.folder_root }));
  }
  close(): void { this.db.close(); }
}
