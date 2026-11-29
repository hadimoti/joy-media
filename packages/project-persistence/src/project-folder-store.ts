import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, realpathSync, statfsSync } from 'node:fs';
import { basename, join, parse, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { folderError, type FolderResult, type ProjectFolderHandle } from './project-folder-contract.js';

const ID = /^[^\u0000-\u001f]{1,256}$/u;
type Identity = {dev:bigint; ino:bigint};
const states = new WeakMap<ProjectFolderHandle, FolderHandle>();

/** Restrict the implementation to the host/filesystem combination with a tested anchor. */
function qualified(root: string): boolean {
  if (process.platform === 'linux') {
    try { return Number(statfsSync(root).type) === 0xef53; } catch { return false; }
  }
  if (process.platform !== 'win32') return false;
  const drive = parse(root).root;
  if (!/^[A-Za-z]:\\$/u.test(drive)) return false;
  try {
    const device = drive.slice(0, 2).toUpperCase();
    const command = `Get-CimInstance Win32_LogicalDisk -Filter "DeviceID='${device}'" | Select-Object FileSystem,DriveType | ConvertTo-Json -Compress`;
    const result = JSON.parse(execFileSync('powershell.exe', ['-NoProfile','-NonInteractive','-Command',command], {encoding:'utf8',timeout:10000})) as {FileSystem?:string;DriveType?:number};
    return result.FileSystem === 'NTFS' && result.DriveType === 3;
  } catch { return false; }
}

function identity(path: string): Identity {
  const info = lstatSync(path, {bigint:true});
  if (info.isSymbolicLink() || info.ino === 0n || info.dev === 0n || realpathSync(path) !== resolve(path))
    throw new Error('Unsafe path');
  return {dev:info.dev, ino:info.ino};
}
function equal(a:Identity, b:Identity): boolean { return a.dev === b.dev && a.ino === b.ino; }

class FolderHandle implements ProjectFolderHandle {
  closed = false;
  private closing = false;
  private active = 0;
  private drain?: () => void;
  private closePromise?: Promise<void>;
  constructor(readonly root:string, readonly projectId:string, readonly mode:'read-only'|'write',
    readonly projectDb:DatabaseSync, private readonly lease:DatabaseSync,
    private readonly ids:readonly Identity[], readonly rootFd?:number, readonly assetsFd?:number) {}
  get databasePath():string { return join(this.root,'project.sqlite'); }
  begin(): boolean { if (this.closing || this.closed) return false; this.active++; return true; }
  end(): void { this.active--; if (this.active === 0) this.drain?.(); }
  valid(): boolean {
    try {
      const paths = [this.root,join(this.root,'assets'),this.databasePath,join(this.root,'assets','.anchor.sqlite')];
      return paths.every((path,i) => equal(identity(path),this.ids[i]!));
    } catch { return false; }
  }
  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    this.closePromise = (async () => {
      if (this.active) await new Promise<void>(resolveDrain => { this.drain = resolveDrain; });
      try { this.projectDb.close(); }
      finally {
        try { if (this.mode === 'write') this.lease.exec('ROLLBACK'); }
        finally { this.lease.close(); if (this.assetsFd!==undefined) closeSync(this.assetsFd); if (this.rootFd!==undefined) closeSync(this.rootFd); this.closed = true; }
      }
    })();
    return this.closePromise;
  }
}
export function beginFolderOperation(handle:ProjectFolderHandle, write = false): FolderResult<() => void> {
  const state = states.get(handle);
  if (!state || !state.begin()) return folderError('closed','Project folder is closed');
  if (write && state.mode !== 'write') { state.end(); return folderError('read-only','Project folder is read-only'); }
  if (!state.valid()) { state.end(); return folderError('unsafe-path','Project folder changed; close and reopen it'); }
  try {
    const rows = state.projectDb.prepare('SELECT version,project_id FROM joy_folder_metadata').all() as {version:number;project_id:string}[];
    if (rows.length !== 1 || rows[0]?.version !== 1) { state.end(); return folderError('damaged','Invalid project folder metadata'); }
    if (rows[0].project_id !== state.projectId) { state.end(); return folderError('wrong-project','Project folder identity changed'); }
  } catch { state.end(); return folderError('damaged','Cannot read project database'); }
  return {ok:true,value:() => state.end()};
}
export function validateFolderPaths(root:string): void {
  for (const path of [root,join(root,'assets'),join(root,'project.sqlite'),join(root,'assets','.anchor.sqlite')]) identity(path);
}
function safeTitle(title:string):string {
  const base = Array.from(title,c=>c.charCodeAt(0)<32 || '\\/:*?"<>|'.includes(c)?' ':c).join('')
    .replace(/\s+/gu,' ').trim().replace(/[. ]+$/u,'').slice(0,80).trim();
  return !base?'Project':/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(base)?'_'+base:base;
}
export interface ProjectFolderCreation { readonly token:string; readonly operationDigest:string }
export function projectFolderName(title:string,projectId:string):string {
  return safeTitle(title)+'-'+createHash('sha256').update(projectId).digest('hex').slice(0,16)+'.joyproj';
}
function validCreation(c:ProjectFolderCreation|undefined):boolean {
  return c===undefined || (typeof c.token==='string' && ID.test(c.token) && typeof c.operationDigest==='string' && ID.test(c.operationDigest));
}
export async function createProjectFolder(parent:string,title:string,projectId:string,creation?:ProjectFolderCreation):Promise<FolderResult<ProjectFolderHandle>> {
  if (!ID.test(projectId) || typeof title !== 'string' || !parent || !validCreation(creation)) return folderError('invalid-input','Invalid folder input');
  const base = resolve(parent);
  if (!qualified(base)) return folderError('unsupported','This drive is not qualified for project editing');
  try {
    if (realpathSync(base) !== base) return folderError('unsafe-path','Project parent is an alias');
    const root = join(base,projectFolderName(title,projectId));
    mkdirSync(root);
    // Never remove a published or partially initialized folder after an error.
    mkdirSync(join(root,'assets')); mkdirSync(join(root,'cache'));
    const anchor = new DatabaseSync(join(root,'assets','.anchor.sqlite'));
    try { anchor.exec('PRAGMA journal_mode=WAL; CREATE TABLE joy_anchor (version INTEGER NOT NULL); INSERT INTO joy_anchor VALUES (1)'); } finally { anchor.close(); }
    const db = new DatabaseSync(join(root,'project.sqlite'));
    try {
      db.exec(`PRAGMA journal_mode=WAL; CREATE TABLE joy_folder_assets (asset_id TEXT PRIMARY KEY, kind TEXT NOT NULL, display_name TEXT NOT NULL, sha256 TEXT NOT NULL, bytes INTEGER NOT NULL, relative_path TEXT NOT NULL);`);
    } finally { db.close(); }
    // Acquire both anchors before publishing metadata; incomplete folders refuse open.
    return await attach(root,projectId,'write',true,creation);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    return folderError(code === 'EEXIST'?'exists':'io',code === 'EEXIST'?'Project folder already exists':'Project initialization failed; retain the folder for recovery');
  }
}
async function attach(root:string,projectId:string,mode:'read-only'|'write',initialize:boolean,creation?:ProjectFolderCreation):Promise<FolderResult<ProjectFolderHandle>> {
  let projectDb:DatabaseSync|undefined;
  let lease:DatabaseSync|undefined;
  let rootFd:number|undefined;
  let assetsFd:number|undefined;
  try {
    const paths=[root,join(root,'assets'),join(root,'project.sqlite'),join(root,'assets','.anchor.sqlite')];
    const before=paths.map(identity);
    let databasePath=paths[2]!; let anchorPath=paths[3]!;
    if (process.platform==='linux') {
      const flags=constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW;
      rootFd=openSync(root,flags);
      assetsFd=openSync(`/proc/self/fd/${rootFd}/assets`,flags);
      const rootStat=fstatSync(rootFd,{bigint:true}); const assetsStat=fstatSync(assetsFd,{bigint:true});
      if (!equal(rootStat,before[0]!) || !equal(assetsStat,before[1]!)) return folderError('unsafe-path','Project binding changed during open');
      databasePath=`/proc/self/fd/${rootFd}/project.sqlite`;
      anchorPath=`/proc/self/fd/${assetsFd}/.anchor.sqlite`;
    }
    projectDb=new DatabaseSync(databasePath,{readOnly:mode==='read-only'});
    lease=new DatabaseSync(anchorPath,{readOnly:mode==='read-only'});
    if (process.platform==='linux') {
      const dbMode=projectDb.prepare('PRAGMA journal_mode').get() as {journal_mode:string};
      const leaseMode=lease.prepare('PRAGMA journal_mode').get() as {journal_mode:string};
      if (dbMode.journal_mode.toLowerCase()!=='wal' || leaseMode.journal_mode.toLowerCase()!=='wal') return folderError('unsupported','Project requires a qualified WAL folder');
      if (mode==='write') projectDb.exec('BEGIN IMMEDIATE; ROLLBACK; SELECT 1');
    }
    if (mode==='write') {
      try {
        if (process.platform==='linux') lease.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE; ROLLBACK; SELECT 1');
        lease.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE');
      }
      catch (error) {
        if ((error as {errcode?:number}).errcode === 5 || (error as {errcode?:number}).errcode === 6)
          return folderError('busy','Project is already open for writing');
        return folderError('io','Could not acquire project lease; check drive access');
      }
    }
    const after=paths.map(identity);
    if (!before.every((x,i)=>equal(x,after[i]!))) return folderError('unsafe-path','Project folder changed during open');
    if (initialize) {
      projectDb.exec('BEGIN IMMEDIATE; CREATE TABLE joy_folder_creation (token TEXT NOT NULL, operation_digest TEXT NOT NULL); CREATE TABLE joy_folder_metadata (version INTEGER NOT NULL, project_id TEXT NOT NULL)');
      if (creation) projectDb.prepare('INSERT INTO joy_folder_creation VALUES (?,?)').run(creation.token,creation.operationDigest);
      projectDb.prepare('INSERT INTO joy_folder_metadata VALUES (1,?)').run(projectId);
      projectDb.exec('COMMIT');
    } else {
      const check=projectDb.prepare('PRAGMA quick_check').get() as {quick_check:string};
      if (check.quick_check !== 'ok') return folderError('damaged','Project database failed integrity check');
      const rows=projectDb.prepare('SELECT version,project_id FROM joy_folder_metadata').all() as {version:number;project_id:string}[];
      if (rows.length!==1 || rows[0]?.version!==1) return folderError('damaged','Project folder is incomplete');
      if (rows[0].project_id!==projectId) return folderError('wrong-project','Project ID does not match folder');
      if (creation) {
        const has=projectDb.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='joy_folder_creation'").get();
        if (!has) return folderError('wrong-project','Creation identity does not match folder');
        const intent=projectDb.prepare('SELECT token,operation_digest FROM joy_folder_creation').all() as {token:string;operation_digest:string}[];
        if (intent.length!==1 || intent[0]?.token!==creation.token || intent[0]?.operation_digest!==creation.operationDigest)
          return folderError('wrong-project','Creation identity does not match folder');
      }
    }
    if (mode === 'write') {
      const cache=join(root,'cache');
      if (!existsSync(cache)) mkdirSync(cache);
      else identity(cache);
    }
    const handle=new FolderHandle(root,projectId,mode,projectDb,lease,after,rootFd,assetsFd);
    states.set(handle,handle); projectDb=undefined; lease=undefined; rootFd=undefined; assetsFd=undefined;
    return {ok:true,value:handle};
  } catch { return folderError('damaged','Project folder is incomplete or cannot be read'); }
  finally { if (lease) { try { lease.close(); } catch {} } if (projectDb) { try { projectDb.close(); } catch {} } if (assetsFd!==undefined) closeSync(assetsFd); if (rootFd!==undefined) closeSync(rootFd); }
}
export async function openProjectFolder(root:string,projectId:string,mode:'read-only'|'write',creation?:ProjectFolderCreation):Promise<FolderResult<ProjectFolderHandle>> {
  if (!ID.test(projectId)||!root||(mode!=='read-only'&&mode!=='write')||!validCreation(creation)) return folderError('invalid-input','Invalid folder input');
  const absolute=resolve(root);
  if (!basename(absolute).toLowerCase().endsWith('.joyproj')) return folderError('invalid-input','Expected a .joyproj folder');
  if (!qualified(absolute)) return folderError('unsupported','This drive is not qualified for project access');
  try { validateFolderPaths(absolute); }
  catch (error) { return folderError((error as NodeJS.ErrnoException)?.code==='ENOENT'?'missing':'unsafe-path','Project folder is missing or has an unsafe path'); }
  return attach(absolute,projectId,mode,false,creation);
}

/** Keep the anchors alive around a trusted head-store operation for this project's identity. */
export async function withProjectFolderOperation<T>(
  handle:ProjectFolderHandle, projectId:string, write:boolean, action:(db:DatabaseSync)=>Promise<T>|T,
):Promise<FolderResult<T>> {
  if (projectId!==handle.projectId) return folderError('wrong-project','Project ID does not match the open folder');
  const operation=beginFolderOperation(handle,write);
  if (!operation.ok) return operation;
  try {
    const state=states.get(handle)!;
    const value=await action(state.projectDb);
    if (!state.valid()) return folderError('changed','Folder binding changed; inspect the operation receipt before retrying');
    return {ok:true,value};
  } finally { operation.value(); }
}

/** Internal anchored assets directory, valid only while an operation token is held. */
export function folderAssetsPath(handle:ProjectFolderHandle):string {
  const state=states.get(handle);
  if (!state) throw new Error('Unknown folder handle');
  return state.assetsFd===undefined ? join(state.root,'assets') : `/proc/self/fd/${state.assetsFd}`;
}

/** Internal use only while an operation token is held. */
export function folderDatabase(handle:ProjectFolderHandle):DatabaseSync {
  const state=states.get(handle);
  if (!state) throw new Error('Unknown folder handle');
  return state.projectDb;
}

/** Inspect the embedded ID without creating files or claiming the project. */
export async function inspectProjectFolder(root:string):Promise<FolderResult<{projectId:string}>> {
  const absolute=resolve(root);
  if (!basename(absolute).toLowerCase().endsWith('.joyproj')) return folderError('invalid-input','Expected a .joyproj folder');
  if (!qualified(absolute)) return folderError('unsupported','This drive is not qualified for project access');
  let db:DatabaseSync|undefined; let lease:DatabaseSync|undefined; let rootFd:number|undefined; let assetsFd:number|undefined;
  try {
    const paths=[absolute,join(absolute,'assets'),join(absolute,'project.sqlite'),join(absolute,'assets','.anchor.sqlite')];
    const before=paths.map(identity);
    let dbPath=paths[2]!; let anchorPath=paths[3]!;
    if(process.platform==='linux') {
      const flags=constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW;
      rootFd=openSync(absolute,flags); assetsFd=openSync(`/proc/self/fd/${rootFd}/assets`,flags);
      if (!equal(fstatSync(rootFd,{bigint:true}),before[0]!) || !equal(fstatSync(assetsFd,{bigint:true}),before[1]!))
        return folderError('unsafe-path','Project folder changed during inspection');
      dbPath=`/proc/self/fd/${rootFd}/project.sqlite`; anchorPath=`/proc/self/fd/${assetsFd}/.anchor.sqlite`;
    }
    db=new DatabaseSync(dbPath,{readOnly:true}); lease=new DatabaseSync(anchorPath,{readOnly:true});
    const check=db.prepare('PRAGMA quick_check').get() as {quick_check:string};
    const rows=db.prepare('SELECT version,project_id FROM joy_folder_metadata').all() as {version:number;project_id:string}[];
    if(check.quick_check!=='ok'||rows.length!==1||rows[0]?.version!==1||!ID.test(rows[0].project_id))
      return folderError('damaged','Project folder metadata is invalid');
    if(!paths.map(identity).every((entry,i)=>equal(entry,before[i]!))) return folderError('unsafe-path','Project folder changed during inspection');
    return {ok:true,value:{projectId:rows[0].project_id}};
  } catch { return folderError('damaged','Project folder cannot be inspected'); }
  finally { if(db) db.close(); if(lease) lease.close(); if(assetsFd!==undefined) closeSync(assetsFd); if(rootFd!==undefined) closeSync(rootFd); }
}
