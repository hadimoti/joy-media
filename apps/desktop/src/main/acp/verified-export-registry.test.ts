import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createVerifiedExportRegistry, isValidOpaqueExportId } from './verified-export-registry.js';

const require = createRequire(import.meta.url);

describe('verified-export-registry (opaque exportId + TOCTOU verification)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      try {
        rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        /* ignore cleanup delay */
      }
    }
  });

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'joy-verified-export-test-'));
    tempDirs.push(dir);
    return dir;
  }

  it('mints opaque exp_<base64url> tokens, strips paths from receipts, and verifies unmodified exports', () => {
    const dir = makeTempDir();
    const mp4Path = join(dir, 'project15-v123-final.mp4');
    const mp4Bytes = Buffer.from([
      0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32,
    ]);
    writeFileSync(mp4Path, mp4Bytes);

    const registry = createVerifiedExportRegistry({ nowMs: () => 1_700_000_000_000 });
    const { record, receipt } = registry.registerVerifiedExport({
      outputPath: mp4Path,
      bytes: mp4Bytes.byteLength,
      durationSec: 12.5,
      width: 1080,
      height: 1920,
      fps: 30,
    });

    expect(isValidOpaqueExportId(receipt.exportId)).toBe(true);
    expect(receipt.exportId).toMatch(/^exp_[A-Za-z0-9_-]{24}$/);
    expect(receipt).toEqual({
      exportId: record.exportId,
      fileName: 'project15-v123-final.mp4',
      bytes: mp4Bytes.byteLength,
      durationSec: 12.5,
      width: 1080,
      height: 1920,
      fps: 30,
      createdAtMs: 1_700_000_000_000,
    });
    // Receipt sent to renderer MUST NOT contain any filesystem path or inode metadata
    expect('canonicalOutputPath' in receipt).toBe(false);
    expect('ino' in receipt).toBe(false);

    const resolved = registry.resolveVerifiedPath(receipt.exportId);
    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      expect(resolved.canonicalOutputPath).toBe(record.canonicalOutputPath);
    }
  });

  it('rejects arbitrary paths, unknown IDs, non-mp4, protected .joyproj paths, empty files, and symlinks', () => {
    const dir = makeTempDir();
    const joyprojDir = join(dir, 'Film.joyproj');
    mkdirSync(joyprojDir, { recursive: true });
    const joyprojMp4 = join(joyprojDir, 'inside.mp4');
    const txtPath = join(dir, 'not-video.txt');
    const emptyMp4 = join(dir, 'empty.mp4');
    const validMp4 = join(dir, 'valid.mp4');
    const linkMp4 = join(dir, 'link.mp4');

    writeFileSync(joyprojMp4, Buffer.from('mp4bytes'));
    writeFileSync(txtPath, Buffer.from('hello'));
    writeFileSync(emptyMp4, Buffer.alloc(0));
    writeFileSync(validMp4, Buffer.from('valid-mp4-data'));

    const registry = createVerifiedExportRegistry();
    expect(() =>
      registry.registerVerifiedExport({
        outputPath: joyprojMp4,
        durationSec: 1,
        width: 1080,
        height: 1920,
        fps: 30,
      }),
    ).toThrow(/protected/i);
    expect(() =>
      registry.registerVerifiedExport({
        outputPath: txtPath,
        durationSec: 1,
        width: 1080,
        height: 1920,
        fps: 30,
      }),
    ).toThrow(/\.mp4/i);
    expect(() =>
      registry.registerVerifiedExport({
        outputPath: emptyMp4,
        durationSec: 1,
        width: 1080,
        height: 1920,
        fps: 30,
      }),
    ).toThrow(/empty/i);
    expect(() =>
      registry.registerVerifiedExport({
        outputPath: '\\\\10.0.0.1\\share\\x.mp4',
        durationSec: 1,
        width: 1080,
        height: 1920,
        fps: 30,
      }),
    ).toThrow(/safe local path/i);

    try {
      symlinkSync(validMp4, linkMp4, 'file');
      expect(() =>
        registry.registerVerifiedExport({
          outputPath: linkMp4,
          durationSec: 1,
          width: 1080,
          height: 1920,
          fps: 30,
        }),
      ).toThrow(/non-symlink/i);
    } catch {
      /* symlink creation may require elevation on Windows */
    }

    // Arbitrary paths passed to resolveVerifiedPath MUST fail closed
    expect(registry.resolveVerifiedPath(validMp4)).toEqual({
      ok: false,
      error: 'Invalid export reference.',
    });
    expect(registry.resolveVerifiedPath('C:\\Windows\\System32\\cmd.exe')).toEqual({
      ok: false,
      error: 'Invalid export reference.',
    });
    expect(registry.resolveVerifiedPath('exp_aaaaaaaaaaaaaaaaaaaaaaaa')).toEqual({
      ok: false,
      error: 'Unknown or expired export reference.',
    });
  });

  it('fails closed on TOCTOU file modification, replacement, or deletion after registration', () => {
    const dir = makeTempDir();
    const mp4Path = join(dir, 'toctou.mp4');
    writeFileSync(mp4Path, Buffer.from('original-export-bytes-v1'));

    const registry = createVerifiedExportRegistry();
    const { receipt } = registry.registerVerifiedExport({
      outputPath: mp4Path,
      durationSec: 5,
      width: 1920,
      height: 1080,
      fps: 30,
    });
    expect(registry.resolveVerifiedPath(receipt.exportId).ok).toBe(true);

    // 1. Overwrite with different size -> rejected
    writeFileSync(mp4Path, Buffer.from('tampered-longer-export-bytes-v2'));
    expect(registry.resolveVerifiedPath(receipt.exportId)).toEqual({
      ok: false,
      error: 'Export file changed on disk since verification.',
    });

    // 2. Re-register, then touch mtime only -> rejected
    const { receipt: receipt2 } = registry.registerVerifiedExport({
      outputPath: mp4Path,
      durationSec: 5,
      width: 1920,
      height: 1080,
      fps: 30,
    });
    const future = new Date(Date.now() + 10_000);
    utimesSync(mp4Path, future, future);
    expect(registry.resolveVerifiedPath(receipt2.exportId)).toEqual({
      ok: false,
      error: 'Export file changed on disk since verification.',
    });

    // 3. Re-register, then delete -> rejected
    const { receipt: receipt3 } = registry.registerVerifiedExport({
      outputPath: mp4Path,
      durationSec: 5,
      width: 1920,
      height: 1080,
      fps: 30,
    });
    unlinkSync(mp4Path);
    expect(registry.resolveVerifiedPath(receipt3.exportId)).toEqual({
      ok: false,
      error: 'Export file is no longer available on disk.',
    });
  });

  it('preload acpRevealExport exposes main-frame-only opaque token IPC and rejects raw paths before IPC', async () => {
    const loadPreload = (isMainFrame: boolean) => {
      const exposed: Record<string, unknown> = {};
      const ipcRenderer = {
        invoke: vi.fn(async () => ({ ok: true })),
        sendSync: vi.fn(),
        on: vi.fn(),
        removeListener: vi.fn(),
      };
      const electron = {
        contextBridge: {
          exposeInMainWorld: (name: string, value: unknown) => {
            exposed[name] = value;
          },
        },
        ipcRenderer,
        webUtils: { getPathForFile: () => '' },
      };
      const preloadPath = fileURLToPath(new URL('../../preload/preload.cjs', import.meta.url));
      const sandbox = {
        process: { argv: [], isMainFrame, platform: 'win32' },
        setTimeout,
        require: (id: string) =>
          id === 'electron'
            ? electron
            : require(id.startsWith('.') ? join(preloadPath, '..', id) : id),
        module: { exports: {} },
        window: {
          localStorage: { getItem: () => null },
          location: { origin: 'joy-media-app://renderer' },
          addEventListener: () => {},
        },
      };
      vm.runInNewContext(readFileSync(preloadPath, 'utf8'), sandbox, { filename: 'preload.cjs' });
      return {
        api: exposed['joyDesktop'] as {
          acpRevealExport?: (exportId: string) => Promise<{ ok: boolean; error?: string }>;
        },
        ipcRenderer,
      };
    };

    // Subframe must NOT expose acpRevealExport at all
    expect(loadPreload(false).api.acpRevealExport).toBeUndefined();

    // Main frame rejects arbitrary paths client-side without invoking IPC
    const main = loadPreload(true);
    expect(await main.api.acpRevealExport?.('C:\\Users\\Hadi\\video.mp4')).toEqual({
      ok: false,
      error: 'Invalid export reference.',
    });
    expect(main.ipcRenderer.invoke).not.toHaveBeenCalled();

    // Valid opaque token forwards to 'joy-desktop-acp-reveal-export'
    const res = await main.api.acpRevealExport?.('exp_AbCdEfGhIjKlMnOpQrStUvWx');
    expect(res).toEqual({ ok: true });
    expect(main.ipcRenderer.invoke).toHaveBeenCalledWith(
      'joy-desktop-acp-reveal-export',
      'exp_AbCdEfGhIjKlMnOpQrStUvWx',
    );
  });

  it('enforces strict project-scoped filtering in listRecentRecords and fails closed without matching project IDs (P1-2)', () => {
    const dir = makeTempDir();
    const mp4A = join(dir, 'project-a.mp4');
    const mp4B = join(dir, 'project-b.mp4');
    const mp4Unscoped = join(dir, 'unscoped.mp4');
    writeFileSync(mp4A, Buffer.from('mp4-a'));
    writeFileSync(mp4B, Buffer.from('mp4-b'));
    writeFileSync(mp4Unscoped, Buffer.from('mp4-unscoped'));

    const registry = createVerifiedExportRegistry();
    registry.registerVerifiedExport({
      outputPath: mp4A,
      durationSec: 10,
      width: 1080,
      height: 1920,
      fps: 30,
      catalogProjectId: 'cat-a',
      timelineProjectId: 'tl-a',
    });
    registry.registerVerifiedExport({
      outputPath: mp4B,
      durationSec: 12,
      width: 1080,
      height: 1920,
      fps: 30,
      catalogProjectId: 'cat-b',
      timelineProjectId: 'tl-b',
    });
    registry.registerVerifiedExport({
      outputPath: mp4Unscoped,
      durationSec: 8,
      width: 1080,
      height: 1920,
      fps: 30,
    });

    // Project A scope sees ONLY Project A (never Project B or unscoped)
    expect(
      registry.listRecentRecords(16, { catalogProjectId: 'cat-a' }).map((r) => r.fileName),
    ).toEqual(['project-a.mp4']);
    expect(registry.listRecentRecords(16, { projectId: 'tl-a' }).map((r) => r.fileName)).toEqual([
      'project-a.mp4',
    ]);

    // Project B scope sees ONLY Project B
    expect(
      registry
        .listRecentRecords(16, { catalogProjectId: 'cat-b', projectId: 'tl-b' })
        .map((r) => r.fileName),
    ).toEqual(['project-b.mp4']);

    // Unrelated project, empty scope, or omitted scope MUST fail closed returning []
    expect(registry.listRecentRecords(16, { catalogProjectId: 'cat-c' })).toEqual([]);
    expect(registry.listRecentRecords(16, {})).toEqual([]);
    expect(registry.listRecentRecords(16)).toEqual([]);
  });
});
