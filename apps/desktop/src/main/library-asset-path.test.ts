// @vitest-environment node
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { readFileHead, resolveLibraryAssetPath } from './library-asset-path.js';

function makeDirectories(): { root: string; baseDir: string } {
  const root = mkdtempSync(path.join(tmpdir(), 'joy-library-path-'));
  const baseDir = path.join(root, 'library');
  mkdirSync(baseDir);
  return { root, baseDir };
}

function isPermissionError(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'EPERM';
}

const symlinkProbe = mkdtempSync(path.join(tmpdir(), 'joy-library-path-symlink-probe-'));
let symlinkSupported = true;
try {
  const target = path.join(symlinkProbe, 'target');
  writeFileSync(target, 'target');
  symlinkSync(target, path.join(symlinkProbe, 'link'), 'file');
} catch (error) {
  if (isPermissionError(error)) symlinkSupported = false;
  else throw error;
} finally {
  rmSync(symlinkProbe, { recursive: true, force: true });
}

describe('resolveLibraryAssetPath', () => {
  it('returns a normal file path inside the library', () => {
    const { root, baseDir } = makeDirectories();
    try {
      const file = path.join(baseDir, 'images', 'cover.png');
      mkdirSync(path.dirname(file));
      writeFileSync(file, 'image');

      expect(resolveLibraryAssetPath(baseDir, path.join('images', 'cover.png'))).toBe(
        path.normalize(file),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('serves a CLI managed image from the singular layout when the canonical image is missing', () => {
    const { root, baseDir } = makeDirectories();
    try {
      const id = `joylib-${'a'.repeat(64)}`;
      const legacy = path.join(baseDir, 'image', id);
      mkdirSync(path.dirname(legacy));
      writeFileSync(legacy, 'cli image');

      expect(resolveLibraryAssetPath(baseDir, `images/${id}`)).toBe(path.normalize(legacy));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(!symlinkSupported)(
    'refuses a dangling canonical managed-image leaf instead of falling back to singular',
    () => {
      const { root, baseDir } = makeDirectories();
      try {
        const id = `joylib-${'c'.repeat(64)}`;
        const canonical = path.join(baseDir, 'images', id);
        const legacy = path.join(baseDir, 'image', id);
        mkdirSync(path.dirname(canonical), { recursive: true });
        mkdirSync(path.dirname(legacy), { recursive: true });
        const missing = path.join(root, 'missing-canonical-image.bin');
        writeFileSync(legacy, 'must not mask a broken canonical path');
        symlinkSync(missing, canonical, 'file');

        expect(resolveLibraryAssetPath(baseDir, `images/${id}`)).toBeUndefined();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it('refuses broken or escaping canonical image directories before trying singular fallback', () => {
    for (const targetKind of ['missing', 'escaping-empty'] as const) {
      const { root, baseDir } = makeDirectories();
      try {
        const id = `joylib-${'d'.repeat(64)}`;
        const canonicalDirectory = path.join(baseDir, 'images');
        const legacy = path.join(baseDir, 'image', id);
        const outside = path.join(root, targetKind);
        mkdirSync(path.dirname(legacy), { recursive: true });
        writeFileSync(legacy, 'must not mask an invalid canonical directory');
        if (targetKind === 'escaping-empty') mkdirSync(outside);
        symlinkSync(outside, canonicalDirectory, 'junction');

        expect(resolveLibraryAssetPath(baseDir, `images/${id}`)).toBeUndefined();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  });

  it.skipIf(!symlinkSupported)(
    'refuses a dangling singular managed-image leaf when the canonical file is absent',
    () => {
      const { root, baseDir } = makeDirectories();
      try {
        const id = `joylib-${'e'.repeat(64)}`;
        const missingCanonical = path.join(baseDir, 'images', id);
        const legacy = path.join(baseDir, 'image', id);
        mkdirSync(path.dirname(legacy), { recursive: true });
        const missing = path.join(root, 'missing-singular-image.bin');
        symlinkSync(missing, legacy, 'file');

        expect(resolveLibraryAssetPath(baseDir, `images/${id}`)).toBeUndefined();
        expect(resolveLibraryAssetPath(baseDir, `image/${id}`)).toBeUndefined();
        expect(existsSync(missingCanonical)).toBe(false);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it('refuses an escaping singular image directory when canonical storage is absent', () => {
    const { root, baseDir } = makeDirectories();
    try {
      const id = `joylib-${'1'.repeat(64)}`;
      const legacyDirectory = path.join(baseDir, 'image');
      const outsideDirectory = path.join(root, 'outside-empty');
      mkdirSync(outsideDirectory);
      symlinkSync(outsideDirectory, legacyDirectory, 'junction');

      expect(resolveLibraryAssetPath(baseDir, `images/${id}`)).toBeUndefined();
      expect(resolveLibraryAssetPath(baseDir, `image/${id}`)).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(!symlinkSupported)(
    'refuses an escaping singular managed-image leaf when canonical storage is absent',
    () => {
      const { root, baseDir } = makeDirectories();
      try {
        const id = `joylib-${'3'.repeat(64)}`;
        const legacy = path.join(baseDir, 'image', id);
        const outside = path.join(root, 'outside-image.bin');
        mkdirSync(path.dirname(legacy), { recursive: true });
        writeFileSync(outside, 'outside');
        symlinkSync(outside, legacy, 'file');

        expect(resolveLibraryAssetPath(baseDir, `images/${id}`)).toBeUndefined();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it('returns the canonical missing path when neither managed layout has an asset', () => {
    const { root, baseDir } = makeDirectories();
    try {
      const id = `joylib-${'2'.repeat(64)}`;
      const canonical = path.join(baseDir, 'images', id);

      expect(resolveLibraryAssetPath(baseDir, `images/${id}`)).toBe(path.normalize(canonical));
      expect([...readFileHead(canonical, 8)]).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('preserves file-not-found for a not-yet-created library but rejects a non-directory root', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'joy-library-root-'));
    try {
      const missingRoot = path.join(root, 'not-created');
      const invalidRoot = path.join(root, 'not-a-directory');
      const id = `joylib-${'4'.repeat(64)}`;
      writeFileSync(invalidRoot, 'not a library directory');

      expect(resolveLibraryAssetPath(missingRoot, `images/${id}`)).toBe(
        path.join(missingRoot, 'images', id),
      );
      expect(resolveLibraryAssetPath(invalidRoot, `images/${id}`)).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('preserves a valid in-library canonical image-directory junction', () => {
    const { root, baseDir } = makeDirectories();
    try {
      const id = `joylib-${'f'.repeat(64)}`;
      const canonicalDirectory = path.join(baseDir, 'images');
      const targetDirectory = path.join(baseDir, 'stored-images');
      const canonical = path.join(canonicalDirectory, id);
      const legacy = path.join(baseDir, 'image', id);
      mkdirSync(targetDirectory);
      mkdirSync(path.dirname(legacy));
      writeFileSync(path.join(targetDirectory, id), 'canonical junction image');
      writeFileSync(legacy, 'legacy image');
      symlinkSync(targetDirectory, canonicalDirectory, 'junction');

      expect(resolveLibraryAssetPath(baseDir, `images/${id}`)).toBe(path.normalize(canonical));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('prefers the canonical plural layout for managed images when both approved layouts exist', () => {
    const { root, baseDir } = makeDirectories();
    try {
      const id = `joylib-${'b'.repeat(64)}`;
      const canonical = path.join(baseDir, 'images', id);
      const legacy = path.join(baseDir, 'image', id);
      mkdirSync(path.dirname(canonical));
      mkdirSync(path.dirname(legacy));
      writeFileSync(canonical, 'desktop image');
      writeFileSync(legacy, 'cli image');

      expect(resolveLibraryAssetPath(baseDir, `images/${id}`)).toBe(path.normalize(canonical));
      expect(resolveLibraryAssetPath(baseDir, `image/${id}`)).toBe(path.normalize(canonical));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('does not reinterpret arbitrary singular image paths as managed IDs', () => {
    const { root, baseDir } = makeDirectories();
    try {
      const file = path.join(baseDir, 'image', 'not-managed');
      mkdirSync(path.dirname(file));
      writeFileSync(file, 'literal');

      expect(resolveLibraryAssetPath(baseDir, 'image/not-managed')).toBe(path.normalize(file));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== 'win32')('rejects Windows traversal path ..\\x', () => {
    const { root, baseDir } = makeDirectories();
    try {
      expect(resolveLibraryAssetPath(baseDir, '..\\x')).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(['../x', 'a/../../x'])(
    'rejects POSIX traversal path %s on every platform',
    (relativePath) => {
      const { root, baseDir } = makeDirectories();
      try {
        expect(resolveLibraryAssetPath(baseDir, relativePath)).toBeUndefined();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform !== 'win32')(
    'rejects a Windows sibling folder that shares the library name prefix',
    () => {
      const { root, baseDir } = makeDirectories();
      try {
        expect(resolveLibraryAssetPath(baseDir, '..\\library2\\a')).toBeUndefined();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it('rejects a POSIX sibling folder that shares the library name prefix', () => {
    const { root, baseDir } = makeDirectories();
    try {
      expect(resolveLibraryAssetPath(baseDir, '../library2/a')).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects absolute paths', () => {
    const { root, baseDir } = makeDirectories();
    try {
      expect(resolveLibraryAssetPath(baseDir, path.resolve(root, 'outside.png'))).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    ['POSIX', path.posix.resolve('/', 'outside.png')],
    ['Windows', path.win32.resolve('C:\\', 'outside.png')],
  ])('rejects %s absolute path syntax', (_style, absolutePath) => {
    const { root, baseDir } = makeDirectories();
    try {
      expect(resolveLibraryAssetPath(baseDir, absolutePath)).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('treats encoded-looking input as a literal filename without decoding it', () => {
    const { root, baseDir } = makeDirectories();
    try {
      const relativePath = '%2e%2e%2foutside.png';
      const file = path.join(baseDir, relativePath);
      writeFileSync(file, 'literal');

      expect(resolveLibraryAssetPath(baseDir, relativePath)).toBe(path.normalize(file));
      expect(existsSync(realpathSync(file))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(!symlinkSupported)('rejects a symlink that escapes the library', () => {
    const { root, baseDir } = makeDirectories();
    try {
      const outside = path.join(root, 'outside.png');
      const link = path.join(baseDir, 'escape.png');
      writeFileSync(outside, 'outside');
      symlinkSync(outside, link, 'file');

      expect(resolveLibraryAssetPath(baseDir, 'escape.png')).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects a folder junction that points outside the library (needs no admin rights)', () => {
    const { root, baseDir } = makeDirectories();
    try {
      const outsideDir = path.join(root, 'outside-dir');
      mkdirSync(outsideDir);
      writeFileSync(path.join(outsideDir, 'secret.png'), 'outside');
      symlinkSync(outsideDir, path.join(baseDir, 'escape-dir'), 'junction');

      expect(resolveLibraryAssetPath(baseDir, 'escape-dir/secret.png')).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('readFileHead', () => {
  it('reads the first bytes, fewer when the file is short, and nothing for a missing file', () => {
    const { root, baseDir } = makeDirectories();
    try {
      const file = path.join(baseDir, 'clip');
      writeFileSync(file, Buffer.from([1, 2, 3, 4, 5]));

      expect([...readFileHead(file, 3)]).toEqual([1, 2, 3]);
      expect([...readFileHead(file, 32)]).toEqual([1, 2, 3, 4, 5]);
      expect(readFileHead(path.join(baseDir, 'missing'), 32)).toHaveLength(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
