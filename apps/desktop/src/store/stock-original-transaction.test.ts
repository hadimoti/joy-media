import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  symlinkSync,
  lstatSync,
  renameSync,
  mkdirSync,
  unlinkSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import {
  captureProjectFolderBinding,
  createProjectFolder,
  openProjectFolder,
  SqliteProjectFolderCatalog,
} from '@joy-media/project-persistence/desktop';
import { createProjectFolderWorkerRuntime } from './project-folder-worker.js';

// Terminate the process without executing finally blocks or SQLite COMMIT.
// The worker uses real disk, SQLite and the production publication code.
const child = `
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {DatabaseSync} from 'node:sqlite';
import {join} from 'node:path';
const [moduleUrl,root,sha256,mode,catalogPath]=process.argv.slice(1);
const {openProjectFolder}=await import('@joy-media/project-persistence/desktop');
const opened=await openProjectFolder(root,'stock-test','write');
if(!opened.ok)throw new Error(opened.message);
const write=fs.writeSync,link=fs.linkSync;
fs.writeSync=(fd,block,...args)=>{
  if(block.length===1024*1024){
    if(mode==='retry-existing')throw new Error('Complete stock original must be reused');
    if(mode==='copy'){
      write(fd,block,0,512*1024);
      process.exit(87);
    }
  }
  return write(fd,block,...args);
};
fs.linkSync=(src,dest)=>{
  link(src,dest);
  if(mode==='link')process.exit(87);
};
syncBuiltinESMExports();
const {commitWithStockOriginals}=await import(moduleUrl);
const db=new DatabaseSync(join(root,'..','fixture.sqlite'));
const heads={commit(request,admit){
  db.exec('BEGIN IMMEDIATE');
  admit(db);
  if(mode==='before-commit')process.exit(87);
  db.exec('COMMIT');
}};
const path=join(root,'..','source');
const id='folder-import-570caa11'+'a'.repeat(24);
const meta={sha256,bytes:fs.statSync(path).size,displayName:'stock.mp4'};
const asset={id,...meta,kind:'video',descriptor:{mimeType:'video/mp4'}};
const request={action:'begin-import',assetId:id,...meta,mediaKind:'video',mimeType:'video/mp4',expectedRevision:'head'};
commitWithStockOriginals(opened.value,heads,{expectedRevision:'head',bundle:{visual:{assets:{[id]:asset}}}},false,new Map([[id,{request,root,path}]]),catalogPath);
db.close();await opened.value.close();
`;

async function waitForGuardRelease(root: string, timeoutMs = 5000): Promise<void> {
  if (process.platform !== 'linux') return;
  const anchor = join(root, 'assets', '.anchor.sqlite');
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const probe = spawnSync('flock', ['-n', '-x', anchor, 'true'], {
      stdio: 'ignore',
      timeout: 2000,
    });
    if (probe.status === 0) return;
    if (Date.now() >= deadline) {
      throw new Error(
        `Timed out after ${timeoutMs}ms waiting for crashed child flock guard to exit on ${anchor} (status=${String(probe.status)}, error=${probe.error?.message ?? 'none'})`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

it.each(['copy', 'link', 'before-commit'])(
  'recovers after process exit at %s without replacing an original',
  async (mode) => {
    const base = mkdtempSync(join(tmpdir(), 'stock-interrupt-'));
    const catalogPath = join(base, 'profile.sqlite');
    const projectId = 'stock-test';
    const created = await createProjectFolder(base, 'Interrupted', projectId);
    if (!created.ok) throw new Error(created.message);
    const root = created.value.root;
    const binding = captureProjectFolderBinding(created.value);
    await created.value.close();
    if (!binding.ok) throw new Error(binding.message);
    const catalog = new SqliteProjectFolderCatalog(catalogPath);
    catalog.register({ root, projectId, binding: binding.value });
    catalog.close();
    const reopen = async () => {
      const worker = createProjectFolderWorkerRuntime({ catalogPath, projectsRoot: base });
      try {
        return await worker.dispatch({
          version: 1,
          projectId,
          operation: 'media.recovery',
          requestId: 'reopen',
          payload: { action: 'finish', token: '1'.repeat(48) },
        });
      } finally {
        await worker.dispatch({
          version: 1,
          projectId: 'worker-control',
          operation: 'shutdown',
          requestId: 'shutdown',
          payload: {},
        });
      }
    };
    const directory = join(root, 'assets');
    const bytes = Buffer.alloc(2 * 1024 * 1024, 65);
    const digest = createHash('sha256').update(bytes).digest('hex');
    const original = join(directory, digest + '.bin');
    const run = (phase: string) =>
      spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          child,
          new URL('./stock-original-transaction.ts', import.meta.url).href,
          root,
          digest,
          phase,
          catalogPath,
        ],
        {
          cwd: new URL('../../', import.meta.url),
          encoding: 'utf8',
          timeout: 10000,
          windowsHide: true,
        },
      );
    const rows = () => {
      const db = new DatabaseSync(join(base, 'fixture.sqlite'));
      try {
        db.exec(
          'CREATE TABLE IF NOT EXISTS joy_folder_assets(asset_id TEXT PRIMARY KEY,kind TEXT,display_name TEXT,sha256 TEXT,bytes INTEGER,relative_path TEXT,mime_type TEXT)',
        );
        return db.prepare('SELECT sha256 FROM joy_folder_assets').all();
      } finally {
        db.close();
      }
    };
    try {
      writeFileSync(join(base, 'source'), bytes);
      expect(rows()).toEqual([]);
      const crash = run(mode);
      expect(crash.status, crash.stderr).toBe(87);
      // After an abrupt child process.exit(87), its orphaned Linux flock/sh helper may take
      // a brief scheduling tick to observe stdin EOF and release the OS flock on .anchor.sqlite.
      // Probing flock directly touches zero SQLite/WAL/recovery state.
      await waitForGuardRelease(root);
      expect(rows()).toEqual([]);
      if (mode === 'copy') {
        expect(existsSync(original)).toBe(false);
        expect(
          readdirSync(directory).some(
            (file) => statSync(join(directory, file)).size === 512 * 1024,
          ),
        ).toBe(true);
      } else expect(readFileSync(original).equals(bytes)).toBe(true);
      const partNames = () =>
        readdirSync(directory).filter((name) => name.startsWith('.joy-stock-'));
      const foreign = '.joy-stock-' + 'b'.repeat(32) + '.part';
      const path = join(directory, foreign);
      writeFileSync(path, 'unowned');
      const abandoned = partNames().find((name) => name !== foreign);
      if (mode !== 'before-commit') {
        expect(abandoned).toBeDefined();
        const active = await openProjectFolder(root, projectId, 'write');
        if (!active.ok) throw new Error(active.message);
        try {
          expect(await reopen()).toMatchObject({ ok: false });
          expect(partNames()).toContain(abandoned);
        } finally {
          await active.value.close();
        }
      }
      if (mode === 'copy') {
        const part = join(directory, abandoned!);
        const shared = join(base, 'unrelated.bin');
        linkSync(part, shared);
        expect(await reopen()).toMatchObject({ ok: true });
        expect(statSync(part).nlink).toBe(2);
        unlinkSync(shared);
        // Keep the original inode alive while testing substitutions.
        const parked = join(base, 'parked');
        renameSync(part, parked);
        writeFileSync(part, 'different file');
        expect(await reopen()).toMatchObject({ ok: true });
        expect(readFileSync(part, 'utf8')).toBe('different file');
        unlinkSync(part);
        const outside = join(base, 'outside');
        mkdirSync(outside);
        writeFileSync(join(outside, 'original'), 'untouched');
        symlinkSync(outside, part, process.platform === 'win32' ? 'junction' : 'dir');
        expect(await reopen()).toMatchObject({ ok: true });
        expect(lstatSync(part).isSymbolicLink()).toBe(true);
        expect(readFileSync(join(outside, 'original'), 'utf8')).toBe('untouched');
        unlinkSync(part);
        renameSync(parked, part);
      }
      expect(await reopen()).toMatchObject({ ok: true });
      expect(partNames()).toEqual([foreign]);
      expect(readFileSync(path, 'utf8')).toBe('unowned');
      const previous = existsSync(original) ? statSync(original, { bigint: true }).ino : undefined;
      const retry = run(previous === undefined ? 'retry' : 'retry-existing');
      expect(retry.status, retry.stderr).toBe(0);
      expect(rows()).toEqual([{ sha256: digest }]);
      expect(readFileSync(original).equals(bytes)).toBe(true);
      if (previous !== undefined) expect(statSync(original, { bigint: true }).ino).toBe(previous);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  },
  30000,
);
