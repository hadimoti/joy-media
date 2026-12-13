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
