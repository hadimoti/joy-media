import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  lstatSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { AssetRecordV1 } from '@joy-media/project-schema';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  publishVerifiedPackageMedia,
  ProjectPackageOriginalPublishError,
} from './project-package-publish.js';

const profiles: string[] = [];
afterEach(() => {
  for (const profile of profiles.splice(0)) rmSync(profile, { recursive: true, force: true });
});

function profile() {
  const root = mkdtempSync(join(tmpdir(), 'joy-package-publish-'));
  profiles.push(root);
  const databasePath = join(root, 'joy-media.sqlite3');
  writeFileSync(databasePath, 'sqlite fixture');
  return { root, databasePath };
}

function media(bytes: Buffer, id = 'portable-audio-a') {
  const asset: AssetRecordV1 = {
    id,
    kind: 'audio',
    displayName: `${id}.wav`,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    bytes: bytes.byteLength,
  };
  return { asset, bytes };
}

describe('immutable package original publisher', () => {
  it('does not create a managed media directory when there are no embedded originals', () => {
    const isolated = profile();

    expect(publishVerifiedPackageMedia(isolated.databasePath, [])).toMatchObject({
      kind: 'project-package-originals-published',
      assetIds: [],
      uniqueOriginals: 0,
    });
    expect(existsSync(join(isolated.root, 'media'))).toBe(false);
  });

  it('stages, fsyncs, verifies, and publishes one shared digest for multiple asset IDs', () => {
    const isolated = profile();
    const bytes = Buffer.from('verified portable media');
    const first = media(bytes, 'portable-audio-a');
    const second = { ...first, asset: { ...first.asset, id: 'portable-audio-b' } };

    const result = publishVerifiedPackageMedia(isolated.databasePath, [first, second]);

    const original = join(isolated.root, 'media', 'originals', `${first.asset.sha256}.bin`);
    expect(result).toMatchObject({
      kind: 'project-package-originals-published',
      assetIds: ['portable-audio-a', 'portable-audio-b'],
      uniqueOriginals: 1,
    });
    expect(existsSync(original)).toBe(true);
    expect(readFileSync(original)).toEqual(bytes);
    expect(readdirSync(dirname(original))).toEqual([`${first.asset.sha256}.bin`]);
  });

  it('reuses a previously published immutable original without replacing it', () => {
    const isolated = profile();
    const bytes = Buffer.from('already published media');
    const input = media(bytes);
    const directory = join(isolated.root, 'media', 'originals');
    mkdirSync(directory, { recursive: true });
    const original = join(directory, `${input.asset.sha256}.bin`);
    writeFileSync(original, bytes);
    const before = statSync(original);

    publishVerifiedPackageMedia(isolated.databasePath, [input]);

    const after = statSync(original);
    expect({ dev: after.dev, ino: after.ino }).toEqual({ dev: before.dev, ino: before.ino });
    expect(readdirSync(directory)).toEqual([`${input.asset.sha256}.bin`]);
  });

  it('refuses to overwrite a changed file already at the content-addressed target', () => {
    const isolated = profile();
    const bytes = Buffer.from('expected media bytes');
    const input = media(bytes);
    const directory = join(isolated.root, 'media', 'originals');
    mkdirSync(directory, { recursive: true });
    const original = join(directory, `${input.asset.sha256}.bin`);
    const corrupt = Buffer.from('changed media bytes!');
    expect(corrupt.byteLength).toBe(bytes.byteLength);
    writeFileSync(original, corrupt);

    expect(() => publishVerifiedPackageMedia(isolated.databasePath, [input])).toThrow(
      ProjectPackageOriginalPublishError,
    );
    expect(readFileSync(original)).toEqual(corrupt);
    expect(readdirSync(directory)).toEqual([`${input.asset.sha256}.bin`]);
  });

  it('refuses a redirected media directory before creating anything outside the database folder', () => {
    const isolated = profile();
    const input = media(Buffer.from('redirected media'));
    const outside = join(isolated.root, 'outside');
    mkdirSync(outside);
    symlinkSync(
      outside,
      join(isolated.root, 'media'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );

    expect(() => publishVerifiedPackageMedia(isolated.databasePath, [input])).toThrow(
      ProjectPackageOriginalPublishError,
    );
    expect(existsSync(join(outside, 'originals'))).toBe(false);
  });

  it('refuses an originals parent invalidated after staging without publishing outside it', () => {
    const isolated = profile();
    const input = media(Buffer.from('parent invalidation fixture'));
    const originals = join(isolated.root, 'media', 'originals');
    const detachedOriginals = join(isolated.root, 'detached-originals');
    const outside = join(isolated.root, 'outside');
    mkdirSync(outside);
    let detachedStage: string | undefined;

    expect(() =>
      publishVerifiedPackageMedia(isolated.databasePath, [input], {
        beforePublish(stagePath) {
          detachedStage = join(detachedOriginals, basename(stagePath));
          renameSync(originals, detachedOriginals);
          symlinkSync(outside, originals, process.platform === 'win32' ? 'junction' : 'dir');
        },
      }),
    ).toThrow(ProjectPackageOriginalPublishError);
    expect(existsSync(join(outside, `${input.asset.sha256}.bin`))).toBe(false);
    expect(detachedStage).toBeDefined();
    expect(existsSync(detachedStage!)).toBe(true);
  });

  it('refuses a replaced full database path before linking media', () => {
    const isolated = profile();
    const input = media(Buffer.from('database authority fixture'));
    const detachedDatabasePath = `${isolated.databasePath}.detached`;

    expect(() =>
      publishVerifiedPackageMedia(isolated.databasePath, [input], {
        beforePublish() {
          renameSync(isolated.databasePath, detachedDatabasePath);
          writeFileSync(isolated.databasePath, 'replacement database');
        },
      }),
    ).toThrow(ProjectPackageOriginalPublishError);
    expect(existsSync(join(isolated.root, 'media', 'originals', `${input.asset.sha256}.bin`))).toBe(
      false,
    );
  });

  it('refuses a detached owned stage and never deletes the replacement pathname', () => {
    const isolated = profile();
    const bytes = Buffer.from('owned stage identity fixture');
    const input = media(bytes);
    let detachedStage: string | undefined;

    expect(() =>
      publishVerifiedPackageMedia(isolated.databasePath, [input], {
        beforePublish(stagePath) {
          detachedStage = `${stagePath}.owned`;
          renameSync(stagePath, detachedStage);
          writeFileSync(stagePath, Buffer.alloc(bytes.byteLength, 0x58));
        },
      }),
    ).toThrow(ProjectPackageOriginalPublishError);
    expect(existsSync(join(isolated.root, 'media', 'originals', `${input.asset.sha256}.bin`))).toBe(
      false,
    );
    expect(detachedStage).toBeDefined();
    expect(existsSync(detachedStage!)).toBe(true);
    expect(lstatSync(detachedStage!).isFile()).toBe(true);
  });

  it('rejects unverified input before creating managed originals or staging files', () => {
    const isolated = profile();
    const input = media(Buffer.from('valid media bytes'));
    const changed = { ...input, bytes: Buffer.from('substituted bytes') };

    expect(() => publishVerifiedPackageMedia(isolated.databasePath, [changed])).toThrow(
      ProjectPackageOriginalPublishError,
    );
    expect(existsSync(join(isolated.root, 'media'))).toBe(false);
  });

  it('removes its same-directory stage and leaves no final original after an fsync fault', () => {
    const isolated = profile();
    const bytes = Buffer.from('fsync failure media');
    const input = media(bytes);
    const originals = join(isolated.root, 'media', 'originals');
    expect(() =>
      publishVerifiedPackageMedia(isolated.databasePath, [input], {
        syncFile() {
          throw new Error('injected fsync fault');
        },
      }),
    ).toThrow(ProjectPackageOriginalPublishError);
    expect(readdirSync(originals)).toEqual([]);
  });

  it('does not write payload bytes when stage ownership acquisition fails', () => {
    const isolated = profile();
    const input = media(Buffer.from('acquisition guard bytes'));
    const outside = join(isolated.root, 'outside');
    mkdirSync(outside);
    const sentinel = join(outside, 'keep.bin');
    writeFileSync(sentinel, 'outside remains untouched');
    const originals = join(isolated.root, 'media', 'originals');
    const stageOwnershipCheck = vi.fn(() => false);
    const writeStage = vi.fn();

    expect(() =>
      publishVerifiedPackageMedia(isolated.databasePath, [input], {
        stageOwnershipCheck,
        writeStage,
      }),
    ).toThrow(ProjectPackageOriginalPublishError);

    expect(stageOwnershipCheck).toHaveBeenCalledTimes(1);
    expect(writeStage).not.toHaveBeenCalled();
    expect(readdirSync(originals)).toEqual([]);
    expect(readFileSync(sentinel, 'utf8')).toBe('outside remains untouched');
  });
});
