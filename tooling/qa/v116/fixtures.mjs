import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '../../..');
const checkedIn = {
  'numbered-cfr.mp4': 'live-director-generated/cfr-numbered.mp4',
  'numbered-vfr.mp4': 'live-director-generated/vfr-numbered.mp4',
  'long-sequence.mp4': 'live-director-generated/long-sequence.mp4',
  'same-name-a/Shot.mp4': 'live-director-generated/cfr-numbered.mp4',
  'same-name-b/Shot.mp4': 'live-director-generated/vfr-numbered.mp4',
  'picture.png': 'media/image.png',
  'captions-en.srt': 'media/captions-en.srt',
  'captions-fa.vtt': 'media/captions-fa.vtt',
  'attachment.md': 'media/joycode-attachment.md',
};

export function fileHash(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

export function stereoImpulses() {
  const hz = 48_000;
  const bytes = Buffer.alloc(44 + 2 * hz * 4);
  bytes.write('RIFF', 0);
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(2, 22);
  bytes.writeUInt32LE(hz, 24);
  bytes.writeUInt32LE(hz * 4, 28);
  bytes.writeUInt16LE(4, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36);
  bytes.writeUInt32LE(bytes.length - 44, 40);
  bytes.writeInt16LE(32_767, 44 + 12_000 * 4);
  bytes.writeInt16LE(-32_768, 44 + 60_000 * 4 + 2);
  return bytes;
}

export function seedMedia(directory) {
  mkdirSync(directory);
  const files = Object.entries(checkedIn).map(([name, path]) => {
    const source = join(root, 'packages/test-fixtures', path);
    const target = join(directory, name);
    mkdirSync(resolve(target, '..'), { recursive: true });
    const sha256 = fileHash(source);
    copyFileSync(source, target);
    if (fileHash(target) !== sha256) throw new Error(`Fixture copy mismatch: ${name}`);
    return { name, source: path, sha256 };
  });
  const name = 'stereo-impulses.wav';
  writeFileSync(join(directory, name), stereoImpulses());
  files.push({ name, source: 'generated-48kHz-PCM', sha256: fileHash(join(directory, name)) });
  writeFileSync(join(directory, 'media-manifest.json'), JSON.stringify(files, null, 2) + '\n');
  return files;
}
