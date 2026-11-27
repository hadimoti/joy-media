import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_SPEECH_SOURCE_BYTES,
  assertSpeechSourceUnchanged,
  createSpeechWorkspace as createWorkspace,
  readSpeechTextFile,
  retainSpeechSource,
} from './speech-files.js';

vi.mock('node:fs', async (importOriginal) => ({ ...(await importOriginal<typeof fs>()) }));

let root = '';
beforeEach(() => {
  root = fs.mkdtempSync(join(tmpdir(), 'joy-speech-files-'));
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const createSpeechWorkspace = (output: string) =>
  createWorkspace(
    output,
    process.platform === 'linux'
      ? (process.env.JOY_MEDIA_TEST_PYTHON ?? '/usr/bin/python3')
      : undefined,
  );
function source(bytes = Buffer.from('verified original')) {
  const path = join(root, 'original.bin');
  fs.writeFileSync(path, bytes);
  return { path, bytes: bytes.byteLength, sha256: digest(bytes) };
}

describe('speech script files', () => {
  it('checks the original after output staging and before publication', () => {
    const original = source();
    const workspace = createSpeechWorkspace(join(root, 'voice.wav'));
    const savedSync = fs.fsyncSync;
    vi.spyOn(fs, 'fsyncSync').mockImplementation((fd) => {
      savedSync(fd);
      fs.writeFileSync(original.path, Buffer.alloc(original.bytes, 65));
    });
    const output = Buffer.from('voice');
    expect(() =>
      workspace.publish(output, digest(output), undefined, () =>
        assertSpeechSourceUnchanged(original),
      ),
    ).toThrowError(expect.objectContaining({ code: 'SOURCE_CHANGED' }));
    expect(fs.existsSync(workspace.output)).toBe(false);
    workspace.dispose();
  });

  it('preserves Persian ZWNJ and line breaks through strict UTF-8 decoding', () => {
    const text = '\u0645\u06cc\u200c\u0631\u0648\u0645\nSecond line.';
    const file = join(root, 'script.txt');
    fs.writeFileSync(file, text);
    expect(readSpeechTextFile(file, Buffer.byteLength(text))).toBe(text);
  });

  it('rejects an oversized script and malformed UTF-8 without returning replacement text', () => {
    const file = join(root, 'script.txt');
    fs.writeFileSync(file, '12345');
    expect(() => readSpeechTextFile(file, 4)).toThrowError(
      expect.objectContaining({ code: 'SOURCE_UNAVAILABLE' }),
    );
    fs.writeFileSync(file, Buffer.from([0xc3, 0x28]));
    expect(() => readSpeechTextFile(file, 4)).toThrowError(
      expect.objectContaining({ code: 'SOURCE_UNAVAILABLE' }),
    );
  });

  it('rejects directories, missing files and redirected source ancestors', () => {
    expect(() => readSpeechTextFile(root, 16)).toThrowError(
      expect.objectContaining({ code: 'SOURCE_UNAVAILABLE' }),
    );
    expect(() => readSpeechTextFile(join(root, 'missing'), 16)).toThrowError(
      expect.objectContaining({ code: 'SOURCE_UNAVAILABLE' }),
    );
    const actual = join(root, 'actual');
    const linked = join(root, 'redirect');
    fs.mkdirSync(actual);
    fs.writeFileSync(join(actual, 'script.txt'), 'untouched');
    fs.symlinkSync(actual, linked, process.platform === 'win32' ? 'junction' : 'dir');
    expect(() => readSpeechTextFile(join(linked, 'script.txt'), 16)).toThrowError(
      expect.objectContaining({ code: 'SOURCE_UNAVAILABLE' }),
    );
    expect(fs.readFileSync(join(actual, 'script.txt'), 'utf8')).toBe('untouched');
  });

  it('rejects a script changed while its opened descriptor is read', () => {
    const file = join(root, 'script.txt');
    fs.writeFileSync(file, 'original');
    const originalRead = fs.readSync;
    let changed = false;
    vi.spyOn(fs, 'readSync').mockImplementation((...args: Parameters<typeof fs.readSync>) => {
      const result = originalRead(...args);
      if (!changed) {
        changed = true;
        fs.writeFileSync(file, 'modified-and-longer');
      }
      return result;
    });
    expect(() => readSpeechTextFile(file, 32)).toThrowError(
      expect.objectContaining({ code: 'SOURCE_CHANGED' }),
    );
    expect(changed).toBe(true);
    expect(fs.readFileSync(file, 'utf8')).toBe('modified-and-longer');
  });
});

describe('held speech source snapshot', () => {
  it.skipIf(process.platform !== 'win32')(
    'closes a held original without deleting either the original or a replacement',
    async () => {
      const original = source();
      const work = join(root, 'held-source');
      fs.mkdirSync(work);
      const held = await retainSpeechSource(original, work);
      const snapshot = Buffer.alloc(original.bytes);
      expect(fs.readSync(held.fd, snapshot, 0, snapshot.length, 0)).toBe(snapshot.length);
      expect(snapshot).toEqual(fs.readFileSync(original.path));
      expect(fs.fstatSync(held.fd, { bigint: true }).ino).toBe(
        fs.statSync(original.path, { bigint: true }).ino,
      );
      const moved = join(work, 'moved-original');
      fs.renameSync(original.path, moved);
      fs.writeFileSync(original.path, 'foreign replacement');
      await held.close();
      expect(fs.readFileSync(moved)).toEqual(snapshot);
      expect(fs.readFileSync(original.path, 'utf8')).toBe('foreign replacement');
    },
  );
});

describe('speech output allocation', () => {
  it('does not create or recursively clean a nested workspace in the output directory', () => {
    const workspace = createSpeechWorkspace(join(root, 'voice.wav'));
    expect(fs.readdirSync(root)).toEqual([]);
    fs.writeFileSync(join(root, 'foreign.txt'), 'preserve');
    workspace.dispose();
    expect(fs.readFileSync(join(root, 'foreign.txt'), 'utf8')).toBe('preserve');
  });
});

describe('speech output workspace', () => {
  it.skipIf(process.platform !== 'win32')(
    'deletes the opened stage by handle and preserves a replacement at close',
    () => {
      const workspace = createSpeechWorkspace(join(root, 'voice.wav'));
      let stage = '';
      const moved = join(workspace.directory, 'owned-stage-moved');
      const close = fs.closeSync;
      let swapped = false;
      vi.spyOn(fs, 'closeSync').mockImplementation((fd) => {
        const name = fs
          .readdirSync(workspace.directory)
          .find((item) => item.startsWith('.joy-speech-publication-'));
        if (!swapped && name !== undefined) {
          stage = join(workspace.directory, name);
          swapped = true;
          fs.renameSync(stage, moved);
          fs.writeFileSync(stage, 'foreign replacement');
        }
        return close(fd);
      });
      const bytes = Buffer.from('voice');
      workspace.publish(bytes, digest(bytes));
      expect(swapped).toBe(true);
      expect(fs.readFileSync(stage, 'utf8')).toBe('foreign replacement');
      expect(fs.existsSync(moved)).toBe(false);
      expect(fs.readFileSync(workspace.output)).toEqual(bytes);
    },
  );

  it('never unlinks a replacement of its private publication stage', () => {
    const workspace = createSpeechWorkspace(join(root, 'voice.wav'));
    const stage = join(workspace.directory, 'publication.bin');
    const displaced = join(workspace.directory, 'owned-stage-moved');
    const unlink = fs.unlinkSync;
    let swapped = false;
    vi.spyOn(fs, 'unlinkSync').mockImplementation((path) => {
      if (String(path) === stage && !swapped) {
        swapped = true;
        fs.renameSync(stage, displaced);
        fs.writeFileSync(stage, 'foreign replacement');
      }
      return unlink(path);
    });
    const bytes = Buffer.from('voice');
    workspace.publish(bytes, digest(bytes));
    if (swapped) expect(fs.readFileSync(stage, 'utf8')).toBe('foreign replacement');
    else expect(fs.existsSync(stage)).toBe(false);
    expect(fs.readFileSync(workspace.output)).toEqual(bytes);
  });

  it.skipIf(process.platform === 'linux')(
    'preserves an uncertain destination instead of unlinking it after a link error',
    () => {
      const workspace = createSpeechWorkspace(join(root, 'voice.wav'));
      const realLink = fs.linkSync;
      vi.spyOn(fs, 'linkSync').mockImplementation((source, target) => {
        realLink(source, target);
        throw new Error('failure after the link was installed');
      });
      const bytes = Buffer.from('candidate output');
      expect(() => workspace.publish(bytes, digest(bytes))).toThrowError(
        expect.objectContaining({ code: 'OUTPUT_UNVERIFIED' }),
      );
      expect(fs.readFileSync(workspace.output)).toEqual(bytes);
      workspace.dispose();
    },
  );

  it.skipIf(process.platform === 'linux')(
    'does not report success when the stage inode is replaced at the link boundary',
    () => {
      const workspace = createSpeechWorkspace(join(root, 'voice.wav'));
      const originalLink = fs.linkSync;
      const foreign = Buffer.from('foreign bytes');
      let replaced = '';
      vi.spyOn(fs, 'linkSync').mockImplementation((sourcePath, outputPath) => {
        replaced = String(sourcePath);
        fs.renameSync(sourcePath, String(sourcePath) + '.verified');
        fs.writeFileSync(sourcePath, foreign);
        originalLink(sourcePath, outputPath);
      });
      const bytes = Buffer.from('verified bytes');
      expect(() => workspace.publish(bytes, digest(bytes))).toThrowError(
        expect.objectContaining({ code: 'OUTPUT_UNVERIFIED' }),
      );
      workspace.dispose();
      expect(fs.readFileSync(workspace.output)).toEqual(foreign);
      expect(fs.readFileSync(replaced)).toEqual(foreign);
    },
  );

  it.skipIf(process.platform === 'win32' || process.platform === 'linux')(
    'does not report success when the parent is replaced at the link boundary',
    () => {
      const parent = join(root, 'parent');
      fs.mkdirSync(parent);
      const workspace = createSpeechWorkspace(join(parent, 'voice.wav'));
      const originalLink = fs.linkSync;
      vi.spyOn(fs, 'linkSync').mockImplementation((sourcePath, outputPath) => {
        fs.renameSync(parent, join(root, 'old-parent'));
        fs.mkdirSync(workspace.directory, { recursive: true });
        fs.writeFileSync(sourcePath, 'unverified parent');
        fs.writeFileSync(join(parent, 'foreign.txt'), 'preserve');
        originalLink(sourcePath, outputPath);
      });
      const bytes = Buffer.from('verified bytes');
      expect(() => workspace.publish(bytes, digest(bytes))).toThrowError(
        expect.objectContaining({ code: 'OUTPUT_UNVERIFIED' }),
      );
      workspace.dispose();
      expect(fs.readFileSync(workspace.output, 'utf8')).toBe('unverified parent');
      expect(fs.readFileSync(join(parent, 'foreign.txt'), 'utf8')).toBe('preserve');
    },
  );

  it.skipIf(process.platform === 'linux')(
    'preserves a foreign destination replacement during post-link verification',
    () => {
      const workspace = createSpeechWorkspace(join(root, 'voice.wav'));
      const originalLink = fs.linkSync;
      vi.spyOn(fs, 'linkSync').mockImplementation((sourcePath, outputPath) => {
        originalLink(sourcePath, outputPath);
        fs.unlinkSync(outputPath);
        fs.writeFileSync(outputPath, 'replacement output');
      });
      const bytes = Buffer.from('verified bytes');
      expect(() => workspace.publish(bytes, digest(bytes))).toThrowError(
        expect.objectContaining({ code: 'OUTPUT_UNVERIFIED' }),
      );
      workspace.dispose();
      expect(fs.readFileSync(workspace.output, 'utf8')).toBe('replacement output');
    },
  );

  it.skipIf(process.platform === 'linux')(
    'preserves an unverified linked output when post-link bytes fail verification',
    () => {
      const workspace = createSpeechWorkspace(join(root, 'voice.wav'));
      const originalLink = fs.linkSync;
      vi.spyOn(fs, 'linkSync').mockImplementation((sourcePath, outputPath) => {
        originalLink(sourcePath, outputPath);
        fs.writeFileSync(outputPath, 'corrupted own inode');
      });
      const bytes = Buffer.from('verified bytes');
      expect(() => workspace.publish(bytes, digest(bytes))).toThrowError(
        expect.objectContaining({ code: 'OUTPUT_UNVERIFIED' }),
      );
      expect(fs.readFileSync(workspace.output, 'utf8')).toBe('corrupted own inode');
      workspace.dispose();
      expect(fs.existsSync(workspace.directory)).toBe(true);
    },
  );

  it('leaves unrelated redirections and their targets untouched during cleanup', () => {
    const workspace = createSpeechWorkspace(join(root, 'voice.wav'));
    const other = join(root, 'unrelated');
    fs.mkdirSync(other);
    fs.writeFileSync(join(other, 'sentinel'), 'preserve');
    fs.symlinkSync(
      other,
      join(workspace.directory, 'redirect'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    workspace.dispose();
    expect(fs.existsSync(join(workspace.directory, 'redirect'))).toBe(true);
    expect(fs.readFileSync(join(other, 'sentinel'), 'utf8')).toBe('preserve');
  });

  it('honors cancellation at the final publication fence', () => {
    const workspace = createSpeechWorkspace(join(root, 'voice.wav'));
    const controller = new AbortController();
    const originalSync = fs.fsyncSync;
    vi.spyOn(fs, 'fsyncSync').mockImplementation((fd) => {
      originalSync(fd);
      controller.abort();
    });
    const bytes = Buffer.from('voice');
    expect(() => workspace.publish(bytes, digest(bytes), controller.signal)).toThrowError(
      expect.objectContaining({ code: 'CANCELED' }),
    );
    expect(fs.existsSync(workspace.output)).toBe(false);
    expect(fs.readdirSync(workspace.directory)).toEqual([]);
    workspace.dispose();
  });

  it.skipIf(process.platform === 'linux')(
    'preserves a competitor winning the actual exclusive-link boundary',
    () => {
      const workspace = createSpeechWorkspace(join(root, 'voice.wav'));
      const originalLink = fs.linkSync;
      vi.spyOn(fs, 'linkSync').mockImplementation((source, destination) => {
        fs.writeFileSync(destination, 'competing output');
        originalLink(source, destination);
      });
      const bytes = Buffer.from('voice');
      expect(() => workspace.publish(bytes, digest(bytes))).toThrowError(
        expect.objectContaining({ code: 'OUTPUT_EXISTS' }),
      );
      workspace.dispose();
      expect(fs.readFileSync(workspace.output, 'utf8')).toBe('competing output');
    },
  );

  it.skipIf(process.platform === 'linux')(
    'keeps a committed output when cancellation arrives after the link',
    () => {
      const workspace = createSpeechWorkspace(join(root, 'voice.wav'));
      const controller = new AbortController();
      const originalLink = fs.linkSync;
      vi.spyOn(fs, 'linkSync').mockImplementation((source, destination) => {
        originalLink(source, destination);
        controller.abort();
      });
      const bytes = Buffer.from('voice');
      workspace.publish(bytes, digest(bytes), controller.signal);
      workspace.dispose();
      expect(controller.signal.aborted).toBe(true);
      expect(fs.readFileSync(workspace.output)).toEqual(bytes);
    },
  );

  it('publishes exact bytes once and leaves its output directory intact', () => {
    const output = join(root, 'new voice.wav');
    const bytes = Buffer.from('verified derivative bytes');
    const workspace = createSpeechWorkspace(output);
    fs.writeFileSync(join(root, 'sentinel'), 'preserve');
    expect(fs.existsSync(output)).toBe(false);
    workspace.publish(bytes, digest(bytes));
    expect(fs.readFileSync(output)).toEqual(bytes);
    expect(() => workspace.publish(bytes, digest(bytes))).toThrowError(
      expect.objectContaining({ code: 'OUTPUT_EXISTS' }),
    );
    workspace.dispose();
    workspace.dispose();
    expect(fs.existsSync(workspace.directory)).toBe(true);
    expect(fs.readFileSync(output)).toEqual(bytes);
    expect(fs.readFileSync(join(root, 'sentinel'), 'utf8')).toBe('preserve');
  });

  it('refuses an existing output before creating a workspace', () => {
    const output = join(root, 'existing.wav');
    fs.writeFileSync(output, 'preserved');
    expect(() => createSpeechWorkspace(output)).toThrowError(
      expect.objectContaining({ code: 'OUTPUT_EXISTS' }),
    );
    expect(fs.readdirSync(root)).toEqual(['existing.wav']);
    expect(fs.readFileSync(output, 'utf8')).toBe('preserved');
  });

  it('preserves a competing output created after workspace allocation', () => {
    const output = join(root, 'winner.wav');
    const workspace = createSpeechWorkspace(output);
    fs.writeFileSync(output, 'other writer');
    expect(() => workspace.publish(Buffer.from('ours'), digest(Buffer.from('ours')))).toThrowError(
      expect.objectContaining({ code: 'OUTPUT_EXISTS' }),
    );
    workspace.dispose();
    expect(fs.readFileSync(output, 'utf8')).toBe('other writer');
    expect(fs.readdirSync(root)).toEqual(['winner.wav']);
  });

  it('does not replace a link at the output path or follow a linked output parent', () => {
    const actual = join(root, 'actual');
    fs.mkdirSync(actual);
    fs.writeFileSync(join(actual, 'sentinel'), 'private');
    const linkedOutput = join(root, 'voice.wav');
    fs.symlinkSync(actual, linkedOutput, process.platform === 'win32' ? 'junction' : 'dir');
    expect(() => createSpeechWorkspace(linkedOutput)).toThrowError(
      expect.objectContaining({ code: 'OUTPUT_EXISTS' }),
    );
    expect(() => createSpeechWorkspace(join(linkedOutput, 'new.wav'))).toThrowError(
      expect.objectContaining({ code: 'INVALID_OUTPUT' }),
    );
    expect(fs.readFileSync(join(actual, 'sentinel'), 'utf8')).toBe('private');
    expect(fs.readdirSync(actual)).toEqual(['sentinel']);
  });

  it('does not provision a missing output parent', () => {
    const missing = join(root, 'missing');
    expect(() => createSpeechWorkspace(join(missing, 'voice.wav'))).toThrowError(
      expect.objectContaining({ code: 'INVALID_OUTPUT' }),
    );
    expect(fs.existsSync(missing)).toBe(false);
  });

  it('does not publish canceled or incorrectly hashed bytes', () => {
    const output = join(root, 'voice.wav');
    const workspace = createSpeechWorkspace(output);
    const bytes = Buffer.from('voice bytes');
    expect(() => workspace.publish(bytes, '0'.repeat(64))).toThrowError(
      expect.objectContaining({ code: 'INVALID_OUTPUT' }),
    );
    const controller = new AbortController();
    controller.abort();
    expect(() => workspace.publish(bytes, digest(bytes), controller.signal)).toThrowError(
      expect.objectContaining({ code: 'CANCELED' }),
    );
    expect(fs.existsSync(output)).toBe(false);
    expect(fs.readdirSync(workspace.directory)).toEqual([]);
    workspace.dispose();
  });

  it('checks bytes read back from the real stage before publication', () => {
    const output = join(root, 'voice.wav');
    const workspace = createSpeechWorkspace(output);
    const originalSync = fs.fsyncSync;
    vi.spyOn(fs, 'fsyncSync').mockImplementation((fd) => {
      originalSync(fd);
      const tampered = Buffer.from('tampered stage');
      fs.writeSync(fd, tampered, 0, tampered.length, 0);
    });
    const bytes = Buffer.from('expected stage');
    expect(() => workspace.publish(bytes, digest(bytes))).toThrowError(
      expect.objectContaining({ code: 'INVALID_OUTPUT' }),
    );
    expect(fs.existsSync(output)).toBe(false);
    expect(fs.readdirSync(workspace.directory)).toEqual([]);
    workspace.dispose();
  });

  it('preserves foreign replacement directories during publish and cleanup', () => {
    const parent = join(root, 'parent');
    fs.mkdirSync(parent);
    const output = join(parent, 'voice.wav');
    const workspace = createSpeechWorkspace(output);
    fs.renameSync(workspace.directory, join(root, 'moved-owned-work'));
    fs.mkdirSync(workspace.directory);
    fs.writeFileSync(join(workspace.directory, 'foreign.txt'), 'preserve');
    const bytes = Buffer.from('voice');
    expect(() => workspace.publish(bytes, digest(bytes))).toThrowError(
      expect.objectContaining({ code: 'INVALID_OUTPUT' }),
    );
    workspace.dispose();
    expect(fs.readFileSync(join(workspace.directory, 'foreign.txt'), 'utf8')).toBe('preserve');
    expect(fs.existsSync(output)).toBe(false);
  });

  it('refuses a changed output-parent identity without removing its replacement', () => {
    const parent = join(root, 'parent');
    fs.mkdirSync(parent);
    const workspace = createSpeechWorkspace(join(parent, 'voice.wav'));
    fs.renameSync(parent, join(root, 'moved-parent'));
    fs.mkdirSync(parent);
    fs.writeFileSync(join(parent, 'foreign.txt'), 'preserve');
    const bytes = Buffer.from('voice');
    expect(() => workspace.publish(bytes, digest(bytes))).toThrowError(
      expect.objectContaining({ code: 'INVALID_OUTPUT' }),
    );
    workspace.dispose();
    expect(fs.readdirSync(parent)).toEqual(['foreign.txt']);
  });
});

describe('verified held speech source', () => {
  it('retains the exact registered original without creating a copied file', async () => {
    const registered = source();
    const held = await retainSpeechSource(registered, root);
    const actual = Buffer.alloc(registered.bytes);
    expect(fs.readSync(held.fd, actual, 0, actual.length, 0)).toBe(actual.length);
    expect(actual).toEqual(fs.readFileSync(registered.path));
    expect(fs.readdirSync(root)).toEqual(['original.bin']);
    await held.close();
    await held.close();
    expect(fs.readFileSync(registered.path)).toEqual(actual);
  });

  it('rejects wrong hashes, sizes and oversized sources without creating a copy', async () => {
    const registered = source();
    await expect(
      retainSpeechSource({ ...registered, sha256: '0'.repeat(64) }, root),
    ).rejects.toMatchObject({ code: 'SOURCE_CHANGED' });
    await expect(
      retainSpeechSource({ ...registered, bytes: registered.bytes + 1 }, root),
    ).rejects.toMatchObject({ code: 'SOURCE_CHANGED' });
    await expect(
      retainSpeechSource({ ...registered, bytes: MAX_SPEECH_SOURCE_BYTES + 1 }, root),
    ).rejects.toMatchObject({ code: 'SOURCE_UNAVAILABLE' });
    expect(fs.readdirSync(root)).toEqual(['original.bin']);
    expect(digest(fs.readFileSync(registered.path))).toBe(registered.sha256);
  });

  it('rejects redirected source or output-directory ancestors', async () => {
    const actual = join(root, 'actual');
    const linked = join(root, 'redirect');
    fs.mkdirSync(actual);
    const bytes = Buffer.from('source bytes');
    fs.writeFileSync(join(actual, 'source.bin'), bytes);
    fs.symlinkSync(actual, linked, process.platform === 'win32' ? 'junction' : 'dir');
    await expect(
      retainSpeechSource(
        { path: join(linked, 'source.bin'), bytes: bytes.length, sha256: digest(bytes) },
        root,
      ),
    ).rejects.toMatchObject({ code: 'SOURCE_UNAVAILABLE' });
    await expect(
      retainSpeechSource(
        { path: join(actual, 'source.bin'), bytes: bytes.length, sha256: digest(bytes) },
        linked,
      ),
    ).rejects.toMatchObject({ code: 'INVALID_OUTPUT' });
    expect(fs.readFileSync(join(actual, 'source.bin'))).toEqual(bytes);
  });

  it('honors cancellation before and during acquisition without creating a copy', async () => {
    const registered = source(Buffer.alloc(4 * 1024 * 1024, 71));
    const already = new AbortController();
    already.abort();
    await expect(retainSpeechSource(registered, root, already.signal)).rejects.toMatchObject({
      code: 'CANCELED',
    });
    const controller = new AbortController();
    const pending = retainSpeechSource(registered, root, controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 'CANCELED' });
    expect(fs.readdirSync(root)).toEqual(['original.bin']);
    expect(digest(fs.readFileSync(registered.path))).toBe(registered.sha256);
  });

  it('rejects a source changed while its descriptor is being acquired', async () => {
    const registered = source(Buffer.alloc(1024 * 1024, 81));
    const pending = retainSpeechSource(registered, root);
    const fd = fs.openSync(registered.path, 'r+');
    try {
      fs.writeSync(fd, Buffer.from([82]), 0, 1, 0);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    await expect(pending).rejects.toMatchObject({ code: 'SOURCE_CHANGED' });
    expect(fs.readdirSync(root)).toEqual(['original.bin']);
  });

  it('rejects same-byte pathname replacement while acquiring the descriptor', async () => {
    const bytes = Buffer.alloc(1024 * 1024, 91);
    const registered = source(bytes);
    const pending = retainSpeechSource(registered, root);
    fs.renameSync(registered.path, join(root, 'original-moved.bin'));
    fs.writeFileSync(registered.path, bytes);
    await expect(pending).rejects.toMatchObject({ code: 'SOURCE_CHANGED' });
    expect(digest(fs.readFileSync(registered.path))).toBe(registered.sha256);
    expect(digest(fs.readFileSync(join(root, 'original-moved.bin')))).toBe(registered.sha256);
  });
});

describe('POSIX speech descriptor acquisition', () => {
  it.skipIf(process.platform === 'win32').each(['text', 'snapshot'] as const)(
    'rejects a substituted FIFO during %s acquisition in a bounded real subprocess',
    async (mode) => {
      const ts = await import('typescript');
      const helper = join(root, 'helper.cjs');
      fs.writeFileSync(
        join(root, 'speech-linux-stage.js'),
        ts.transpileModule(
          fs.readFileSync(new URL('./speech-linux-stage.ts', import.meta.url), 'utf8'),
          { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
        ).outputText,
      );
      fs.writeFileSync(
        helper,
        ts.transpileModule(fs.readFileSync(new URL('./speech-files.ts', import.meta.url), 'utf8'), {
          compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
        }).outputText,
      );
      const input = join(root, 'source.bin');
      const destination = join(root, 'snapshot.bin');
      const bytes = Buffer.from('verified source');
      fs.writeFileSync(input, bytes);
      const driver = join(root, 'fifo-driver.cjs');
      fs.writeFileSync(
        driver,
        [
          "const fs = require('node:fs');",
          "const fsp = require('node:fs/promises');",
          "const cp = require('node:child_process');",
          "const crypto = require('node:crypto');",
          'const [helperPath, mode, input, destination] = process.argv.slice(2);',
          'const helper = require(helperPath);',
          'const bytes = fs.readFileSync(input);',
          'let changed = false;',
          'function swap(path) {',
          '  if (path !== input || changed) return;',
          '  fs.unlinkSync(input);',
          "  if (cp.spawnSync('mkfifo', [input]).status !== 0) throw new Error('FIFO fixture failed');",
          '  changed = true;',
          '}',
          'const originalSync = fs.openSync;',
          'fs.openSync = function(path, ...args) { swap(path); return originalSync(path, ...args); };',
          'const originalAsync = fsp.open;',
          'fsp.open = function(path, ...args) { swap(path); return originalAsync(path, ...args); };',
          'async function run() {',
          "  if (mode === 'text') return helper.readSpeechTextFile(input, 1024);",
          '  return helper.retainSpeechSource({ path: input, bytes: bytes.length,',
          "    sha256: crypto.createHash('sha256').update(bytes).digest('hex') }, require('node:path').dirname(destination));",
          '}',
          'run().then(',
          '  () => { process.stdout.write(JSON.stringify({ changed, success: true })); process.exitCode = 1; },',
          '  (error) => { process.stdout.write(JSON.stringify({ changed, code: error.code })); },',
          ');',
        ].join('\n'),
      );
      const child = spawnSync(process.execPath, [driver, helper, mode, input, destination], {
        encoding: 'utf8',
        timeout: 2000,
        killSignal: 'SIGKILL',
      });
      expect(child.error).toBeUndefined();
      expect(child.status).toBe(0);
      expect(JSON.parse(child.stdout)).toEqual({ changed: true, code: 'SOURCE_CHANGED' });
      expect(fs.existsSync(destination)).toBe(false);
      expect(fs.lstatSync(input).isFIFO()).toBe(true);
    },
  );
});
