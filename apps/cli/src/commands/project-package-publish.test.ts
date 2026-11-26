import { createHash } from 'node:crypto';
import fs, {
  existsSync,
  linkSync,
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
import { syncBuiltinESMExports } from 'node:module';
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
  vi.restoreAllMocks();
  syncBuiltinESMExports();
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

const ABANDONED_OWNER_PID = 987654321;

function stagePath(directory: string, sequence: number, pid = ABANDONED_OWNER_PID) {
  const uuid = `00000000-0000-4000-8000-${sequence.toString(16).padStart(12, '0')}`;
  return join(directory, `.joy-package-import-${pid}-${uuid}.partial`);
}

function absentStageOwner(): never {
  throw Object.assign(new Error('The synthetic stage owner has exited.'), { code: 'ESRCH' });
}

function mockStageOwner(probe: () => true = absentStageOwner) {
  const originalKill = process.kill.bind(process);
  return vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
    if (pid === ABANDONED_OWNER_PID && signal === 0) return probe();
    return originalKill(pid, signal);
  });
}

function orderOriginalEntries(directory: string, rank: (name: string) => number) {
  const originalOpendir = fs.opendirSync;
  const visited: string[] = [];
  vi.spyOn(fs, 'opendirSync').mockImplementation((path, options) => {
    const opened = originalOpendir(path, options);
    if (String(path) !== directory) return opened;
    // Only enumeration order is controlled. The reaper must inspect, open,
    // recheck, and unlink the real fixture entries through the native APIs.
    const entries = readdirSync(directory, { withFileTypes: true }).sort(
      (left, right) => rank(left.name) - rank(right.name) || left.name.localeCompare(right.name),
    );
    let index = 0;
    vi.spyOn(opened, 'readSync').mockImplementation(() => {
      const entry = entries[index++] ?? null;
      if (entry !== null) visited.push(entry.name);
      return entry;
    });
    return opened;
  });
  syncBuiltinESMExports();
  return visited;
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

  it('reclaims abandoned stages without changing immutable originals or live stages', () => {
    const isolated = profile();
    const first = media(Buffer.from('first retained original'));
    const second = media(Buffer.from('second retained original'), 'portable-audio-b');
    const directory = join(isolated.root, 'media', 'originals');
    mkdirSync(directory, { recursive: true });
    const original = join(directory, first.asset.sha256 + '.bin');
    writeFileSync(original, first.bytes);
    const linkedStage = stagePath(directory, 1);
    linkSync(original, linkedStage);
    const standaloneStage = stagePath(directory, 2);
    writeFileSync(standaloneStage, second.bytes);
    const liveStage = stagePath(directory, 3, process.pid);
    writeFileSync(liveStage, 'active import');
    const unknownStage = join(directory, '.joy-package-import-unknown.partial');
    writeFileSync(unknownStage, 'unknown owner');
    const stageDirectory = stagePath(directory, 4);
    mkdirSync(stageDirectory);
    const outside = join(isolated.root, 'outside');
    mkdirSync(outside);
    const outsideSentinel = join(outside, 'keep.bin');
    writeFileSync(outsideSentinel, 'outside bytes');
    const stageSymlink = stagePath(directory, 5);
    symlinkSync(outside, stageSymlink, process.platform === 'win32' ? 'junction' : 'dir');
    const before = statSync(original);
    mockStageOwner();

    publishVerifiedPackageMedia(isolated.databasePath, [first, second]);

    expect(existsSync(linkedStage)).toBe(false);
    expect(existsSync(standaloneStage)).toBe(false);
    const after = statSync(original);
    expect({ dev: after.dev, ino: after.ino }).toEqual({ dev: before.dev, ino: before.ino });
    expect(readFileSync(original)).toEqual(first.bytes);
    expect(readFileSync(join(directory, second.asset.sha256 + '.bin'))).toEqual(second.bytes);
    expect(readFileSync(liveStage, 'utf8')).toBe('active import');
    expect(readFileSync(unknownStage, 'utf8')).toBe('unknown owner');
    expect(lstatSync(stageDirectory).isDirectory()).toBe(true);
    expect(lstatSync(stageSymlink).isSymbolicLink()).toBe(true);
    expect(readFileSync(outsideSentinel, 'utf8')).toBe('outside bytes');
    expect(readdirSync(directory).sort()).toEqual(
      [
        basename(original),
        second.asset.sha256 + '.bin',
        basename(liveStage),
        basename(unknownStage),
        basename(stageDirectory),
        basename(stageSymlink),
      ].sort(),
    );
  });

  it('reaches abandoned stages behind more than 256 ordinary originals', () => {
    const isolated = profile();
    const input = media(Buffer.from('new publication after a long preserved prefix'));
    const directory = join(isolated.root, 'media', 'originals');
    mkdirSync(directory, { recursive: true });
    for (let index = 0; index < 300; index += 1) {
      writeFileSync(join(directory, index.toString(16).padStart(64, '0') + '.bin'), 'keep');
    }
    const abandoned = stagePath(directory, 1);
    writeFileSync(abandoned, 'interrupted stage');
    const visited = orderOriginalEntries(directory, (name) => (name.endsWith('.bin') ? 0 : 1));
    mockStageOwner();

    publishVerifiedPackageMedia(isolated.databasePath, [input]);

    expect(existsSync(abandoned)).toBe(false);
    expect(visited.indexOf(basename(abandoned))).toBe(300);
    expect(readdirSync(directory)).toHaveLength(301);
    expect(readFileSync(join(directory, input.asset.sha256 + '.bin'))).toEqual(input.bytes);
  });

  it.each(['EPERM', 'EIO'])('preserves a stage when its owner probe returns %s', (code) => {
    const isolated = profile();
    const input = media(Buffer.from('publication with an uncertain stage owner'));
    const directory = join(isolated.root, 'media', 'originals');
    mkdirSync(directory, { recursive: true });
    const uncertain = stagePath(directory, 1);
    writeFileSync(uncertain, 'preserve uncertain ownership');
    mockStageOwner(() => {
      throw Object.assign(new Error('Synthetic owner probe failure.'), { code });
    });

    publishVerifiedPackageMedia(isolated.databasePath, [input]);

    expect(readFileSync(uncertain, 'utf8')).toBe('preserve uncertain ownership');
    expect(readFileSync(join(directory, input.asset.sha256 + '.bin'))).toEqual(input.bytes);
  });

  it('preserves a stage when its PID becomes live on the final owner probe', () => {
    const isolated = profile();
    const input = media(Buffer.from('publication after PID reuse'));
    const directory = join(isolated.root, 'media', 'originals');
    mkdirSync(directory, { recursive: true });
    const stage = stagePath(directory, 1);
    writeFileSync(stage, 'new live owner');
    let probes = 0;
    mockStageOwner(() => {
      probes += 1;
      if (probes === 1) return absentStageOwner();
      return true;
    });

    publishVerifiedPackageMedia(isolated.databasePath, [input]);

    expect(probes).toBe(2);
    expect(readFileSync(stage, 'utf8')).toBe('new live owner');
    expect(readFileSync(join(directory, input.asset.sha256 + '.bin'))).toEqual(input.bytes);
  });

  it.each(['replace', 'rewrite'])(
    'preserves an abandoned pathname changed by %s during its final owner probe',
    (change) => {
      const isolated = profile();
      const input = media(Buffer.from('publication after stage identity change'));
      const directory = join(isolated.root, 'media', 'originals');
      mkdirSync(directory, { recursive: true });
      const stage = stagePath(directory, 1);
      const detachedStage = stage + '.owned';
      writeFileSync(stage, 'initial-stage');
      let probes = 0;
      mockStageOwner(() => {
        probes += 1;
        if (probes === 2) {
          if (change === 'replace') renameSync(stage, detachedStage);
          writeFileSync(stage, 'changed-stage');
          fs.utimesSync(stage, new Date(), new Date(Date.now() + 2_000));
        }
        return absentStageOwner();
      });

      publishVerifiedPackageMedia(isolated.databasePath, [input]);

      expect(probes).toBe(2);
      expect(readFileSync(stage, 'utf8')).toBe('changed-stage');
      if (change === 'replace') expect(readFileSync(detachedStage, 'utf8')).toBe('initial-stage');
      expect(readFileSync(join(directory, input.asset.sha256 + '.bin'))).toEqual(input.bytes);
    },
  );

  it('fails closed when the database scope changes during an abandoned owner probe', () => {
    const isolated = profile();
    const input = media(Buffer.from('publication with invalidated database authority'));
    const directory = join(isolated.root, 'media', 'originals');
    mkdirSync(directory, { recursive: true });
    const stage = stagePath(directory, 1);
    writeFileSync(stage, 'preserve detached authority');
    let probes = 0;
    mockStageOwner(() => {
      probes += 1;
      if (probes === 2) {
        renameSync(isolated.databasePath, isolated.databasePath + '.detached');
        writeFileSync(isolated.databasePath, 'replacement database');
      }
      return absentStageOwner();
    });

    expect(() => publishVerifiedPackageMedia(isolated.databasePath, [input])).toThrow(
      ProjectPackageOriginalPublishError,
    );

    expect(probes).toBe(2);
    expect(readFileSync(stage, 'utf8')).toBe('preserve detached authority');
    expect(existsSync(join(directory, input.asset.sha256 + '.bin'))).toBe(false);
    expect(readdirSync(directory)).toEqual([basename(stage)]);
  });

  it('bounds successful removals and continues past live owners and failed unlinks', () => {
    const isolated = profile();
    const input = media(Buffer.from('publication with bounded abandoned-stage reclamation'));
    const directory = join(isolated.root, 'media', 'originals');
    mkdirSync(directory, { recursive: true });
    const liveStages = Array.from({ length: 17 }, (_, index) =>
      stagePath(directory, index + 1, process.pid),
    );
    for (const stage of liveStages) writeFileSync(stage, 'live import');
    const blockedStage = stagePath(directory, 1);
    writeFileSync(blockedStage, 'keep inaccessible stage');
    const abandonedStages = Array.from({ length: 19 }, (_, index) =>
      stagePath(directory, index + 10),
    );
    for (const stage of abandonedStages) writeFileSync(stage, '');
    const liveNames = new Set(liveStages.map((stage) => basename(stage)));
    orderOriginalEntries(directory, (name) =>
      name === basename(blockedStage) ? 0 : liveNames.has(name) ? 1 : 2,
    );
    const originalUnlink = fs.unlinkSync;
    vi.spyOn(fs, 'unlinkSync').mockImplementation((path) => {
      if (String(path) === blockedStage) {
        throw Object.assign(new Error('Synthetic sharing violation.'), { code: 'EPERM' });
      }
      originalUnlink(path);
    });
    syncBuiltinESMExports();
    mockStageOwner();

    publishVerifiedPackageMedia(isolated.databasePath, [input]);

    expect(abandonedStages.filter((stage) => existsSync(stage))).toHaveLength(3);
    expect(liveStages.every((stage) => readFileSync(stage, 'utf8') === 'live import')).toBe(true);
    expect(readFileSync(blockedStage, 'utf8')).toBe('keep inaccessible stage');

    publishVerifiedPackageMedia(isolated.databasePath, [input]);

    expect(abandonedStages.some((stage) => existsSync(stage))).toBe(false);
    expect(liveStages.every((stage) => readFileSync(stage, 'utf8') === 'live import')).toBe(true);
    expect(readFileSync(blockedStage, 'utf8')).toBe('keep inaccessible stage');
    expect(readFileSync(join(directory, input.asset.sha256 + '.bin'))).toEqual(input.bytes);
  });

  it('preserves unrecognized staging names without probing their claimed owners', () => {
    const isolated = profile();
    const input = media(Buffer.from('publication with unrecognized stage names'));
    const directory = join(isolated.root, 'media', 'originals');
    mkdirSync(directory, { recursive: true });
    const validName = basename(stagePath(directory, 1));
    const names = [
      validName + '.extra',
      validName.replace('.partial', '.bin'),
      validName.replace('-4000-', '-1000-'),
      validName.replace('-8000-', '-7000-'),
      validName.replace(String(ABANDONED_OWNER_PID), '0'),
      validName.replace(String(ABANDONED_OWNER_PID), '-1'),
      validName.replace(String(ABANDONED_OWNER_PID), '0987654321'),
      validName.replace(String(ABANDONED_OWNER_PID), '9007199254740992'),
      validName.replace('00000000-0000-', 'AAAAAAAA-0000-'),
    ];
    for (const name of names) writeFileSync(join(directory, name), 'unknown file');
    const ownerProbe = mockStageOwner();

    publishVerifiedPackageMedia(isolated.databasePath, [input]);

    expect(ownerProbe).not.toHaveBeenCalled();
    for (const name of names)
      expect(readFileSync(join(directory, name), 'utf8')).toBe('unknown file');
    expect(readFileSync(join(directory, input.asset.sha256 + '.bin'))).toEqual(input.bytes);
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
