import { createHash } from 'node:crypto';
import { link, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { NativeExportDestinationUnverified, publishVerifiedMp4 } from './native-verified-export.js';

const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
});

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'joy-verified-save-'));
  directories.push(directory);
  const bytes = Buffer.from('verified MP4 fixture');
  const path = join(directory, 'verified.mp4');
  await writeFile(path, bytes);
  return {
    directory,
    bytes,
    source: { path, sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length },
  };
}

it.skipIf(process.platform !== 'win32')(
  'uses a literal atomic no-replace Windows move when linking is unsupported',
  async () => {
    const { directory, bytes, source } = await fixture();
    const target = join(directory, "literal ' ` $(no-command).mp4");
    const unavailable = async () => {
      throw Object.assign(new Error('unsupported link'), { code: 'ENOTSUP' });
    };
    await publishVerifiedMp4(source, target, unavailable);
    expect(await readFile(target)).toEqual(bytes);
    const prior = Buffer.from('existing destination');
    await writeFile(target, prior);
    await expect(publishVerifiedMp4(source, target, unavailable)).rejects.toMatchObject({
      code: 'EEXIST',
    });
    expect(await readFile(target)).toEqual(prior);
    expect((await readdir(directory)).filter((entry) => entry.endsWith('.part'))).toEqual([]);
  },
);

it('flags named output retained after post-publication verification fails', async () => {
  const { directory, bytes, source } = await fixture();
  const target = join(directory, 'chosen.mp4');
  const changed = Buffer.from(bytes);
  changed[0] = changed[0]! ^ 0xff;
  const interfere: typeof link = async (stage, path) => {
    await link(stage, path);
    await writeFile(path, changed);
  };
  await expect(publishVerifiedMp4(source, target, interfere)).rejects.toBeInstanceOf(
    NativeExportDestinationUnverified,
  );
  expect(await readFile(target)).toEqual(changed);
  expect((await readdir(directory)).filter((entry) => entry.endsWith('.part'))).toEqual([]);
});

it('prefers last export directory or active .joyproj parent folder over Downloads for Export MP4 (BUG-QA-12a)', async () => {
  const { directory } = await fixture();
  const projectParent = join(directory, 'joy-projects');
  const projectFolder = join(projectParent, 'hadii-p1.joyproj');
  const customExportDir = join(directory, 'exports');
  const { mkdir } = await import('node:fs/promises');
  await mkdir(projectFolder, { recursive: true });
  await mkdir(customExportDir, { recursive: true });

  const mod = (await import('./native-verified-export.js')) as Record<string, unknown>;
  const resolveDir = mod.resolveDefaultExportDirectory as
    | ((input: {
        readonly lastExportDirectory?: string | undefined;
        readonly activeProjectFolderRoot?: string | undefined;
        readonly configuredProjectsRoot?: string | undefined;
        readonly downloadsDirectory: string;
      }) => string)
    | undefined;
  expect(typeof resolveDir).toBe('function');

  expect(
    resolveDir!({
      lastExportDirectory: customExportDir,
      activeProjectFolderRoot: projectFolder,
      configuredProjectsRoot: directory,
      downloadsDirectory: 'C:\\Downloads',
    }),
  ).toBe(customExportDir);

  expect(
    resolveDir!({
      activeProjectFolderRoot: projectFolder,
      configuredProjectsRoot: directory,
      downloadsDirectory: 'C:\\Downloads',
    }),
  ).toBe(projectParent);

  expect(
    resolveDir!({
      downloadsDirectory: 'C:\\Downloads',
    }),
  ).toBe('C:\\Downloads');
});

it('falls back to no-clobber atomic rename on POSIX when hardlink fails with EXDEV', async () => {
  const originalPlatform = process.platform;
  Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
  try {
    const { directory, bytes, source } = await fixture();
    const target = join(directory, 'cross-device.mp4');
    const exdev = async () => {
      throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' });
    };
    await publishVerifiedMp4(source, target, exdev);
    expect(await readFile(target)).toEqual(bytes);
    expect((await readdir(directory)).filter((entry) => entry.endsWith('.part'))).toEqual([]);

    const prior = Buffer.from('existing destination');
    await writeFile(target, prior);
    await expect(publishVerifiedMp4(source, target, exdev)).rejects.toMatchObject({
      code: 'EEXIST',
    });
    expect(await readFile(target)).toEqual(prior);
    expect((await readdir(directory)).filter((entry) => entry.endsWith('.part'))).toEqual([]);
  } finally {
    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
  }
});
