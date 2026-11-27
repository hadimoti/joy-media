import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  mkdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createSpeechWorkspace } from './speech-files.js';

const python = process.env.JOY_MEDIA_TEST_PYTHON ?? '/usr/bin/python3';
const enabled = process.platform === 'linux' && existsSync(python);
const bytes = Buffer.from('verified synthetic speech');
const hash = createHash('sha256').update(bytes).digest('hex');

describe.skipIf(!enabled)('Linux anonymous speech publication', () => {
  it('publishes without a named stage and supports Persian output names', () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-linux-speech-'));
    try {
      const workspace = createSpeechWorkspace(join(root, 'صدای‌من.wav'), python);
      workspace.publish(bytes, hash, undefined, () =>
        expect(readdirSync(workspace.directory)).toEqual([]),
      );
      expect(readFileSync(workspace.output)).toEqual(bytes);
      workspace.dispose();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('preserves a competing output created at the commit boundary', () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-linux-speech-'));
    try {
      const output = join(root, 'voice.wav');
      const workspace = createSpeechWorkspace(output, python);
      expect(() =>
        workspace.publish(bytes, hash, undefined, () => writeFileSync(output, 'competitor')),
      ).toThrowError(expect.objectContaining({ code: 'OUTPUT_EXISTS' }));
      expect(readFileSync(output, 'utf8')).toBe('competitor');
      workspace.dispose();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('uses the held parent when its pathname is replaced at the commit boundary', () => {
    const root = mkdtempSync(join(tmpdir(), 'joy-linux-speech-'));
    try {
      const parent = join(root, 'parent');
      mkdirSync(parent);
      const workspace = createSpeechWorkspace(join(parent, 'voice.wav'), python);
      expect(() =>
        workspace.publish(bytes, hash, undefined, () => {
          renameSync(parent, join(root, 'moved'));
          mkdirSync(parent);
          writeFileSync(join(parent, 'foreign'), 'safe');
        }),
      ).toThrowError(expect.objectContaining({ code: 'OUTPUT_UNVERIFIED' }));
      expect(readFileSync(join(parent, 'foreign'), 'utf8')).toBe('safe');
      expect(existsSync(join(parent, 'voice.wav'))).toBe(false);
      expect(readFileSync(join(root, 'moved', 'voice.wav'))).toEqual(bytes);
      workspace.dispose();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
