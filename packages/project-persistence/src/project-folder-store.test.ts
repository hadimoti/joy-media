import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createProjectFolder, openProjectFolder, projectFolderName, withProjectFolderOperation } from './project-folder-store.js';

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
    const wrong = await openProjectFolder(created.value.root, 'other', 'read-only');
    expect(wrong).toMatchObject({ok:false,code:'wrong-project'});
    await created.value.close();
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
