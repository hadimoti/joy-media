import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { unzipSync } from 'fflate';
import { afterEach, describe, expect, it } from 'vitest';
import { createPngSequenceZip } from './png-sequence.js';

const directories: string[] = [];

function chunk(type: string, data: Buffer): Buffer {
  const name = Buffer.from(type, 'ascii');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([name, data])) >>> 0);
  return Buffer.concat([length, name, data, crc]);
}

function rgbaPng(alpha: number): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(1, 0);
  header.writeUInt32BE(1, 4);
  header[8] = 8;
  header[9] = 6;
  const pixels = deflateSync(Buffer.from([0, 20, 40, 60, alpha]));
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', pixels),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

async function scratch() {
  const directory = await mkdtemp(join(tmpdir(), 'joy-png-sequence-test-'));
  directories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe('saved-project PNG sequence ZIP', () => {
  it('stores the validated original RGBA PNG bytes in deterministic frame order', async () => {
    const directory = await scratch();
    const source = join(directory, 'frames.pngstream');
    const output = join(directory, 'frames.zip');
    const first = rgbaPng(128);
    const second = rgbaPng(0);
    await writeFile(source, Buffer.concat([first, second]), { flag: 'wx' });

    const result = await createPngSequenceZip(source, output, {
      width: 1,
      height: 1,
      frameCount: 2,
    });
    const contents = unzipSync(await readFile(output));

    expect(result).toMatchObject({
      width: 1,
      height: 1,
      frameCount: 2,
      sourceBytes: first.length + second.length,
      entries: ['frame-000001.png', 'frame-000002.png'],
    });
    expect(Buffer.from(contents['frame-000001.png']!)).toEqual(first);
    expect(Buffer.from(contents['frame-000002.png']!)).toEqual(second);
  });

  it('refuses a stream whose PNG count differs from the saved render plan', async () => {
    const directory = await scratch();
    const source = join(directory, 'frames.pngstream');
    const output = join(directory, 'frames.zip');
    await writeFile(source, rgbaPng(255), { flag: 'wx' });

    await expect(
      createPngSequenceZip(source, output, { width: 1, height: 1, frameCount: 2 }),
    ).rejects.toThrow(/frame count/u);
  });
});
