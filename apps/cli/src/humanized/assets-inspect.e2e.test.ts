import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createSandbox, REPO_ROOT, type Sandbox } from './harness.js';

describe('saved asset inspection through separate CLI processes', () => {
  let sandbox: Sandbox;
  beforeEach(() => {
    sandbox = createSandbox('native-asset-inspect');
  });
  afterEach(() => sandbox.cleanup());

  it('checks the exact bound bytes and reports a changed, missing, or wrong-project original', async () => {
    const profile = sandbox.path('native profile');
    mkdirSync(profile);
    const database = join(profile, 'asset inspect.sqlite3');
    const db = ['--sqlite-path', database, '--format=json'];
    const created = await sandbox.run([
      'project',
      'create',
      'Synthetic asset inspect',
      '--native',
      ...db,
    ]);
    expect(created.code, created.all).toBe(0);
    const { projectId } = created.json<{ result: { projectId: string } }>().result;
    const wav = sandbox.path('spaced reference.wav');
    writeFileSync(wav, readFileSync(join(REPO_ROOT, 'packages/test-fixtures/media/audio.wav')));
    const imported = await sandbox.run(['assets', 'import', wav, '--project', projectId, ...db]);
    expect(imported.code, imported.all).toBe(0);
    const { assetId, revision, sha256 } = imported.json<{
      result: { assetId: string; revision: string; sha256: string };
    }>().result;
    const probe = ['assets', 'inspect', assetId, '--project', projectId, ...db];
    const ready = await sandbox.run([...probe, '--expected-revision', revision]);
    expect(ready.code, ready.all).toBe(0);
    expect(ready.json()).toMatchObject({
      command: 'assets inspect',
      projectId,
      baseRevision: revision,
      result: { assetId, mediaKind: 'audio', sha256, state: 'verified' },
    });

    const alias = sandbox.path('alternate profile route');
    symlinkSync(profile, alias, process.platform === 'win32' ? 'junction' : 'dir');
    const aliased = await sandbox.run([
      'assets',
      'inspect',
      assetId,
      '--project',
      projectId,
      '--sqlite-path',
      join(alias, 'asset inspect.sqlite3'),
      '--format=json',
    ]);
    expect(aliased.code, aliased.all).toBe(0);
    expect(aliased.json()).toMatchObject({ result: { state: 'verified', baseRevision: revision } });

    const native = join(profile, 'media', 'originals', sha256 + '.bin');
    const bytes = readFileSync(native);
    bytes[bytes.length - 1]! ^= 0xff;
    writeFileSync(native, bytes);
    const changed = await sandbox.run(probe);
    expect(changed.code, changed.all).toBe(0);
    expect(changed.json()).toMatchObject({ result: { state: 'changed', baseRevision: revision } });
    renameSync(native, native + '.retained');
    const missing = await sandbox.run(probe);
    expect(missing.code, missing.all).toBe(0);
    expect(missing.json()).toMatchObject({ result: { state: 'missing', baseRevision: revision } });

    const counterfeit = sandbox.path('wrong source.wav');
    writeFileSync(counterfeit, bytes);
    const badRelink = await sandbox.run([
      'assets',
      'relink',
      assetId,
      counterfeit,
      '--project',
      projectId,
      ...db,
    ]);
    expect(badRelink.code).toBe(1);
    expect(badRelink.json()).toMatchObject({ error: { code: 'ASSET_RELINK_MISMATCH' } });
    expect((await sandbox.run(probe)).json()).toMatchObject({ result: { state: 'missing' } });

    const libraryCatalog = join(sandbox.home, 'joy-media-assets', 'catalog.json');
    expect(existsSync(libraryCatalog)).toBe(true);
    renameSync(libraryCatalog, libraryCatalog + '.retained');

    const renamedSource = sandbox.path('replacement filename.wav');
    writeFileSync(renamedSource, readFileSync(wav));
    const restored = await sandbox.run([
      'assets',
      'relink',
      assetId,
      renamedSource,
      '--project',
      projectId,
      '--expected-revision',
      revision,
      ...db,
    ]);
    expect(restored.code, restored.all).toBe(0);
    expect(restored.json()).toMatchObject({
      result: { kind: 'asset-relinked', assetId, revision, displayName: 'spaced reference.wav' },
    });
    expect((await sandbox.run(probe)).json()).toMatchObject({
      result: { state: 'verified', baseRevision: revision },
    });

    expect(existsSync(libraryCatalog)).toBe(false);

    const other = await sandbox.run([
      'project',
      'create',
      'Other synthetic project',
      '--native',
      ...db,
    ]);
    const otherId = other.json<{ result: { projectId: string } }>().result.projectId;
    const refused = await sandbox.run(['assets', 'inspect', assetId, '--project', otherId, ...db]);
    expect(refused.code, refused.all).toBe(1);
    expect(refused.json()).toMatchObject({ error: { code: 'ASSET_NOT_FOUND' } });
    const reopened = await sandbox.run(['project', 'open', projectId, ...db]);
    expect(reopened.json()).toMatchObject({ result: { revision } });
  });
});
