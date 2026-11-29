import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createProjectFolder, resumeProjectFolder, captureProjectFolderBinding, openProjectFolder, openProjectFolderDiscover, inspectProjectFolder, projectFolderName, withProjectFolderOperation } from './project-folder-store.js';

const dirs: string[] = [];
function fixture(): string { const path = mkdtempSync(join(tmpdir(), 'joy-folder-')); dirs.push(path); return path; }
afterEach(() => { for (const path of dirs.splice(0)) rmSync(path, {recursive:true, force:true}); });

describe('project folder identity', () => {
  it('creates a Unicode folder, refuses another writer, and reopens closed folder', async () => {
    const parent = fixture();
    const created = await createProjectFolder(parent, 'پروژه', 'project-1');
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.value.root).toContain('پروژه-');
    expect(created.value.root.endsWith('.joyproj')).toBe(true);
    const busy = await openProjectFolder(created.value.root, 'project-1', 'write');
    expect(busy).toMatchObject({ok:false,code:'busy'});
    const readWhileWriting = await openProjectFolder(created.value.root, 'other', 'read-only');
    expect(readWhileWriting).toMatchObject({ok:false,code:'busy'});
    await created.value.close();
    const wrong = await openProjectFolder(created.value.root, 'other', 'read-only');
    expect(wrong).toMatchObject({ok:false,code:'wrong-project'});
    const opened = await openProjectFolder(created.value.root, 'project-1', 'write');
    expect(opened.ok).toBe(true);
    if (opened.ok) await opened.value.close();
  });

  it('keeps v1 folders readable and refuses creation identity adoption', async () => {
    const parent=fixture();
    expect(projectFolderName('Same','one')).not.toBe(projectFolderName('Same','two'));
    const created=await createProjectFolder(parent,'Same','one',{token:'token',operationDigest:'digest'});
    if(!created.ok) throw new Error(created.message);
    const root=created.value.root;
    const dropped=await withProjectFolderOperation(created.value,'one',true,db=>db.exec('DROP TABLE joy_folder_creation'));
    expect(dropped.ok).toBe(true);
    await created.value.close();
    const normal=await openProjectFolder(root,'one','read-only');
    expect(normal.ok).toBe(true);
    if(normal.ok) await normal.value.close();
    const adopt=await openProjectFolder(root,'one','read-only',{token:'token',operationDigest:'digest'});
    expect(adopt).toMatchObject({ok:false,code:'wrong-project'});
  });

  it('resumes only a matching reserved skeleton and preserves unmarked partials', async () => {
    const parent=fixture(), creation={token:'request',operationDigest:'digest'};
    let reserved:import('./project-folder-store.js').ProjectFolderBinding|undefined;
    const interrupted=await createProjectFolder(parent,'Interrupted','p',creation,binding=>{reserved=binding;throw new Error('stop before marker');});
    expect(interrupted).toMatchObject({ok:false,code:'recovery',recovery:{projectId:'p',operationId:'request'}});
    if(interrupted.ok || !reserved || !interrupted.recovery) throw new Error('missing recovery details');
    const incomplete=interrupted.recovery.path;
    const inventory=()=>Object.fromEntries(readdirSync(incomplete,{recursive:true,withFileTypes:true})
      .filter(x=>x.isFile()).map(x=>{const file=join(x.parentPath,x.name);
        return [file.slice(incomplete.length),createHash('sha256').update(readFileSync(file)).digest('hex')];}));
    const before=inventory();
    expect(await resumeProjectFolder(incomplete,'p',creation,reserved)).toMatchObject({ok:false,code:'recovery'});
    expect(inventory()).toEqual(before);
    writeFileSync(join(incomplete,'project.sqlite-wal'),'uncheckpointed');
    const pending=inventory();
    expect(await resumeProjectFolder(incomplete,'p',creation,reserved)).toMatchObject({ok:false,code:'recovery'});
    expect(inventory()).toEqual(pending);

    const created=await createProjectFolder(parent,'Recoverable','q',creation);
    if(!created.ok) throw new Error(created.message);
    const root=created.value.root;
    const binding=captureProjectFolderBinding(created.value);
    if(!binding.ok) throw new Error(binding.message);
    try {
      const drop=await withProjectFolderOperation(created.value,'q',true,db=>db.exec('DROP TABLE joy_folder_metadata'));
      expect(drop.ok).toBe(true);
    } finally { await created.value.close(); }
    const copy=join(parent,'copy.joyproj'); cpSync(root,copy,{recursive:true});
    expect(await resumeProjectFolder(copy,'q',creation,binding.value)).toMatchObject({ok:false,code:'changed'});
    const resumed=await resumeProjectFolder(root,'q',creation,binding.value);
    if(!resumed.ok) throw new Error(resumed.message);
    await resumed.value.close();
  });

  it('releases its writer guard even when the canonical database close fails', async () => {
    const parent=fixture();
    const opened=await createProjectFolder(parent,'Close failure','p');
    if(!opened.ok) throw new Error(opened.message);
    const root=opened.value.root;
    await withProjectFolderOperation(opened.value,'p',true,db=>db.close());
    await expect(opened.value.close()).rejects.toThrow();
    const retried=await openProjectFolder(root,'p','write');
    if(!retried.ok) throw new Error(retried.message);
    await retried.value.close();
  });

  it('inspects a closed folder without changing its inventory or bytes', async () => {
    const parent=fixture();
    const created=await createProjectFolder(parent,'Inspect','p');
    if(!created.ok) throw new Error(created.message);
    const root=created.value.root;
    await created.value.close();
    const inventory=()=>Object.fromEntries(readdirSync(root,{recursive:true,withFileTypes:true})
      .filter(x=>x.isFile()).map(x=>{const file=join(x.parentPath,x.name);
        return [file.slice(root.length),createHash('sha256').update(readFileSync(file)).digest('hex')];}));
    const before=inventory();
    const inspected=await inspectProjectFolder(root);
    expect(inspected).toMatchObject({ok:true,value:{projectId:'p'}});
    expect(inventory()).toEqual(before);
    const discovered=await openProjectFolderDiscover(root,'read-only');
    if(!discovered.ok) throw new Error(discovered.message);
    expect(discovered.value.projectId).toBe('p');
    await discovered.value.close();
    expect(inventory()).toEqual(before);
    writeFileSync(join(root,'project.sqlite-wal'),'pending');
    const withJournal=inventory();
    expect(await inspectProjectFolder(root)).toMatchObject({ok:false,code:'busy'});
    expect(inventory()).toEqual(withJournal);
  });

  it('reports a corrupt database without modifying it during inspection', async () => {
    const parent = fixture();
    const created = await createProjectFolder(parent, 'Project', 'p');
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const {root,databasePath} = created.value;
    await created.value.close();
    writeFileSync(databasePath, 'broken');
    const before = readFileSync(databasePath);
    expect(await openProjectFolder(root, 'p', 'read-only')).toMatchObject({ok:false,code:'damaged'});
    expect(readFileSync(databasePath)).toEqual(before);
  });
});
